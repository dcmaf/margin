import { useMemo, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { openWorkspaceFile } from '../../lib/openFile'
import { chapterToFix, readyFixes } from '../../lib/reviewFixes'
import { pathsMatch } from '../../lib/reviewIssueMigration'
import { useEditorStore } from '../../stores/editorStore'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { toast } from '../../stores/toastStore'
import { ReviewFixesModal } from './ReviewFixesModal'

/** "Review fixes (N)" above the queue, and the window it opens. */
export function ReviewFixesButton({ runId, runningThreads }: { runId: string; runningThreads: ReadonlySet<string> }) {
  const issues = useReviewIssueStore(s => s.issues)
  const revisionStatus = useReviewIssueStore(s => s.revisionStatus)
  const currentPath = useEditorStore(s => s.currentFilePath)
  const isLoading = useEditorStore(s => s.isDocumentLoading)
  // The chapter stays the same while the window is open, also once its last fix is applied
  const [openChapter, setOpenChapter] = useState<string | null>(null)

  const ready = useMemo(() => readyFixes(issues, { revisionStatus, runningThreads }), [issues, revisionStatus, runningThreads])
  const chapter = openChapter ?? chapterToFix(ready, currentPath)
  const fixes = useMemo(() => (chapter ? ready.filter(i => pathsMatch(i.chapter, chapter)) : []), [ready, chapter])

  const open = async () => {
    if (!chapter) return
    if (!currentPath || !pathsMatch(chapter, currentPath)) {
      const match = useEditorStore.getState().openedFiles.find(f => pathsMatch(f.path, chapter))
      if (!match) {
        toast.error(`Could not find "${chapter}" in this workspace.`)
        return
      }
      if (!(await openWorkspaceFile(match.path))) return
    }
    setOpenChapter(chapter)
  }

  // Another file was opened: the window must not come back by itself with this one
  if (openChapter !== null && currentPath !== null && !isLoading && !pathsMatch(openChapter, currentPath)) setOpenChapter(null)
  const isShown = openChapter !== null && currentPath !== null && pathsMatch(openChapter, currentPath) && !isLoading
  return (
    <>
      {fixes.length > 0 && (
        <button
          type="button"
          data-testid="review-fixes-button"
          onClick={() => void open()}
          title={`Read the low and medium-risk fixes for ${chapter?.split('/').pop()} in one place, and apply the ones you tick`}
          className="shrink-0 self-start mx-1 flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] text-[11px] font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 cursor-pointer"
        >
          <ListChecks className="w-3.5 h-3.5" />
          <span>Review fixes ({fixes.length})</span>
        </button>
      )}
      {isShown && <ReviewFixesModal runId={runId} chapter={openChapter} fixes={fixes} onClose={() => setOpenChapter(null)} />}
    </>
  )
}
