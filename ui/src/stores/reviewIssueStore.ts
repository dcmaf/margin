import { create } from 'zustand'
import type { Editor } from '@tiptap/core'
import { rangeHoldsQuote, resolveAnchorInContext, resolveIssueAnchor } from '../lib/anchorResolver'
import { hasSeveralLocations } from '../lib/reviewIssueDecorations'
import { resolveCut, type CutContext } from '../lib/reviewCut'
import { normalizeWorkspaceKey } from '../lib/sessionRestoration'
import { adoptLegacyState, adoptLegacyThreads, legacyRunId, takeLegacyPatches } from '../lib/legacyReviewState'
import { useSettingsStore } from './settingsStore'
import {
  anchorRange,
  hasSuggestion,
  isCut,
  priorVersions,
  issueAnchors,
  issueFromApi,
  issuesFromApi,
  migrateStoredIssues,
  pathsMatch,
  withPrimarySpan,
  withRenamedFile,
  withVersion,
} from '../lib/reviewIssueMigration'
import {
  continueRun as continueRunApi,
  deleteRun as deleteRunApi,
  funnelFromApi,
  getRun,
  patchIssue,
  prioritizeSuggestion,
  promoteHeld as promoteHeldApi,
  ReviewApiError,
  ReviewNotImplementedError,
  type CapabilityProfile,
  type IssuePatch,
  type ReviewFunnel,
  type ReviewTemplateInfo,
  type ReviewTier,
  type RunDetail,
  type RunMeta,
  type RunTemplateRef,
} from '../lib/reviewApi'
import { createPatchQueue, type QueuedPatch } from '../lib/reviewPatchQueue'
import { sanitizeScopePrefsMap, type ScopePrefs } from '../lib/reviewScope'
import { isClosedIssue } from '../lib/queueView'
import { nextHeldToPromote, PROMOTE_TOP_COUNT } from '../lib/reviewQueue'
import { asRecord, readBoolean, readOptionalString, readString, readStringArray } from '../lib/reviewJson'
import { useEditorStore } from './editorStore'

export { withReviewAlternatives } from '../lib/reviewIssueMigration'

export interface ReviewSourceRef {
  file: string
  excerpt?: string
  line_hint?: number
}

export type IssueKind = 'span' | 'passage' | 'chapter' | 'cross_file'
export type IssueStatus =
  | 'pending'
  | 'in_discussion'
  | 'applied'
  | 'resolved'
  | 'dismissed'
  | 'stale'
  /** The text it points at was changed by another thread. */
  | 'affected'
export type IssueSeverity = 'minor' | 'major' | 'critical'
export type IssuePlacement = 'queue' | 'held'
export type IssueOrigin = 'review' | 'mechanical' | 'thread' | 'author'
/** What a suggestion says to do: use new words, take the words out, or decide something first. */
export type SuggestionAction = 'replace' | 'cut' | 'discuss'
export type AnchorRole = 'primary' | 'occurrence' | 'evidence'

export interface IssueAnchorScene {
  heading: string
  startLine: number
  endLine: number
}

/** A suggestion written for one location only; its span may take in neighbouring words. */
export interface LocationSuggestion {
  replacement: string
  prefix: string
  exactQuote: string
  suffix: string
}

/** Where an issue points. The first anchor is the primary one, mirrored by the legacy span fields. */
export interface IssueAnchor {
  file: string
  prefix: string
  exactQuote: string
  suffix: string
  /** Fallback when the quote is gone: the scene it lived in */
  scene?: IssueAnchorScene
  /** Resolved range in the open file, for anchors after the first (the first uses `ReviewIssue.range`). */
  range?: { from: number; to: number } | null
  role?: AnchorRole
  /** Character offset in the file (mechanical findings), when the backend sends it. */
  offset?: number
  /** The author chose to keep this location as it is (a repetition's strongest use). */
  kept?: boolean
  /** The author's answer to "Which is right?" for a conflict: this passage stays (also `kept`). */
  right?: boolean
  /** A fix written for this location alone (Suggest on its row); accepting it leaves the issue open. */
  suggestion?: LocationSuggestion
}

/** What Margin counted for a mechanical finding (repetition, rhythm): the count and where it flags. */
export interface IssueMetric {
  kind?: string
  count?: number
  threshold?: number
}

export type RiskLevel = 'low' | 'medium' | 'high'

/** The words that already say what a passage restates, and whether Margin found them in that file. */
export interface Restated {
  file: string
  exactQuote: string
  found: boolean
}

export interface IssueResolution {
  note: string
  changesetIds: string[]
  at: string
}

export interface ReviewIssue {
  id: string
  /** Legacy mirror of `anchors[0].file`. */
  chapter: string
  category: string
  diagnosis: string
  /** Legacy mirror of the primary anchor, read by the popover's Accept / Regenerate / Refine. */
  prefix: string
  exact_quote: string
  suffix: string
  suggested_replacement: string
  status: IssueStatus
  range?: { from: number; to: number } | null
  lastTelemetryLog?: any | null
  source_ref?: ReviewSourceRef | string | null
  /** Every suggestion offered for this issue, oldest first; absent until the first revision. */
  history?: SuggestionVersion[]
  historyIndex?: number
  // Phase 3 (design 5.1). Optional so legacy issues and hand-built test issues still type-check;
  // everything loaded through `normalizeIssue` has them filled.
  runId?: string | null
  kind?: IssueKind
  /** Short label for the queue */
  title?: string
  /** Letter section the issue came from */
  group?: string
  severity?: IssueSeverity
  /** 1..N from Margin's ranking */
  priority?: number
  anchors?: IssueAnchor[]
  /** Passage / chapter issues: prose describing the fix */
  suggestionNote?: string
  /** Absent on older runs, where every suggestion is a replacement. */
  suggestionAction?: SuggestionAction
  /** Why the suggestion works or, for `discuss`, what has to be decided first. */
  suggestionReason?: string
  /** Why no suggestion could be written. */
  suggestionError?: string
  /** What kind of fix it is (`stock_phrase`, `restated`, …), as the suggestion's writer put it. */
  change?: string
  restates?: Restated
  /** How safe the suggestion is to apply without a closer look, and what decided it. */
  risk?: RiskLevel
  riskReasons?: string[]
  /** The author's own level, used instead of `risk`. */
  riskOverride?: RiskLevel | null
  /** The text beside an applied cut: how its place is found after a reload. */
  cutContext?: CutContext | null
  placement?: IssuePlacement
  origin?: IssueOrigin
  resolution?: IssueResolution | null
  newFromThread?: string | null
  /** The thread discussing this issue (Phase 3b), set by the backend on its first turn. */
  threadId?: string | null
  /** Ranking extras (all optional): findings merged into this one, and why it was held. */
  mergedIds?: string[]
  heldReason?: string
  /** Mechanical findings: the template section and metric that produced them. */
  section?: string
  metric?: string
  /** Mechanical findings: the count behind the issue and the threshold it was flagged at. */
  metricInfo?: IssueMetric
  /** Parent issue id when created mid-thread or split from another thread (design 5.1, 7.4). */
  parentIssueId?: string | null
  /** Thread issue id whose accepted changeset rewrote this issue's anchor (design 7.3). */
  affectedByIssueId?: string | null
}

/** Where a suggestion applies; a regenerated suggestion may cover different words. */
export interface IssueSpan {
  prefix: string
  exact_quote: string
  suffix: string
}

/** One suggestion in an issue's history, with the span it replaces. */
export interface SuggestionVersion extends IssueSpan {
  suggested_replacement: string
  /** 'alternative' is another option the review kept, in the model's order after its pick. */
  source: 'original' | 'alternative' | 'regenerate' | 'refine'
  guidance?: string
  /** Absent for a replacement. */
  action?: 'cut'
  reason?: string
}

/**
 * A Regenerate/Refine request still running for an issue, 'write' while the review writes its first
 * suggestion, or 'ready' once its result arrived
 * while the issue's dialog was closed and the author has not looked at it yet.
 */
export type RevisionStatus = 'regenerate' | 'refine' | 'write' | 'ready'

/** Oldest suggestions are dropped beyond this, but the original is always kept. */
export const MAX_SUGGESTION_HISTORY = 20

/** Idle time before queued issue changes are PATCHed to the run. */
export const PATCH_DEBOUNCE_MS = 800

export interface ReviewPanelCollapse {
  letter: boolean
  held: boolean
}

export interface RunStartInfo {
  runId: string
  tier: ReviewTier | null
  notes: string[]
  template: RunTemplateRef | null
}

export interface PromoteOutcome {
  status: 'promoted' | 'not_available' | 'failed'
  /** Why it failed or, for a promoted finding, why it has no suggestion. */
  message?: string
}

