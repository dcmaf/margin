import type {
  AnchorRole,
  IssueAnchor,
  IssueAnchorScene,
  IssueKind,
  IssueMetric,
  IssueOrigin,
  IssuePlacement,
  IssueResolution,
  IssueSeverity,
  IssueSpan,
  IssueStatus,
  ReviewIssue,
  Restated,
  ReviewSourceRef,
  RiskLevel,
  SuggestionAction,
  SuggestionVersion,
} from '../stores/reviewIssueStore'
import type { CutContext } from './reviewCut'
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

export const ISSUE_KINDS: readonly IssueKind[] = ['span', 'passage', 'chapter', 'cross_file']
export const ISSUE_STATUSES: readonly IssueStatus[] = [
  'pending',
  'in_discussion',
  'applied',
  'resolved',
  'dismissed',
  'stale',
  'affected',
]
export const ISSUE_SEVERITIES: readonly IssueSeverity[] = ['minor', 'major', 'critical']
export const ISSUE_PLACEMENTS: readonly IssuePlacement[] = ['queue', 'held']
export const ISSUE_ORIGINS: readonly IssueOrigin[] = ['review', 'mechanical', 'thread', 'author']
export const ANCHOR_ROLES: readonly AnchorRole[] = ['primary', 'occurrence', 'evidence']
export const SUGGESTION_ACTIONS: readonly SuggestionAction[] = ['replace', 'cut', 'discuss']
export const RISK_LEVELS: readonly RiskLevel[] = ['low', 'medium', 'high']
const VERSION_SOURCES: readonly SuggestionVersion['source'][] = ['original', 'alternative', 'regenerate', 'refine']

/** Forward slashes only, so Windows-style paths compare equal to POSIX ones. */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/')
}

/**
 * Loose path match used by the review queue since Phase 1: exact, or one path is a suffix of the
 * other (the backend may send `chapters/x.md` while the editor holds a longer relative path).
 */
export function pathsMatch(a: string, b: string): boolean {
  if (!a || !b) return false
  const na = normalizePath(a)
  const nb = normalizePath(b)
  return na === nb || na.endsWith(nb) || nb.endsWith(na)
}

/** The issue's anchors, or a single primary anchor built from the legacy fields when it has none. */
export function issueAnchors(issue: ReviewIssue): IssueAnchor[] {
  if (issue.anchors && issue.anchors.length > 0) return issue.anchors
  return [legacyAnchor(issue)]
}

function legacyAnchor(issue: Pick<ReviewIssue, 'chapter' | 'prefix' | 'exact_quote' | 'suffix'>): IssueAnchor {
  return {
    file: issue.chapter,
    prefix: issue.prefix,
    exactQuote: issue.exact_quote,
    suffix: issue.suffix,
    role: 'primary',
  }
}

/** Span issues keep Accept / Regenerate / Refine; legacy issues without a kind are spans. */
export function isSpanIssue(issue: Pick<ReviewIssue, 'kind'>): boolean {
  return !issue.kind || issue.kind === 'span'
}

/** Whether the issue has a replacement written for it. */
export function hasSuggestedReplacement(issue: Pick<ReviewIssue, 'suggested_replacement'>): boolean {
  return typeof issue.suggested_replacement === 'string' && issue.suggested_replacement.trim() !== ''
}

/** Whether the suggestion is to cut the quoted words. A cut has no replacement text by design. */
export function isCut(issue: Pick<ReviewIssue, 'suggestionAction'>): boolean {
  return issue.suggestionAction === 'cut'
}

/**
 * Whether the issue has a suggestion: a replacement or a cut. Without one, its quote is shown
 * plainly: striking it through would read as "delete this", which is not what the finding says.
 */
export function hasSuggestion(issue: Pick<ReviewIssue, 'suggested_replacement' | 'suggestionAction'>): boolean {
  return isCut(issue) || hasSuggestedReplacement(issue)
}

