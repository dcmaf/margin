import { create } from 'zustand'
import {
  GENERAL_THREAD,
  getThread,
  sendThreadTurn,
  stopThread,
  type ThreadEvent,
  type ThreadMode,
  type ThreadTurn,
} from '../lib/reviewThreadApi'
import { isAbortError } from '../lib/reviewApi'
import { normalizeWorkspaceKey } from '../lib/sessionRestoration'
import {
  getChangeset,
  listRunChangesets,
  editChangesetHunk as editChangesetHunkApi,
  resolveChangeset as resolveChangesetApi,
  type ChangesetManifest,
  type EditHunkRequest,
  type ResolveChangesetRequest,
} from '../lib/reviewChangesetApi'
import { applyChangesetToOpenFile } from '../lib/applyHarnessResult'
import { beginWritingTurn } from '../lib/aiRunGuard'
import { saveCurrentFile } from '../lib/saveFile'
import { openWorkspaceFile } from '../lib/openFile'
import { pathsMatch } from '../lib/reviewIssueMigration'
import { ownIssueTransition, reanchorIssuesAfterChangeset } from '../lib/reviewReanchor'
import { useReviewIssueStore } from './reviewIssueStore'
import { useEditorStore } from './editorStore'
import { useSettingsStore } from './settingsStore'
import { toast } from './toastStore'

/**
 * Issue threads (design 6.1, Phase 3b): which thread tabs are open, and each thread's turns and
 * live turn. Turns live on the server; only the tab list and the active view are kept in
 * localStorage (design 12), per workspace and run.
 */

export const QUEUE_VIEW = 'queue'
export const MAX_OPEN_TABS = 5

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

interface ThreadStoreState {
  runId: string | null
  workspaceKey: string | null
  openTabs: string[]
  /** `QUEUE_VIEW` or an issue id (`GENERAL_THREAD` for the General thread). */
  activeView: string
  threads: Record<string, ThreadState>
  /** Selected manuscript text attached to the next message, per thread. */
  selections: Record<string, string | null>
  /** Unsent message text per thread, kept across thread switches and restarts. */
  drafts: Record<string, string>
  /** Changesets belonging to the bound run, keyed by changeset id (Phase 3c). */
  changesets: Record<string, ChangesetManifest>
  /** Changeset currently open in ChangesetDiffModal, if any. */
  openChangesetId: string | null
  /** The change ChangesetDiffModal opens at, when it was opened from the document. */
  openChangesetHunk: ChangesetHunkRef | null
  /** A file whose proposed change the editor scrolls to once its marks are drawn. */
  revealProposedIn: string | null

  bindRun: (runId: string | null, workspaceKey: string | null) => void
  openThread: (issueId: string, opts?: { selectedText?: string | null }) => void
  closeTab: (issueId: string) => void
  setView: (view: string) => void
  setSelection: (issueId: string, text: string | null) => void
  setDraft: (issueId: string, text: string) => void
  /** `refresh` re-reads after a turn and keeps that turn's error on screen. */
  loadThread: (issueId: string, opts?: { refresh?: boolean }) => Promise<void>
  loadChangesets: () => Promise<void>
  recordChangeset: (manifest: ChangesetManifest) => void
  setOpenChangesetId: (csId: string | null, hunk?: ChangesetHunkRef) => void
  /** Opens a changed file and scrolls to its first proposed change. */
  showProposedChange: (path: string) => Promise<void>
  clearReveal: () => void
  resolveChangeset: (csId: string, req: ResolveChangesetRequest) => Promise<ChangesetManifest | null>
  /** Replaces one hunk's proposed text with the author's wording; the open file follows. */
  editChangesetHunk: (csId: string, req: EditHunkRequest) => Promise<ChangesetManifest | null>
  handleDocumentRename: (oldPath: string, newPath: string) => void
  sendTurn: (issueId: string, message: string, mode?: ThreadMode) => Promise<boolean>
  stopTurn: (issueId: string) => Promise<void>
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

// AbortControllers are not state: one per running turn, plus one per thread load
const turnControllers = new Map<string, AbortController>()
const loadControllers = new Map<string, AbortController>()

function tabsStorageKey(workspaceKey: string | null, runId: string): string {
  return `margin-review-threads::${normalizeWorkspaceKey(workspaceKey)}::${runId}`
}

interface StoredTabs {
  openTabs: string[]
  activeView: string
}

export function readStoredTabs(workspaceKey: string | null, runId: string): StoredTabs {
  const empty = { openTabs: [], activeView: QUEUE_VIEW }
  if (typeof localStorage === 'undefined') return empty
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(tabsStorageKey(workspaceKey, runId)) ?? 'null')
    if (!raw || typeof raw !== 'object') return empty
    const record = raw as Record<string, unknown>
    const tabs = Array.isArray(record.openTabs)
      ? record.openTabs.filter((t): t is string => typeof t === 'string' && t.length > 0).slice(0, MAX_OPEN_TABS)
      : []
    const view = typeof record.activeView === 'string' && (record.activeView === QUEUE_VIEW || tabs.includes(record.activeView))
      ? record.activeView
      : QUEUE_VIEW
    return { openTabs: tabs, activeView: view }
  } catch {
    return empty
  }
}

