import { Extension, type Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { useReviewIssueStore, type ReviewIssue, type RevisionStatus } from '../../stores/reviewIssueStore'
import { useEditorStore } from '../../stores/editorStore'
import { resolveIssueAnchor } from '../../lib/anchorResolver'
import { canAcceptIssue, isCut } from '../../lib/reviewIssueMigration'
import {
  deletesExactly,
  innerTextRange,
  isQuoteText,
  locateCut,
  planCut,
  rememberCut,
  resolveCut,
  sliceForRevert,
  type CutContext,
  type PlannedCut,
  type Range,
} from '../../lib/reviewCut'
import {
  collectTrackedAnchors,
  computeDecorationSpecs,
  REVIEW_ANCHOR_SELECTOR,
  type ReviewDecorationSpec,
  type TrackedAnchor,
} from '../../lib/reviewIssueDecorations'
import { reviewHoverPlugin, type ReviewAnchorSpec } from './reviewHoverPlugin'

export interface ReviewExtensionOptions {
  highlightClass?: string
}

export const reviewPluginKey = new PluginKey<ReviewPluginState>('reviewHighlight')

interface AnchorRef {
  id: string
  index: number
}

/** A cut that was made (`plan`) or whose words came back (null), through whatever edit did it. */
interface CutChange {
  id: string
  range: Range
  plan: PlannedCut | null
}

interface ReviewPluginState {
  decorations: DecorationSet
  anchors: TrackedAnchor[]
  /** Issues whose primary anchor was edited: they turn stale. */
  invalidatedIssueIds: string[]
  /** Secondary anchors (occurrences, passage ends) whose text was edited: only they drop out. */
  droppedAnchors: AnchorRef[]
  cutChanges: CutChange[]
}

type ReviewMeta =
  | { type: 'SYNC' }
  | { type: 'DISMISSING'; issueId: string }
  | { type: 'APPLYING'; issueId: string; replacementLength: number }
  | { type: 'REVERTING'; issueId: string; originalLength: number }

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    reviewExtension: {
      syncReviewDecorations: () => ReturnType
      applyReviewIssue: (issueId: string) => ReturnType
      dismissReviewIssue: (issueId: string) => ReturnType
      revertReviewIssue: (issueId: string) => ReturnType
    }
  }
}

function revisionBadge(issueId: string, revision: RevisionStatus, title: string) {
  return () => {
    const el = document.createElement('span')
    el.className = `margin-review-badge ${revision === 'ready' ? 'revised' : 'revising'}`
    el.dataset.reviewId = issueId
    el.title = title
    el.contentEditable = 'false'
    return el
  }
}

function cutPoint(issueId: string, title: string) {
  return () => {
    const el = document.createElement('span')
    el.className = 'margin-review-cut-point'
    el.dataset.reviewId = issueId
    el.title = title
    el.contentEditable = 'false'
    return el
  }
}

function toDecoration(spec: ReviewDecorationSpec): Decoration {
  if (spec.type === 'inline') {
    const anchor: ReviewAnchorSpec = { reviewId: spec.attrs['data-review-id'], anchorIndex: Number(spec.attrs['data-anchor-index']) }
    return Decoration.inline(spec.from, spec.to, spec.attrs, anchor)
  }
  if (spec.type === 'cut-point') {
    return Decoration.widget(spec.pos, cutPoint(spec.issueId, spec.title), { side: 1, key: spec.key, ignoreSelection: true })
  }
  return Decoration.widget(spec.pos, revisionBadge(spec.issueId, spec.revision, spec.title), {
    side: 1,
    key: spec.key,
    ignoreSelection: true,
  })
}

function isReviewMode(): boolean {
  return useEditorStore.getState().mode === 'review'
}

function buildDecorations(doc: ProseMirrorNode, anchors: TrackedAnchor[]): DecorationSet {
  if (!isReviewMode()) return DecorationSet.empty
  const { selectedIssueId, revisionStatus, selectedAnchorIndex } = useReviewIssueStore.getState()
  const specs = computeDecorationSpecs(anchors, selectedIssueId, revisionStatus, doc.content.size, selectedAnchorIndex)
  return DecorationSet.create(doc, specs.map(toDecoration))
}