export interface ContinueOutcome {
  status: 'done' | 'failed'
  message?: string
}

export interface ReviewState {
  issues: ReviewIssue[]
  selectedIssueId: string | null
  /** Which of the selected issue's locations (anchor index) the popover and navigator are on. */
  selectedAnchorIndex: number
  selectedCategory: string | null
  isReviewing: boolean
  reviewProgress: string | null
  reviewError: string | null
  maxIssues: number
  promptInput: string
  activeWorkspaceKey: string | null
  isReviewModeActive: boolean
  reviewAuthorGoal: string | null
  reviewContextFiles: string[]
  reviewReferenceChapters: string[]
  reviewThinkingText: string
  reviewPrompt: string | null
  reviewLogId: string | null
  lastReviewTelemetryLog: any | null
  reviewSessionId: string | null
  /** By issue id; not persisted, since a reload drops the requests themselves. */
  revisionStatus: Record<string, RevisionStatus>

  /** Bumped by the selection menu's "+ Note" to put the cursor in the selection router's note box. */
  noteFocusRequest: number
  requestNoteFocus: () => void

  // Run (persisted by the backend; only the open run id is kept locally)
  activeRunId: string | null
  runMeta: RunMeta | null
  runTier: ReviewTier | null
  runNotes: string[]
  runTemplate: RunTemplateRef | null
  /** Held findings (design 9.3): never decorated, promoted on demand. */
  held: ReviewIssue[]
  /** The letter (design 4.3). */
  summaryMarkdown: string | null
  funnel: ReviewFunnel | null
  isLoadingRun: boolean
  /** Held issue ids with a Promote request in flight. */
  promotingIds: Record<string, true>
  /** True while issue changes have not reached the backend yet (queued, in flight or retrying). */
  unsavedPatches: boolean
  /** The run a Continue request is streaming for. */
  continuingRunId: string | null
  /** An issue the panel asked to write a suggestion for; the popover runs Regenerate for it once open. */
  writeRequestId: string | null

  // Review setup (UI state; template list and capabilities are fetched, not persisted)
  selectedTemplateId: string | null
  scopePrefs: Record<string, ScopePrefs>
  panelCollapse: ReviewPanelCollapse
  /** "Edit for this run" text from Preview prompt; cleared once a run starts. */
  promptOverride: string | null
  /** Scenes chosen for the Scenes scope; file-specific, so not persisted. */
  selectedScenes: number[]
  templates: ReviewTemplateInfo[]
  templatesTier: ReviewTier | null
  capabilities: CapabilityProfile | null

  // Actions
  setIsReviewModeActive: (active: boolean) => void
  setPromptInput: (prompt: string) => void
  setReviewPrompt: (prompt: string | null) => void
  setReviewLogId: (id: string | null) => void
  setLastReviewTelemetryLog: (log: any | null) => void
  setReviewSessionId: (id: string | null) => void
  setMaxIssues: (n: number) => void
  setReviewAuthorGoal: (goal: string | null) => void
  setReviewContextFiles: (files: string[]) => void
  setReviewReferenceChapters: (files: string[]) => void
  setReviewThinkingText: (text: string) => void
  setSelectedCategory: (cat: string | null) => void
  setSelectedIssueId: (id: string | null) => void
  /** Selects an issue at one of its locations (multi-location issues: repetition, continuity). */
  selectIssueLocation: (id: string, anchorIndex: number) => void
  /** Marks one location as kept on purpose (or not), saved with the run. */
  setLocationKept: (id: string, anchorIndex: number, kept: boolean) => void
  /** Marks one side of a conflict as right (kept as it is), or clears the choice with null. */
  chooseRightLocation: (id: string, anchorIndex: number | null) => void
  /** Stores (or with null clears) the suggestion written for one location. */
  setLocationSuggestion: (id: string, anchorIndex: number, suggestion: LocationSuggestion | null) => void
  setRevisionStatus: (id: string, status: RevisionStatus | null) => void
  /** The review has started writing suggestions for these issues. */
  startWriting: (ids: string[]) => void
  /** One suggestion is finished: takes its result (null when nothing was saved for it). */
  finishWriting: (id: string, incoming: ReviewIssue | null) => void
  /** The review has ended: whatever it hadn't written offers "Write suggestion" instead. */
  stopWriting: () => void
  setIssues: (issues: ReviewIssue[]) => void
  addIssues: (issues: ReviewIssue[]) => void
  resolveIssue: (id: string, status: IssueStatus) => void
  /** Marks an issue resolved from its thread, with the author's optional note (design 6.1). */
  resolveIssueWithNote: (id: string, note: string, changesetIds?: string[]) => void
  /** Applies re-anchor status transitions (`applied`, `affected`, `stale`) after an accepted changeset (design 7.3). */
  applyReanchorTransitions: (
    transitions: ReadonlyArray<{ issueId: string; status: IssueStatus; affectedByIssueId?: string | null }>
  ) => void
  /** Takes the backend's newer copy of an issue (a thread turn or a new issue from a selection). */
  applyServerIssue: (issue: ReviewIssue) => void
  /** Takes in a recounted issue: fresh occurrences, count and title replace the old ones. */
  applyRecount: (issue: ReviewIssue) => void
  /** Takes the statuses the backend set when it applied or undid fixes; it has them already, so nothing is sent. */
  applyFixResults: (issues: ReviewIssue[]) => void
  /** Takes the level the backend gave a new wording, if that wording is still the one shown. */
  applyServerRisk: (runId: string, incoming: ReviewIssue) => void
  /** The author's own risk level for an issue; null goes back to Margin's. */
  setRiskOverride: (id: string, level: RiskLevel | null) => void
  updateIssueReplacement: (
    id: string,
    newReplacement: string,
    telemetryLog?: any | null,
    span?: IssueSpan
  ) => void
  /** Appends a regenerated or refined suggestion to the history and makes it current. */
  addSuggestionVersion: (
    id: string,
    version: SuggestionVersion,
    telemetryLog?: any | null
  ) => void
  /** Makes an earlier (or later) suggestion from the history current again. */
  selectSuggestionVersion: (id: string, index: number) => void
  /** Marks a cut applied at a point in the text, and saves how to find that point again. */
  applyCut: (id: string, point: { from: number; to: number }, context: CutContext) => void
  /** The cut words are back in the text (Revert or undo). */
  restoreCut: (id: string, range: { from: number; to: number }) => void
  updateIssueRange: (id: string, range: { from: number; to: number } | null) => void
  /** Range of an anchor after the first; index 0 is the same as `updateIssueRange`. */
  updateAnchorRange: (id: string, index: number, range: { from: number; to: number } | null) => void
  clearAllIssues: () => void
  clearChapterIssues: (chapter: string) => void
  setIsReviewing: (val: boolean) => void
  setReviewProgress: (msg: string | null) => void
  setReviewError: (err: string | null) => void

  // Runs
  beginRun: (info: RunStartInfo) => void
  /** The final SSE event names the run; adopt it if no `run` event did. */
  attachRunId: (runId: string) => void
  addHeld: (issues: ReviewIssue[]) => void
  setSummaryMarkdown: (markdown: string | null) => void
  setFunnel: (funnel: ReviewFunnel | null) => void
  addRunNote: (note: string) => void
  loadRun: (runId: string) => Promise<boolean>
  /** Opens an older run from the run picker. */
  openRun: (runId: string) => Promise<boolean>
  deleteRunById: (runId: string) => Promise<void>
  /** Marks a run as saved by the backend: its issues no longer need a local copy. */
  setWriteRequestId: (id: string | null) => void
  markRunSaved: (runId: string) => void
  /** Checks the backend holds the run; if it does not, the issues stay local and unlinked from it. */
  verifyRunSaved: (runId: string) => Promise<boolean>
  /** Resumes a stopped harness run (design 10.3) and merges what it finds. */
  continueRun: (runId: string) => Promise<ContinueOutcome>
  promoteHeld: (issueId: string) => Promise<PromoteOutcome>
  /** "Promote top 5": moves the highest-ranked held findings into the queue. */
  promoteNextHeld: (count?: number) => Promise<PromoteOutcome & { promoted: number }>
  flushIssuePatches: (opts?: { keepalive?: boolean }) => Promise<void>

  // Setup
  setSelectedTemplateId: (id: string | null) => void
  setScopePrefs: (templateId: string, prefs: ScopePrefs) => void
  setPanelCollapsed: (section: keyof ReviewPanelCollapse, collapsed: boolean) => void
  setPromptOverride: (text: string | null) => void
  setSelectedScenes: (indexes: number[]) => void
  setTemplates: (templates: ReviewTemplateInfo[], tier: ReviewTier | null) => void
  setCapabilities: (profile: CapabilityProfile | null) => void

