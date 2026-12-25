/**
 * API client and types for Phase 3c review thread changesets and cross-file follow-ups.
 */
import { API_BASE } from './api'
import { ReviewApiError } from './reviewApi'
import {
  asRecord,
  isRecord,
  readArray,
  readNumber,
  readOptionalString,
  readString,
  type JsonRecord,
} from './reviewJson'
import { MODES, type ThreadMode } from './reviewThreadApi'

/**
 * `superseded`: an undecided change whose text was rewritten after it was proposed, by a later
 * turn or by the author. Accepting or rejecting it would overwrite the newer text, so it has neither.
 */
export type ChangesetStatus = 'pending' | 'accepted' | 'rejected' | 'partial' | 'superseded'

/** Why a superseded change can't be accepted or rejected. */
export const SUPERSEDED_NOTE =
  'A later edit rewrote this passage, so this change can no longer be accepted or rejected. The newer text stays.'
export type ChangesetFileKind = 'modified' | 'created' | 'deleted' | 'renamed'

export interface ChangesetHunk {
  id: string
  op: 'replace' | 'insert' | 'delete'
  beforeStart: number
  beforeEnd: number
  afterStart: number
  afterEnd: number
  beforeText: string
  afterText: string
  status: ChangesetStatus
}

export interface ChangesetFile {
  path: string
  fromPath?: string | null
  kind: ChangesetFileKind
  status: ChangesetStatus
  summary: string
  hunks: ChangesetHunk[]
}

export interface ChangesetManifest {
  id: string
  runId: string
  issueId: string
  turn: number
  mode: ThreadMode
  createdAt: string
  status: ChangesetStatus
  files: ChangesetFile[]
  /** Set on a fix applied from the Review fixes window, with the others of its batch. */
  batchId?: string
  /** What that fix put in the text; '' for a cut */
  replacement?: string
}

export interface ChangesetFileDetail extends ChangesetFile {
  before: string
  after: string
  current: string
}

export interface ChangesetDetail {
  runId: string
  manifest: ChangesetManifest
  files: ChangesetFileDetail[]
}

export interface UpdatedDiskFile {
  path: string
  before: string
  after: string
}

export interface ResolveChangesetRequest {
  accept: boolean
  files?: string[]
  hunks?: string[]
  /** Accepting leaves hunks and files the author already rejected as rejected ("Accept remaining"). */
  keepRejected?: boolean
}

export interface ResolveChangesetResponse {
  runId: string
  manifest: ChangesetManifest
  updatedFiles: UpdatedDiskFile[]
}

export interface PendingChangesetRef {
  path: string
  changesetId: string
  runId: string
  issueId: string
}

export interface FollowupCandidate {
  file: string
  paragraphIndex: number
  snippet: string
  prefix: string
  exactQuote: string
  suffix: string
}

const VALID_STATUSES = new Set<ChangesetStatus>(['pending', 'accepted', 'rejected', 'partial', 'superseded'])
const VALID_KINDS = new Set<ChangesetFileKind>(['modified', 'created', 'deleted', 'renamed'])

function statusFrom(raw: unknown): ChangesetStatus {
  return typeof raw === 'string' && VALID_STATUSES.has(raw as ChangesetStatus)
    ? (raw as ChangesetStatus)
    : 'pending'
}

function kindFrom(raw: unknown): ChangesetFileKind {
  return typeof raw === 'string' && VALID_KINDS.has(raw as ChangesetFileKind)
    ? (raw as ChangesetFileKind)
    : 'modified'
}

function modeFrom(raw: unknown): ThreadMode {
  return MODES.find(m => m === raw) ?? 'discuss'
}

export function hunkFromApi(raw: unknown): ChangesetHunk {
  const r = asRecord(raw)
  const op = r.op === 'insert' || r.op === 'delete' ? r.op : 'replace'
  return {
    id: readString(r.id),
    op,
    beforeStart: readNumber(r.before_start),
    beforeEnd: readNumber(r.before_end),
    afterStart: readNumber(r.after_start),
    afterEnd: readNumber(r.after_end),
    beforeText: readString(r.before_text),
    afterText: readString(r.after_text),
    status: statusFrom(r.status),
  }
}

