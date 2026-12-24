import { API_BASE } from './api'
import { streamSSE } from './stream-sse'
import type { IssueAnchor, IssueKind, IssuePlacement, IssueSeverity, IssueStatus, ReviewIssue, RiskLevel, SuggestionAction, SuggestionVersion } from '../stores/reviewIssueStore'
import type { CutContext } from './reviewCut'
import { anchorToApi, issueFromApi, issuesFromApi, unwrapIssueRecord } from './reviewIssueMigration'
import {
  asRecord,
  isRecord,
  pick,
  readArray,
  readBoolean,
  readEnum,
  readNumber,
  readOptionalEnum,
  readOptionalNumber,
  readOptionalString,
  readString,
  readStringArray,
  type JsonRecord,
} from './reviewJson'

/**
 * Typed client for the Phase 3a review endpoints (`/api/assist/review/...`).
 * JSON over the wire is snake_case; everything returned here is camelCase.
 * Every request carries a timeout (GEMINI 3.1).
 */

const REVIEW_BASE = '/api/assist/review'
export const REVIEW_API_TIMEOUT_MS = 15000
/** Writing one suggestion: a model call of up to five minutes, and one retry when its answer can't be used. */
export const WRITE_SUGGESTION_TIMEOUT_MS = 660000
/** Promote writes a suggestion too. */
export const REVIEW_PROMOTE_TIMEOUT_MS = WRITE_SUGGESTION_TIMEOUT_MS

// ── Types ────────────────────────────────────────────────────────

export type ReviewTier = 'agent' | 'whole' | 'windowed' | 'chunked' | 'minimal'
export type TemplateAvailability = 'full' | 'adapted' | 'unavailable'
export type TemplateSource = 'app' | 'workspace'
export type TemplateOutput = 'issues' | 'letter' | 'letter+issues'
export type ReviewDepth = 'quick' | 'full'
export type ScopeKind = 'chapter' | 'selection' | 'scenes'
export type SectionTarget = 'issues' | 'summary' | 'priority'
export type ReviewSeverity = 'minor' | 'major' | 'critical'
export type CapabilityMode = 'harness' | 'harness+bridge' | 'endpoint'
export type RunStatus = 'running' | 'complete' | 'stopped' | 'failed'

export const REVIEW_TIERS: readonly ReviewTier[] = ['agent', 'whole', 'windowed', 'chunked', 'minimal']
export const ENDPOINT_TIERS: readonly ReviewTier[] = ['whole', 'windowed', 'chunked', 'minimal']
const AVAILABILITY: readonly TemplateAvailability[] = ['full', 'adapted', 'unavailable']
const SOURCES: readonly TemplateSource[] = ['app', 'workspace']
const OUTPUTS: readonly TemplateOutput[] = ['issues', 'letter', 'letter+issues']
const DEPTHS: readonly ReviewDepth[] = ['quick', 'full']
const SCOPES: readonly ScopeKind[] = ['chapter', 'selection', 'scenes']
const SECTION_TARGETS: readonly SectionTarget[] = ['issues', 'summary', 'priority']
const SEVERITIES: readonly ReviewSeverity[] = ['minor', 'major', 'critical']
const KINDS: readonly IssueKind[] = ['span', 'passage', 'chapter', 'cross_file']
const MODES: readonly CapabilityMode[] = ['harness', 'harness+bridge', 'endpoint']
const RUN_STATUSES: readonly RunStatus[] = ['running', 'complete', 'stopped', 'failed']

export interface TemplateSection {
  key: string
  label: string
  to: SectionTarget
  kind?: IssueKind
  mechanical: boolean
  weight: number
}

export interface TemplateDefaults {
  show: number
  minSeverity: ReviewSeverity
  depth: ReviewDepth
}

export interface ReviewTemplateInfo {
  id: string
  name: string
  description: string
  source: TemplateSource
  appliesTo: 'chapters' | 'any'
  output: TemplateOutput
  defaults: TemplateDefaults
  sections: TemplateSection[]
  availability: { status: TemplateAvailability; reason: string; notes: string[] }
  warnings: string[]
  /** Template text hash, when the backend sends it. */
  hash?: string
}