/**
 * The one rule for Accept: an issue can be accepted only when it carries a non-blank suggested
 * replacement or its suggestion is a cut. An issue with neither (Quick depth, unsent findings, held
 * items that were never written) would otherwise be "replaced" with nothing and the quoted text
 * deleted. Such issues offer "Write suggestion" instead.
 */
export function canAcceptIssue(
  issue: Pick<ReviewIssue, 'suggested_replacement' | 'suggestionAction'> & { anchors?: ReviewIssue['anchors'] }
): boolean {
  // The suggestion rewrites the first passage: not once the author said that passage is right
  if (issue.anchors?.[0]?.right) return false
  return hasSuggestion(issue)
}

/**
 * The resolved range of an anchor in the open file. The primary anchor's range lives in the
 * legacy `issue.range` field, which the existing accept/revert paths read and write.
 */
export function anchorRange(issue: ReviewIssue, index: number): { from: number; to: number } | null {
  if (index === 0) return issue.range ?? null
  return issue.anchors?.[index]?.range ?? null
}

/** Moves the primary span (legacy mirror fields and anchors[0]) to a new location or quote. */
export function withPrimarySpan(issue: ReviewIssue, span: IssueSpan): ReviewIssue {
  const anchors = issue.anchors && issue.anchors.length > 0
    ? issue.anchors.map((a, i) =>
        i === 0 ? { ...a, prefix: span.prefix, exactQuote: span.exact_quote, suffix: span.suffix } : a
      )
    : issue.anchors
  return {
    ...issue,
    prefix: span.prefix,
    exact_quote: span.exact_quote,
    suffix: span.suffix,
    ...(anchors ? { anchors } : {}),
  }
}

/** Points every anchor (and the legacy chapter) at a renamed file. */
export function withRenamedFile(issue: ReviewIssue, oldPath: string, newPath: string): ReviewIssue | null {
  let changed = false
  const anchors = issue.anchors?.map(a => {
    if (!pathsMatch(a.file, oldPath)) return a
    changed = true
    return { ...a, file: newPath }
  })
  const chapterMatches = pathsMatch(issue.chapter, oldPath)
  if (!changed && !chapterMatches) return null
  return {
    ...issue,
    ...(chapterMatches ? { chapter: newPath } : {}),
    ...(anchors ? { anchors } : {}),
  }
}

// ── Reading anchors ──────────────────────────────────────────────

function sceneFromUnknown(value: unknown): IssueAnchorScene | undefined {
  if (!isRecord(value)) return undefined
  const heading = readString(value.heading)
  const startLine = readNumber(pick(value, 'startLine', 'start_line'), -1)
  const endLine = readNumber(pick(value, 'endLine', 'end_line'), -1)
  if (startLine < 0 || endLine < 0) return undefined
  return { heading, startLine, endLine }
}

function rangeFromUnknown(value: unknown): { from: number; to: number } | null {
  if (!isRecord(value)) return null
  const from = readOptionalNumber(value.from)
  const to = readOptionalNumber(value.to)
  return from !== undefined && to !== undefined ? { from, to } : null
}

/** Accepts both the stored (camelCase) and API (snake_case) anchor shapes. */
export function anchorFromUnknown(value: unknown, fallbackFile: string): IssueAnchor | null {
  if (!isRecord(value)) return null
  const exactQuote = readString(pick(value, 'exactQuote', 'exact_quote'))
  const anchor: IssueAnchor = {
    file: readString(value.file) || fallbackFile,
    prefix: readString(value.prefix),
    exactQuote,
    suffix: readString(value.suffix),
  }
  const scene = sceneFromUnknown(value.scene)
  if (scene) anchor.scene = scene
  const role = readOptionalEnum(value.role, ANCHOR_ROLES)
  if (role) anchor.role = role
  const range = rangeFromUnknown(value.range)
  if (range) anchor.range = range
  const offset = readOptionalNumber(value.offset)
  if (offset !== undefined) anchor.offset = offset
  if (value.kept === true) anchor.kept = true
  if (value.right === true) anchor.right = true
  const suggestion = isRecord(value.suggestion) ? value.suggestion : null
  const replacement = suggestion ? readString(pick(suggestion, 'replacement', 'suggested_replacement')) : ''
  if (suggestion && replacement.trim()) {
    anchor.suggestion = {
      replacement,
      prefix: readString(suggestion.prefix),
      exactQuote: readString(pick(suggestion, 'exactQuote', 'exact_quote')) || exactQuote,
      suffix: readString(suggestion.suffix),
    }
  }
  return anchor
}

