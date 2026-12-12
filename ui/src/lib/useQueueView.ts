import { useCallback, useState } from 'react'
import { parseFolded, toggleId, withFolded } from './queueView'

const HIDE_CLOSED_KEY = 'margin-review-hide-closed'
const FOLDED_KEY = 'margin-review-folded-issues'

function readItem(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null // storage unavailable (private mode): fall back to the defaults
  }
}

function writeItem(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch (e) {
    console.warn('Could not remember the review queue layout:', e)
  }
}

/** Whether resolved and dismissed issues are hidden from the queue, remembered between sessions. */
export function useHideClosedIssues(): [boolean, (next: boolean) => void] {
  const [hide, setHide] = useState(() => readItem(HIDE_CLOSED_KEY) === '1')
  const update = useCallback((next: boolean) => {
    setHide(next)
    writeItem(HIDE_CLOSED_KEY, next ? '1' : null)
  }, [])
  return [hide, update]
}

export interface FoldedIssues {
  folded: ReadonlySet<string>
  toggle: (id: string) => void
  setAll: (ids: string[]) => void
}

/** Issues outside a saved run (an older local review) share this key. */
const LOCAL_RUN = '__local'

/** The issues folded to one line in `runId`'s queue, remembered per run. */
export function useFoldedIssues(runId: string | null): FoldedIssues {
  const [map, setMap] = useState(() => parseFolded(readItem(FOLDED_KEY)))
  const run = runId || LOCAL_RUN
  const ids = map[run] ?? []
  const save = useCallback((next: string[]) => {
    setMap(prev => {
      const updated = withFolded(prev, run, next)
      writeItem(FOLDED_KEY, Object.keys(updated).length > 0 ? JSON.stringify(updated) : null)
      return updated
    })
  }, [run])
  return {
    folded: new Set(ids),
    toggle: id => save(toggleId(ids, id)),
    setAll: save,
  }
}