export interface TemplateList {
  templates: ReviewTemplateInfo[]
  tier: ReviewTier | null
}

export interface ReviewScope {
  kind: ScopeKind
  selectionText: string | null
  sceneIndexes: number[]
}

export interface RenderRequest {
  /** Selected harness id, or 'none' for an endpoint; the backend falls back to settings when absent. */
  harness?: string
  templateId: string
  targetFile: string
  authorFocus: string
  scope: ReviewScope
  focusSections: string[]
  show?: number
  minSeverity?: IssueSeverity
}

export interface RenderedStage {
  stage: string
  systemPrompt: string
  userPrompt: string
  estTokens: number
}

export interface RenderResult {
  tier: ReviewTier | null
  notes: string[]
  stages: RenderedStage[]
}

export interface CapabilityProfile {
  mode: CapabilityMode
  endpoint: string
  contextWindow: number | null
  thinking: boolean
  budgetTokens: number | null
  chapterTokens: number | null
  tier: ReviewTier | null
  features: JsonRecord
  notes: string[]
  /** The harness the profile was computed for ('none' for an endpoint), when sent. */
  harness?: string
}

export interface RunCounts {
  presented: number
  held: number
  open: number
}

export interface RunListItem {
  runId: string
  templateId: string
  templateName: string
  target: string
  createdAt: string
  tier: ReviewTier | null
  counts: RunCounts
}

export interface RunTemplateRef {
  id: string
  source: string
  hash: string
}

export interface RunMeta {
  runId: string
  templateId: string
  templateSource: string
  templateHash: string
  target: string
  scope: ReviewScope | null
  authorFocus: string
  /** Template section keys the author ticked under Focus (empty: the template's defaults) */
  focusSections: string[]
  /** The run used an edited prompt (Preview prompt > edit) */
  promptOverridden: boolean
  show: number | null
  minSeverity: string
  depth: string
  tier: ReviewTier | null
  notes: string[]
  harness: string
  harnessSessionId: string
  createdAt: string
  status: RunStatus | null
}

export interface RunDetail {
  run: RunMeta
  summaryMarkdown: string | null
  issues: ReviewIssue[]
  held: ReviewIssue[]
}

export interface ReviewFunnel {
  found: number
  deduped: number
  presented: number
  held: number
  belowSeverity: number
}

export interface GuardTrip {
  reason: string
  retried: boolean
  salvaged: boolean
}

export interface StageTelemetry {
  stage: string
  calls: number
  promptTokens: number
  completionTokens: number
  durationS: number
  guardTrips: GuardTrip[]
}

export interface RunTelemetry {
  tier: ReviewTier | null
  template: RunTemplateRef | null
  notes: string[]
  funnel: ReviewFunnel | null
  stages: StageTelemetry[]
  logIds: string[]
}

export interface IssueResolutionPatch {
  note: string
  changesetIds: string[]
  at: string
}

/** Fields the UI may change on an issue (PATCH body, camelCase). */
export interface IssuePatch {
  status?: IssueStatus
  placement?: IssuePlacement
  resolution?: IssueResolutionPatch | null
  suggestedReplacement?: string
  anchors?: IssueAnchor[]
  history?: SuggestionVersion[]
  historyIndex?: number
  suggestionAction?: SuggestionAction
  /** Null clears it. */
  suggestionReason?: string | null
  suggestionError?: string | null
  /** The text beside an applied cut, to find its place again; null once the words are back. */
  cutContext?: CutContext | null
  /** The author's own risk level; null goes back to Margin's. */
  riskOverride?: RiskLevel | null
}

// ── Errors ───────────────────────────────────────────────────────

/** A review API call failed: `status` is the HTTP status, or 0 when no response arrived (timeout, offline). */
export class ReviewApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ReviewApiError'
    this.status = status
  }
}