/** The backend's `metric` object of a mechanical finding: `{kind, count, threshold, ...}`. */
function metricFromUnknown(value: unknown): IssueMetric | null {
  if (!isRecord(value)) return null
  const out: IssueMetric = {}
  const kind = readOptionalString(value.kind)
  if (kind) out.kind = kind
  const count = readOptionalNumber(value.count)
  if (count !== undefined) out.count = count
  const threshold = readOptionalNumber(value.threshold)
  if (threshold !== undefined) out.threshold = threshold
  return Object.keys(out).length ? out : null
}

export function anchorToApi(anchor: IssueAnchor): JsonRecord {
  const out: JsonRecord = {
    file: anchor.file,
    prefix: anchor.prefix,
    exact_quote: anchor.exactQuote,
    suffix: anchor.suffix,
  }
  if (anchor.scene) {
    out.scene = { heading: anchor.scene.heading, start_line: anchor.scene.startLine, end_line: anchor.scene.endLine }
  }
  if (anchor.role) out.role = anchor.role
  if (anchor.offset !== undefined) out.offset = anchor.offset
  if (anchor.kept) out.kept = true
  if (anchor.right) out.right = true
  if (anchor.suggestion) {
    out.suggestion = {
      suggested_replacement: anchor.suggestion.replacement,
      prefix: anchor.suggestion.prefix,
      exact_quote: anchor.suggestion.exactQuote,
      suffix: anchor.suggestion.suffix,
    }
  }
  return out
}

// ── Suggestion history ───────────────────────────────────────────

export function currentVersion(issue: ReviewIssue): SuggestionVersion {
  return {
    suggested_replacement: issue.suggested_replacement,
    prefix: issue.prefix,
    exact_quote: issue.exact_quote,
    suffix: issue.suffix,
    source: 'original',
    ...(isCut(issue) ? { action: 'cut' as const } : {}),
    ...(issue.suggestionReason ? { reason: issue.suggestionReason } : {}),
  }
}

/** The issue showing one of its suggestions: its span, wording, action and reason. */
export function withVersion(issue: ReviewIssue, version: SuggestionVersion): ReviewIssue {
  return {
    ...withPrimarySpan(issue, version),
    suggested_replacement: version.suggested_replacement,
    // Issues from before cuts existed have no action, and need none
    suggestionAction: version.action ?? (issue.suggestionAction ? 'replace' : undefined),
    suggestionReason: version.reason,
    suggestionError: undefined,
    riskOverride: undefined, // was for the wording shown before
  }
}

/** The versions a new suggestion is added to: none yet when the issue had no suggestion. */
export function priorVersions(issue: ReviewIssue): SuggestionVersion[] {
  return issue.history ?? (hasSuggestion(issue) ? [currentVersion(issue)] : [])
}

function isVersionWritten(version: SuggestionVersion): boolean {
  return version.action === 'cut' || hasSuggestedReplacement(version)
}

/**
 * Earlier builds saved an empty "original" version when the first suggestion was written. It was
 * never a suggestion, so it is dropped; if it was the one showing, the first written one shows.
 */
