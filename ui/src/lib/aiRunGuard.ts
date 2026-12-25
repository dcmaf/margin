import { type AiPendingEdit, useEditorStore } from '../stores/editorStore'
import { toast } from '../stores/toastStore'
import { normalizeMarkdownText } from './workspaceStatus'

// An AI edit run snapshots the open file's text when it starts and applies its
// result to the editor when it ends. If the open file changes in between, the
// result and the snapshot belong to a different file than the one on screen,
// and the next save writes one chapter's text into another. These helpers tie a
// run to the file it started on.

export interface AiRunHandle {
  path: string | null
}

/** Mark a run as started on the open file. Pair with endAiRun in a finally block. */
export function beginAiRun(): AiRunHandle {
  const handle = { path: useEditorStore.getState().currentFilePath }
  useEditorStore.getState().setAiRun(handle)
  return handle
}

/** Clear the run, unless a newer run has replaced it. */
export function endAiRun(handle: AiRunHandle): void {
  if (useEditorStore.getState().aiRun === handle) useEditorStore.getState().setAiRun(null)
}

/** True while the editor still shows the file the run started on. */
export function isOnRunFile(handle: AiRunHandle): boolean {
  return useEditorStore.getState().currentFilePath === handle.path
}

// A thread's writing turn (Propose, Apply or Update plan) writes workspace files on the backend and captures
// everything that changed on disk as its changeset. An autosave landing in that window
// would be captured as the thread's edit (and undone by Reject), or overwrite the turn's
// write. While such a turn runs, background saves wait; the editor keeps the typing and
// the changeset's three-way merge folds it in when the turn ends.
let writingTurns = 0

/** Hold background saves until the returned release function is called (idempotent). */
export function beginWritingTurn(): () => void {
  writingTurns += 1
  let released = false
  return () => {
    if (released) return
    released = true
    writingTurns = Math.max(0, writingTurns - 1)
  }
}

/** True while a thread's writing turn (Propose, Apply or Update plan) is in flight. */
export function isWritingTurnActive(): boolean {
  return writingTurns > 0
}

/**
 * Why the open file's text may not be replaced now, or null. A running AI edit remembers positions and the
 * whole text from when it started, and one waiting for Accept or Reject the text to go back to.
 */
export function aiEditInTheWay(): string | null {
  const { aiRun, aiPendingEdit, currentFilePath } = useEditorStore.getState()
  if (aiRun) return 'Wait for the AI edit to finish, or stop it, then try again.'
  if (aiPendingEdit && aiPendingEdit.filePath === currentFilePath) return 'Accept or reject the AI changes first.'
  return null
}

/** True when the open file has unsaved edits. */
export function isActiveFileDirty(): boolean {
  const { currentFilePath, openedFiles, content } = useEditorStore.getState()
  if (!currentFilePath) return false
  const file = openedFiles.find(f => f.path === currentFilePath)
  if (!file) return false
  return normalizeMarkdownText(file.originalContent || '') !== normalizeMarkdownText(content || '')
}

/**
 * What a thread turn is told about the open file. The backend writes `content` to disk before the turn, so
 * only unsaved edits are sent: a clean copy may be older than the file, and would undo what changed it.
 */
export function openFileForTurn(): { activeFile: string | null; content?: string } {
  const { currentFilePath, content } = useEditorStore.getState()
  return { activeFile: currentFilePath, content: isActiveFileDirty() ? content : undefined }
}

/**
 * Refuse to change the open file (or workspace) while an AI edit runs or a harness
 * review awaits Accept/Reject. Returns true, and tells the user, when it must not happen.
 *
 * A pending harness review blocks too: the agent's version is already on disk and the
 * editor holds the merge. Leaving would need the review's own reject (which keeps the
 * user's in-run edits); reverting to the pre-run snapshot instead loses them, and caching
 * that snapshot later overwrites the agent's version.
 */
export function refuseWhileAiBusy(): boolean {
  const { aiRun, aiPendingEdit, currentFilePath } = useEditorStore.getState()
  if (aiRun) {
    toast.info('Wait for the AI edit to finish, or stop it, before switching files.')
    return true
  }
  if (aiPendingEdit?.harness && aiPendingEdit.filePath === currentFilePath) {
    toast.info('Accept or reject the AI changes before leaving this file.')
    return true
  }
  if (isWritingTurnActive() && isActiveFileDirty()) {
    toast.info('A conversation is changing files. Your unsaved edits are kept and saved when it finishes; switch files then.')
    return true
  }
  return false
}

/**
 * Text to save for `path`, or null when nothing may be saved right now.
 *
 * - Endpoint preview for this file: its pre-AI text (the disk still holds it).
 * - Harness review for this file: null. The agent already wrote its version to disk;
 *   saving the pre-run snapshot would silently undo it. Accept/Reject decide what is saved.
 * - Otherwise (including a preview that belongs to another file): the editor text.
 */
export function savableContent(path: string): string | null {
  const { aiPendingEdit, content } = useEditorStore.getState()
  if (!aiPendingEdit || aiPendingEdit.filePath !== path) return content
  return aiPendingEdit.harness ? null : aiPendingEdit.previousContent
}

/**
 * The stored AI suggestion, if it can be shown again on top of `savedContent` (the file
 * as it is on disk). Not when the file changed since: rejecting would put back the text
 * from before that change. While a harness review is open, disk holds the agent's version.
 */
export function restorablePendingEdit(
  pending: AiPendingEdit | null,
  path: string,
  savedContent: string
): AiPendingEdit | null {
  if (!pending?.editorContent || pending.filePath !== path) return null
  const expected = pending.harness ? pending.aiContent : pending.previousContent
  return normalizeMarkdownText(expected ?? '') === normalizeMarkdownText(savedContent) ? pending : null
}
