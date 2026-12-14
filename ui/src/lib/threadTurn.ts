import { useEditorStore } from '../stores/editorStore'
import { toast } from '../stores/toastStore'
import { beginWritingTurn } from './aiRunGuard'
import { applyChangesetToOpenFile } from './applyHarnessResult'
import { openWorkspaceFile } from './openFile'
import { isAbortError } from './reviewApi'
import { getChangeset, type ChangesetDetail, type ChangesetManifest } from './reviewChangesetApi'
import { pathsMatch } from './reviewIssueMigration'
import type { ThreadEvent } from './reviewThreadApi'
import { saveCurrentFile } from './saveFile'

export interface ThreadTurnStream {
  /** The review run or planning thread the turn's changesets belong to */
  ownerId: string
  /** The turn may write files, so background saves wait until its changes are merged */
  writes: boolean
  signal: AbortSignal
  /** False once the author has moved on (another run or workspace): its events are then dropped */
  isCurrent: () => boolean
  send: (onEvent: (event: ThreadEvent) => void, signal: AbortSignal) => Promise<void>
  onEvent: (event: ThreadEvent) => void
  /** After a changeset's text has been merged into the open file */
  onChangesetMerged?: (changeset: ChangesetManifest, detail: ChangesetDetail) => void
}

/** Runs one streamed turn to its end, keeping the open file in step. Returns an error to show, or null. */
export async function streamThreadTurn(turn: ThreadTurnStream): Promise<string | null> {
  const releaseSaves = turn.writes ? beginWritingTurn() : null
  const merges: Promise<void>[] = []
  const merge = async (changeset: ChangesetManifest) => {
    try {
      const detail = await getChangeset(changeset.id, turn.ownerId)
      if (!turn.isCurrent()) return
      applyChangesetToOpenFile(detail.files.map(f => ({ path: f.path, before: f.before, after: f.after })))
      turn.onChangesetMerged?.(changeset, detail)
    } catch (err) {
      console.warn('[threads] could not sync the open file with the changeset', err)
    }
  }
  try {
    await turn.send(event => {
      if (!turn.isCurrent()) return
      turn.onEvent(event)
      if (event.kind === 'changeset') merges.push(merge(event.changeset))
    }, turn.signal)
    return null
  } catch (err) {
    if (isAbortError(err) && turn.signal.aborted) return null
    return err instanceof Error ? err.message : 'The thread turn failed.'
  } finally {
    if (releaseSaves) {
      await Promise.allSettled(merges)
      releaseSaves()
      void saveCurrentFile()
    }
  }
}

/** Opens a changed file; `reveal` is told which one, so the editor scrolls to its first proposed change. */
export async function openChangedFile(path: string, reveal: (path: string | null) => void): Promise<void> {
  const { openedFiles } = useEditorStore.getState()
  const file = openedFiles.find(f => f.path === path) ?? openedFiles.find(f => pathsMatch(f.path, path))
  if (!file) {
    toast.error(`Could not find "${path}" in this workspace.`)
    return
  }
  reveal(file.path)
  if (!(await openWorkspaceFile(file.path))) reveal(null)
}
