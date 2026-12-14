import { useEffect } from 'react'
import type { Editor } from '@tiptap/core'
import { useStore } from 'zustand'
import { proposedHunks, undecidedChangesets, type ProposedHunk } from '../../lib/proposedChanges'
import { scrollRangeIntoView } from '../../lib/issueNavigation'
import { isAbortError } from '../../lib/reviewApi'
import { getChangeset } from '../../lib/reviewChangesetApi'
import { useEditorStore } from '../../stores/editorStore'
import type { ChangeSource } from '../../lib/threadState'
import { changeSourceFor } from '../../stores/activeChangeSource'
import { usePlanThreadStore } from '../../stores/planThreadStore'
import { useThreadStore } from '../../stores/threadStore'
import { proposedChangesPluginKey } from './ProposedChangesExtension'

function show(editor: Editor, hunks: ProposedHunk[]) {
  if (editor.isDestroyed) return
  editor.view.dispatch(editor.state.tr.setMeta(proposedChangesPluginKey, { hunks }).setMeta('addToHistory', false))
}

/** Scrolls to the file's first proposed change when the author asked to see it. */
function revealIfAsked(editor: Editor, path: string, source: ChangeSource) {
  const { revealProposedIn, clearReveal } = source
  if (revealProposedIn !== path || editor.isDestroyed) return
  clearReveal()
  const marks = proposedChangesPluginKey.getState(editor.state)?.decorations.find() ?? []
  if (marks.length === 0) return
  const from = Math.min(...marks.map(m => m.from))
  scrollRangeIntoView(editor, { from, to: from })
}

/** Which undecided changes the open file has, as text: it changes only when they do. */
function signatureOf(changesets: Parameters<typeof undecidedChangesets>[0], path: string | null): string {
  const pending = undecidedChangesets(changesets, path).map(cs => [
    cs.id,
    cs.files.map(f => f.hunks.map(h => [h.id, h.status, h.afterText])),
  ])
  return pending.length > 0 ? JSON.stringify(pending) : ''
}

/**
 * Keeps the editor's marks for proposed changes in step with the changesets on screen: the review
 * run's in Review mode, the open planning thread's in the Plans tab. The Git diff view has its own marks for the same text, so they give way to it.
 */
export function useProposedChanges(editor: Editor | null) {
  const path = useEditorStore(s => s.currentFilePath)
  const mode = useEditorStore(s => s.mode)
  const diffMode = useEditorStore(s => s.diffMode)
  const plansOpen = usePlanThreadStore(s => s.plansOpen)
  const shown = changeSourceFor(mode, plansOpen)
  const source = shown ?? useThreadStore
  const visible = shown !== null && !diffMode
  const runId = useStore(source, s => s.runId)
  const signature = useStore(source, s => (visible ? signatureOf(Object.values(s.changesets), path) : ''))

  // The file was already open, with its marks drawn
  const reveal = useStore(source, s => s.revealProposedIn)
  useEffect(() => {
    if (!editor || !path || reveal !== path) return
    const drawn = proposedChangesPluginKey.getState(editor.state)?.hunks[0]?.path
    if (!signature || drawn === path) revealIfAsked(editor, path, source.getState())
  }, [editor, path, reveal, signature, source])

  useEffect(() => {
    if (!editor || !path) return
    if (!signature) {
      show(editor, [])
      return
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
    const pending = undecidedChangesets(Object.values(source.getState().changesets), path)
    Promise.all(pending.map(cs => getChangeset(cs.id, runId, signal)))
      .then(details => {
        if (controller.signal.aborted) return
        show(editor, details.flatMap(d => proposedHunks(d, path)))
        revealIfAsked(editor, path, source.getState())
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        if (!isAbortError(err)) console.warn('Could not mark the proposed changes in the document:', err)
        show(editor, [])
      })
    return () => controller.abort()
  }, [editor, path, runId, signature, source])
}
