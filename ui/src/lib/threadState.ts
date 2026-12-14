import type { ChangesetManifest } from './reviewChangesetApi'
import type { ThreadEvent, ThreadTurn } from './reviewThreadApi'

/** Live state of one thread, shared by review threads and planning threads. */

/** A draft this long is kept whole; anything past it is dropped rather than filling localStorage. */
export const MAX_DRAFT_CHARS = 20000

export const TURN_STATUS_LABEL: Record<ThreadTurn['status'], string | null> = {
  ok: null,
  stopped: 'Stopped',
  cut_short: 'Cut short',
  watchdog: 'Stopped by a watchdog',
  failed: 'Failed',
}

export interface ThreadTool {
  name: string
  detail: string
  state: string
}

export interface PendingTurn {
  message: string
  selectedText: string | null
}

export interface ThreadState {
  turns: ThreadTurn[]
  loaded: boolean
  loading: boolean
  running: boolean
  /** Backend session id (`thr_<run>__<issue>`), needed to stop a turn. */
  threadId: string | null
  /** The author's message while its reply streams in. */
  pending: PendingTurn | null
  streamText: string
  streamThinking: string
  tools: ThreadTool[]
  /** Queue position / progress line while the turn runs. */
  status: string | null
  /** A harness wrote files or a watchdog stopped the turn. */
  warning: string | null
  error: string | null
  /** Replies that arrived while the tab was not in view. */
  unseen: number
}

export interface ChangesetHunkRef {
  path: string
  hunkId: string
}

/** What the editor's marks for proposed changes need from whichever threads are on screen. */
export interface ChangeSource {
  /** The review run or planning thread the changesets belong to */
  runId: string | null
  changesets: Record<string, ChangesetManifest>
  revealProposedIn: string | null
  clearReveal: () => void
  setOpenChangesetId: (csId: string | null, hunk?: ChangesetHunkRef) => void
}

export function emptyThread(): ThreadState {
  return {
    turns: [],
    loaded: false,
    loading: false,
    running: false,
    threadId: null,
    pending: null,
    streamText: '',
    streamThinking: '',
    tools: [],
    status: null,
    warning: null,
    error: null,
    unseen: 0,
  }
}

/** Folds one SSE event into a thread's live state. Pure, so it is unit-tested directly. */
export function applyThreadEvent(thread: ThreadState, event: ThreadEvent): ThreadState {
  switch (event.kind) {
    case 'start':
      return { ...thread, threadId: event.threadId || thread.threadId, status: null }
    case 'chunk':
      return { ...thread, streamText: thread.streamText + event.text, status: null }
    case 'thinking':
      return { ...thread, streamThinking: thread.streamThinking + event.text }
    case 'tool':
      return { ...thread, tools: [...thread.tools.filter(t => !(t.name === event.name && t.state === 'running')), { name: event.name, detail: event.detail, state: event.state }] }
    case 'progress':
      return { ...thread, status: event.message || thread.status }
    case 'queued':
      return { ...thread, status: event.message || `Waiting for the endpoint (${event.position} ahead)…` }
    case 'waiting_lease':
      return { ...thread, status: event.message || `Waiting for ${event.holder} to finish…` }
    case 'changeset':
    case 'issues_added':
    case 'issues_resolved':
      return thread
    case 'watchdog':
      return { ...thread, warning: `Stopped by a watchdog: ${event.reason}` }
    case 'write_warning':
      return { ...thread, warning: event.message || `The harness wrote ${event.paths.join(', ')} during a Discuss turn.` }
    case 'done': {
      const turns = event.turn ? [...thread.turns.filter(t => t.turn !== event.turn?.turn), event.turn] : thread.turns
      return { ...thread, turns, pending: null, streamText: '', streamThinking: '', tools: [], status: null }
    }
    case 'error':
      return { ...thread, error: event.detail, status: null }
  }
}