/**
 * Anchors edited away whose store update is still queued (`syncStoreFromPlugin` defers it). A
 * rebuild from the store in the meantime (a SYNC, a reload) must not bring them back at their
 * old positions. Keys are `issueId:index`; an invalidated primary is `issueId:*`.
 */
const pendingDrops = new Set<string>()

function isPendingDrop(a: TrackedAnchor): boolean {
  return pendingDrops.has(`${a.id}:${a.index}`) || (a.index === 0 && pendingDrops.has(`${a.id}:*`))
}

/** Anchors of the queue's issues in the open file (none outside Review mode). */
function readTrackedAnchors(doc: ProseMirrorNode): TrackedAnchor[] {
  if (!isReviewMode()) return []
  const path = useEditorStore.getState().currentFilePath
  const anchors = collectTrackedAnchors(useReviewIssueStore.getState().issues, path, doc.content.size)
  return pendingDrops.size ? anchors.filter(a => !isPendingDrop(a)) : anchors
}

function freshState(doc: ProseMirrorNode): ReviewPluginState {
  const anchors = readTrackedAnchors(doc)
  return { decorations: buildDecorations(doc, anchors), anchors, invalidatedIssueIds: [], droppedAnchors: [], cutChanges: [] }
}

function isFullDocReplacement(tr: Transaction, oldDocSize: number): boolean {
  if (tr.getMeta('preventUpdate') || tr.getMeta('isProgrammaticUpdate')) return true
  return tr.steps.some(step => {
    let isFull = false
    step.getMap().forEach((oldStart, oldEnd) => {
      if (oldStart === 0 && oldEnd >= oldDocSize) isFull = true
    })
    return isFull
  })
}

function touchesAnchor(tr: Transaction, anchor: TrackedAnchor): boolean {
  return tr.steps.some(step => {
    let hit = false
    step.getMap().forEach((oldStart, oldEnd) => {
      // Direct overlap or containment, or a pure insertion strictly inside the anchor
      if (Math.max(oldStart, anchor.from) < Math.min(oldEnd, anchor.to)) hit = true
      if (oldStart === oldEnd && oldStart > anchor.from && oldStart < anchor.to) hit = true
    })
    return hit
  })
}

/** The primary anchor's new extent after Accept (replacement) or Revert (original text). */
function appliedExtent(meta: ReviewMeta, from: number): { to: number; status: TrackedAnchor['status'] } | null {
  if (meta.type === 'APPLYING') return { to: from + meta.replacementLength, status: 'applied' }
  if (meta.type === 'REVERTING') return { to: from + meta.originalLength, status: 'pending' }
  return null
}

function isCommandTarget(meta: ReviewMeta | undefined, anchor: TrackedAnchor): meta is ReviewMeta & { issueId: string } {
  return Boolean(meta && (meta.type === 'APPLYING' || meta.type === 'REVERTING') && meta.issueId === anchor.id && anchor.index === 0)
}

interface MappedAnchors {
  anchors: TrackedAnchor[]
  invalidated: string[]
  dropped: AnchorRef[]
  cutChanges: CutChange[]
}

interface CutStep {
  anchor: TrackedAnchor
  change?: CutChange
}

/** An applied cut through an edit: its point moves, or its words came back (Revert, undo). */
function mapCutPoint(tr: Transaction, anchor: TrackedAnchor, quote: string, context: CutContext | null): CutStep {
  const from = tr.mapping.map(anchor.from, -1)
  const to = tr.mapping.map(anchor.to, 1)
  if (from === to) return { anchor: { ...anchor, from, to } }
  if (isQuoteText(tr.doc.textBetween(from, to, ' ', '\ufffc'), quote)) {
    const range = innerTextRange(tr.doc, { from, to })
    const status = anchor.closed ? anchor.status : 'pending'
    return { anchor: { ...anchor, ...range, status }, change: { id: anchor.id, range, plan: null } }
  }
  // Other text went in there: stay beside the words the cut was between
  return { anchor: { ...anchor, ...(locateCut(tr.doc, context) ?? { from, to: from }) } }
}

