import { useEffect, useState } from 'react'

const STORAGE_KEY = 'margin-assist-input-collapsed'

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false // storage unavailable (private mode): start expanded
  }
}

/**
 * Whether the assist panel's input box is collapsed, remembered between sessions. It opens by
 * itself when `openWhen` turns true (text was routed to it, so the author wants to write).
 */
export function useComposerCollapsed(openWhen: boolean): [boolean, (next: boolean) => void] {
  const [collapsed, setCollapsed] = useState(readCollapsed)
  useEffect(() => {
    try {
      if (collapsed) localStorage.setItem(STORAGE_KEY, '1')
      else localStorage.removeItem(STORAGE_KEY)
    } catch (e) {
      console.warn('Could not remember the input box state:', e)
    }
  }, [collapsed])
  useEffect(() => {
    // Opening for routed text is a response to that event, not derived state
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (openWhen) setCollapsed(false)
  }, [openWhen])
  return [collapsed, setCollapsed]
}
