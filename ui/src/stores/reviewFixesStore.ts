import { create } from 'zustand'
import { aiEditInTheWay, beginWritingTurn, isActiveFileDirty } from '../lib/aiRunGuard'
import { applyChangesetToOpenFile } from '../lib/applyHarnessResult'
import { planCut } from '../lib/reviewCut'
import { rangeOfFix, textBeside } from '../lib/fixPlaces'
import type { ChangesetManifest, UpdatedDiskFile } from '../lib/reviewChangesetApi'
import { applyFixes, undoFix, type SkippedFix, type TickedFix, type UndoConflict } from '../lib/reviewFixesApi'
import { isCut } from '../lib/reviewIssueMigration'
import { saveCurrentFile } from '../lib/saveFile'
import { useEditorStore } from './editorStore'
import { useReviewIssueStore, type ReviewIssue } from './reviewIssueStore'
import { useThreadStore } from './threadStore'

/** Fixes applied together from the Review fixes window. What was applied is kept as changesets, in `threadStore`. */
interface ReviewFixesState {
  /** A batch or an undo is being written */
  busy: boolean
  /** By changeset: undos that stopped because the paragraph was edited since */
  conflicts: Record<string, UndoConflict>
  /** These two throw with a message for the author when nothing could be done. */
  apply: (runId: string, issues: ReviewIssue[]) => Promise<{ applied: ChangesetManifest[]; skipped: SkippedFix[] }>
  /** False when the paragraph was edited since: nothing is written, and `conflicts` has both versions. */
  undo: (changeset: ChangesetManifest) => Promise<boolean>
  /** After its words were put back in the editor: the fix leaves the list, unless more of its paragraph was edited. */
  settleReverted: (changeset: ChangesetManifest) => Promise<void>
}

function tickedFix(issue: ReviewIssue): TickedFix {
  const { editor } = useEditorStore.getState()
  const cut = isCut(issue)
  const range = editor && !editor.isDestroyed ? rangeOfFix(editor, issue) : null
  return {
    issueId: issue.id,
    risk: issue.risk ?? 'high',
    action: cut ? 'cut' : 'replace',
    exactQuote: issue.exact_quote,
    replacement: cut ? '' : issue.suggested_replacement,
    // Read before the text goes: it is how the editor finds the place of a cut again
    cutContext: cut && range && editor ? planCut(editor.state.doc, range).context : null,
    beside: range && editor ? textBeside(editor.state, range) : null,
  }
}

interface Written {
  issues: ReviewIssue[]
  updatedFiles: UpdatedDiskFile[]
}

export const useReviewFixesStore = create<ReviewFixesState>((set, get) => {
  /** Writes on the server while background saves wait, so neither overwrites the other. */
  const write = async <T extends Written>(runId: string, call: () => Promise<T>, manifestsOf: (r: T) => ChangesetManifest[]): Promise<T> => {
    if (get().busy) throw new Error('Wait for the last change to finish.')
    const refuseDuringAiEdit = () => {
      const reason = aiEditInTheWay()
      if (reason) throw new Error(reason)
    }
    refuseDuringAiEdit()
    set({ busy: true })
    let releaseSaves: (() => void) | null = null
    try {
      await saveCurrentFile()
      if (isActiveFileDirty()) throw new Error('Save your changes to the open file first.')
      await useReviewIssueStore.getState().flushIssuePatches()
      refuseDuringAiEdit()  // one may have started meanwhile
      releaseSaves = beginWritingTurn()
      const result = await call()
      const manifests = manifestsOf(result)
      if (useThreadStore.getState().runId === runId) {
        useThreadStore.setState(s => ({ changesets: { ...s.changesets, ...Object.fromEntries(manifests.map(m => [m.id, m])) } }))
      }
      // The statuses first: they decide which words each issue is looked up by in the new text
      useReviewIssueStore.getState().applyFixResults(result.issues)
      applyChangesetToOpenFile(result.updatedFiles)
      const { editor, currentFilePath } = useEditorStore.getState()
      if (editor && !editor.isDestroyed && currentFilePath) {
        useReviewIssueStore.getState().reanchorActiveIssues(editor, currentFilePath)
        editor.commands.syncReviewDecorations?.()
      }
      return result
    } finally {
      releaseSaves?.()
      set({ busy: false })
    }
  }

  return {
    busy: false,
    conflicts: {},

    apply: async (runId, issues) => {
      // The places are read once the chapter is saved, and the author can't type behind the window
      const { applied, skipped } = await write(runId, () => applyFixes(runId, issues.map(tickedFix)), r => r.applied)
      return { applied, skipped }
    },

    undo: async changeset => {
      const { conflict } = await write(changeset.runId, () => undoFix(changeset.runId, changeset.id), r => [r.changeset])
      set(state => {
        const conflicts = { ...state.conflicts }
        delete conflicts[changeset.id]
        return { conflicts: conflict ? { ...conflicts, [changeset.id]: conflict } : conflicts }
      })
      return conflict === null
    },

    settleReverted: async changeset => {
      try {
        await write(changeset.runId, () => undoFix(changeset.runId, changeset.id), r => [r.changeset])
      } catch (err) {
        console.warn('Could not take a reverted fix off the list:', err)
      }
    },
  }
})

/** Issues whose fix was applied with others and undone since. */
export function undoneIssues(changesets: Record<string, ChangesetManifest>): string[] {
  return Object.values(changesets).filter(c => c.batchId && c.status === 'rejected').map(c => c.issueId ?? '')
}

/** The fixes applied together in this run, newest first; undone ones are left out. */
export function appliedFixes(changesets: Record<string, ChangesetManifest>): ChangesetManifest[] {
  return Object.values(changesets)
    .filter(c => c.batchId && c.status === 'accepted')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** The changeset that applied an issue's fix with others. Its undo checks for later edits, so Revert goes through it. */
export function batchFixOf(issueId: string): ChangesetManifest | null {
  return appliedFixes(useThreadStore.getState().changesets).find(c => c.issueId === issueId) ?? null
}

export const EDITED_SINCE = "You've edited this paragraph since, so it was left as it is."