/** The endpoint exists but its feature ships in a later phase (HTTP 501). */
export class ReviewNotImplementedError extends ReviewApiError {
  constructor(message: string) {
    super(message, 501)
    this.name = 'ReviewNotImplementedError'
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

// ── Transport ────────────────────────────────────────────────────

interface RequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
  keepalive?: boolean
}

/** Combines the caller's signal (unmount, user cancel) with a timeout. */
function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  // Older runtimes: forward whichever fires first, then stop listening to both
  const source: AbortSignal = signal
  const controller = new AbortController()
  if (source.aborted) {
    controller.abort(source.reason)
    return controller.signal
  }
  const onSignal = () => {
    cleanup()
    controller.abort(source.reason)
  }
  const onTimeout = () => {
    cleanup()
    controller.abort(timeout.reason)
  }
  function cleanup() {
    source.removeEventListener('abort', onSignal)
    timeout.removeEventListener('abort', onTimeout)
  }
  source.addEventListener('abort', onSignal, { once: true })
  timeout.addEventListener('abort', onTimeout, { once: true })
  return controller.signal
}

async function errorFromResponse(res: Response): Promise<ReviewApiError> {
  let detail = ''
  try {
    detail = readString(asRecord(await res.json()).detail)
  } catch {
    // Non-JSON error body: fall back to the status line below
  }
  const message = detail || `Request failed: ${res.status}`
  return res.status === 501 ? new ReviewNotImplementedError(message) : new ReviewApiError(message, res.status)
}

async function send(path: string, init: RequestInit, opts: RequestOptions = {}): Promise<Response> {
  let res: Response
  try {
    res = await fetch(`${API_BASE}${REVIEW_BASE}${path}`, {
      ...init,
      keepalive: opts.keepalive,
      signal: requestSignal(opts.signal, opts.timeoutMs ?? REVIEW_API_TIMEOUT_MS),
    })
  } catch (err) {
    if (isAbortError(err) && opts.signal?.aborted) throw err
    const timedOut = err instanceof DOMException && err.name === 'TimeoutError'
    throw new ReviewApiError(timedOut ? 'The review server did not answer in time.' : 'Could not reach the review server.', 0)
  }
  if (!res.ok) throw await errorFromResponse(res)
  return res
}

async function getJson(path: string, opts?: RequestOptions): Promise<unknown> {
  const res = await send(path, { method: 'GET' }, opts)
  return res.json()
}

async function sendJson(method: string, path: string, body: unknown, opts?: RequestOptions): Promise<unknown> {
  const res = await send(
    path,
    { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    opts
  )
  return res.json()
}

const enc = encodeURIComponent

// ── Mapping: API → camelCase ─────────────────────────────────────

function tierFrom(value: unknown): ReviewTier | null {
  return readOptionalEnum(value, REVIEW_TIERS) ?? null
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function sectionFromApi(value: unknown): TemplateSection | null {
  if (!isRecord(value) || typeof value.key !== 'string') return null
  const section: TemplateSection = {
    key: value.key,
    label: readString(value.label) || value.key,
    to: readEnum(value.to, SECTION_TARGETS, 'issues'),
    mechanical: readBoolean(value.mechanical),
    weight: readNumber(value.weight, 1),
  }
  const kind = readOptionalEnum(value.kind, KINDS)
  if (kind) section.kind = kind
  return section
}

export function templateFromApi(value: unknown): ReviewTemplateInfo | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id) return null
  const defaults = asRecord(value.defaults)
  const availability = asRecord(value.availability)
  return {
    id: value.id,
    name: readString(value.name) || value.id,
    description: readString(value.description),
    source: readEnum(value.source, SOURCES, 'app'),
    appliesTo: value.applies_to === 'any' ? 'any' : 'chapters',
    output: readEnum(value.output, OUTPUTS, 'issues'),
    defaults: {
      show: readNumber(defaults.show, 12),
      minSeverity: readEnum(defaults.min_severity, SEVERITIES, 'minor'),
      depth: readEnum(defaults.depth, DEPTHS, 'full'),
    },
    sections: readArray(value.sections)
      .map(sectionFromApi)
      .filter((s): s is TemplateSection => s !== null),
    availability: {
      status: readEnum(availability.status, AVAILABILITY, 'full'),
      reason: readString(availability.reason),
      notes: readStringArray(availability.notes),
    },
    warnings: readStringArray(value.warnings),
    ...(typeof value.hash === 'string' && value.hash ? { hash: value.hash } : {}),
  }
}

