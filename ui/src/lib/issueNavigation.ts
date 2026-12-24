import type { Editor } from '@tiptap/core'
import { useEditorStore } from '../stores/editorStore'
import { useReviewIssueStore, type ReviewIssue } from '../stores/reviewIssueStore'
import { toast } from '../stores/toastStore'
import { resolveAnchorInContext, resolveIssueAnchor } from './anchorResolver'
import { openWorkspaceFile } from './openFile'
import { resolveCut } from './reviewCut'
import { anchorRange, isCut, issueAnchors, pathsMatch } from './reviewIssueMigration'

type Range = { from: number; to: number }

/** Space kept above a location scrolled into view, so it is not under the toolbar. */
const SCROLL_MARGIN_PX = 150

/**
 * Where the issue's own passage sits in the open file: its tracked range, else found by the words
 * that are there now, or by the text around them once they have been cut.
 */
export function resolvePrimaryRange(editor: Editor, issue: ReviewIssue): Range | null {
  if (issue.range) return issue.range
  const applied = issue.status === 'applied'
  if (applied && isCut(issue)) return resolveCut(editor.state.doc, issue)
  return resolveIssueAnchor(editor, issue.prefix, applied ? issue.suggested_replacement : issue.exact_quote, issue.suffix)
}

/**
 * Where one of the issue's locations sits in the open file: its tracked range, else found by its
 * quote (and remembered). Null when the location is in another file or its text is gone.
 */
export function resolveLocationRange(editor: Editor, issue: ReviewIssue, index: number, currentPath: string | null): Range | null {
  const anchor = issueAnchors(issue)[index]
  if (!anchor || !currentPath || !pathsMatch(anchor.file || issue.chapter, currentPath)) return null
  const tracked = anchorRange(issue, index)
  if (tracked) return tracked
  if (index === 0 && issue.status === 'applied' && isCut(issue)) return resolveCut(editor.state.doc, issue)
  const quote = index === 0 && issue.status === 'applied' ? issue.suggested_replacement : anchor.exactQuote
  // Only beside its own words: another occurrence of the same quote is a different location
  const found = resolveAnchorInContext(editor, anchor.prefix, quote, anchor.suffix)
  if (found) useReviewIssueStore.getState().updateAnchorRange(issue.id, index, found)
  return found
}

/** Scrolls the editor so the range is on screen, only when it is not already. */
export function scrollRangeIntoView(editor: Editor, range: Range) {
  try {
    const view = editor.view
    const coords = view.coordsAtPos(range.from)
    const parent = view.dom.closest('.overflow-y-auto')
    if (parent instanceof HTMLElement) {
      const box = parent.getBoundingClientRect()
      if (coords.top >= box.top + 8 && coords.bottom <= box.bottom - 8) return
      parent.scrollTo({ top: coords.top - box.top + parent.scrollTop - SCROLL_MARGIN_PX, behavior: 'smooth' })
      return
    }
    if (coords.top >= 8 && coords.bottom <= window.innerHeight - 8) return
    window.scrollTo({ top: coords.top + window.scrollY - SCROLL_MARGIN_PX, behavior: 'smooth' })
  } catch (e) {
    console.warn('Could not scroll to the review location:', e)
  }
}

/**
 * Moves the issue to one of its locations: selects it (the popover follows and scrolls to it),
 * opening the location's file first when it is in another one.
 */
export async function goToIssueLocation(issue: ReviewIssue, index: number): Promise<void> {
  useReviewIssueStore.getState().selectIssueLocation(issue.id, index)
  const anchor = issueAnchors(issue)[index]
  const file = anchor?.file || issue.chapter
  const { currentFilePath, openedFiles } = useEditorStore.getState()
  if (!file || (currentFilePath && pathsMatch(file, currentFilePath))) return
  const match = openedFiles.find(f => pathsMatch(f.path, file))
  if (!match) {
    toast.error(`Could not find "${file}" in this workspace.`)
    return
  }
  await openWorkspaceFile(match.path)
}

/**
 * Edit: goes to the location and puts the cursor at the end of its words in the manuscript, ready
 * to type. The selection is left collapsed, so the selection router does not open.
 */
export async function editIssueLocation(issue: ReviewIssue, index: number): Promise<void> {
  await goToIssueLocation(issue, index)
  const { editor, currentFilePath } = useEditorStore.getState()
  if (!editor || editor.isDestroyed) return
  const live = useReviewIssueStore.getState().issues.find(i => i.id === issue.id) ?? issue
  const range = resolveLocationRange(editor, live, index, currentFilePath)
  if (!range) {
    toast.info('That passage was not found in the open file.')
    return
  }
  editor.chain().focus().setTextSelection(range.to).run()
  scrollRangeIntoView(editor, range)
}
