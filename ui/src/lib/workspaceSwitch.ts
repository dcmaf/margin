import { useEditorStore } from '../stores/editorStore'
import { toast } from '../stores/toastStore'
import { useReviewIssueStore } from '../stores/reviewIssueStore'
import { refuseWhileAiBusy } from './aiRunGuard'

// The backend resolves file paths against the active workspace. Once it switches,
// the open file's relative path points into the new workspace, so a save in that
// window writes (or creates) a same-named file there.

/** Run before asking the backend to change the active workspace. False = do not switch. */
export async function prepareWorkspaceSwitch(): Promise<boolean> {
  if (refuseWhileAiBusy()) return false
  const save = useEditorStore.getState().saveActiveFile
  if (save && !(await save())) {
    toast.error('Could not save the open file, so the workspace was not switched.')
    return false
  }
  // Review decisions still waiting to be sent belong to this folder's run; the next folder would refuse them
  await useReviewIssueStore.getState().flushIssuePatches()
  return true
}

/** Run as soon as the backend has switched: no save may target the old file path now. */
export function detachOpenFile(): void {
  const store = useEditorStore.getState()
  store.editor?.commands.clearAiHighlight()
  store.setAiPendingEdit(null)
  // In memory only. setCurrentFilePath(null) would also record "no file" as the
  // workspace's last open file, so returning to it would no longer reopen that file.
  useEditorStore.setState({ currentFilePath: null, content: '' })
}

/**
 * After a failed startup load (backend not up yet): drop the restored active path and
 * its never-loaded, empty text, so nothing can save it and no blank document is shown.
 * In memory only, like detachOpenFile: the stored path stays, so the retry reopens it.
 */
export function resetUnloadedActiveFile(): void {
  useEditorStore.setState({ currentFilePath: null, content: '', isDocumentLoading: false })
}