export function templateListFromApi(value: unknown): TemplateList {
  const record = asRecord(value)
  return {
    templates: readArray(record.templates)
      .map(templateFromApi)
      .filter((t): t is ReviewTemplateInfo => t !== null),
    tier: tierFrom(record.tier),
  }
}

export function renderResultFromApi(value: unknown): RenderResult {
  const record = asRecord(value)
  return {
    tier: tierFrom(record.tier),
    notes: readStringArray(record.notes),
    stages: readArray(record.stages).filter(isRecord).map(s => ({
      stage: readString(s.stage) || 'stage',
      systemPrompt: readString(s.system_prompt),
      userPrompt: readString(s.user_prompt),
      estTokens: readNumber(s.est_tokens),
    })),
  }
}

export function capabilitiesFromApi(value: unknown): CapabilityProfile {
  const record = asRecord(value)
  return {
    mode: readEnum(record.mode, MODES, 'endpoint'),
    endpoint: readString(record.endpoint),
    contextWindow: nullableNumber(record.context_window),
    thinking: readBoolean(record.thinking),
    budgetTokens: nullableNumber(record.budget_tokens),
    chapterTokens: nullableNumber(record.chapter_tokens),
    tier: tierFrom(record.tier),
    features: asRecord(record.features),
    notes: readStringArray(record.notes),
    ...(typeof record.harness === 'string' && record.harness ? { harness: record.harness } : {}),
  }
}

export function scopeFromApi(value: unknown): ReviewScope | null {
  if (!isRecord(value)) return null
  return {
    kind: readEnum(value.kind, SCOPES, 'chapter'),
    selectionText: readOptionalString(value.selection_text) ?? null,
    sceneIndexes: readArray(value.scene_indexes).filter((n): n is number => typeof n === 'number'),
  }
}

export function runListItemFromApi(value: unknown): RunListItem | null {
  if (!isRecord(value) || typeof value.run_id !== 'string') return null
  const counts = asRecord(value.counts)
  return {
    runId: value.run_id,
    templateId: readString(value.template_id),
    templateName: readString(value.template_name) || readString(value.template_id) || 'Review',
    target: readString(value.target),
    createdAt: readString(value.created_at),
    tier: tierFrom(value.tier),
    counts: {
      presented: readNumber(counts.presented),
      held: readNumber(counts.held),
      open: readNumber(counts.open),
    },
  }
}

export function runMetaFromApi(value: unknown, fallbackRunId = ''): RunMeta {
  const record = asRecord(value)
  return {
    runId: readString(record.run_id) || fallbackRunId,
    templateId: readString(record.template_id),
    templateSource: readString(record.template_source),
    templateHash: readString(record.template_hash),
    target: readString(record.target),
    scope: scopeFromApi(record.scope),
    authorFocus: readString(record.author_focus),
    focusSections: readStringArray(record.focus_sections),
    promptOverridden: Boolean(readString(record.prompt_override).trim()),
    show: nullableNumber(record.show),
    minSeverity: readString(record.min_severity),
    depth: readString(record.depth),
    tier: tierFrom(record.tier),
    notes: readStringArray(record.notes),
    harness: readString(record.harness),
    harnessSessionId: readString(record.harness_session_id),
    createdAt: readString(record.created_at),
    status: readOptionalEnum(record.status, RUN_STATUSES) ?? null,
  }
}