  // Persistence & Document synchronization
  setActiveWorkspaceKey: (key: string) => void
  restoreReviewState: (workspaceKey?: string | null) => void
  saveReviewState: () => void
  handleDocumentRename: (oldPath: string, newPath: string) => void
  handleDocumentDelete: (deletedPath: string) => void
  reanchorActiveIssues: (editor: Editor, activeFilePath: string) => void
}

const DEFAULT_COLLAPSE: ReviewPanelCollapse = { letter: false, held: true }

function getStorageKey(workspaceKey?: string | null): string {
  const normKey = normalizeWorkspaceKey(workspaceKey)
  return `margin-review-state::${normKey}`
}

function liveEditor(): Editor | null {
  return typeof window !== 'undefined' ? window.__marginEditor ?? null : null
}

function syncLiveDecorations() {
  liveEditor()?.commands.syncReviewDecorations?.()
}

/** Runs the backend has confirmed it holds (loaded or verified), so their issues need no local copy. */
const savedRunIds = new Set<string>()

function unsentPatchesKey(workspaceKey?: string | null): string {
  const norm = workspaceKey ? normalizeWorkspaceKey(workspaceKey) : ''
  return norm ? `margin-review-unsent-patches:${norm}` : 'margin-review-unsent-patches'
}

let activeUnsentWorkspace = ''

function saveUnsentPatches(entries: QueuedPatch[]) {
  const key = unsentPatchesKey(activeUnsentWorkspace)
  try {
    if (entries.length === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(entries))
  } catch (e) {
    console.warn('Failed to persist unsent review changes:', e)
  }
}

function patchEntries(items: unknown[]): QueuedPatch[] {
  const entries: QueuedPatch[] = []
  for (const item of items) {
    const rec = asRecord(item)
    const runId = readOptionalString(rec.runId)
    const issueId = readOptionalString(rec.issueId)
    if (runId && issueId) entries.push({ runId, issueId, patch: asRecord(rec.patch) as IssuePatch })
  }
  return entries
}

function loadUnsentPatches(): QueuedPatch[] {
  const key = unsentPatchesKey(activeUnsentWorkspace)
  try {
    const raw = localStorage.getItem(key)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return Array.isArray(parsed) ? patchEntries(parsed) : []
  } catch (e) {
    console.warn('Failed to read unsent review changes:', e)
    return []
  }
}

/** A run that no longer exists, or a patch the backend rejects outright, will never succeed. */
function isPermanentPatchError(err: unknown): boolean {
  return err instanceof ReviewApiError && (err.status === 404 || err.status === 400 || err.status === 422)
}

const patchQueue = createPatchQueue({
  delayMs: PATCH_DEBOUNCE_MS,
  send: async (runId, issueId, patch, opts) => {
    const saved = await patchIssue(runId, issueId, patch, opts)
    if (saved && patch.suggestedReplacement !== undefined) useReviewIssueStore.getState().applyServerRisk(runId, saved)
  },
  onError: (err, runId, issueId) => {
    console.warn(`Could not save review change for ${issueId} in run ${runId}:`, err)
  },
  shouldRetry: err => !isPermanentPatchError(err),
  persist: saveUnsentPatches,
  onUnsavedChange: unsaved => {
    useReviewIssueStore.setState({ unsavedPatches: unsaved })
  },
})

// Unload safety net: send pending issue changes with keepalive (GEMINI 5.4)
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    void patchQueue.flush({ keepalive: true })
  })
}

/** Queues a PATCH for an issue that belongs to a backend run; local-only issues are skipped. */
function queuePatch(issue: ReviewIssue | undefined, patch: IssuePatch) {
  if (!issue?.runId) return
  patchQueue.enqueue(issue.runId, issue.id, patch)
}

function spanPatch(issue: ReviewIssue): IssuePatch {
  return {
    suggestedReplacement: issue.suggested_replacement,
    anchors: issueAnchors(issue),
    ...(issue.history ? { history: issue.history } : {}),
    ...(issue.historyIndex !== undefined ? { historyIndex: issue.historyIndex } : {}),
    ...(issue.risk ? { riskOverride: issue.riskOverride ?? null } : {}),
    ...(issue.suggestionAction
      ? { suggestionAction: issue.suggestionAction, suggestionReason: issue.suggestionReason ?? null }
      : {}),
  }
}

/** `incoming` is still about the wording on screen: a level for an earlier wording says nothing about this one. */
function sameWording(issue: ReviewIssue, incoming: ReviewIssue, runId: string): boolean {
  return issue.id === incoming.id && issue.runId === runId &&
    issue.suggested_replacement === incoming.suggested_replacement && issue.exact_quote === incoming.exact_quote &&
    issue.suggestionAction === incoming.suggestionAction
}

/** A finished suggestion, taken from the backend's copy of the issue; the author's own changes stay. */
function withServerSuggestion(existing: ReviewIssue, incoming: ReviewIssue): ReviewIssue {
  const mine = existing.anchors ?? []
  const anchors = incoming.anchors?.map((a, i) => ({
    ...a,
    ...(mine[i]?.range ? { range: mine[i].range } : {}),
    ...(mine[i]?.kept ? { kept: true } : {}),
    ...(mine[i]?.right ? { right: true } : {}),
  }))
  return {
    ...withPrimarySpan(existing, incoming),
    ...(anchors ? { anchors } : {}),
    suggested_replacement: incoming.suggested_replacement,
    history: incoming.history,
    historyIndex: incoming.historyIndex,
    suggestionAction: incoming.suggestionAction,
    suggestionReason: incoming.suggestionReason,
    suggestionError: incoming.suggestionError,
    change: incoming.change,
    restates: incoming.restates,
    risk: incoming.risk,
    riskReasons: incoming.riskReasons,
    riskOverride: incoming.riskOverride,
    range: null,
  }
}

/**
 * localStorage keeps UI state only (design 12). Issues stay local just for queues that have no
 * backend run (older backend, or a payload saved before Phase 3), so nothing is lost.
 */
function persistState(state: ReviewState) {
  try {
    const key = getStorageKey(state.activeWorkspaceKey)
    const ui = {
      selectedCategory: state.selectedCategory,
      promptInput: state.promptInput,
      maxIssues: state.maxIssues,
      activeRunId: state.activeRunId,
      selectedTemplateId: state.selectedTemplateId,
      scopePrefs: state.scopePrefs,
      panelCollapse: state.panelCollapse,
      reviewAuthorGoal: state.reviewAuthorGoal,
      reviewContextFiles: state.reviewContextFiles,
      reviewReferenceChapters: state.reviewReferenceChapters,
      reviewPrompt: state.reviewPrompt,
      reviewLogId: state.reviewLogId,
      reviewSessionId: state.reviewSessionId,
    }
    // Until the backend is known to have saved the run, the issues stay here as well, so a run
    // that failed to start does not lose them on reload
    const payload = state.activeRunId && savedRunIds.has(state.activeRunId)
      ? ui
      : {
          ...ui,
          issues: state.issues,
          reviewThinkingText: state.reviewThinkingText,
          lastReviewTelemetryLog: state.lastReviewTelemetryLog,
        }
    localStorage.setItem(key, JSON.stringify(payload))
  } catch (e) {
    console.warn('Failed to persist review state:', e)
  }
}

function readCollapse(value: unknown): ReviewPanelCollapse {
  const record = asRecord(value)
  return {
    letter: readBoolean(record.letter, DEFAULT_COLLAPSE.letter),
    held: readBoolean(record.held, DEFAULT_COLLAPSE.held),
  }
}

const EMPTY_RUN = {
  activeRunId: null,
  runMeta: null,
  runTier: null,
  runNotes: [],
  runTemplate: null,
  held: [],
  summaryMarkdown: null,
  funnel: null,
  isLoadingRun: false,
  promotingIds: {},
} satisfies Partial<ReviewState>

function stampRunId(issues: ReviewIssue[], runId: string | null): ReviewIssue[] {
  if (!runId) return issues
  return issues.map(i => (i.runId ? i : { ...i, runId }))
}

/** Merges by id: new items are appended, and an item already present is replaced by the incoming version. */
export function mergeById(current: ReviewIssue[], incoming: ReviewIssue[]): ReviewIssue[] {
  const combined = [...current]
  for (const item of incoming) {
    const at = combined.findIndex(i => i.id === item.id)
    // A resent item is the backend's newer version of the one already held
    if (at === -1) combined.push(item)
    else combined[at] = item
  }
  return combined
}

let runLoadSeq = 0

