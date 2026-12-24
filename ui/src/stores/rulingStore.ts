import { create } from 'zustand'
import { beginWritingTurn, isActiveFileDirty } from '../lib/aiRunGuard'
import { applyChangesetToOpenFile } from '../lib/applyHarnessResult'
import { scheduleFileRefresh } from '../lib/refreshFiles'
import type { UpdatedDiskFile } from '../lib/reviewChangesetApi'
import {
  declineRuling,
  listRulings,
  saveRuling,
  undoRuling,
  type RulingPlace,
  type RulingRecord,
  type SaveRulingRequest,
} from '../lib/rulings'
import { saveCurrentFile } from '../lib/saveFile'
import { useEditorStore } from './editorStore'

/** The rulings of the review run on screen, and the places one can be saved to. */
interface RulingStoreState {
  runId: string | null
  rulings: RulingRecord[]
  places: RulingPlace[]
  /** Whether `rulings` and `places` came from the server, or could not be loaded */
  status: 'loading' | 'ready' | 'failed'
  load: (runId: string) => Promise<void>
  /** These three throw with a message for the author when the server refuses. */
  save: (runId: string, issueId: string, req: SaveRulingRequest) => Promise<RulingRecord>
  decline: (runId: string, issueId: string, turn: number) => Promise<void>
  undo: (runId: string, ruling: RulingRecord) => Promise<void>
}

/** Writes `path` on the server while background saves wait, so neither overwrites the other. */
async function writePlan<T extends { updatedFile: UpdatedDiskFile | null }>(path: string, write: () => Promise<T>): Promise<T> {
  if (path && useEditorStore.getState().currentFilePath === path) {
    await saveCurrentFile()
    if (isActiveFileDirty()) throw new Error('Save your changes to the open file first.')
  }
  const releaseSaves = beginWritingTurn()
  try {
    const result = await write()
    if (result.updatedFile) applyChangesetToOpenFile([result.updatedFile])
    return result
  } finally {
    releaseSaves()
  }
}

export const useRulingStore = create<RulingStoreState>((set, get) => {
  const keep = (runId: string, ruling: RulingRecord) => {
    if (get().runId !== runId) return
    set(state => ({ rulings: [...state.rulings.filter(r => r.id !== ruling.id), ruling] }))
  }

  return {
    runId: null,
    rulings: [],
    places: [],
    status: 'loading',

    load: async runId => {
      if (get().runId !== runId) set({ runId, rulings: [], places: [], status: 'loading' })
      try {
        const { rulings, places } = await listRulings(runId)
        if (get().runId === runId) set({ rulings, places, status: 'ready' })
      } catch (err) {
        // Offers stay readable without it, with a way to try again. What was loaded before stays in use.
        console.warn('[rulings] could not load', err)
        if (get().runId === runId && get().status !== 'ready') set({ status: 'failed' })
      }
    },

    save: async (runId, issueId, req) => {
      const { ruling } = await writePlan(req.path, () => saveRuling(runId, issueId, req))
      keep(runId, ruling)
      if (get().runId !== runId) {
        scheduleFileRefresh()
      } else if (!get().places.some(p => p.path === ruling.path && p.exists)) {
        scheduleFileRefresh()           // the plan was made for it
        void get().load(runId)
      }
      return ruling
    },

    decline: async (runId, issueId, turn) => {
      keep(runId, (await declineRuling(runId, issueId, turn)).ruling)
    },

    undo: async (runId, ruling) => {
      keep(runId, (await writePlan(ruling.path, () => undoRuling(runId, ruling.id))).ruling)
    },
  }
})
