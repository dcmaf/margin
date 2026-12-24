import { API_BASE } from './api'
import { changesetManifestFromApi, type ChangesetManifest } from './reviewChangesetApi'
import { streamSSE } from './stream-sse'
import type { ReviewIssue } from '../stores/reviewIssueStore'
import { issueFromApi, unwrapIssueRecord } from './reviewIssueMigration'
import { ReviewApiError, isAbortError, REVIEW_API_TIMEOUT_MS } from './reviewApi'
import { asRecord, isRecord, readArray, readBoolean, readNumber, readOptionalString, readString, readStringArray } from './reviewJson'

/**
 * Typed client for the Phase 3b issue-thread endpoints (design 6.2):
 * `POST /thread` (SSE), stop, list / read threads, and "New issue from selection".
 * Wire JSON is snake_case; everything returned here is camelCase. Every request has a timeout.
 */

const REVIEW_BASE = '/api/assist/review'
/** The thread the author talks to about the whole run rather than one issue. */
export const GENERAL_THREAD = 'general'
/** A Discuss turn may queue behind other calls and think for a while; the backend watchdog is 5 min. */
export const THREAD_TURN_TIMEOUT_MS = 8 * 60 * 1000

/** `update` is a planning thread's writing turn; the others belong to review threads. */
export type ThreadMode = 'discuss' | 'propose' | 'apply' | 'update' | 'draft' | 'interview' | 'answers'
export type ThreadTurnStatus = 'ok' | 'stopped' | 'cut_short' | 'watchdog' | 'failed'
const TURN_STATUSES: readonly ThreadTurnStatus[] = ['ok', 'stopped', 'cut_short', 'watchdog', 'failed']
export const MODES: readonly ThreadMode[] = ['discuss', 'propose', 'apply', 'update', 'draft', 'interview', 'answers']

export interface ThreadTurn {
  turn: number
  id: string
  issueId: string
  at: string
  mode: ThreadMode
  message: string
  selectedText: string | null
  reply: string
  status: ThreadTurnStatus
  note: string | null
  /** Something about the turn's changes the author should check (planning threads) */
  warning?: string
  tier: string | null
  logId: string | null
  writtenPaths: string[]
  changesetIds?: string[]
  splitSteps?: string[]
}

export interface ThreadInfo {
  issueId: string
  sessionId: string
  turns: number
  lastAt: string | null
  lastStatus: ThreadTurnStatus | null
  running: boolean
}

export interface ThreadDetail {
  runId: string
  issueId: string
  sessionId: string
  turns: ThreadTurn[]
  running: boolean
}

export interface ThreadTurnRequest {
  runId: string
  issueId: string
  message: string
  mode: ThreadMode
  selectedText?: string | null
  /** Selected harness id, or 'none' for an endpoint. */
  harness?: string
  /** Unsaved editor text for the active file, flushed before a harness reads it. */
  content?: string
  activeFile?: string | null
}

/** One SSE event from a thread turn, already parsed. */
export type ThreadEvent =
  | { kind: 'start'; issueId: string; threadId: string; turn: number }
  | { kind: 'chunk'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; name: string; detail: string; state: string }
  | { kind: 'progress'; message: string }
  | { kind: 'queued'; position: number; message: string }
  | { kind: 'waiting_lease'; holder: string; position: number; message: string }
  | { kind: 'changeset'; changeset: ChangesetManifest }
  | { kind: 'issues_added'; count: number }
  | { kind: 'issues_resolved'; count: number }
  | { kind: 'watchdog'; reason: string }
  | { kind: 'write_warning'; paths: string[]; message: string }
  | { kind: 'done'; issueId: string; turn: ThreadTurn | null; issue: ReviewIssue | null }
  | { kind: 'error'; detail: string }

export interface AdhocIssueRequest {
  file: string
  prefix: string
  exactQuote: string
  suffix: string
  note?: string
  title?: string
}

const enc = encodeURIComponent

function readTurnStatus(value: unknown): ThreadTurnStatus {
  return TURN_STATUSES.find(s => s === value) ?? 'ok'
}

export function turnFromApi(value: unknown): ThreadTurn | null {
  if (!isRecord(value)) return null
  const turn = readNumber(value.turn, 0)
  if (turn <= 0) return null
  return {
    turn,
    id: readString(value.id) || `turn-${turn}`,
    issueId: readString(value.issue_id),
    at: readString(value.at),
    mode: MODES.find(m => m === value.mode) ?? 'discuss',
    message: readString(value.message),
    selectedText: readOptionalString(value.selected_text) ?? null,
    reply: readString(value.reply),
    status: readTurnStatus(value.status),
    note: readOptionalString(value.note) ?? null,
    tier: readOptionalString(value.tier) ?? null,
    logId: readOptionalString(value.log_id) ?? null,
    writtenPaths: readStringArray(value.written_paths),
    ...(readString(value.warning) ? { warning: readString(value.warning) } : {}),
    ...(readStringArray(value.changeset_ids).length > 0 ? { changesetIds: readStringArray(value.changeset_ids) } : {}),
    ...(readStringArray(value.split_steps).length > 0 ? { splitSteps: readStringArray(value.split_steps) } : {}),
  }
}