/** Re-resolves anchors after issues arrive from the backend, then redraws the highlights. */
function reanchorLiveEditor(get: () => ReviewState) {
  const editor = liveEditor()
  const path = useEditorStore.getState().currentFilePath
  if (!editor || editor.isDestroyed || !path) return
  get().reanchorActiveIssues(editor, path)
  editor.commands.syncReviewDecorations?.()
}

function runDetailState(detail: RunDetail, runId: string): Partial<ReviewState> {
  return {
    activeRunId: detail.run.runId || runId,
    runMeta: detail.run,
    runTier: detail.run.tier,
    runNotes: detail.run.notes,
    runTemplate: detail.run.templateId
      ? { id: detail.run.templateId, source: detail.run.templateSource, hash: detail.run.templateHash }
      : null,
    issues: detail.issues,
    held: detail.held,
    summaryMarkdown: detail.summaryMarkdown,
    funnel: null,
    isLoadingRun: false,
    selectedIssueId: null,
  }
}

/**
 * An anchor that can't be re-found keeps its range only while the text there is still its quote.
 * Otherwise (the words were rewritten, e.g. by a thread's change) the range would highlight
 * whatever text moved into that place, so it is cleared and the location reads as edited.
 */
function rangeKey(range: { from: number; to: number }): string {
  return `${range.from}:${range.to}`
}

function keepsRange(editor: Editor, range: { from: number; to: number } | null | undefined, quote: string | undefined): boolean {
  if (!range) return true
  if (!quote?.trim()) return true
  return rangeHoldsQuote(editor, range, quote)
}

/** An applied cut has no words left to search for, only the place they were. */
function reanchorAppliedCut(issue: ReviewIssue, editor: Editor): ReviewIssue | null {
  const range = resolveCut(editor.state.doc, issue)
  const before = issue.range ?? null
  if (range?.from === before?.from && range?.to === before?.to) return null
  return { ...issue, range }
}

/** Primary anchor (index 0) of an issue in the open file: the Phase 1 re-anchor logic. */
function reanchorPrimary(issue: ReviewIssue, editor: Editor): ReviewIssue | null {
  const isApplied = issue.status === 'applied'
  if (isApplied && isCut(issue)) return reanchorAppliedCut(issue, editor)
  const targetQuote = isApplied ? issue.suggested_replacement : issue.exact_quote
  // A repetition's locations share a quote: re-find each only beside its own words
  const resolve = hasSeveralLocations(issue) ? resolveAnchorInContext : resolveIssueAnchor
  const match = resolve(editor, issue.prefix, targetQuote, issue.suffix)
  if (!match) return keepsRange(editor, issue.range, targetQuote) ? null : { ...issue, range: null }
  const rangeChanged = !issue.range || issue.range.from !== match.from || issue.range.to !== match.to
  const statusChanged = issue.status === 'stale'
  if (!rangeChanged && !statusChanged) return null
  return {
    ...issue,
    range: match,
    status: statusChanged ? (isApplied ? 'applied' : 'pending') : issue.status,
  }
}

/** Anchors after the first (occurrences, passage ends, evidence) that lie in the open file. */
function reanchorSecondary(issue: ReviewIssue, editor: Editor, path: string): ReviewIssue | null {
  if (!issue.anchors || issue.anchors.length < 2) return null
  let changed = false
  const several = hasSeveralLocations(issue)
  const resolve = several ? resolveAnchorInContext : resolveIssueAnchor
  // Two occurrences never share a place: an edited one must not land on a use another one holds
  const claimed = new Set<string>(several && issue.range ? [rangeKey(issue.range)] : [])
  const anchors = issue.anchors.map((a, index) => {
    if (index === 0 || !pathsMatch(a.file, path)) return a
    const found = resolve(editor, a.prefix, a.exactQuote, a.suffix)
    const match = found && !claimed.has(rangeKey(found)) ? found : null
    const kept = !match && a.range && !claimed.has(rangeKey(a.range)) && keepsRange(editor, a.range, a.exactQuote)
    const range = match ?? (kept ? a.range : null)
    if (several && range) claimed.add(rangeKey(range))
    if (!match) {
      if (kept) return a
      changed = changed || Boolean(a.range)
      return a.range ? { ...a, range: null } : a
    }
    if (a.range && a.range.from === match.from && a.range.to === match.to) return a
    changed = true
    return { ...a, range: match }
  })
  return changed ? { ...issue, anchors } : null
}

function reanchorIssue(issue: ReviewIssue, editor: Editor, path: string): ReviewIssue | null {
  const primaryFile = issueAnchors(issue)[0]?.file || issue.chapter
  const primary = pathsMatch(primaryFile, path) ? reanchorPrimary(issue, editor) : null
  const secondary = reanchorSecondary(primary ?? issue, editor, path)
  return secondary ?? primary
}

type StoreGet = () => ReviewState
type StoreSet = (partial: Partial<ReviewState> | ((state: ReviewState) => Partial<ReviewState>)) => void

/** The backend has no such run: keep its findings on screen, but stop linking and saving them to it. */
function unlinkMissingRun(runId: string, get: StoreGet, set: StoreSet) {
  const unlink = (list: ReviewIssue[]) => list.map(i => ({ ...i, runId: null }))
  set(state => ({ activeRunId: null, issues: unlink(state.issues), held: unlink(state.held) }))
  patchQueue.discardRun(runId)
  persistState(get())
}

/**
 * Merges one event of a Continue stream into the open run. The stream opens with its own `run`
 * event (which must not reset the run), then `issues` / `held` / `funnel` / `letter` / `complete`.
 */
function applyContinueEvent(
  runId: string,
  status: string,
  data: Record<string, unknown>,
  get: StoreGet,
  set: StoreSet
) {
  if (get().activeRunId !== runId) return
  const opts = { fallbackFile: get().runMeta?.target ?? '', fallbackRunId: runId }
  switch (status) {
    case 'run':
      set(state => (state.runMeta ? { runMeta: { ...state.runMeta, status: 'running' } } : {}))
      return
    case 'issues': {
      const incoming = stampRunId(issuesFromApi(data.issues, opts), runId)
      get().addIssues(incoming)
      return
    }
    case 'held':
      get().addHeld(stampRunId(issuesFromApi(data.held, opts), runId))
      return
    case 'suggestions':
      get().startWriting(readStringArray(data.issue_ids))
      return
    case 'suggestion':
      get().finishWriting(readString(data.issue_id), issueFromApi(data.issue, opts))
      return
    case 'funnel':
      set({ funnel: funnelFromApi(data.funnel) })
      return
    case 'letter':
      get().setSummaryMarkdown(readString(data.markdown) || null)
      return
    case 'complete': {
      const final = readOptionalString(data.run_status)
      const next = final === 'stopped' || final === 'failed' ? final : 'complete'
      set(state => (state.runMeta ? { runMeta: { ...state.runMeta, status: next } } : {}))
      const note = readString(data.note)
      if (note) get().addRunNote(note)
      if (Array.isArray(data.notes)) {
        for (const item of data.notes) {
          const text = readString(item)
          if (text) get().addRunNote(text)
        }
      }
      return
    }
    case 'error':
      throw new Error(readString(data.detail) || readString(data.message) || 'Continue failed')
    default:
      return
  }
}

/** The backend has just confirmed that the open folder holds this run, so its older state belongs here. */
function adoptEarlierState(runId: string, workspaceKey: string | null) {
  if (!workspaceKey) return
  adoptLegacyThreads(runId, workspaceKey)
  const patches = patchEntries(takeLegacyPatches(runId))
  if (patches.length > 0) patchQueue.restore(patches)
}

/** After an update: if the state saved under the old shared label is about a run in this folder, restore it. */
async function restoreLegacyState(workspaceKey: string) {
  const runId = legacyRunId()
  if (!runId) return
  try {
    await getRun(runId)
  } catch (err) {
    console.info('[review] the earlier review state is not from this folder, or could not be checked:', err)
    return
  }
  const store = useReviewIssueStore.getState()
  // The author may have switched folders or opened a run while this was being checked
  if (store.activeWorkspaceKey !== workspaceKey || store.activeRunId || store.isReviewing) return
  adoptEarlierState(runId, workspaceKey) // first: restoring opens the run, which reads its tabs and drafts
  if (adoptLegacyState(runId, getStorageKey(workspaceKey))) store.restoreReviewState(workspaceKey)
}

