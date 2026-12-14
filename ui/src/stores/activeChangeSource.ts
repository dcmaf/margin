import type { StoreApi } from 'zustand'
import type { ChangeSource } from '../lib/threadState'
import { usePlanThreadStore } from './planThreadStore'
import { useThreadStore } from './threadStore'
import type { AssistMode } from './editorStore'

type ReadableSource = Pick<StoreApi<ChangeSource>, 'getState' | 'getInitialState' | 'subscribe'>

/** Whose proposed changes the document shows: the review's, the open planning thread's, or none. */
export function changeSourceFor(mode: AssistMode, plansOpen: boolean): ReadableSource | null {
  if (mode === 'review') return useThreadStore
  return mode === 'chat' && plansOpen ? usePlanThreadStore : null
}