/** A suggested cut whose passage alone was just deleted: that is the cut being made (Cut, redo, Delete). */
function mapMadeCut(tr: Transaction, before: ProseMirrorNode, anchor: TrackedAnchor): CutStep | null {
  if (anchor.closed || !deletesExactly(tr, before, anchor)) return null
  const at = tr.mapping.map(anchor.from)
  const range = { from: at, to: at }
  return { anchor: { ...anchor, ...range, status: 'applied' }, change: { id: anchor.id, range, plan: planCut(before, anchor) } }
}

function mapCut(tr: Transaction, before: ProseMirrorNode, anchor: TrackedAnchor): CutStep | null {
  if (!anchor.cut) return null
  if (anchor.from === anchor.to) return mapCutPoint(tr, anchor, anchor.cut.quote, anchor.cut.context)
  return mapMadeCut(tr, before, anchor)
}

/** Maps each tracked anchor through an edit; edited anchors are invalidated (primary) or dropped. */
function mapAnchors(
  tr: Transaction,
  old: TrackedAnchor[],
  before: ProseMirrorNode,
  meta: ReviewMeta | undefined,
  docSize: number
): MappedAnchors {
  const result: MappedAnchors = { anchors: [], invalidated: [], dropped: [], cutChanges: [] }
  const lose = (a: TrackedAnchor) => {
    // A multi-location issue survives edits to any one location: that location just drops out.
    // So does a resolved or dismissed issue: there is nothing left to go stale.
    if (a.index === 0 && !a.multi && !a.closed) {
      if (!result.invalidated.includes(a.id)) result.invalidated.push(a.id)
    } else {
      result.dropped.push({ id: a.id, index: a.index })
    }
  }
  for (const anchor of old) {
    if (isCommandTarget(meta, anchor)) {
      const extent = appliedExtent(meta, anchor.from)
      if (extent && anchor.from < extent.to && extent.to <= docSize) {
        result.anchors.push({ ...anchor, to: extent.to, status: extent.status })
      }
      continue
    }
    const cut = mapCut(tr, before, anchor)
    if (cut) {
      result.anchors.push(cut.anchor)
      if (cut.change) result.cutChanges.push(cut.change)
      continue
    }
    if (touchesAnchor(tr, anchor)) {
      lose(anchor)
      continue
    }
    const from = tr.mapping.map(anchor.from)
    const to = tr.mapping.map(anchor.to)
    if (from < to && to <= docSize) result.anchors.push({ ...anchor, from, to })
    else lose(anchor)
  }
  return result
}

/** Accept/Revert on an issue whose anchor the plugin was not tracking yet (e.g. just re-anchored). */
function commandAnchorFromStore(meta: ReviewMeta | undefined, tracked: TrackedAnchor[], docSize: number): TrackedAnchor | null {
  if (!meta || (meta.type !== 'APPLYING' && meta.type !== 'REVERTING')) return null
  if (tracked.some(a => a.id === meta.issueId && a.index === 0)) return null
  const issue = useReviewIssueStore.getState().issues.find(i => i.id === meta.issueId)
  if (!issue?.range) return null
  const extent = appliedExtent(meta, issue.range.from)
  if (!extent || issue.range.from >= extent.to || extent.to > docSize) return null
  return {
    id: issue.id,
    index: 0,
    from: issue.range.from,
    to: extent.to,
    category: issue.category,
    status: extent.status,
    style: 'span',
  }
}