export const useReviewIssueStore = create<ReviewState>((set, get) => ({
  noteFocusRequest: 0,
  requestNoteFocus: () => set(state => ({ noteFocusRequest: state.noteFocusRequest + 1 })),
  issues: [],
  selectedIssueId: null,
  selectedAnchorIndex: 0,
  selectedCategory: 'all',
  isReviewing: false,
  reviewProgress: null,
  reviewError: null,
  maxIssues: 10,
  promptInput: '',
  activeWorkspaceKey: null,
  isReviewModeActive: false,
  reviewAuthorGoal: null,
  reviewContextFiles: [],
  reviewReferenceChapters: [],
  reviewThinkingText: '',
  reviewPrompt: null,
  reviewLogId: null,
  lastReviewTelemetryLog: null,
  reviewSessionId: null,
  revisionStatus: {},
  ...EMPTY_RUN,
  unsavedPatches: patchQueue.hasUnsaved(),
  continuingRunId: null,
  writeRequestId: null,
  selectedTemplateId: null,
  scopePrefs: {},
  panelCollapse: DEFAULT_COLLAPSE,
  promptOverride: null,
  selectedScenes: [],
  templates: [],
  templatesTier: null,
  capabilities: null,

  setIsReviewModeActive: (active: boolean) => {
    set({ isReviewModeActive: active })
  },

  setPromptInput: (prompt: string) => {
    set({ promptInput: prompt })
    persistState(get())
  },

  setReviewPrompt: (prompt: string | null) => {
    set({ reviewPrompt: prompt })
    persistState(get())
  },

  setReviewLogId: (id: string | null) => {
    set({ reviewLogId: id })
    persistState(get())
  },

  setLastReviewTelemetryLog: (log: any | null) => {
    set({ lastReviewTelemetryLog: log })
    persistState(get())
  },

  setReviewSessionId: (id: string | null) => {
    set({ reviewSessionId: id })
    persistState(get())
  },

  setMaxIssues: (n: number) => {
    const valid = Math.max(1, Math.min(50, n || 10))
    set({ maxIssues: valid })
    persistState(get())
  },

  setReviewAuthorGoal: (goal: string | null) => {
    set({ reviewAuthorGoal: goal })
    persistState(get())
  },

  setReviewContextFiles: (files: string[]) => {
    set({ reviewContextFiles: files })
    persistState(get())
  },

  setReviewReferenceChapters: (files: string[]) => {
    set({ reviewReferenceChapters: files })
    persistState(get())
  },

  setReviewThinkingText: (text: string) => {
    set({ reviewThinkingText: text })
    persistState(get())
  },

  setSelectedCategory: (cat: string | null) => {
    set({ selectedCategory: cat })
    persistState(get())
  },

  setSelectedIssueId: (id: string | null) => {
    const previous = get().selectedIssueId
    const isFinished = (issueId: string | null) => {
      const status = issueId ? get().issues.find(i => i.id === issueId)?.status : undefined
      return status === 'applied' || status === 'resolved' || status === 'dismissed'
    }
    const revisions = get().revisionStatus
    set(state => ({
      selectedIssueId: id,
      selectedAnchorIndex: id === previous ? state.selectedAnchorIndex : 0,
      writeRequestId: state.writeRequestId === id ? id : null,
    }))
    const runId = get().activeRunId
    if (id && id !== previous && runId && revisions[id] === 'write') {
      prioritizeSuggestion(runId, id).catch(err => console.warn('Could not move this suggestion to the front:', err))
    }
    // Opening an issue whose new suggestion was waiting means it has now been seen
    if (id && revisions[id] === 'ready') {
      get().setRevisionStatus(id, null)
    } else if ((id && revisions[id]) || (previous && revisions[previous]) || isFinished(id) || isFinished(previous)) {
      // Badges hide while their dialog is open, and finished issues show only while open:
      // redraw when one opens or closes
      syncLiveDecorations()
    }
  },

  selectIssueLocation: (id: string, anchorIndex: number) => {
    if (get().selectedIssueId !== id) get().setSelectedIssueId(id)
    if (get().selectedAnchorIndex === anchorIndex) return
    set({ selectedAnchorIndex: Math.max(0, anchorIndex) })
    // The current location is drawn stronger than the issue's other locations
    syncLiveDecorations()
  },

  setLocationKept: (id: string, anchorIndex: number, kept: boolean) => {
    const cur = get().issues.find(i => i.id === id)
    if (!cur) return
    const anchors = issueAnchors(cur)
    if (!anchors[anchorIndex] || Boolean(anchors[anchorIndex].kept) === kept) return
    const next = anchors.map((a, i) => {
      if (i !== anchorIndex) return a
      const copy = { ...a }
      if (kept) copy.kept = true
      else delete copy.kept
      return copy
    })
    set(state => ({ issues: state.issues.map(iss => (iss.id === id ? { ...iss, anchors: next } : iss)) }))
    queuePatch(get().issues.find(i => i.id === id), { anchors: next })
    persistState(get())
    syncLiveDecorations()
  },

  setLocationSuggestion: (id: string, anchorIndex: number, suggestion: LocationSuggestion | null) => {
    const cur = get().issues.find(i => i.id === id)
    if (!cur) return
    const anchors = issueAnchors(cur)
    if (!anchors[anchorIndex] || (!suggestion && !anchors[anchorIndex].suggestion)) return
    const next = anchors.map((a, i) => {
      if (i !== anchorIndex) return a
      const copy = { ...a }
      if (suggestion) copy.suggestion = { ...suggestion }
      else delete copy.suggestion
      return copy
    })
    set(state => ({ issues: state.issues.map(iss => (iss.id === id ? { ...iss, anchors: next } : iss)) }))
    queuePatch(get().issues.find(i => i.id === id), { anchors: next })
    persistState(get())
  },

  chooseRightLocation: (id: string, anchorIndex: number | null) => {
    const cur = get().issues.find(i => i.id === id)
    if (!cur) return
    const anchors = issueAnchors(cur)
    if (anchorIndex !== null && !anchors[anchorIndex]) return
    const next = anchors.map((a, i) => {
      const copy = { ...a }
      if (i === anchorIndex) {
        copy.right = true
        copy.kept = true
      } else if (copy.right) {
        // The earlier answer was kept only because it was right
        delete copy.right
        delete copy.kept
      }
      return copy
    })
    set(state => ({ issues: state.issues.map(iss => (iss.id === id ? { ...iss, anchors: next } : iss)) }))
    queuePatch(get().issues.find(i => i.id === id), { anchors: next })
    persistState(get())
    syncLiveDecorations()
  },

  setRevisionStatus: (id: string, status: RevisionStatus | null) => {
    const current = get().revisionStatus
    if ((current[id] ?? null) === status) return
    const next = { ...current }
    if (status) next[id] = status
    else delete next[id]
    set({ revisionStatus: next })
    // The highlights show this state, so redraw them
    syncLiveDecorations()
  },

  startWriting: (ids: string[]) => {
    if (ids.length === 0) return
    const waiting = Object.fromEntries(ids.map(id => [id, 'write' as const]))
    set(state => ({ revisionStatus: { ...state.revisionStatus, ...waiting } }))
    syncLiveDecorations()
  },

  finishWriting: (id: string, incoming: ReviewIssue | null) => {
    const existing = get().issues.find(i => i.id === id)
    // The author may have written one meanwhile (Refine, or their own words): that one stays
    if (existing && incoming && !hasSuggestion(existing)) {
      const merged = withServerSuggestion(existing, incoming)
      set(state => ({ issues: state.issues.map(iss => (iss.id === id ? merged : iss)) }))
      persistState(get())
      reanchorLiveEditor(get)
    }
    if (get().revisionStatus[id] === 'write') get().setRevisionStatus(id, null)
  },

  stopWriting: () => {
    const left = Object.entries(get().revisionStatus).filter(([, status]) => status !== 'write')
    if (left.length === Object.keys(get().revisionStatus).length) return
    set({ revisionStatus: Object.fromEntries(left) })
    syncLiveDecorations()
  },

  setIssues: (newIssues: ReviewIssue[]) => {
    const runId = get().activeRunId
    // A backend run already chose what to present (design 9.2); only local queues are capped
    const capped = runId ? stampRunId(newIssues, runId) : newIssues.slice(0, get().maxIssues)
    const currentCat = get().selectedCategory
    set({
      issues: capped,
      selectedIssueId: null,
      selectedCategory: currentCat && currentCat !== 'all' ? currentCat : 'all',
    })
    persistState(get())
  },

  addIssues: (newIssues: ReviewIssue[]) => {
    const runId = get().activeRunId
    const stamped = stampRunId(newIssues, runId)
    const heldIncoming = stamped.filter(i => i.placement === 'held')
    const queued = stamped.filter(i => i.placement !== 'held')
    if (heldIncoming.length > 0) get().addHeld(heldIncoming)
    const combined = mergeById(get().issues, queued)
    set({ issues: runId ? combined : combined.slice(0, get().maxIssues) })
    persistState(get())
  },

  resolveIssue: (id: string, status: IssueStatus) => {
    set(state => ({
      issues: state.issues.map(iss => iss.id === id ? { ...iss, status } : iss),
      selectedIssueId: (status === 'applied' || status === 'dismissed') && state.selectedIssueId === id
        ? null
        : state.selectedIssueId,
    }))
    queuePatch(get().issues.find(i => i.id === id), { status })
    persistState(get())
    syncLiveDecorations()
  },

  resolveIssueWithNote: (id: string, note: string, changesetIds: string[] = []) => {
    const resolution = { note: note.trim(), changesetIds, at: new Date().toISOString() }
    set(state => ({
      issues: state.issues.map(iss => iss.id === id ? { ...iss, status: 'resolved' as const, resolution } : iss),
    }))
    queuePatch(get().issues.find(i => i.id === id), { status: 'resolved', resolution })
    persistState(get())
    syncLiveDecorations()
  },

  applyReanchorTransitions: transitions => {
    if (transitions.length === 0) return
    const byId = new Map(transitions.map(t => [t.issueId, t]))
    set(state => ({
      issues: state.issues.map(iss => {
        const tr = byId.get(iss.id)
        if (!tr) return iss
        return {
          ...iss,
          status: tr.status,
          ...(tr.affectedByIssueId !== undefined ? { affectedByIssueId: tr.affectedByIssueId } : {}),
        }
      }),
    }))
    for (const tr of transitions) {
      const updated = get().issues.find(i => i.id === tr.issueId)
      if (updated) queuePatch(updated, { status: tr.status })
    }
    persistState(get())
    syncLiveDecorations()
  },

  applyServerIssue: (incoming: ReviewIssue) => {
    const existing = get().issues.find(i => i.id === incoming.id)
    if (!existing) {
      get().addIssues([incoming])
      return
    }
    // Server-owned fields: preserve local range/history while picking up folded diagnosis/status/anchors
    const merged: ReviewIssue = {
      ...existing,
      status: incoming.status,
      diagnosis: incoming.diagnosis || existing.diagnosis,
      title: incoming.title ?? existing.title,
      severity: incoming.severity ?? existing.severity,
      threadId: incoming.threadId ?? existing.threadId ?? null,
      resolution: incoming.resolution ?? existing.resolution ?? null,
      parentIssueId: incoming.parentIssueId ?? existing.parentIssueId ?? null,
      affectedByIssueId: incoming.affectedByIssueId ?? existing.affectedByIssueId ?? null,
    }
    set(state => ({ issues: state.issues.map(iss => iss.id === incoming.id ? merged : iss) }))
    persistState(get())
  },

  applyFixResults: (incoming: ReviewIssue[]) => {
    const byId = new Map(incoming.map(i => [i.id, i]))
    set(state => ({
      issues: state.issues.map(i => {
        // Ids are used again in other reviews, and the author may have opened another one meanwhile
        const now = byId.get(i.id)
        return now && now.runId === i.runId ? { ...i, status: now.status, cutContext: now.cutContext ?? null, range: null } : i
      }),
    }))
    persistState(get())
  },

  applyServerRisk: (runId: string, incoming: ReviewIssue) => {
    if (!get().issues.some(i => sameWording(i, incoming, runId))) return
    set(state => ({
      issues: state.issues.map(i => sameWording(i, incoming, runId)
        ? { ...i, risk: incoming.risk, riskReasons: incoming.riskReasons }
        : i),
    }))
    persistState(get())
  },

  setRiskOverride: (id: string, level: RiskLevel | null) => {
    set(state => ({ issues: state.issues.map(i => (i.id === id ? { ...i, riskOverride: level } : i)) }))
    queuePatch(get().issues.find(i => i.id === id), { riskOverride: level })
    persistState(get())
  },

  applyRecount: (incoming: ReviewIssue) => {
    const existing = get().issues.find(i => i.id === incoming.id)
    if (!existing) return
    const anchors = (incoming.anchors ?? []).map(a => {
      const copy = { ...a }
      delete copy.range
      return copy
    })
    const first = anchors[0]
    const merged: ReviewIssue = {
      ...existing,
      anchors,
      range: null,
      prefix: first?.prefix ?? existing.prefix,
      exact_quote: first?.exactQuote ?? existing.exact_quote,
      suffix: first?.suffix ?? existing.suffix,
      title: incoming.title ?? existing.title,
      diagnosis: incoming.diagnosis || existing.diagnosis,
      ...(incoming.metricInfo ? { metricInfo: incoming.metricInfo } : {}),
    }
    set(state => ({
      issues: state.issues.map(iss => (iss.id === incoming.id ? merged : iss)),
      selectedAnchorIndex: state.selectedIssueId === incoming.id ? 0 : state.selectedAnchorIndex,
    }))
    // The fresh occurrences are positions in the saved file: find them in the open editor
    const editor = liveEditor()
    const path = useEditorStore.getState().currentFilePath
    if (editor && path) get().reanchorActiveIssues(editor, path)
    persistState(get())
    syncLiveDecorations()
  },

  updateIssueReplacement: (
    id: string,
    newReplacement: string,
    telemetryLog?: any | null,
    span?: IssueSpan
  ) => {
    set(state => ({
      issues: state.issues.map(iss => {
        if (iss.id !== id) return iss
        // Keep hand edits on the history entry being shown, so navigating away and back keeps them
        const index = iss.historyIndex ?? 0
        const history = iss.history?.map((v, i) =>
          i === index ? { ...v, suggested_replacement: newReplacement, ...(span ?? {}) } : v
        )
        const moved = span ? withPrimarySpan(iss, span) : iss
        return {
          ...moved,
          suggested_replacement: newReplacement,
          riskOverride: undefined, // was for the old wording
          // The author's own words settle what was still to be decided
          ...(iss.suggestionAction === 'discuss' && newReplacement.trim()
            ? { suggestionAction: 'replace' as const, suggestionReason: undefined }
            : {}),
          // A new span invalidates the stored range until it is re-anchored
          ...(span ? { range: null } : {}),
          ...(telemetryLog !== undefined ? { lastTelemetryLog: telemetryLog } : {}),
          ...(history ? { history } : {}),
        }
      }),
    }))
    const updated = get().issues.find(i => i.id === id)
    if (updated) queuePatch(updated, spanPatch(updated))
    persistState(get())
  },

  addSuggestionVersion: (id: string, version: SuggestionVersion, telemetryLog?: any | null) => {
    set(state => ({
      issues: state.issues.map(iss => {
        if (iss.id !== id) return iss
        let history = [...priorVersions(iss), version]
        if (history.length > MAX_SUGGESTION_HISTORY) {
          history = [history[0], ...history.slice(history.length - MAX_SUGGESTION_HISTORY + 1)]
        }
        const spanChanged =
          version.prefix !== iss.prefix ||
          version.exact_quote !== iss.exact_quote ||
          version.suffix !== iss.suffix
        return {
          ...withVersion(iss, version),
          range: spanChanged ? null : iss.range,
          history,
          historyIndex: history.length - 1,
          ...(telemetryLog !== undefined ? { lastTelemetryLog: telemetryLog } : {}),
        }
      }),
    }))
    const updated = get().issues.find(i => i.id === id)
    if (updated) queuePatch(updated, spanPatch(updated))
    persistState(get())
  },

  selectSuggestionVersion: (id: string, index: number) => {
    set(state => ({
      issues: state.issues.map(iss => {
        const version = iss.id === id ? iss.history?.[index] : undefined
        if (!version) return iss
        return {
          ...withVersion(iss, version),
          range: null,
          historyIndex: index,
        }
      }),
    }))
    const updated = get().issues.find(i => i.id === id)
    if (updated && updated.historyIndex === index) queuePatch(updated, spanPatch(updated))
    persistState(get())
  },

  applyCut: (id: string, point: { from: number; to: number }, context: CutContext) => {
    set(state => ({
      issues: state.issues.map(iss => (iss.id === id ? { ...iss, range: point, cutContext: context } : iss)),
    }))
    queuePatch(get().issues.find(i => i.id === id), { cutContext: context })
    get().resolveIssue(id, 'applied')
  },

  restoreCut: (id: string, range: { from: number; to: number }) => {
    set(state => ({
      issues: state.issues.map(iss => (iss.id === id ? { ...iss, range, cutContext: null } : iss)),
    }))
    queuePatch(get().issues.find(i => i.id === id), { cutContext: null })
    get().resolveIssue(id, 'pending')
  },

  updateIssueRange: (id: string, range: { from: number; to: number } | null) => {
    set(state => {
      const cur = state.issues.find(iss => iss.id === id)
      if (!cur) return state
      if (!cur.range && !range) return state
      if (cur.range && range && cur.range.from === range.from && cur.range.to === range.to) {
        return state
      }
      return {
        issues: state.issues.map(iss => (iss.id === id ? { ...iss, range } : iss)),
      }
    })
  },

  updateAnchorRange: (id: string, index: number, range: { from: number; to: number } | null) => {
    if (index === 0) {
      get().updateIssueRange(id, range)
      return
    }
    set(state => {
      const cur = state.issues.find(iss => iss.id === id)
      if (!cur?.anchors?.[index]) return state
      const prev = anchorRange(cur, index)
      if (!prev && !range) return state
      if (prev && range && prev.from === range.from && prev.to === range.to) return state
      const anchors = cur.anchors.map((a, i) => (i === index ? { ...a, range } : a))
      return { issues: state.issues.map(iss => (iss.id === id ? { ...iss, anchors } : iss)) }
    })
  },

  clearAllIssues: () => {
    void patchQueue.flush()
    set({
      issues: [],
      selectedIssueId: null,
      reviewError: null,
      reviewThinkingText: '',
      reviewPrompt: null,
      reviewLogId: null,
      lastReviewTelemetryLog: null,
      reviewSessionId: null,
      selectedCategory: 'all',
      ...EMPTY_RUN,
    })
    persistState(get())
  },

  clearChapterIssues: (chapter: string) => {
    const nextIssues = get().issues.filter(i => !pathsMatch(i.chapter, chapter))
    set({
      issues: nextIssues,
      selectedIssueId: null,
      reviewPrompt: nextIssues.length === 0 ? null : get().reviewPrompt,
      reviewThinkingText: nextIssues.length === 0 ? '' : get().reviewThinkingText,
      reviewLogId: nextIssues.length === 0 ? null : get().reviewLogId,
    })
    persistState(get())
  },

  setIsReviewing: (val: boolean) => {
    set({ isReviewing: val })
  },

  setReviewProgress: (msg: string | null) => {
    set({ reviewProgress: msg })
  },

  setReviewError: (err: string | null) => {
    set({ reviewError: err })
  },

  // ── Runs ──────────────────────────────────────────────────────

  beginRun: (info: RunStartInfo) => {
    set({
      ...EMPTY_RUN,
      activeRunId: info.runId,
      runTier: info.tier,
      runNotes: info.notes,
      runTemplate: info.template,
      issues: stampRunId(get().issues, info.runId),
    })
    persistState(get())
  },

  attachRunId: (runId: string) => {
    if (!runId || get().activeRunId === runId) return
    set(state => ({
      activeRunId: runId,
      issues: stampRunId(state.issues, runId),
      held: stampRunId(state.held, runId),
    }))
    persistState(get())
  },

  addHeld: (issues: ReviewIssue[]) => {
    const runId = get().activeRunId
    const queuedIds = new Set(get().issues.map(i => i.id))
    const incoming = stampRunId(issues, runId)
      .filter(i => !queuedIds.has(i.id))
      .map(i => ({ ...i, placement: 'held' as const }))
    set(state => ({ held: mergeById(state.held, incoming) }))
  },

  setSummaryMarkdown: (markdown: string | null) => {
    set({ summaryMarkdown: markdown && markdown.trim() ? markdown : null })
  },

  setFunnel: (funnel: ReviewFunnel | null) => {
    set({ funnel })
  },

  addRunNote: (note: string) => {
    if (!note.trim()) return
    set(state => (state.runNotes.includes(note) ? state : { runNotes: [...state.runNotes, note] }))
  },

  loadRun: async (runId: string) => {
    const token = ++runLoadSeq
    const workspaceKey = get().activeWorkspaceKey
    set({ isLoadingRun: true })
    try {
      const detail = await getRun(runId)
      if (token !== runLoadSeq || get().activeWorkspaceKey !== workspaceKey) return false
      savedRunIds.add(detail.run.runId || runId)
      adoptEarlierState(runId, workspaceKey)
      set({ ...runDetailState(detail, runId), selectedCategory: 'all' })
      persistState(get())
      reanchorLiveEditor(get)
      return true
    } catch (err) {
      if (token !== runLoadSeq) return false
      set({ isLoadingRun: false })
      // The run was deleted (or belongs to another workspace): forget it rather than retrying forever
      if (err instanceof ReviewApiError && err.status === 404 && get().activeRunId === runId) {
        set({ activeRunId: null })
        persistState(get())
      }
      console.warn(`Could not load review run ${runId}:`, err)
      return false
    }
  },

  openRun: async (runId: string) => {
    await patchQueue.flush()
    set({ selectedIssueId: null })
    const loaded = await get().loadRun(runId)
    // Regenerate / Refine telemetry for an opened run belongs to that run, not the previous one
    if (loaded && get().activeRunId === runId) {
      set({ reviewSessionId: runId })
      persistState(get())
    }
    return loaded
  },

  deleteRunById: async (runId: string) => {
    // A refusal (409 while the run is still running) must keep the queued changes
    await deleteRunApi(runId)
    patchQueue.discardRun(runId)
    if (get().activeRunId !== runId) return
    set({ ...EMPTY_RUN, issues: [], selectedIssueId: null })
    persistState(get())
    syncLiveDecorations()
  },

  setWriteRequestId: (id: string | null) => {
    set({ writeRequestId: id })
  },

  markRunSaved: (runId: string) => {
    if (!runId || savedRunIds.has(runId)) return
    savedRunIds.add(runId)
    persistState(get())
  },

  verifyRunSaved: async (runId: string) => {
    if (!runId) return false
    if (savedRunIds.has(runId)) return true
    try {
      const detail = await getRun(runId)
      // A live run has no metadata yet; this is what shows Continue when it ended stopped
      if (get().activeRunId === runId) {
        set(state => ({
          runMeta: detail.run,
          runNotes: detail.run.notes.length > 0 ? detail.run.notes : state.runNotes,
        }))
        // A suggestion saved just as the review was stopped may not have reached this window
        for (const issue of detail.issues) if (hasSuggestion(issue)) get().finishWriting(issue.id, issue)
      }
    } catch (err) {
      // Only a definite "not found" means the backend never saved it; a timeout proves nothing
      if (err instanceof ReviewApiError && err.status === 404 && get().activeRunId === runId) {
        unlinkMissingRun(runId, get, set)
      }
      return false
    }
    get().markRunSaved(runId)
    return true
  },

  continueRun: async (runId: string): Promise<ContinueOutcome> => {
    if (get().continuingRunId) return { status: 'failed', message: 'A continuation is already running.' }
    set({ continuingRunId: runId })
    try {
      await patchQueue.flush()
      await continueRunApi(runId, (status, data) => applyContinueEvent(runId, status, data, get, set))
      if (get().activeRunId === runId) reanchorLiveEditor(get)
      return { status: 'done' }
    } catch (err) {
      return { status: 'failed', message: err instanceof Error ? err.message : 'Continue failed' }
    } finally {
      get().stopWriting()
      set({ continuingRunId: null })
    }
  },

  promoteHeld: async (issueId: string): Promise<PromoteOutcome> => {
    const runId = get().activeRunId
    if (!runId && get().held.some(h => h.id === issueId)) {
      return { status: 'failed', message: "This review isn't saved, so its held findings can't be promoted." }
    }
    if (!runId || !get().held.some(h => h.id === issueId)) {
      // Promote top 5 can reach one that a refresh has just moved
      if (runId && get().issues.some(i => i.id === issueId)) return { status: 'promoted' }
      return { status: 'failed', message: 'This finding is no longer held.' }
    }
    set(state => ({ promotingIds: { ...state.promotingIds, [issueId]: true } }))
    try {
      const result = await promoteHeldApi(runId, issueId)
      if (get().activeRunId !== runId) return { status: 'failed', message: 'Another run was opened.' }
      const promoted = stampRunId(result.issues, runId)
      if (promoted.length === 0) return { status: 'failed', message: 'The finding could not be promoted.' }
      const promotedIds = new Set([issueId, ...promoted.map(p => p.id)])
      set(state => ({
        held: state.held.filter(h => !promotedIds.has(h.id)),
        issues: [...state.issues.filter(i => !promotedIds.has(i.id)), ...promoted],
      }))
      persistState(get())
      reanchorLiveEditor(get)
      // The backend moves the finding with or without a suggestion (letter templates never write one)
      return !result.written && result.note ? { status: 'promoted', message: result.note } : { status: 'promoted' }
    } catch (err) {
      if (err instanceof ReviewNotImplementedError) return { status: 'not_available' }
      if (err instanceof ReviewApiError && err.status === 404 && get().activeRunId === runId) {
        // The backend may have moved it already (a timed-out Promote, another window): show the saved run
        const workspaceKey = get().activeWorkspaceKey
        await patchQueue.flush()
        await get().loadRun(runId)
        // loadRun clears the active run only when the backend no longer has it
        if (get().activeRunId === null && get().activeWorkspaceKey === workspaceKey) {
          unlinkMissingRun(runId, get, set)
          return { status: 'failed', message: "This review no longer exists, so its findings can't be promoted." }
        }
        if (get().activeRunId === runId && get().issues.some(i => i.id === issueId)) return { status: 'promoted' }
      }
      return { status: 'failed', message: err instanceof Error ? err.message : 'Promote failed' }
    } finally {
      set(state => {
        const next = { ...state.promotingIds }
        delete next[issueId]
        return { promotingIds: next }
      })
    }
  },

  promoteNextHeld: async (count = PROMOTE_TOP_COUNT) => {
    const candidates = nextHeldToPromote(get().held, count)
    let promoted = 0
    let message: string | undefined
    for (const candidate of candidates) {
      const outcome = await get().promoteHeld(candidate.id)
      // Stop at the first refusal so a missing feature shows one message, not five
      if (outcome.status !== 'promoted') return { ...outcome, promoted }
      promoted += 1
      message ??= outcome.message
    }
    return { status: promoted > 0 ? 'promoted' : 'failed', promoted, ...(message ? { message } : {}) }
  },

  flushIssuePatches: (opts?: { keepalive?: boolean }) => patchQueue.flush(opts),

  // ── Setup ─────────────────────────────────────────────────────

  setSelectedTemplateId: (id: string | null) => {
    set({ selectedTemplateId: id })
    persistState(get())
  },

  setScopePrefs: (templateId: string, prefs: ScopePrefs) => {
    set(state => ({ scopePrefs: { ...state.scopePrefs, [templateId]: prefs } }))
    persistState(get())
  },

  setPanelCollapsed: (section: keyof ReviewPanelCollapse, collapsed: boolean) => {
    set(state => ({ panelCollapse: { ...state.panelCollapse, [section]: collapsed } }))
    persistState(get())
  },

  setPromptOverride: (text: string | null) => {
    set({ promptOverride: text })
  },

  setSelectedScenes: (indexes: number[]) => {
    set({ selectedScenes: [...new Set(indexes)].sort((a, b) => a - b) })
  },

  setTemplates: (templates: ReviewTemplateInfo[], tier: ReviewTier | null) => {
    set({ templates, templatesTier: tier })
  },

  setCapabilities: (profile: CapabilityProfile | null) => {
    set({ capabilities: profile })
  },

  // ── Persistence ───────────────────────────────────────────────

  setActiveWorkspaceKey: (key: string) => {
    const norm = normalizeWorkspaceKey(key)
    const prev = get().activeWorkspaceKey
    if (prev !== norm) {
      void patchQueue.flush()
      activeUnsentWorkspace = norm
      get().restoreReviewState(norm)
      syncLiveDecorations()
      // Changes an earlier session in this folder never managed to send are sent now
      patchQueue.restore(loadUnsentPatches())
      if (localStorage.getItem(getStorageKey(norm)) === null) void restoreLegacyState(norm)
    } else {
      activeUnsentWorkspace = norm
    }
    set({ activeWorkspaceKey: norm })
  },

  restoreReviewState: (workspaceKey?: string | null) => {
    const effectiveKey = workspaceKey || get().activeWorkspaceKey
    const key = getStorageKey(effectiveKey)
    runLoadSeq += 1
    try {
      const raw = localStorage.getItem(key)
      if (raw) {
        const parsed = asRecord(JSON.parse(raw))
        const activeRunId = readOptionalString(parsed.activeRunId) ?? null
        set({
          ...EMPTY_RUN,
          activeRunId,
          // A payload from before Phase 3 has issues and no run id: migrate and keep showing them
          issues: migrateStoredIssues(parsed.issues),
          selectedIssueId: null,
          selectedCategory: readOptionalString(parsed.selectedCategory) || 'all',
          promptInput: readOptionalString(parsed.promptInput) || '',
          maxIssues: typeof parsed.maxIssues === 'number' ? parsed.maxIssues : 10,
          activeWorkspaceKey: effectiveKey || null,
          selectedTemplateId: readOptionalString(parsed.selectedTemplateId) ?? null,
          scopePrefs: sanitizeScopePrefsMap(parsed.scopePrefs),
          panelCollapse: readCollapse(parsed.panelCollapse),
          reviewAuthorGoal: readOptionalString(parsed.reviewAuthorGoal) || null,
          reviewContextFiles: Array.isArray(parsed.reviewContextFiles) ? parsed.reviewContextFiles : [],
          reviewReferenceChapters: Array.isArray(parsed.reviewReferenceChapters)
            ? parsed.reviewReferenceChapters
            : [],
          reviewThinkingText: typeof parsed.reviewThinkingText === 'string' ? parsed.reviewThinkingText : '',
          reviewPrompt: readOptionalString(parsed.reviewPrompt) || null,
          reviewLogId: readOptionalString(parsed.reviewLogId) || null,
          reviewSessionId: readOptionalString(parsed.reviewSessionId) || null,
          lastReviewTelemetryLog: parsed.lastReviewTelemetryLog || null,
        })
        if (activeRunId) void get().loadRun(activeRunId)
        return
      }
    } catch (e) {
      console.warn('Failed to restore review state:', e)
    }
    // Default empty if not found
    set({
      ...EMPTY_RUN,
      issues: [],
      selectedIssueId: null,
      selectedCategory: 'all',
      promptInput: '',
      maxIssues: 10,
      selectedTemplateId: null,
      scopePrefs: {},
      panelCollapse: DEFAULT_COLLAPSE,
      activeWorkspaceKey: effectiveKey || null,
      reviewAuthorGoal: null,
      reviewContextFiles: [],
      reviewReferenceChapters: [],
      reviewThinkingText: '',
      reviewPrompt: null,
      reviewLogId: null,
      reviewSessionId: null,
      lastReviewTelemetryLog: null,
    })
  },

  saveReviewState: () => {
    persistState(get())
  },

  handleDocumentRename: (oldPath: string, newPath: string) => {
    const normNew = newPath.replace(/\\/g, '/')
    const renamed: ReviewIssue[] = []
    const rename = (issue: ReviewIssue) => {
      const next = withRenamedFile(issue, oldPath, normNew)
      if (!next) return issue
      renamed.push(next)
      return next
    }
    set(state => ({
      issues: state.issues.map(rename),
      held: state.held.map(rename),
      ...(state.runMeta && pathsMatch(state.runMeta.target, oldPath) ? { runMeta: { ...state.runMeta, target: normNew } } : {}),
    }))
    for (const issue of renamed) queuePatch(issue, { anchors: issueAnchors(issue) })
    persistState(get())
  },

  handleDocumentDelete: (deletedPath: string) => {
    get().clearChapterIssues(deletedPath)
  },

  reanchorActiveIssues: (editor: Editor, activeFilePath: string) => {
    if (!editor || !activeFilePath) return
    let changed = false
    const updated = get().issues.map(issue => {
      const next = reanchorIssue(issue, editor, activeFilePath)
      if (!next) return issue
      changed = true
      return next
    })

    if (changed) {
      set({ issues: updated })
      persistState(get())
    }
  },
}))