function draftsStorageKey(workspaceKey: string | null, runId: string): string {
  return `margin-review-thread-drafts::${normalizeWorkspaceKey(workspaceKey)}::${runId}`
}

/** A draft this long is kept whole; anything past it is dropped rather than filling localStorage. */
const MAX_DRAFT_CHARS = 20000

/** Unsent messages per thread for one run; anything that isn't non-empty text is dropped. */
export function readStoredDrafts(workspaceKey: string | null, runId: string): Record<string, string> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(draftsStorageKey(workspaceKey, runId)) ?? 'null')
    if (!raw || typeof raw !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [id, text] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof text === 'string' && text.length > 0) out[id] = text.slice(0, MAX_DRAFT_CHARS)
    }
    return out
  } catch (err) {
    console.warn('[threads] could not read saved drafts', err)
    return {}
  }
}

function persistDrafts(state: Pick<ThreadStoreState, 'runId' | 'workspaceKey' | 'drafts'>) {
  if (!state.runId || typeof localStorage === 'undefined') return
  try {
    const key = draftsStorageKey(state.workspaceKey, state.runId)
    if (Object.keys(state.drafts).length === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(state.drafts))
  } catch (err) {
    console.warn('[threads] could not save drafts', err)
  }
}

function persistTabs(state: Pick<ThreadStoreState, 'runId' | 'workspaceKey' | 'openTabs' | 'activeView'>) {
  if (!state.runId || typeof localStorage === 'undefined') return
  try {
    const value: StoredTabs = { openTabs: state.openTabs, activeView: state.activeView }
    localStorage.setItem(tabsStorageKey(state.workspaceKey, state.runId), JSON.stringify(value))
  } catch (err) {
    console.warn('[threads] could not save open tabs', err)
  }
}