function applyReviewTransaction(
  tr: Transaction,
  old: ReviewPluginState,
  oldDoc: ProseMirrorNode,
  doc: ProseMirrorNode
): ReviewPluginState {
  const meta = tr.getMeta(reviewPluginKey) as ReviewMeta | undefined

  // Issues changed in the store (or the mode changed): rebuild from the store
  if (meta?.type === 'SYNC') return freshState(doc)

  if (meta?.type === 'DISMISSING') {
    const anchors = old.anchors.map(a => (a.id === meta.issueId ? { ...a, status: 'dismissed' as const } : a))
    return { anchors, decorations: buildDecorations(doc, anchors), invalidatedIssueIds: [], droppedAnchors: [], cutChanges: [] }
  }

  // Selection change only: redraw for the selected issue
  if (!tr.docChanged) {
    return { ...old, decorations: buildDecorations(doc, old.anchors), invalidatedIssueIds: [], droppedAnchors: [], cutChanges: [] }
  }

  // A full document reload/replacement (setContent, doc switch) re-reads anchors from the store
  if (isFullDocReplacement(tr, oldDoc.content.size)) return freshState(doc)

  const docSize = doc.content.size
  const mapped = mapAnchors(tr, old.anchors, oldDoc, meta, docSize)
  const fromStore = commandAnchorFromStore(meta, mapped.anchors, docSize)
  const anchors = fromStore ? [...mapped.anchors, fromStore] : mapped.anchors
  return {
    decorations: buildDecorations(doc, anchors),
    anchors,
    invalidatedIssueIds: mapped.invalidated,
    droppedAnchors: mapped.dropped,
    cutChanges: mapped.cutChanges,
  }
}

let staleTimeout: ReturnType<typeof setTimeout> | null = null

/** Records a cut made or undone by an edit the store hasn't heard of (undo, redo, the Delete key). */
function storeCutChange(change: CutChange) {
  const store = useReviewIssueStore.getState()
  const status = store.issues.find(i => i.id === change.id)?.status
  if (!change.plan) {
    if (status === 'applied') store.restoreCut(change.id, change.range)
  } else if (status === 'pending' || status === 'in_discussion' || status === 'affected') {
    rememberCut(change.id, change.plan.slice)
    store.applyCut(change.id, change.range, change.plan.context)
  }
}

/** A cut's range from before its latest change: a point while its words are there, or the other way round. */
function isOutdatedCut(a: TrackedAnchor): boolean {
  if (!a.cut) return false
  const status = useReviewIssueStore.getState().issues.find(i => i.id === a.id)?.status
  const isPoint = a.from === a.to
  return isPoint ? status !== 'applied' && status !== 'resolved' : status === 'applied'
}

/** Writes the tracked positions to the store. Before any other store change: that redraws from them. */
function storeRanges(anchors: TrackedAnchor[]) {
  const store = useReviewIssueStore.getState()
  for (const a of anchors) {
    if (!isOutdatedCut(a)) store.updateAnchorRange(a.id, a.index, { from: a.from, to: a.to })
  }
}

/** Store updates happen outside `apply`, after the transaction (GEMINI 5.3). */
function syncStoreFromPlugin(pluginState: ReviewPluginState) {
  if (pluginState.invalidatedIssueIds.length > 0) {
    for (const id of pluginState.invalidatedIssueIds) pendingDrops.add(`${id}:*`)
    if (staleTimeout) clearTimeout(staleTimeout)
    staleTimeout = setTimeout(() => {
      staleTimeout = null
      // Every primary still waiting, including ones from a timeout this one replaced
      const ids = [...pendingDrops].filter(k => k.endsWith(':*')).map(k => k.slice(0, -2))
      for (const id of ids) {
        pendingDrops.delete(`${id}:*`)
        const cur = useReviewIssueStore.getState().issues.find(i => i.id === id)
        if (cur && cur.status !== 'stale') useReviewIssueStore.getState().resolveIssue(id, 'stale')
      }
    }, 0)
  }

  const dropped = pluginState.droppedAnchors
  const anchors = pluginState.anchors
  if (anchors.length === 0 && dropped.length === 0) return
  for (const ref of dropped) pendingDrops.add(`${ref.id}:${ref.index}`)
  setTimeout(() => {
    const store = useReviewIssueStore.getState()
    for (const ref of dropped) {
      store.updateAnchorRange(ref.id, ref.index, null)
      pendingDrops.delete(`${ref.id}:${ref.index}`)
    }
    storeRanges(anchors)
    pluginState.cutChanges.forEach(storeCutChange)
  }, 0)
}