// Review state belongs to the linked folder. Nothing is bound until the settings say which one that is.
function bindToLinkedFolder() {
  const { settings } = useSettingsStore.getState()
  if (!settings) return
  const key = normalizeWorkspaceKey(settings.linked_workspace_dir)
  const review = useReviewIssueStore.getState()
  if (review.activeWorkspaceKey !== key) review.setActiveWorkspaceKey(key)
}
bindToLinkedFolder()
useSettingsStore.subscribe(bindToLinkedFolder)

/** A risk label depends on the text around its passage, so a chapter that was saved gets its labels again. */
async function refreshRisks(path: string) {
  const { activeRunId, issues } = useReviewIssueStore.getState()
  const isOpen = (i: ReviewIssue) => Boolean(i.risk) && !isClosedIssue(i) && pathsMatch(i.chapter, path)
  if (!activeRunId || !issues.some(isOpen)) return
  try {
    const { issues: current } = await getRun(activeRunId)
    const open = new Set(useReviewIssueStore.getState().issues.filter(isOpen).map(i => i.id))
    for (const issue of current) {
      if (open.has(issue.id) && issue.risk) useReviewIssueStore.getState().applyServerRisk(activeRunId, issue)
    }
  } catch (err) {
    console.warn('Could not refresh the risk labels:', err)
  }
}

useEditorStore.subscribe((state, prev) => {
  const path = state.currentFilePath
  if (!path || state.openedFiles === prev.openedFiles) return
  const saved = (s: typeof state) => s.openedFiles.find(f => f.path === path)?.originalContent
  if (saved(prev) !== undefined && saved(state) !== saved(prev)) void refreshRisks(path)
})