export function runDetailFromApi(value: unknown, runId: string): RunDetail {
  const record = asRecord(value)
  const run = runMetaFromApi(record.run, runId)
  const opts = { fallbackFile: run.target, fallbackRunId: run.runId || runId }
  const summary = record.summary_markdown
  return {
    run,
    summaryMarkdown: typeof summary === 'string' && summary.trim() ? summary : null,
    issues: issuesFromApi(record.issues, opts).map(i => ({ ...i, placement: 'queue' as const })),
    held: issuesFromApi(record.held, opts).map(i => ({ ...i, placement: 'held' as const })),
  }
}

export function funnelFromApi(value: unknown): ReviewFunnel | null {
  if (!isRecord(value)) return null
  return {
    found: readNumber(value.found),
    deduped: readNumber(value.deduped),
    presented: readNumber(value.presented),
    held: readNumber(value.held),
    belowSeverity: readNumber(pick(value, 'below_severity', 'belowSeverity')),
  }
}

export function templateRefFromApi(value: unknown): RunTemplateRef | null {
  if (!isRecord(value)) return null
  return { id: readString(value.id), source: readString(value.source), hash: readString(value.hash) }
}

function guardTripFromApi(value: unknown): GuardTrip | null {
  if (!isRecord(value)) return null
  return { reason: readString(value.reason), retried: readBoolean(value.retried), salvaged: readBoolean(value.salvaged) }
}

export function runTelemetryFromApi(value: unknown): RunTelemetry {
  const record = asRecord(value)
  return {
    tier: tierFrom(record.tier),
    template: templateRefFromApi(record.template),
    notes: readStringArray(record.notes),
    funnel: funnelFromApi(record.funnel),
    stages: readArray(record.stages).filter(isRecord).map(s => ({
      stage: readString(s.stage) || 'stage',
      calls: readNumber(s.calls),
      promptTokens: readNumber(s.prompt_tokens),
      completionTokens: readNumber(s.completion_tokens),
      durationS: readNumber(s.duration_s),
      guardTrips: readArray(s.guard_trips)
        .map(guardTripFromApi)
        .filter((g): g is GuardTrip => g !== null),
    })),
    logIds: readStringArray(record.log_ids),
  }
}

// ── Mapping: camelCase → API ─────────────────────────────────────

export function scopeToApi(scope: ReviewScope): JsonRecord {
  return {
    kind: scope.kind,
    selection_text: scope.selectionText,
    scene_indexes: scope.sceneIndexes,
  }
}

export function renderRequestToApi(req: RenderRequest): JsonRecord {
  return {
    template_id: req.templateId,
    target_file: req.targetFile,
    author_focus: req.authorFocus,
    scope: scopeToApi(req.scope),
    focus_sections: req.focusSections,
    ...(req.show !== undefined ? { show: req.show } : {}),
    ...(req.minSeverity !== undefined ? { min_severity: req.minSeverity } : {}),
    ...(req.harness ? { harness: req.harness } : {}),
  }
}

export function issuePatchToApi(patch: IssuePatch): JsonRecord {
  const out: JsonRecord = {}
  if (patch.status !== undefined) out.status = patch.status
  if (patch.placement !== undefined) out.placement = patch.placement
  if (patch.resolution !== undefined) {
    out.resolution = patch.resolution
      ? { note: patch.resolution.note, changeset_ids: patch.resolution.changesetIds, at: patch.resolution.at }
      : null
  }
  if (patch.suggestedReplacement !== undefined) out.suggested_replacement = patch.suggestedReplacement
  if (patch.anchors !== undefined) out.anchors = patch.anchors.map(anchorToApi)
  if (patch.history !== undefined) out.history = patch.history
  if (patch.historyIndex !== undefined) out.history_index = patch.historyIndex
  if (patch.suggestionAction !== undefined) out.suggestion_action = patch.suggestionAction
  if (patch.suggestionReason !== undefined) out.suggestion_reason = patch.suggestionReason
  if (patch.suggestionError !== undefined) out.suggestion_error = patch.suggestionError
  if (patch.cutContext !== undefined) out.cut_context = patch.cutContext
  if (patch.riskOverride !== undefined) out.risk_override = patch.riskOverride
  return out
}