/**
 * Applies a command's transaction now rather than when the command returns, so that the store and
 * the highlights are updated against the text as changed. Every issue's new position goes to the
 * store at once, because recording the cut redraws the highlights from there.
 */
function dispatchNow(editor: Editor, tr: Transaction) {
  tr.setMeta('preventDispatch', true)
  editor.view.dispatch(tr)
  storeRanges(reviewPluginKey.getState(editor.state)?.anchors ?? [])
}

/** Where the words an issue wants cut are now: its tracked range while it still holds them, else found by its quote. */
function passageToCut(editor: Editor, doc: ProseMirrorNode, issue: ReviewIssue): Range | null {
  const { range } = issue
  const isTracked = range && range.from < range.to && range.to <= doc.content.size
  if (isTracked && isQuoteText(doc.textBetween(range.from, range.to, ' ', '\ufffc'), issue.exact_quote)) return range
  return resolveIssueAnchor(editor, issue.prefix, issue.exact_quote, issue.suffix)
}

/** Cuts the passage. `mapAnchors` sees the same deletion, so a redo is tracked the same way. */
function cutPassage(editor: Editor, tr: Transaction, run: boolean, issue: ReviewIssue): boolean {
  if (issue.status === 'applied') return false
  const passage = passageToCut(editor, tr.doc, issue)
  if (!passage) return false
  if (!run) return true
  const plan = planCut(tr.doc, passage)
  dispatchNow(editor, tr.delete(plan.range.from, plan.range.to))
  rememberCut(issue.id, plan.slice)
  useReviewIssueStore.getState().applyCut(issue.id, { from: plan.range.from, to: plan.range.from }, plan.context)
  return true
}

/** Puts the cut words back where they were; false when that place can't be found. */
function restorePassage(editor: Editor, tr: Transaction, run: boolean, issue: ReviewIssue): boolean {
  const point = resolveCut(tr.doc, issue)
  if (!point || !run) return point !== null
  const between = !tr.doc.resolve(point.from).parent.isTextblock
  tr.replace(point.from, point.to, sliceForRevert(editor, issue.id, issue.exact_quote, between))
  const range = innerTextRange(tr.doc, { from: tr.mapping.map(point.from, -1), to: tr.mapping.map(point.to, 1) })
  dispatchNow(editor, tr)
  useReviewIssueStore.getState().restoreCut(issue.id, range)
  return true
}