function withoutEmptyOriginal(issue: ReviewIssue): ReviewIssue {
  const [first, ...rest] = issue.history ?? []
  if (!first || rest.length === 0 || first.source !== 'original' || isVersionWritten(first)) return issue
  const index = issue.historyIndex ?? rest.length
  if (index > 0) return { ...issue, history: rest, historyIndex: index - 1 }
  return {
    ...withVersion(issue, rest[0]),
    range: null,
    history: rest,
    historyIndex: 0,
  }
}

function versionFromUnknown(value: unknown, defaultSource: SuggestionVersion['source']): SuggestionVersion | null {
  if (!isRecord(value)) return null
  const replacement = value.suggested_replacement
  if (typeof replacement !== 'string' || typeof value.exact_quote !== 'string') return null
  const version: SuggestionVersion = {
    suggested_replacement: replacement,
    prefix: readString(value.prefix),
    exact_quote: value.exact_quote,
    suffix: readString(value.suffix),
    source: readEnum(value.source, VERSION_SOURCES, defaultSource),
  }
  const guidance = readOptionalString(value.guidance)
  if (guidance) version.guidance = guidance
  if (value.action === 'cut') version.action = 'cut'
  const reason = readOptionalString(value.reason)
  if (reason) version.reason = reason
  return version
}

/** Seeds an issue's history with the alternatives the review kept, so the author can switch without regenerating. */
export function withReviewAlternatives(issue: ReviewIssue, alternatives: unknown): ReviewIssue {
  if (!Array.isArray(alternatives)) return issue
  const versions = alternatives
    .map(a => versionFromUnknown(a, 'alternative'))
    .filter((v): v is SuggestionVersion => v !== null && Boolean(v.suggested_replacement))
    .map(v => ({ ...v, source: 'alternative' as const }))
  if (versions.length === 0) return issue
  return { ...issue, history: [currentVersion(issue), ...versions], historyIndex: 0 }
}

// ── Whole issues ─────────────────────────────────────────────────

export interface NormalizeIssueOptions {
  /** Used when the payload names no file (old SSE payloads omitted it for the open chapter). */
  fallbackFile?: string
  /** Used when the payload has no id. */
  fallbackId?: string
  /** Used when the payload has no run id. */
  fallbackRunId?: string | null
}

function sourceRefFromUnknown(value: unknown): ReviewSourceRef | string | null {
  if (typeof value === 'string') return value || null
  if (!isRecord(value) || typeof value.file !== 'string') return null
  const ref: ReviewSourceRef = { file: value.file }
  const excerpt = readOptionalString(value.excerpt)
  if (excerpt) ref.excerpt = excerpt
  const lineHint = readOptionalNumber(value.line_hint)
  if (lineHint !== undefined) ref.line_hint = lineHint
  return ref
}

function resolutionFromUnknown(value: unknown): IssueResolution | null {
  if (!isRecord(value)) return null
  return {
    note: readString(value.note),
    changesetIds: readStringArray(pick(value, 'changesetIds', 'changeset_ids')),
    at: readString(value.at),
  }
}

function historyFromUnknown(value: unknown): SuggestionVersion[] | undefined {
  if (!Array.isArray(value)) return undefined
  const versions = value
    .map(v => versionFromUnknown(v, 'original'))
    .filter((v): v is SuggestionVersion => v !== null)
  return versions.length > 0 ? versions : undefined
}

function readAnchors(raw: JsonRecord, fallbackFile: string): IssueAnchor[] {
  return readArray(raw.anchors)
    .map(a => anchorFromUnknown(a, fallbackFile))
    .filter((a): a is IssueAnchor => a !== null)
}

/** The legacy mirror fields, read from the payload or, when absent, from the primary anchor. */
function readLegacySpan(raw: JsonRecord, primary: IssueAnchor | undefined, fallbackFile: string) {
  return {
    chapter: readString(raw.chapter) || primary?.file || fallbackFile,
    prefix: typeof raw.prefix === 'string' ? raw.prefix : primary?.prefix ?? '',
    exact_quote: typeof raw.exact_quote === 'string' ? raw.exact_quote : primary?.exactQuote ?? '',
    suffix: typeof raw.suffix === 'string' ? raw.suffix : primary?.suffix ?? '',
  }
}