export function changesetFileFromApi(raw: unknown): ChangesetFile {
  const r = asRecord(raw)
  return {
    path: readString(r.path),
    fromPath: readOptionalString(r.from_path) ?? null,
    kind: kindFrom(r.kind),
    status: statusFrom(r.status),
    summary: readString(r.summary),
    hunks: readArray(r.hunks).filter(isRecord).map(hunkFromApi),
  }
}

export function changesetManifestFromApi(raw: unknown): ChangesetManifest {
  const r = asRecord(raw)
  return {
    id: readString(r.id),
    runId: readString(r.run_id),
    issueId: readString(r.issue_id),
    turn: readNumber(r.turn),
    mode: modeFrom(r.mode),
    createdAt: readString(r.created_at),
    status: statusFrom(r.status),
    files: readArray(r.files).filter(isRecord).map(changesetFileFromApi),
    ...(readString(r.batch_id) ? { batchId: readString(r.batch_id), replacement: readString(r.replacement) } : {}),
  }
}

const DEFAULT_CHANGESET_TIMEOUT_MS = 30_000
const FOLLOWUP_APPLY_TIMEOUT_MS = 180_000

async function requestJson(url: string, init?: RequestInit, timeoutMs = DEFAULT_CHANGESET_TIMEOUT_MS): Promise<JsonRecord> {
  const signal = init?.signal ?? (typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined)
  const res = await fetch(url, { ...init, ...(signal ? { signal } : {}) })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const body = await res.json()
      if (isRecord(body) && typeof body.detail === 'string') detail = body.detail
    } catch { /* ignore */ }
    throw new ReviewApiError(detail, res.status)
  }
  const data = await res.json()
  return asRecord(data)
}

export async function listRunChangesets(runId: string, signal?: AbortSignal): Promise<ChangesetManifest[]> {
  const data = await requestJson(`${API_BASE}/api/assist/review/runs/${encodeURIComponent(runId)}/changesets`, { signal })
  return readArray(data.changesets).filter(isRecord).map(changesetManifestFromApi)
}

export async function getChangeset(csId: string, runId?: string | null, signal?: AbortSignal): Promise<ChangesetDetail> {
  const qs = runId ? `?run_id=${encodeURIComponent(runId)}` : ''
  const data = await requestJson(`${API_BASE}/api/assist/review/changesets/${encodeURIComponent(csId)}${qs}`, { signal })
  return {
    runId: readString(data.run_id),
    manifest: changesetManifestFromApi(data.manifest),
    files: readArray(data.files).filter(isRecord).map(f => ({
      ...changesetFileFromApi(f),
      before: readString(f.before),
      after: readString(f.after),
      current: readString(f.current),
    })),
  }
}

export async function resolveChangeset(
  csId: string,
  req: ResolveChangesetRequest,
  runId?: string | null
): Promise<ResolveChangesetResponse> {
  const qs = runId ? `?run_id=${encodeURIComponent(runId)}` : ''
  const data = await requestJson(`${API_BASE}/api/assist/review/changesets/${encodeURIComponent(csId)}/resolve${qs}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accept: req.accept,
      ...(req.files ? { files: req.files } : {}),
      ...(req.hunks ? { hunks: req.hunks } : {}),
      ...(req.keepRejected ? { keep_rejected: true } : {}),
    }),
  })
  return resolveResponseFromApi(data)
}

function resolveResponseFromApi(data: JsonRecord): ResolveChangesetResponse {
  return {
    runId: readString(data.run_id),
    manifest: changesetManifestFromApi(data.manifest),
    updatedFiles: readArray(data.updated_files).filter(isRecord).map(u => ({
      path: readString(u.path),
      before: readString(u.before),
      after: readString(u.after),
    })),
  }
}

export interface EditHunkRequest {
  path: string
  hunkId: string
  /** The author's wording for the hunk's "after" side */
  text: string
}

/** Replaces one proposed change with the author's wording; the file on disk follows. */
export async function editChangesetHunk(csId: string, req: EditHunkRequest, runId?: string | null): Promise<ResolveChangesetResponse> {
  const qs = runId ? `?run_id=${encodeURIComponent(runId)}` : ''
  const data = await requestJson(`${API_BASE}/api/assist/review/changesets/${encodeURIComponent(csId)}/edit${qs}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: req.path, hunk_id: req.hunkId, text: req.text }),
  })
  return resolveResponseFromApi(data)
}

