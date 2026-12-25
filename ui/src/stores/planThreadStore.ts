import { create } from 'zustand'
import { applyChangesetToOpenFile } from '../lib/applyHarnessResult'
import {
  createPlanThread,
  deletePlanThread,
  getPlanThread,
  listPlans,
  listPlanThreads,
  sendPlanTurn,
  stopPlanThread,
  updatePlanThread,
  type PlanInfo,
  type PlanLetter,
  type PlanMode,
  type PlanThreadInfo,
} from '../lib/planThreadApi'
import { scheduleFileRefresh } from '../lib/refreshFiles'
import { INTERVIEW_REQUEST, interviewDraftPrefix } from '../lib/planInterview'
import { isAbortError } from '../lib/reviewApi'
import {
  editChangesetHunk as editHunkApi,
  resolveChangeset as resolveChangesetApi,
  type ChangesetManifest,
  type EditHunkRequest,
  type ResolveChangesetRequest,
  type ResolveChangesetResponse,
} from '../lib/reviewChangesetApi'
import { normalizeWorkspaceKey } from '../lib/sessionRestoration'
import { applyThreadEvent, emptyThread, MAX_DRAFT_CHARS, type ChangeSource, type ChangesetHunkRef, type ThreadState } from '../lib/threadState'
import { openChangedFile, streamThreadTurn } from '../lib/threadTurn'
import { openFileForTurn } from '../lib/aiRunGuard'
import { useSettingsStore } from './settingsStore'
import { toast } from './toastStore'

/**
 * Planning threads (Chat mode, Plans tab). Plans are read from their files, and turns and changes
 * live on the server; only unsent messages are kept in localStorage, per workspace.
 */
interface PlanThreadStoreState extends ChangeSource {
  /** The linked folder; null until the settings are loaded */
  workspaceKey: string | null
  /** The Plans tab is showing instead of the ordinary chat */
  plansOpen: boolean
  plans: PlanInfo[]
  threads: PlanThreadInfo[]
  listLoaded: boolean
  listError: string | null
  /** The thread on screen; null shows the list. (`runId` in ChangeSource.) */
  runId: string | null
  live: Record<string, ThreadState>
  /** The open thread's changes */
  changesets: Record<string, ChangesetManifest>
  selections: Record<string, string | null>
  /** The review letter waiting to go into a conversation's plan */
  letters: Record<string, PlanLetter>
  drafts: Record<string, string>
  openChangesetId: string | null
  openChangesetHunk: ChangesetHunkRef | null

  bindWorkspace: (key: string | null) => void
  setPlansOpen: (open: boolean) => void
  loadList: () => Promise<void>
  openThread: (id: string) => void
  closeThread: () => void
  /** Opens the latest thread about a plan, or starts one */
  openPlan: (path: string) => Promise<void>
  startThread: (path: string, opts?: { chat?: string; draft?: string }) => Promise<void>
  loadThread: (id: string, opts?: { refresh?: boolean }) => Promise<void>
  updateThread: (id: string, patch: { docs?: string[]; keepUpdated?: boolean }) => Promise<void>
  deleteThread: (id: string) => Promise<boolean>
  setDraft: (id: string, text: string) => void
  setSelection: (id: string, text: string | null) => void
  setLetter: (id: string, letter: PlanLetter | null) => void
  /** Opens the plan for a reviewed chapter with the review's letter attached. False when it has no plan. */
  openPlanWithLetter: (letter: PlanLetter) => Promise<boolean>
  /** Interview and Revise turns may have no message; Revise sends the attached letter. A Draft turn names its `chapter`, may have no message, and also runs on an endpoint */
  sendTurn: (id: string, message: string, mode: PlanMode, chapter?: string) => Promise<boolean>
  stopTurn: (id: string) => Promise<void>
  resolveChangeset: (csId: string, req: ResolveChangesetRequest) => Promise<void>
  editChangesetHunk: (csId: string, req: EditHunkRequest) => Promise<void>
  showProposedChange: (path: string) => Promise<void>
}

const turnControllers = new Map<string, AbortController>()
let listController: AbortController | null = null
let loadController: AbortController | null = null