function restatesFromUnknown(value: unknown): Restated | null {
  if (!isRecord(value)) return null
  const exactQuote = readString(pick(value, 'exactQuote', 'exact_quote'))
  if (!exactQuote) return null
  return { file: readString(value.file), exactQuote, found: readBoolean(value.found, false) }
}

function cutContextFromUnknown(value: unknown): CutContext | null {
  if (!isRecord(value)) return null
  return { before: readString(value.before), after: readString(value.after), block: readBoolean(value.block, false) }
}

/** What was decided about the fix (step 1a); absent on older runs, which only ever had replacements. */
function readDecisionFields(raw: JsonRecord): Partial<ReviewIssue> {
  const out: Partial<ReviewIssue> = {}
  const action = readOptionalEnum(pick(raw, 'suggestionAction', 'suggestion_action'), SUGGESTION_ACTIONS)
  if (action) out.suggestionAction = action
  const reason = readOptionalString(pick(raw, 'suggestionReason', 'suggestion_reason'))
  if (reason) out.suggestionReason = reason
  const error = readOptionalString(pick(raw, 'suggestionError', 'suggestion_error'))
  if (error) out.suggestionError = error
  const change = readOptionalString(raw.change)
  if (change) out.change = change
  const restates = restatesFromUnknown(raw.restates)
  if (restates) out.restates = restates
  const risk = readOptionalEnum(raw.risk, RISK_LEVELS)
  if (risk) {
    out.risk = risk
    out.riskReasons = readStringArray(pick(raw, 'riskReasons', 'risk_reasons'))
    const own = readOptionalEnum(pick(raw, 'riskOverride', 'risk_override'), RISK_LEVELS)
    if (own) out.riskOverride = own
  }
  const cutContext = cutContextFromUnknown(pick(raw, 'cutContext', 'cut_context'))
  if (cutContext) out.cutContext = cutContext
  return out
}

function readPhase3Fields(raw: JsonRecord): Partial<ReviewIssue> {
  const out: Partial<ReviewIssue> = {}
  const group = readOptionalString(raw.group)
  if (group) out.group = group
  const severity = readOptionalEnum(raw.severity, ISSUE_SEVERITIES)
  if (severity) out.severity = severity
  const priority = readOptionalNumber(raw.priority)
  if (priority !== undefined) out.priority = priority
  const note = readOptionalString(pick(raw, 'suggestionNote', 'suggestion_note'))
  if (note) out.suggestionNote = note
  const fromThread = readOptionalString(pick(raw, 'newFromThread', 'new_from_thread'))
  if (fromThread) out.newFromThread = fromThread
  const threadId = readOptionalString(pick(raw, 'threadId', 'thread_id'))
  if (threadId) out.threadId = threadId
  const resolution = resolutionFromUnknown(raw.resolution)
  if (resolution) out.resolution = resolution
  const mergedIds = readStringArray(pick(raw, 'mergedIds', 'merged_ids'))
  if (mergedIds.length > 0) out.mergedIds = mergedIds
  const heldReason = readOptionalString(pick(raw, 'heldReason', 'held_reason'))
  if (heldReason) out.heldReason = heldReason
  const section = readOptionalString(raw.section)
  if (section) out.section = section
  const metric = readOptionalString(raw.metric)
  if (metric) out.metric = metric
  const metricInfo = metricFromUnknown(raw.metric)
  if (metricInfo) out.metricInfo = metricInfo
  const parentIssueId = readOptionalString(pick(raw, 'parentIssueId', 'parent_issue_id'))
  if (parentIssueId) out.parentIssueId = parentIssueId
  const affectedByIssueId = readOptionalString(pick(raw, 'affectedByIssueId', 'affected_by_issue_id'))
  if (affectedByIssueId) out.affectedByIssueId = affectedByIssueId
  return out
}