// ── Endpoints ────────────────────────────────────────────────────

function harnessQuery(harness?: string): string {
  return harness ? `&harness=${enc(harness)}` : ''
}

/** `harness`: the selected harness id, or 'none' for an endpoint, so tiers and badges match the run. */
export async function listTemplates(file: string, signal?: AbortSignal, harness?: string): Promise<TemplateList> {
  return templateListFromApi(await getJson(`/templates?file=${enc(file)}${harnessQuery(harness)}`, { signal }))
}

export async function renderTemplate(req: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
  return renderResultFromApi(await sendJson('POST', '/templates/render', renderRequestToApi(req), { signal, timeoutMs: 30000 }))
}

export async function getCapabilities(file: string, signal?: AbortSignal, harness?: string): Promise<CapabilityProfile> {
  return capabilitiesFromApi(await getJson(`/capabilities?file=${enc(file)}${harnessQuery(harness)}`, { signal }))
}

export async function listRuns(signal?: AbortSignal): Promise<RunListItem[]> {
  return readArray(asRecord(await getJson('/runs', { signal })).runs)
    .map(runListItemFromApi)
    .filter((r): r is RunListItem => r !== null)
}

export async function getRun(runId: string, signal?: AbortSignal): Promise<RunDetail> {
  return runDetailFromApi(await getJson(`/runs/${enc(runId)}`, { signal }), runId)
}

export async function patchIssue(
  runId: string,
  issueId: string,
  patch: IssuePatch,
  opts: { keepalive?: boolean } = {}
): Promise<ReviewIssue | null> {
  const body = issuePatchToApi(patch)
  const raw = await sendJson('PATCH', `/runs/${enc(runId)}/issues/${enc(issueId)}`, body, { keepalive: opts.keepalive })
  return issueFromApi(unwrapIssueRecord(raw), { fallbackRunId: runId })
}

/** Has a waiting suggestion written next, because the author opened its issue. */
export async function prioritizeSuggestion(runId: string, issueId: string): Promise<boolean> {
  const raw = asRecord(await sendJson('POST', `/runs/${enc(runId)}/issues/${enc(issueId)}/prioritize`, {}))
  return readBoolean(raw.moved)
}

export interface RecountResult {
  /** The issue as stored after the recount (fresh occurrences and count), when it changed */
  issue: ReviewIssue | null
  /** Still at or above the level it was flagged at */
  flagged: boolean
  count: number | null
  previousCount: number | null
  threshold: number | null
  note: string
}

/** Recounts one finding Margin counted, in its chapter's saved text (no model call). */
export async function recountIssue(runId: string, issueId: string, signal?: AbortSignal): Promise<RecountResult> {
  const raw = asRecord(await sendJson('POST', `/runs/${enc(runId)}/issues/${enc(issueId)}/recount`, {}, { signal }))
  return {
    issue: isRecord(raw.issue) ? issueFromApi(raw.issue, { fallbackRunId: runId }) : null,
    flagged: readBoolean(raw.flagged, true),
    count: readOptionalNumber(raw.count) ?? null,
    previousCount: readOptionalNumber(pick(raw, 'previousCount', 'previous_count')) ?? null,
    threshold: readOptionalNumber(raw.threshold) ?? null,
    note: readString(raw.note),
  }
}

export async function deleteRun(runId: string): Promise<boolean> {
  return readBoolean(asRecord(await sendJson('DELETE', `/runs/${enc(runId)}`, undefined)).deleted)
}

export async function getRunTelemetry(runId: string, signal?: AbortSignal): Promise<RunTelemetry> {
  return runTelemetryFromApi(await getJson(`/runs/${enc(runId)}/telemetry`, { signal }))
}

