import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { DecorationSet } from '@tiptap/pm/view'
import { buildProposedChangeDecorations } from '../../lib/proposedChangeDecorations'
import type { ProposedHunk } from '../../lib/proposedChanges'
import { changeSourceFor } from '../../stores/activeChangeSource'
import { useEditorStore } from '../../stores/editorStore'
import { usePlanThreadStore } from '../../stores/planThreadStore'

interface ProposedChangesState {
  hunks: ProposedHunk[]
  decorations: DecorationSet
}

export const proposedChangesPluginKey = new PluginKey<ProposedChangesState>('proposedChanges')

const EMPTY: ProposedChangesState = { hunks: [], decorations: DecorationSet.empty }

function openInDiff(hunk: ProposedHunk) {
  const source = changeSourceFor(useEditorStore.getState().mode, usePlanThreadStore.getState().plansOpen)
  source?.getState().setOpenChangesetId(hunk.changesetId, { path: hunk.path, hunkId: hunk.hunkId })
}

/**
 * Marks undecided proposed changes in the document. `useProposedChanges` supplies them through
 * the plugin's meta; each is found again by its wording whenever the text changes, so one the
 * author has rewritten stops being marked.
 */
export const ProposedChangesExtension = Extension.create({
  name: 'proposedChanges',

  addProseMirrorPlugins() {
    return [
      new Plugin<ProposedChangesState>({
        key: proposedChangesPluginKey,
        state: {
          init: () => EMPTY,
          apply(tr, prev) {
            const meta = tr.getMeta(proposedChangesPluginKey) as { hunks: ProposedHunk[] } | undefined
            const hunks = meta?.hunks ?? prev.hunks
            if (!meta && !tr.docChanged) return prev
            if (hunks.length === 0) return EMPTY
            return { hunks, decorations: buildProposedChangeDecorations(tr.doc, hunks, openInDiff) }
          },
        },
        props: {
          decorations: state => proposedChangesPluginKey.getState(state)?.decorations,
        },
      }),
    ]
  },
})