function threadInfoFromApi(value: unknown): ThreadInfo | null {
  if (!isRecord(value)) return null
  const issueId = readString(value.issue_id)
  if (!issueId) return null
  return {
    issueId,
    sessionId: readString(value.session_id),
    turns: readNumber(value.turns, 0),
    lastAt: readOptionalString(value.last_at) ?? null,
    lastStatus: value.last_status ? readTurnStatus(value.last_status) : null,
    running: readBoolean(value.running, false),
  }
}

function turnsFrom(value: unknown): ThreadTurn[] {
  return readArray(value).map(turnFromApi).filter((t): t is ThreadTurn => t !== null)
}

/** Parses one SSE payload into a `ThreadEvent`; unknown events return null. */
export function threadEventFromSSE(status: string, data: Record<string, unknown>): ThreadEvent | null {
  switch (status) {
    case 'thread_start':
      return { kind: 'start', issueId: readString(data.issue_id), threadId: readString(data.thread_id), turn: readNumber(data.turn, 0) }
    case 'chunk':
      return { kind: 'chunk', text: readString(data.chunk) }
    case 'thinking_chunk':
      return { kind: 'thinking', text: readString(data.chunk) }
    case 'tool':
      return { kind: 'tool', name: readString(data.tool), detail: readString(data.detail), state: readString(data.state, 'done') }
    case 'progress':
      return { kind: 'progress', message: readString(data.message) }
    case 'queued':
      return { kind: 'queued', position: readNumber(data.position, 0), message: readString(data.message) }
    case 'waiting_lease':
      return {
        kind: 'waiting_lease',
        holder: readString(data.holder) || 'another thread',
        position: readNumber(data.position, 0),
        message: readString(data.message),
      }
    case 'changeset':
      return isRecord(data.changeset) ? { kind: 'changeset', changeset: changesetManifestFromApi(data.changeset) } : null
    case 'issues_added':
      return { kind: 'issues_added', count: readArray(data.results).length }
    case 'issues_resolved':
      return { kind: 'issues_resolved', count: readArray(data.results).length }
    case 'watchdog':
      return { kind: 'watchdog', reason: readString(data.reason) || readString(data.message) }
    case 'write_warning':
      return { kind: 'write_warning', paths: readStringArray(data.paths), message: readString(data.message) }
    case 'thread_done': {
      const issue = isRecord(data.issue) ? issueFromApi(unwrapIssueRecord(data.issue)) : null
      return { kind: 'done', issueId: readString(data.issue_id), turn: turnFromApi(data.turn), issue }
    }
    case 'error':
      return { kind: 'error', detail: readString(data.detail) || 'The thread turn failed.' }
    default:
      return null
  }
}

// ── Transport ────────────────────────────────────────────────────

export function timeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
}

export async function request(path: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(`${API_BASE}${REVIEW_BASE}${path}`, { ...init, signal: timeoutSignal(signal, REVIEW_API_TIMEOUT_MS) })
  } catch (err) {
    if (isAbortError(err) && signal?.aborted) throw err
    throw new ReviewApiError('Could not reach the review server.', 0)
  }
  if (!res.ok) {
    let detail = ''
    try {
      detail = readString(asRecord(await res.json()).detail)
    } catch {
      // Non-JSON error body: use the status line
    }
    throw new ReviewApiError(detail || `Request failed: ${res.status}`, res.status)
  }
  return res.json()
}

export function postJson(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  return request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal)
}

// ── Endpoints ────────────────────────────────────────────────────

export async function listThreads(runId: string, signal?: AbortSignal): Promise<ThreadInfo[]> {
  const data = await request(`/runs/${enc(runId)}/threads`, { method: 'GET' }, signal)
  return readArray(data).map(threadInfoFromApi).filter((t): t is ThreadInfo => t !== null)
}

export async function getThread(runId: string, issueId: string, signal?: AbortSignal): Promise<ThreadDetail> {
  const data = asRecord(await request(`/runs/${enc(runId)}/threads/${enc(issueId)}`, { method: 'GET' }, signal))
  return {
    runId: readString(data.run_id) || runId,
    issueId: readString(data.issue_id) || issueId,
    sessionId: readString(data.session_id),
    turns: turnsFrom(data.turns),
    running: readBoolean(data.running, false),
  }
}

/** Asks the backend to stop the running turn of a thread; returns whether one was running. */
export async function stopThread(threadId: string, signal?: AbortSignal): Promise<boolean> {
  const data = asRecord(await postJson(`/thread/${enc(threadId)}/stop`, {}, signal))
  return readBoolean(data.running, false)
}