export const ReviewExtension = Extension.create<ReviewExtensionOptions>({
  name: 'reviewExtension',

  onDestroy() {
    if (staleTimeout) {
      clearTimeout(staleTimeout)
      staleTimeout = null
    }
    pendingDrops.clear()
  },

  addOptions() {
    return {
      highlightClass: 'margin-review-highlight',
    }
  },

  addCommands() {
    return {
      syncReviewDecorations: () => ({ tr, dispatch }) => {
        if (dispatch) {
          tr.setMeta(reviewPluginKey, { type: 'SYNC' })
          dispatch(tr)
        }
        return true
      },

      applyReviewIssue: (issueId: string) => ({ tr, dispatch, editor }) => {
        const issue = useReviewIssueStore.getState().issues.find(i => i.id === issueId)
        if (!issue) return false
        // Never apply an empty replacement: it would delete the quoted text (any issue kind)
        if (!canAcceptIssue(issue)) return false
        if (isCut(issue)) return cutPassage(editor, tr, Boolean(dispatch), issue)

        let range = issue.range
        if (!range || range.from > range.to || range.to > tr.doc.content.size) {
          const targetQuote = issue.status === 'applied' ? issue.suggested_replacement : issue.exact_quote
          range = resolveIssueAnchor(editor, issue.prefix, targetQuote, issue.suffix)
          if (range) {
            useReviewIssueStore.getState().updateIssueRange(issueId, range)
          }
        }
        if (!range || range.from > range.to || range.to > tr.doc.content.size) return false

        const { from, to } = range
        const replacement = issue.suggested_replacement

        if (dispatch) {
          tr.setMeta(reviewPluginKey, {
            type: 'APPLYING',
            issueId,
            replacementLength: replacement.length,
          })
          tr.insertText(replacement, from, to)
          dispatch(tr)
          useReviewIssueStore.getState().updateIssueRange(issueId, { from, to: from + replacement.length })
          useReviewIssueStore.getState().resolveIssue(issueId, 'applied')
        }
        return true
      },

      revertReviewIssue: (issueId: string) => ({ tr, dispatch, editor }) => {
        const issue = useReviewIssueStore.getState().issues.find(i => i.id === issueId)
        if (!issue) return false
        if (isCut(issue)) return restorePassage(editor, tr, Boolean(dispatch), issue)

        let range = issue.range
        if (!range || range.from > range.to || range.to > tr.doc.content.size) {
          const targetQuote = issue.status === 'applied' ? issue.suggested_replacement : issue.exact_quote
          range = resolveIssueAnchor(editor, issue.prefix, targetQuote, issue.suffix)
          if (range) {
            useReviewIssueStore.getState().updateIssueRange(issueId, range)
          }
        }
        if (!range || range.from > range.to || range.to > tr.doc.content.size) return false

        const { from, to } = range
        const originalText = issue.exact_quote

        if (dispatch) {
          tr.setMeta(reviewPluginKey, {
            type: 'REVERTING',
            issueId,
            originalLength: originalText.length,
          })
          tr.insertText(originalText, from, to)
          dispatch(tr)
          useReviewIssueStore.getState().updateIssueRange(issueId, { from, to: from + originalText.length })
          useReviewIssueStore.getState().resolveIssue(issueId, 'pending')
        }
        return true
      },

      dismissReviewIssue: (issueId: string) => ({ tr, dispatch, editor }) => {
        const issue = useReviewIssueStore.getState().issues.find(i => i.id === issueId)
        if (!issue) return false

        if (issue.status === 'applied' && isCut(issue)) {
          restorePassage(editor, tr, Boolean(dispatch), issue)
        } else if (issue.status === 'applied' && issue.range) {
          const { from, to } = issue.range
          if (from <= to && to <= tr.doc.content.size) {
            const originalText = issue.exact_quote
            if (dispatch) {
              tr.setMeta(reviewPluginKey, {
                type: 'REVERTING',
                issueId,
                originalLength: originalText.length,
              })
              tr.insertText(originalText, from, to)
              dispatch(tr)
              useReviewIssueStore.getState().updateIssueRange(issueId, { from, to: from + originalText.length })
            }
          }
        } else if (dispatch) {
          tr.setMeta(reviewPluginKey, {
            type: 'DISMISSING',
            issueId,
          })
          dispatch(tr)
        }
        useReviewIssueStore.getState().resolveIssue(issueId, 'dismissed')
        return true
      },
    }
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<ReviewPluginState>({
        key: reviewPluginKey,

        state: {
          init(_, { doc }) {
            return freshState(doc)
          },

          apply(tr, oldPluginState, oldEditorState, newEditorState) {
            return applyReviewTransaction(tr, oldPluginState, oldEditorState.doc, newEditorState.doc)
          },
        },

        props: {
          decorations(state) {
            return reviewPluginKey.getState(state)?.decorations ?? DecorationSet.empty
          },

          handleClick(_view, _pos, event) {
            const target = event.target as HTMLElement | null
            const highlight = target?.closest(REVIEW_ANCHOR_SELECTOR) as HTMLElement | null
            if (highlight && highlight.dataset.reviewId) {
              const index = Number(highlight.dataset.anchorIndex ?? 0)
              useReviewIssueStore.getState().selectIssueLocation(highlight.dataset.reviewId, Number.isFinite(index) ? index : 0)
              return true
            }
            return false
          },
        },

        appendTransaction(_transactions, _oldState, newState) {
          const pluginState = reviewPluginKey.getState(newState)
          if (pluginState) syncStoreFromPlugin(pluginState)
          return null
        },
      }),
      reviewHoverPlugin(state => reviewPluginKey.getState(state)?.decorations ?? DecorationSet.empty),
    ]
  },
})
