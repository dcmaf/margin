import { API_BASE } from './api'
import { changesetManifestFromApi, type ChangesetManifest } from './reviewChangesetApi'
import { asRecord, isRecord, readArray, readBoolean, readNumber, readString, readStringArray } from './reviewJson'
import { threadEventFromSSE, THREAD_TURN_TIMEOUT_MS, timeoutSignal, turnFromApi, type ThreadEvent, type ThreadTurn } from './reviewThreadApi'
import { streamSSE } from './stream-sse'

/** Client for plans (`GET /api/plans`) and planning threads (`/api/plans/threads`). */

const PLANS_API = `${API_BASE}/api/plans`
const REQUEST_TIMEOUT_MS = 10000
/** The interviewer reads the plan's chapters before it asks */
const INTERVIEW_TIMEOUT_MS = 12 * 60 * 1000
/** Taking in a letter means reading the whole chapter as well */
const REVISE_TIMEOUT_MS = 17 * 60 * 1000
/** A local model writes a chapter beat by beat, so a draft can take far longer than a reply */
const DRAFT_TIMEOUT_MS = 2 * 60 * 60 * 1000

/** A plan as its file describes it; nothing here is stored anywhere else. */
export interface PlanInfo {
  path: string
  title: string
  status: string
  /** Workspace paths of its chapters that have no text yet */
  toDraft: string[]
  /** Workspace paths of its chapters that already have text, so they can get a new version */
  toRedraft: string[]
  chapters: string[]
  words: number
  wordLimit: number
}

/** A review's letter on its way into the plan for the chapter it is about. */
export interface PlanLetter {
  reviewRun: string
  chapter: string
}

export interface PlanThreadInfo {
  id: string
  title: string
  docs: string[]
  keepUpdated: boolean
  updatedAt: string
  turns: number
  running: boolean
}

export interface PlanThreadDetail {
  info: PlanThreadInfo
  turns: ThreadTurn[]
  changesets: ChangesetManifest[]
}

/**
 * Discuss writes nothing; Update plan may write to `plans/`; Draft writes one chapter, and Redraft writes
 * it again from its plan and its present text. Revise takes a review's letter into the plan. Interview asks the
 * author questions, and Answers replies to them (written into the plan only while it is kept updated).
 */
export type PlanMode = 'discuss' | 'update' | 'draft' | 'redraft' | 'revise' | 'interview' | 'answers'

export interface PlanTurnRequest {
  message: string
  mode: PlanMode
  harness: string
  /** Draft and Redraft only: the chapter to write */
  chapter?: string
  /** Revise only: the saved review whose letter goes into the plan */
  reviewRun?: string
  selectedText?: string | null
  content?: string
  activeFile?: string | null
}

function turnTimeout(mode: PlanMode): number {
  if (mode === 'draft' || mode === 'redraft') return DRAFT_TIMEOUT_MS
  if (mode === 'revise') return REVISE_TIMEOUT_MS
  return mode === 'interview' || mode === 'answers' ? INTERVIEW_TIMEOUT_MS : THREAD_TURN_TIMEOUT_MS
}

async function request(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetch(`${PLANS_API}${path}`, {
    ...init,
    ...(init.body ? { headers: { 'Content-Type': 'application/json' } } : {}),
    signal: timeoutSignal(signal, REQUEST_TIMEOUT_MS),
  })
  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) throw new Error(readString(asRecord(body).detail) || `Request failed: ${res.status}`)
  return asRecord(body)
}

function planFromApi(raw: Record<string, unknown>): PlanInfo {
  return {
    path: readString(raw.path),
    title: readString(raw.title),
    status: readString(raw.status),
    toDraft: readStringArray(raw.to_draft),
    toRedraft: readStringArray(raw.to_redraft),
    chapters: readStringArray(raw.chapters),
    words: readNumber(raw.words),
    wordLimit: readNumber(raw.word_limit),
  }
}

export function planThreadFromApi(raw: Record<string, unknown>): PlanThreadInfo {
  return {
    id: readString(raw.id),
    title: readString(raw.title),
    docs: readStringArray(raw.docs),
    keepUpdated: readBoolean(raw.keep_updated, true),
    updatedAt: readString(raw.updated_at),
    turns: Array.isArray(raw.turns) ? raw.turns.length : readNumber(raw.turns),
    running: readBoolean(raw.running, false),
  }
}

const threadPath = (id: string) => `/threads/${encodeURIComponent(id)}`

export async function listPlans(signal?: AbortSignal): Promise<PlanInfo[]> {
  return readArray((await request('', {}, signal)).plans).filter(isRecord).map(planFromApi)
}

export async function listPlanThreads(signal?: AbortSignal): Promise<PlanThreadInfo[]> {
  return readArray((await request('/threads', {}, signal)).threads).filter(isRecord).map(planThreadFromApi)
}

export async function createPlanThread(docs: string[], chat = ''): Promise<PlanThreadInfo> {
  return planThreadFromApi(await request('/threads', { method: 'POST', body: JSON.stringify({ docs, chat }) }))
}

export async function getPlanThread(id: string, signal?: AbortSignal): Promise<PlanThreadDetail> {
  const data = await request(threadPath(id), {}, signal)
  return {
    info: planThreadFromApi(data),
    turns: readArray(data.turns).map(turnFromApi).filter((t): t is ThreadTurn => t !== null),
    changesets: readArray(data.changesets).filter(isRecord).map(changesetManifestFromApi),
  }
}

export async function updatePlanThread(id: string, patch: { docs?: string[]; keepUpdated?: boolean }): Promise<PlanThreadInfo> {
  const body = { ...(patch.docs ? { docs: patch.docs } : {}), ...(patch.keepUpdated === undefined ? {} : { keep_updated: patch.keepUpdated }) }
  return planThreadFromApi(await request(threadPath(id), { method: 'PATCH', body: JSON.stringify(body) }))
}

export async function deletePlanThread(id: string): Promise<void> {
  await request(threadPath(id), { method: 'DELETE' })
}

export async function stopPlanThread(id: string): Promise<boolean> {
  return readBoolean((await request(`${threadPath(id)}/stop`, { method: 'POST' })).running, false)
}

/** Streams one turn; resolves when the stream ends. */
export async function sendPlanTurn(id: string, req: PlanTurnRequest, onEvent: (event: ThreadEvent) => void, signal?: AbortSignal): Promise<void> {
  const body: Record<string, unknown> = {
    message: req.message, mode: req.mode, harness: req.harness, selected_text: req.selectedText ?? null,
    ...(req.chapter ? { chapter: req.chapter } : {}),
    ...(req.reviewRun ? { review_run: req.reviewRun } : {}),
  }
  if (req.content !== undefined && req.activeFile) {
    body.content = req.content
    body.active_file = req.activeFile
  }
  await streamSSE(`${PLANS_API}${threadPath(id)}/turn`, body, (status, data) => {
    const event = threadEventFromSSE(status, data)
    if (event) onEvent(event)
  }, timeoutSignal(signal, turnTimeout(req.mode)))
}