/** One scene of a chapter, as the backend splits it (headings and scene breaks; long scenes stay whole). */
export interface ReviewSceneInfo {
  /** 0-based; this is what `scope.scene_indexes` refers to. */
  index: number
  heading: string
  startLine: number
  endLine: number
}

/** The backend's scene list for a file, so scene scope matches the pipeline's split exactly. */
export async function listScenes(file: string, signal?: AbortSignal): Promise<ReviewSceneInfo[]> {
  const body = asRecord(await getJson(`/scenes?file=${enc(file)}`, { signal }))
  return readArray(body.scenes).map(raw => {
    const s = asRecord(raw)
    return {
      index: readNumber(s.index),
      heading: readString(s.heading),
      startLine: readNumber(s.start_line),
      endLine: readNumber(s.end_line),
    }
  })
}

/** Parses a complete SSE body into its `data:` events. */
export function parseSSEBody(text: string): JsonRecord[] {
  const events: JsonRecord[] = []
  for (const line of text.split('\n')) {
    const clean = line.trim()
    if (!clean.startsWith('data: ')) continue
    try {
      const data: unknown = JSON.parse(clean.slice(6))
      if (isRecord(data)) events.push(data)
    } catch (err) {
      console.warn('Skipping malformed review stream line:', err)
    }
  }
  return events
}

/** What a Promote request produced: the issues, and whether the suggestion text was written. */
export interface PromoteResult {
  issues: ReviewIssue[]
  /** False when it moved into the queue without a replacement; `note` says why if one was tried. */
  written: boolean
  note: string
}

/**
 * Promotes a held finding into the queue (design 9.3). The endpoint streams
 * `{"status":"issues","issues":[Issue]}` and then a `complete` event with `written` and `note`;
 * the response is short, so it is read whole.
 * Throws `ReviewNotImplementedError` while the backend still returns 501, and a `ReviewApiError`
 * carrying the backend's message for an HTTP error or an `error` event.
 */
export async function promoteHeld(runId: string, issueId: string, signal?: AbortSignal): Promise<PromoteResult> {
  const res = await send(
    `/runs/${enc(runId)}/held/${enc(issueId)}/promote`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    { signal, timeoutMs: REVIEW_PROMOTE_TIMEOUT_MS }
  )
  return promoteResultFromEvents(parseSSEBody(await res.text()), runId)
}

/** Reads a promote stream; a missing `written` flag counts as written (older backends). */
export function promoteResultFromEvents(events: JsonRecord[], runId: string): PromoteResult {
  const issues: ReviewIssue[] = []
  let written = true
  let note = ''
  for (const event of events) {
    if (event.status === 'error') {
      throw new ReviewApiError(readString(pick(event, 'detail', 'message')) || 'Promote failed', 500)
    }
    if (event.status === 'issues') {
      issues.push(...issuesFromApi(event.issues, { fallbackRunId: runId }))
    }
    if (event.status === 'complete') {
      if (event.written === false) written = false
      note = readString(event.note)
    }
  }
  return { issues: issues.map(i => ({ ...i, placement: 'queue' as const })), written, note }
}

/** How long a continuation may stream before the client gives up (it re-runs the review agent). */
export const REVIEW_CONTINUE_TIMEOUT_MS = 30 * 60 * 1000

/**
 * Resumes a stopped harness run (`POST /runs/{id}/continue`, SSE). The stream opens with its own
 * `run` event, then sends `issues` / `held` / `funnel` / `complete` as the run does. An HTTP error
 * rejects with the backend's message.
 */
export async function continueRun(
  runId: string,
  onEvent: (status: string, data: Record<string, unknown>) => void,
  signal?: AbortSignal
): Promise<void> {
  const timeout = AbortSignal.timeout(REVIEW_CONTINUE_TIMEOUT_MS)
  const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : (signal ?? timeout)
  await streamSSE(`${API_BASE}${REVIEW_BASE}/runs/${enc(runId)}/continue`, {}, onEvent, combined)
}