const draftsKey = (workspaceKey: string | null) => `margin-plan-thread-drafts::${normalizeWorkspaceKey(workspaceKey)}`

function readDrafts(workspaceKey: string | null): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(draftsKey(workspaceKey)) ?? 'null')
    if (!raw || typeof raw !== 'object') return {}
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0))
  } catch (err) {
    console.warn('[plans] could not read saved drafts', err)
    return {}
  }
}

function writeDrafts(workspaceKey: string | null, drafts: Record<string, string>) {
  try {
    if (Object.keys(drafts).length === 0) localStorage.removeItem(draftsKey(workspaceKey))
    else localStorage.setItem(draftsKey(workspaceKey), JSON.stringify(drafts))
  } catch (err) {
    console.warn('[plans] could not save drafts', err)
  }
}

/** The selected agent helper, or null when an endpoint is selected. */
export function planHarness(harness: string | undefined): string | null {
  return harness && harness !== 'none' && harness !== 'api' ? harness : null
}

const message = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback)
const without = <T,>(record: Record<string, T>, id: string) => Object.fromEntries(Object.entries(record).filter(([k]) => k !== id))
const CLOSED = { runId: null, changesets: {}, openChangesetId: null, openChangesetHunk: null, revealProposedIn: null }

export const usePlanThreadStore = create<PlanThreadStoreState>((set, get) => {
  const patchLive = (id: string, fn: (t: ThreadState) => ThreadState) => {
    set(s => ({ live: { ...s.live, [id]: fn(s.live[id] ?? emptyThread()) } }))
  }
  const patchInfo = (info: PlanThreadInfo) => {
    set(s => ({ threads: s.threads.map(t => (t.id === info.id ? { ...t, ...info } : t)) }))
  }
  /** Applies a decision on a change: the card, the open file and the plans' own status lines follow. */
  const applyDecision = (threadId: string, res: ResolveChangesetResponse) => {
    if (get().runId !== threadId) return
    set(s => ({ changesets: { ...s.changesets, [res.manifest.id]: res.manifest } }))
    if (res.updatedFiles.length > 0) applyChangesetToOpenFile(res.updatedFiles)
    if (res.manifest.files.some(f => f.kind !== 'modified')) scheduleFileRefresh(0)
    // One decision can change whether an earlier change still stands
    void get().loadThread(threadId, { refresh: true })
    void get().loadList()
  }

  return {
    workspaceKey: null,
    plansOpen: false,
    plans: [],
    threads: [],
    listLoaded: false,
    listError: null,
    live: {},
    selections: {},
    letters: {},
    drafts: {},
    ...CLOSED,

    bindWorkspace: key => {
      if (get().workspaceKey === key) return
      listController?.abort()
      loadController?.abort()
      for (const c of turnControllers.values()) c.abort()
      turnControllers.clear()
      set({ ...CLOSED, workspaceKey: key, plans: [], threads: [], listLoaded: false, listError: null, live: {}, selections: {}, letters: {}, drafts: key === null ? {} : readDrafts(key) })
    },

    setPlansOpen: plansOpen => {
      set({ plansOpen })
      // The panel itself reloads the list and the open thread when it appears
      const { runId } = get()
      if (plansOpen && runId) patchLive(runId, t => ({ ...t, unseen: 0 }))
    },

    loadList: async () => {
      listController?.abort()
      const controller = new AbortController()
      listController = controller
      try {
        const [plans, threads] = await Promise.all([listPlans(controller.signal), listPlanThreads(controller.signal)])
        if (!controller.signal.aborted) set({ plans, threads, listLoaded: true, listError: null })
      } catch (err) {
        if (controller.signal.aborted) return
        set({ listLoaded: true, listError: isAbortError(err) ? 'Loading plans took too long.' : message(err, 'Could not load your plans.') })
      }
    },

    openThread: id => {
      set({ ...CLOSED, runId: id })
      patchLive(id, t => ({ ...t, unseen: 0 }))
      void get().loadThread(id)
    },

    closeThread: () => {
      set(CLOSED)
      void get().loadList()
    },

    openPlan: async path => {
      const existing = get().threads.find(t => t.docs.includes(path)) // most recently used first
      if (existing) get().openThread(existing.id)
      else await get().startThread(path)
    },

    startThread: async (path, opts) => {
      const key = get().workspaceKey
      try {
        const info = await createPlanThread([path], opts?.chat)
        if (get().workspaceKey !== key) return
        set(s => ({ threads: [info, ...s.threads] }))
        if (opts?.draft) get().setDraft(info.id, opts.draft)
        get().openThread(info.id)
        void get().loadList() // replaces a listing that was read before the thread existed
      } catch (err) {
        toast.error(message(err, 'Could not start a planning thread.'))
      }
    },

    loadThread: async (id, opts) => {
      loadController?.abort()
      const controller = new AbortController()
      loadController = controller
      patchLive(id, t => ({ ...t, loading: true, error: opts?.refresh ? t.error : null }))
      try {
        const detail = await getPlanThread(id, controller.signal)
        if (controller.signal.aborted) return
        patchInfo(detail.info)
        patchLive(id, t => ({ ...t, turns: t.running ? t.turns : detail.turns, loaded: true, loading: false }))
        if (get().runId === id) set({ changesets: Object.fromEntries(detail.changesets.map(c => [c.id, c])) })
      } catch (err) {
        if (controller.signal.aborted) {
          patchLive(id, t => ({ ...t, loading: false }))
          return
        }
        patchLive(id, t => ({ ...t, loading: false, loaded: true, error: t.error ?? message(err, 'Could not load this thread.') }))
      }
    },

    updateThread: async (id, patch) => {
      const before = get().threads.find(t => t.id === id)
      if (!before) return
      patchInfo({ ...before, ...patch })
      try {
        const saved = await updatePlanThread(id, patch)
        patchInfo({ ...before, docs: saved.docs, keepUpdated: saved.keepUpdated })
        void get().loadList()
      } catch (err) {
        patchInfo(before)
        toast.error(message(err, 'Could not change this thread.'))
      }
    },

    deleteThread: async id => {
      try {
        await deletePlanThread(id)
      } catch (err) {
        toast.error(message(err, 'Could not delete this thread.'))
        return false
      }
      get().setDraft(id, '')
      for (const key of Object.keys(get().drafts)) if (key.startsWith(interviewDraftPrefix(id))) get().setDraft(key, '')
      set(s => ({ threads: s.threads.filter(t => t.id !== id), live: without(s.live, id), ...(s.runId === id ? CLOSED : {}) }))
      return true
    },

    setDraft: (id, text) => {
      set(s => ({ drafts: text ? { ...s.drafts, [id]: text.slice(0, MAX_DRAFT_CHARS) } : without(s.drafts, id) }))
      writeDrafts(get().workspaceKey, get().drafts)
    },

    setSelection: (id, text) => set(s => ({ selections: { ...s.selections, [id]: text } })),

    setLetter: (id, letter) => set(s => ({ letters: letter ? { ...s.letters, [id]: letter } : without(s.letters, id) })),

    openPlanWithLetter: async letter => {
      const key = get().workspaceKey
      await get().loadList()
      if (get().workspaceKey !== key) return true
      if (get().listError) throw new Error(get().listError ?? '')
      const plan = get().plans.find(p => p.status.toLowerCase() !== 'dropped' && p.chapters.includes(letter.chapter))
      if (!plan) return false
      await get().openPlan(plan.path)
      const { runId } = get()
      if (runId && get().threads.find(t => t.id === runId)?.docs.includes(plan.path)) get().setLetter(runId, letter)
      return true
    },

    sendTurn: async (id, text, mode, chapter) => {
      const harness = planHarness(useSettingsStore.getState().settings?.default_harness)
      const trimmed = text.trim()
      const letter = mode === 'revise' ? get().letters[id] : undefined
      const drafting = mode === 'draft' || mode === 'redraft'
      const ready = drafting ? Boolean(chapter && (harness || mode === 'draft'))
        : Boolean(harness && (trimmed || mode === 'interview' || letter))
      if (!ready || get().live[id]?.running) return false
      const key = get().workspaceKey
      const keepUpdated = get().threads.find(t => t.id === id)?.keepUpdated ?? true
      const placeholder = mode === 'interview' ? INTERVIEW_REQUEST
        : letter ? `Revise the plan from the review letter on ${letter.chapter}.`
          : mode === 'redraft' ? `Write a new version of ${chapter} from its plan.` : `Draft ${chapter} from its plan.`
      const selectedText = get().selections[id] ?? null
      const controller = new AbortController()
      turnControllers.set(id, controller)
      patchLive(id, t => ({
        ...t, running: true, pending: { message: trimmed || placeholder, selectedText }, streamText: '', streamThinking: '', tools: [],
        status: 'Sending…', warning: null, error: null,
      }))
      get().setSelection(id, null)
      const openFile = openFileForTurn()
      let ok = false
      const error = await streamThreadTurn({
        ownerId: id,
        writes: mode === 'answers' ? keepUpdated : mode !== 'discuss' && mode !== 'interview',
        signal: controller.signal,
        isCurrent: () => get().workspaceKey === key,
        send: (onEvent, signal) => sendPlanTurn(id, {
          message: trimmed,
          mode,
          harness: harness ?? 'none',
          chapter,
          reviewRun: letter?.reviewRun,
          selectedText,
          ...openFile,
        }, onEvent, signal),
        onEvent: event => {
          if (event.kind === 'changeset' && get().runId === id) {
            set(s => ({ changesets: { ...s.changesets, [event.changeset.id]: event.changeset } }))
          }
          if (event.kind === 'changeset' && event.changeset.files.some(f => f.kind !== 'modified')) scheduleFileRefresh(0)
          if (event.kind === 'done') {
            ok = event.turn?.status !== 'failed'
            // Kept after a failed or stopped turn, so it can be sent again
            if (letter && event.turn?.status === 'ok' && get().letters[id] === letter) get().setLetter(id, null)
            if (!get().plansOpen || get().runId !== id) patchLive(id, t => ({ ...t, unseen: t.unseen + 1 }))
          }
          patchLive(id, t => applyThreadEvent(t, event))
        },
      })
      if (turnControllers.get(id) === controller) turnControllers.delete(id)
      if (get().workspaceKey !== key) return false
      patchLive(id, t => ({
        ...t, running: false, status: null, pending: null, streamText: '', streamThinking: '', tools: [], error: error ?? t.error,
        // The stored turn shows its own warning, also after a reload
        warning: t.turns.at(-1)?.warning ? null : t.warning,
      }))
      if (get().runId === id) void get().loadThread(id, { refresh: true })
      void get().loadList()
      return ok && error === null
    },

    stopTurn: async id => {
      const streaming = get().live[id]?.running ?? false
      patchLive(id, t => ({ ...t, status: 'Stopping…' }))
      try {
        const wasRunning = await stopPlanThread(id)
        if (!streaming) void get().loadThread(id, { refresh: true }) // started before this page was loaded
        if (wasRunning) return // the stream ends with the stopped turn
      } catch (err) {
        console.warn('[plans] stop request failed; dropping the stream', err)
      }
      turnControllers.get(id)?.abort()
    },

    resolveChangeset: async (csId, req) => {
      const id = get().runId
      if (id) applyDecision(id, await resolveChangesetApi(csId, req, id))
    },

    editChangesetHunk: async (csId, req) => {
      const id = get().runId
      if (id) applyDecision(id, await editHunkApi(csId, req, id))
    },

    showProposedChange: path => openChangedFile(path, revealProposedIn => set({ revealProposedIn })),
    clearReveal: () => set({ revealProposedIn: null }),
    setOpenChangesetId: (openChangesetId, hunk) => set({ openChangesetId, openChangesetHunk: openChangesetId ? hunk ?? null : null }),
  }
})

// Plans belong to the linked folder. Nothing is bound until the settings say which one that is.
function bindToSettings() {
  const { settings } = useSettingsStore.getState()
  if (settings) usePlanThreadStore.getState().bindWorkspace(normalizeWorkspaceKey(settings.linked_workspace_dir))
}
bindToSettings()
useSettingsStore.subscribe(bindToSettings)