function readLocalFields(raw: JsonRecord): Partial<ReviewIssue> {
  const out: Partial<ReviewIssue> = {}
  const history = historyFromUnknown(raw.history)
  if (history) out.history = history
  const historyIndex = readOptionalNumber(pick(raw, 'historyIndex', 'history_index'))
  if (historyIndex !== undefined && history) {
    out.historyIndex = Math.max(0, Math.min(history.length - 1, historyIndex))
  }
  const range = rangeFromUnknown(raw.range)
  if (range) out.range = range
  if (raw.lastTelemetryLog && typeof raw.lastTelemetryLog === 'object') out.lastTelemetryLog = raw.lastTelemetryLog
  return out
}

/**
 * Turns any issue payload into a `ReviewIssue`: the API's snake_case JSON, a Phase 3 issue stored
 * by this app, or a legacy (Phase 1/2) issue from localStorage. Legacy issues become `kind: 'span'`
 * with a single primary anchor built from chapter / prefix / exact_quote / suffix. The legacy mirror
 * fields are always filled, so the popover's Accept / Regenerate / Refine paths keep working.
 */
export function normalizeIssue(value: unknown, options: NormalizeIssueOptions = {}): ReviewIssue | null {
  if (!isRecord(value)) return null
  const raw = value
  const fallbackFile = options.fallbackFile ?? ''
  let anchors = readAnchors(raw, readString(raw.chapter) || fallbackFile)
  const legacy = readLegacySpan(raw, anchors[0], fallbackFile)
  if (anchors.length === 0) anchors = [legacyAnchor(legacy)]
  const id = readString(raw.id) || options.fallbackId
  if (!id) return null

  const issue: ReviewIssue = {
    id,
    ...legacy,
    category: readString(raw.category) || 'general',
    diagnosis: readString(raw.diagnosis),
    suggested_replacement: readString(raw.suggested_replacement),
    status: readEnum(raw.status, ISSUE_STATUSES, 'pending'),
    source_ref: sourceRefFromUnknown(raw.source_ref),
    runId: readOptionalString(pick(raw, 'runId', 'run_id')) ?? options.fallbackRunId ?? null,
    kind: readEnum(raw.kind, ISSUE_KINDS, 'span'),
    title: readString(raw.title),
    anchors,
    placement: readEnum(raw.placement, ISSUE_PLACEMENTS, 'queue'),
    origin: readEnum(raw.origin, ISSUE_ORIGINS, 'review'),
    ...readPhase3Fields(raw),
    ...readDecisionFields(raw),
    ...readLocalFields(raw),
  }
  return issue.history ? withoutEmptyOriginal(issue) : withReviewAlternatives(issue, raw.alternatives)
}

/** API issue JSON → `ReviewIssue`. */
export function issueFromApi(value: unknown, options: NormalizeIssueOptions = {}): ReviewIssue | null {
  return normalizeIssue(value, options)
}

/** Restores a persisted issue list; malformed entries are dropped, the rest are migrated. */
export function migrateStoredIssues(value: unknown): ReviewIssue[] {
  return readArray(value)
    .map((raw, i) => normalizeIssue(raw, { fallbackId: `issue-restored-${i}` }))
    .filter((iss): iss is ReviewIssue => iss !== null)
}

export function issuesFromApi(value: unknown, options: NormalizeIssueOptions = {}): ReviewIssue[] {
  return readArray(value)
    .map(raw => issueFromApi(raw, options))
    .filter((iss): iss is ReviewIssue => iss !== null)
}

/** Reads a record that may be wrapped as `{ issue: {...} }` (PATCH responses). */
export function unwrapIssueRecord(value: unknown): unknown {
  const record = asRecord(value)
  return isRecord(record.issue) ? record.issue : value
}