export async function listPendingChangesets(signal?: AbortSignal): Promise<PendingChangesetRef[]> {
  const data = await requestJson(`${API_BASE}/api/assist/review/changesets/pending`, { signal })
  return readArray(data.pending).filter(isRecord).map(p => ({
    path: readString(p.path),
    changesetId: readString(p.changeset_id),
    runId: readString(p.run_id),
    issueId: readString(p.issue_id),
  }))
}

export async function locateFollowup(
  threadId: string,
  index: number,
  file: string,
  query: string
): Promise<FollowupCandidate[]> {
  const data = await requestJson(
    `${API_BASE}/api/assist/review/thread/${encodeURIComponent(threadId)}/followups/${index}/locate`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file, query }),
    }
  )
  return readArray(data.candidates).filter(isRecord).map(c => ({
    file: readString(c.file),
    paragraphIndex: readNumber(c.paragraph_index),
    snippet: readString(c.snippet),
    prefix: readString(c.prefix),
    exactQuote: readString(c.exact_quote),
    suffix: readString(c.suffix),
  }))
}

export async function applyFollowup(
  threadId: string,
  index: number,
  body: {
    runId: string
    issueId: string
    file: string
    exactQuote: string
    instruction: string
    mode?: 'propose' | 'apply'
  }
): Promise<{ changeset: ChangesetManifest; updatedFile: UpdatedDiskFile }> {
  const data = await requestJson(
    `${API_BASE}/api/assist/review/thread/${encodeURIComponent(threadId)}/followups/${index}/apply`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        run_id: body.runId,
        issue_id: body.issueId,
        file: body.file,
        exact_quote: body.exactQuote,
        instruction: body.instruction,
        mode: body.mode ?? 'apply',
      }),
    },
    FOLLOWUP_APPLY_TIMEOUT_MS
  )
  const u = asRecord(data.updated_file)
  return {
    changeset: changesetManifestFromApi(data.changeset),
    updatedFile: {
      path: readString(u.path),
      before: readString(u.before),
      after: readString(u.after),
    },
  }
}

/** Count how many changesets in a map still have pending/partial status. */
/** Undecided and rejected changes in a changeset: hunks, or whole files that have no hunks. */
export interface ChangesetDecisions {
  pending: number
  rejected: number
}

export function changesetDecisions(files: ReadonlyArray<Pick<ChangesetFile, 'status' | 'hunks'>>): ChangesetDecisions {
  let pending = 0
  let rejected = 0
  for (const f of files) {
    const units = f.hunks.length > 0 ? f.hunks.map(h => h.status) : [f.status]
    for (const status of units) {
      if (status === 'pending') pending += 1
      else if (status === 'rejected') rejected += 1
    }
  }
  return { pending, rejected }
}

/**
 * Label and tooltip for the bulk accept button. Once the author has rejected something, the
 * button accepts only what is still undecided, and says so.
 */
/**
 * A changeset's heading: the issue it came from and the thread turn that wrote it, such as
 * "Changes for #3 Lena's eyes · turn 2" (the generated id is shown apart, for reference).
 */
export function changesetTitle(manifest: Pick<ChangesetManifest, 'issueId' | 'turn'>, issueLabel: string | null): string {
  const what = issueLabel ? `Changes for ${issueLabel}` : 'Changes'
  return manifest.turn > 0 ? `${what} · turn ${manifest.turn}` : what
}

export function acceptAllCopy(d: ChangesetDecisions): { label: string; title: string } {
  if (d.rejected === 0) return { label: 'Accept all', title: 'Accept every change in this changeset' }
  const kept = `${d.rejected} rejected ${d.rejected === 1 ? 'change stays' : 'changes stay'} rejected`
  if (d.pending === 0) return { label: 'Accept remaining', title: `Nothing left to accept; ${kept}` }
  return {
    label: 'Accept remaining',
    title: `Accept the ${d.pending} undecided ${d.pending === 1 ? 'change' : 'changes'}; ${kept}`,
  }
}

export function countPendingChangesets(changesets: Record<string, ChangesetManifest>): number {
  let count = 0
  for (const cs of Object.values(changesets)) {
    if (cs.status === 'pending' || cs.status === 'partial') count += 1
  }
  return count
}