export async function createIssueFromSelection(runId: string, req: AdhocIssueRequest, signal?: AbortSignal): Promise<ReviewIssue> {
  const body = {
    file: req.file,
    prefix: req.prefix,
    exact_quote: req.exactQuote,
    suffix: req.suffix,
    note: req.note ?? '',
    title: req.title ?? '',
  }
  const data = asRecord(await postJson(`/runs/${enc(runId)}/issues`, body, signal))
  const issue = issueFromApi(unwrapIssueRecord(data.issue))
  if (!issue) throw new ReviewApiError('The server returned an unreadable issue.', 500)
  return issue
}

/** Streams one thread turn; each parsed event goes to `onEvent`. Resolves when the stream ends. */
export async function sendThreadTurn(req: ThreadTurnRequest, onEvent: (event: ThreadEvent) => void, signal?: AbortSignal): Promise<void> {
  const body: Record<string, unknown> = {
    run_id: req.runId,
    issue_id: req.issueId,
    message: req.message,
    mode: req.mode,
    selected_text: req.selectedText ?? null,
  }
  if (req.harness) body.harness = req.harness
  if (req.content !== undefined && req.activeFile) {
    body.content = req.content
    body.active_file = req.activeFile
  }
  await streamSSE(
    `${API_BASE}${REVIEW_BASE}/thread`,
    body,
    (status, data) => {
      const event = threadEventFromSSE(status, data)
      if (event) onEvent(event)
    },
    timeoutSignal(signal, THREAD_TURN_TIMEOUT_MS),
  )
}

// ── Telemetry: logged prompts store shared parts once (design 11.3) ──

const PART_MARKER = /\[\[margin-part:([a-z_]+):([0-9a-f]{16})\]\]/g

/** Hashes of the stored parts a logged prompt refers to, in order, without repeats. */
export function partHashes(text: string): string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(PART_MARKER)) seen.add(match[2])
  return [...seen]
}

/** Swaps each part marker for its text; a part that could not be read stays a visible note. */
export function reassemblePrompt(text: string, parts: Record<string, string>): string {
  return text.replace(PART_MARKER, (_m, role: string, hash: string) => parts[hash] ?? `[${role} part ${hash} is no longer stored]`)
}

export async function getPromptPart(runId: string, hash: string, signal?: AbortSignal): Promise<string> {
  const data = asRecord(await request(`/runs/${enc(runId)}/telemetry/parts/${enc(hash)}`, { method: 'GET' }, signal))
  return readString(data.text)
}

/** Fills in every stored part of `texts` (system and user prompt) for the inspector. */
export async function reassembleLoggedPrompts(runId: string, texts: string[], signal?: AbortSignal): Promise<string[]> {
  const hashes = [...new Set(texts.flatMap(partHashes))]
  const parts: Record<string, string> = {}
  await Promise.all(hashes.map(async hash => {
    try {
      parts[hash] = await getPromptPart(runId, hash, signal)
    } catch (err) {
      if (isAbortError(err)) throw err
      console.warn('[threads] prompt part unavailable', hash, err)
    }
  }))
  return texts.map(t => reassemblePrompt(t, parts))
}

export async function splitThread(
  runId: string,
  issueId: string,
  message: string,
  title?: string,
  signal?: AbortSignal
): Promise<{ issue: ReviewIssue; threadId: string }> {
  const data = asRecord(
    await request(
      `/runs/${enc(runId)}/threads/${enc(issueId)}/split`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, title: title ?? '' }),
      },
      signal
    )
  )
  const issue = issueFromApi(unwrapIssueRecord(data.issue), { fallbackRunId: runId })
  if (!issue) throw new ReviewApiError('Server returned an invalid split issue.', 500)
  return { issue, threadId: readString(data.thread_id) }
}

export async function promoteToKnownTic(
  runId: string,
  issueId: string,
  pattern?: string,
  signal?: AbortSignal
): Promise<{ status: string; pattern: string; file: string }> {
  const data = asRecord(
    await request(
      `/runs/${enc(runId)}/issues/${enc(issueId)}/promote-tic`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pattern ? { pattern } : {}),
      },
      signal
    )
  )
  return {
    status: readString(data.status),
    pattern: readString(data.pattern),
    file: readString(data.file),
  }
}

export interface RecheckEvent {
  status: string
  message?: string
  detail?: string
  resolved?: string[]
  needsRecheck?: string[]
  note?: string
}

export async function recheckRun(
  runId: string,
  onEvent: (ev: RecheckEvent) => void,
  opts?: { harness?: string; signal?: AbortSignal }
): Promise<void> {
  const body = opts?.harness ? { harness: opts.harness } : {}
  await streamSSE(
    `${API_BASE}${REVIEW_BASE}/runs/${enc(runId)}/recheck`,
    body,
    (status, data) => {
      onEvent({
        status,
        message: readOptionalString(data.message),
        detail: readOptionalString(data.detail),
        resolved: Array.isArray(data.resolved) ? readStringArray(data.resolved) : undefined,
        needsRecheck: Array.isArray(data.needs_recheck) ? readStringArray(data.needs_recheck) : undefined,
        note: readOptionalString(data.note),
      })
    },
    timeoutSignal(opts?.signal, THREAD_TURN_TIMEOUT_MS)
  )
}
