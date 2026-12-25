import { EDITED_SINCE, useReviewFixesStore } from '../stores/reviewFixesStore'
import { useEditorStore } from '../stores/editorStore'
import { useReviewIssueStore } from '../stores/reviewIssueStore'
import { toast } from '../stores/toastStore'
import { rangeHoldsQuote, resolveAnchorInContext } from './anchorResolver'
import type { ChangesetManifest } from './reviewChangesetApi'
import { isCut, pathsMatch } from './reviewIssueMigration'

/**
 * Takes back a fix whose wording the author has changed with Update since. The batch's own undo would see
 * that as an edit of the paragraph, so the words are put back like those of a fix accepted alone. False
 * when the wording is the batch's, or isn't in the open chapter.
 */
function revertUpdatedWording(changeset: ChangesetManifest): boolean {
  const { editor, currentFilePath } = useEditorStore.getState()
  const issue = useReviewIssueStore.getState().issues.find(i => i.id === changeset.issueId)
  if (!issue || issue.status !== 'applied' || isCut(issue) || !changeset.replacement) return false
  const wording = issue.suggested_replacement
  if (wording === changeset.replacement) return false
  if (!editor || editor.isDestroyed || !currentFilePath || !pathsMatch(issue.chapter, currentFilePath)) return false
  const { range } = issue
  const place = range && rangeHoldsQuote(editor, range, wording)
    ? range
    : resolveAnchorInContext(editor, issue.prefix, wording, issue.suffix)
  if (!place) return false
  useReviewIssueStore.getState().updateIssueRange(issue.id, place)
  if (!editor.commands.revertReviewIssue(issue.id)) return false
  editor.commands.syncReviewDecorations?.()
  return true
}

/** Undoes one applied fix, and tells the author how it went. */
export async function undoAppliedFix(changeset: ChangesetManifest): Promise<void> {
  try {
    if (revertUpdatedWording(changeset)) {
      toast.info('Reverted to original text.')
      await useReviewFixesStore.getState().settleReverted(changeset)
      return
    }
    const undone = await useReviewFixesStore.getState().undo(changeset)
    if (undone) toast.info('Fix undone. It is back in the queue.')
    else toast.error(`${EDITED_SINCE} Applied together, in the review panel, shows both versions.`)
  } catch (err) {
    toast.error(err instanceof Error ? err.message : 'Could not undo this fix.')
  }
}