/** Adds a tab, dropping the oldest idle one past the cap. */
export function withTab(tabs: string[], issueId: string, isRunning: (id: string) => boolean): string[] {
  if (tabs.includes(issueId)) return tabs
  const next = [...tabs, issueId]
  while (next.length > MAX_OPEN_TABS) {
    const drop = next.findIndex(id => id !== issueId && !isRunning(id))
    if (drop === -1) break
    next.splice(drop, 1)
  }
  return next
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

function currentHarness(): string | undefined {
  return useSettingsStore.getState().settings?.default_harness || undefined
}

/** Moves the issue whose thread proposed `after` to the status that deciding it implies. */
function settleOwnIssue(
  before: ChangesetManifest | undefined,
  after: ChangesetManifest,
  changesets: Record<string, ChangesetManifest>,
) {
  const review = useReviewIssueStore.getState()
  const transition = ownIssueTransition(review.issues, before, after, Object.values(changesets))
  if (transition) review.applyReanchorTransitions([transition])
}

export const useThreadStore = create<ThreadStoreState>((set, get) => {
  const patchThread = (issueId: string, fn: (t: ThreadState) => ThreadState) => {
    set(state => ({ threads: { ...state.threads, [issueId]: fn(state.threads[issueId] ?? emptyThread()) } }))
  }

  const isRunning = (id: string) => Boolean(get().threads[id]?.running)

  return {
    runId: null,
    workspaceKey: null,
    openTabs: [],
    activeView: QUEUE_VIEW,
    threads: {},
    selections: {},
    drafts: {},
    changesets: {},
    openChangesetId: null,
    openChangesetHunk: null,
    revealProposedIn: null,

    bindRun: (runId, workspaceKey) => {
      const state = get()
      if (state.runId === runId && state.workspaceKey === workspaceKey) return
      for (const controller of loadControllers.values()) controller.abort()
      loadControllers.clear()
      // A running turn keeps going on the server; its stream is dropped with the old run's view
      for (const controller of turnControllers.values()) controller.abort()
      turnControllers.clear()
      const stored = runId ? readStoredTabs(workspaceKey, runId) : { openTabs: [], activeView: QUEUE_VIEW }
      const drafts = runId ? readStoredDrafts(workspaceKey, runId) : {}
      set({ runId, workspaceKey, threads: {}, selections: {}, drafts, changesets: {}, openChangesetId: null, openChangesetHunk: null, revealProposedIn: null, ...stored })
      if (runId) {
        if (stored.activeView !== QUEUE_VIEW) void get().loadThread(stored.activeView)
        void get().loadChangesets()
      }
    },

    openThread: (issueId, opts) => {
      if (!get().runId) return
      set(state => ({
        openTabs: withTab(state.openTabs, issueId, isRunning),
        activeView: issueId,
        selections: opts?.selectedText !== undefined ? { ...state.selections, [issueId]: opts.selectedText } : state.selections,
      }))
      patchThread(issueId, t => ({ ...t, unseen: 0 }))
      persistTabs(get())
      const thread = get().threads[issueId]
      if (!thread?.loaded && !thread?.loading) void get().loadThread(issueId)
    },

    closeTab: issueId => {
      set(state => {
        const openTabs = state.openTabs.filter(id => id !== issueId)
        const activeView = state.activeView === issueId ? QUEUE_VIEW : state.activeView
        return { openTabs, activeView }
      })
      persistTabs(get())
    },

    setView: view => {
      set({ activeView: view })
      if (view !== QUEUE_VIEW) {
        patchThread(view, t => ({ ...t, unseen: 0 }))
        const thread = get().threads[view]
        if (!thread?.loaded && !thread?.loading) void get().loadThread(view)
      }
      persistTabs(get())
    },

    setDraft: (issueId, text) => {
      set(state => {
        const drafts = { ...state.drafts }
        if (text) drafts[issueId] = text.slice(0, MAX_DRAFT_CHARS)
        else delete drafts[issueId]
        return { drafts }
      })
      persistDrafts(get())
    },

    setSelection: (issueId, text) => {
      set(state => ({ selections: { ...state.selections, [issueId]: text } }))
    },

    loadThread: async (issueId, opts) => {
      const runId = get().runId
      if (!runId) return
      loadControllers.get(issueId)?.abort()
      const controller = new AbortController()
      loadControllers.set(issueId, controller)
      patchThread(issueId, t => ({ ...t, loading: true, error: opts?.refresh ? t.error : null }))
      try {
        const detail = await getThread(runId, issueId, controller.signal)
        if (get().runId !== runId) return
        patchThread(issueId, t => ({
          ...t,
          turns: t.running ? t.turns : detail.turns,
          threadId: detail.sessionId || t.threadId,
          loaded: true,
          loading: false,
        }))
      } catch (err) {
        if (isAbortError(err) || get().runId !== runId) return
        const message = err instanceof Error ? err.message : 'Could not load this thread.'
        patchThread(issueId, t => ({ ...t, loading: false, loaded: true, error: t.error ?? message }))
      } finally {
        if (loadControllers.get(issueId) === controller) loadControllers.delete(issueId)
      }
    },

    loadChangesets: async () => {
      const runId = get().runId
      if (!runId) return
      try {
        const list = await listRunChangesets(runId)
        if (get().runId !== runId) return
        const map: Record<string, ChangesetManifest> = {}
        for (const item of list) map[item.id] = item
        set({ changesets: map })
      } catch (err) {
        console.warn('[threads] could not load changesets', err)
      }
    },

    recordChangeset: manifest => {
      set(state => ({ changesets: { ...state.changesets, [manifest.id]: manifest } }))
      // A new change can supersede earlier undecided ones that it rewrote
      void get().loadChangesets()
    },

    showProposedChange: async path => {
      const { openedFiles } = useEditorStore.getState()
      const file = openedFiles.find(f => f.path === path) ?? openedFiles.find(f => pathsMatch(f.path, path))
      if (!file) {
        toast.error(`Could not find "${path}" in this workspace.`)
        return
      }
      set({ revealProposedIn: file.path })
      if (!(await openWorkspaceFile(file.path))) set({ revealProposedIn: null })
    },

    clearReveal: () => set({ revealProposedIn: null }),

    setOpenChangesetId: (csId, hunk) => {
      set({ openChangesetId: csId, openChangesetHunk: csId ? hunk ?? null : null })
      // The author may have rewritten a proposed passage since; the list shows it as superseded
      if (csId) void get().loadChangesets()
    },

    editChangesetHunk: async (csId, req) => {
      const runId = get().runId
      const res = await editChangesetHunkApi(csId, req, runId)
      if (get().runId !== runId) return res.manifest
      set(state => ({ changesets: { ...state.changesets, [res.manifest.id]: res.manifest } }))
      if (res.updatedFiles.length > 0) applyChangesetToOpenFile(res.updatedFiles)
      void get().loadChangesets()
      return res.manifest
    },

    resolveChangeset: async (csId, req) => {
      const runId = get().runId
      const res = await resolveChangesetApi(csId, req, runId)
      if (get().runId !== runId) return res.manifest
      const before = get().changesets[csId]
      set(state => ({ changesets: { ...state.changesets, [res.manifest.id]: res.manifest } }))
      settleOwnIssue(before, res.manifest, get().changesets)
      if (res.updatedFiles.length > 0) {
        applyChangesetToOpenFile(res.updatedFiles)
      }
      // Rejecting a later change can bring back text an earlier one wrote, so it is undecided again
      void get().loadChangesets()
      // After an accepted changeset, re-anchor issues in touched files (design 7.3)
      if (req.accept) {
        void getChangeset(res.manifest.id, runId)
          .then(detail => {
            if (get().runId !== runId) return
            const fileTexts: Record<string, string> = {}
            const touched: string[] = []
            for (const f of detail.files) {
              fileTexts[f.path] = f.current || f.after
              touched.push(f.path)
            }
            const review = useReviewIssueStore.getState()
            const transitions = reanchorIssuesAfterChangeset(
              review.issues,
              touched,
              res.manifest.issueId || null,
              fileTexts
            )
            review.applyReanchorTransitions(transitions)
          })
          .catch(() => { /* best-effort re-anchor */ })
      }
      return res.manifest
    },

    handleDocumentRename: (oldPath, newPath) => {
      const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')
      const oldN = norm(oldPath)
      const newN = norm(newPath)
      set(state => {
        let changed = false
        const next: Record<string, ChangesetManifest> = {}
        for (const [id, cs] of Object.entries(state.changesets)) {
          const files = cs.files.map(f => {
            if (norm(f.path) === oldN) {
              changed = true
              return { ...f, fromPath: f.fromPath ?? f.path, path: newN }
            }
            return f
          })
          next[id] = changed ? { ...cs, files } : cs
        }
        return changed ? { changesets: next } : {}
      })
    },

    sendTurn: async (issueId, message, mode = 'discuss') => {
      const runId = get().runId
      const text = message.trim()
      if (!runId || !text || get().threads[issueId]?.running) return false
      const selectedText = get().selections[issueId] ?? null
      const controller = new AbortController()
      turnControllers.set(issueId, controller)
      patchThread(issueId, t => ({
        ...t,
        running: true,
        pending: { message: text, selectedText },
        streamText: '',
        streamThinking: '',
        tools: [],
        status: 'Sending…',
        warning: null,
        error: null,
      }))
      set(state => ({ selections: { ...state.selections, [issueId]: null } }))
      const editor = useEditorStore.getState()
      let ok = false
      // Propose/Apply write files on the backend: hold autosaves until the changeset is merged
      const releaseSaves = mode === 'discuss' ? null : beginWritingTurn()
      const merges: Promise<void>[] = []
      const autoAccepted: ChangesetManifest[] = []
      try {
        await sendThreadTurn(
          {
            runId,
            issueId,
            message: text,
            mode,
            selectedText,
            harness: currentHarness(),
            content: editor.currentFilePath ? editor.content : undefined,
            activeFile: editor.currentFilePath,
          },
          event => {
            if (get().runId !== runId) return
            if (event.kind === 'changeset') {
              get().recordChangeset(event.changeset)
              if (event.changeset.status === 'accepted') autoAccepted.push(event.changeset)
              merges.push(getChangeset(event.changeset.id, runId)
                .then(detail => {
                  if (get().runId !== runId) return
                  applyChangesetToOpenFile(detail.files.map(f => ({ path: f.path, before: f.before, after: f.after })))
                  if (event.changeset.status === 'accepted') {
                    const fileTexts: Record<string, string> = {}
                    for (const f of detail.files) fileTexts[f.path] = f.current || f.after
                    const review = useReviewIssueStore.getState()
                    review.applyReanchorTransitions(
                      reanchorIssuesAfterChangeset(
                        review.issues,
                        detail.files.map(f => f.path),
                        event.changeset.issueId || null,
                        fileTexts
                      )
                    )
                  }
                })
                .catch((err: unknown) => console.warn('[threads] could not sync the open file with the changeset', err)))
            }
            if (event.kind === 'issues_added' || event.kind === 'issues_resolved') {
              void useReviewIssueStore.getState().loadRun(runId)
            }
            if (event.kind === 'done') {
              ok = event.turn?.status !== 'failed'
              if (event.issue) useReviewIssueStore.getState().applyServerIssue(event.issue)
              if (get().activeView !== issueId) patchThread(issueId, t => ({ ...t, unseen: t.unseen + 1 }))
            }
            patchThread(issueId, t => applyThreadEvent(t, event))
          },
          controller.signal,
        )
      } catch (err) {
        if (get().runId !== runId) return false
        const stopped = isAbortError(err) && controller.signal.aborted
        const message = stopped ? null : err instanceof Error ? err.message : 'The thread turn failed.'
        patchThread(issueId, t => ({ ...t, error: message ?? t.error }))
      } finally {
        if (releaseSaves) {
          await Promise.allSettled(merges)
          releaseSaves()
          void saveCurrentFile()
        }
        if (turnControllers.get(issueId) === controller) turnControllers.delete(issueId)
        if (get().runId === runId) {
          // Only now: the turn's last event still reports the issue as it was before the change
          for (const cs of autoAccepted) settleOwnIssue(undefined, cs, get().changesets)
          patchThread(issueId, t => ({ ...t, running: false, status: null, pending: null, streamText: '', streamThinking: '', tools: [] }))
          // The stored turn (including a stopped or failed one) is the source of truth
          void get().loadThread(issueId, { refresh: true })
        }
      }
      return ok
    },

    stopTurn: async issueId => {
      const thread = get().threads[issueId]
      if (!thread?.running) return
      patchThread(issueId, t => ({ ...t, status: 'Stopping…' }))
      if (thread.threadId) {
        try {
          await stopThread(thread.threadId)
          return // the stream ends with the stopped turn
        } catch (err) {
          console.warn('[threads] stop request failed; dropping the stream', err)
        }
      }
      turnControllers.get(issueId)?.abort()
    },
  }
})

// Follow the review store's open run: tabs are per workspace and run
function syncRunFromReview() {
  const { activeRunId, activeWorkspaceKey } = useReviewIssueStore.getState()
  useThreadStore.getState().bindRun(activeRunId, activeWorkspaceKey)
}
syncRunFromReview()
useReviewIssueStore.subscribe((state, prev) => {
  if (state.activeRunId !== prev.activeRunId || state.activeWorkspaceKey !== prev.activeWorkspaceKey) syncRunFromReview()
})

export { GENERAL_THREAD }
