import { useCallback, useEffect, useRef, useState } from 'react'
import { dragHeight, readInputHeight, writeInputHeight } from '../lib/inputHeight'

function browserStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch (err) {
    console.warn('[inputHeight] localStorage unavailable', err)
    return null
  }
}

/**
 * A prompt input's height the author sets by dragging a handle on its top edge.
 * `height` is null until they do (the input sizes itself); double-clicking the handle resets it.
 * The height is remembered under `storageKey`.
 */
export function useInputHeight(storageKey: string, measure: () => number) {
  const [height, setHeight] = useState<number | null>(() => readInputHeight(browserStorage(), storageKey))
  const cleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => () => cleanupRef.current?.(), [])

  const startDrag = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const startY = e.clientY
    const startHeight = measure()
    let latest = startHeight
    const onMove = (ev: PointerEvent) => {
      latest = dragHeight(startHeight, startY, ev.clientY, window.innerHeight)
      setHeight(latest)
    }
    const finish = () => {
      cleanupRef.current?.()
      writeInputHeight(browserStorage(), storageKey, latest)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      cleanupRef.current = null
    }
    cleanupRef.current?.()
    cleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
  }, [measure, storageKey])

  const reset = useCallback(() => {
    setHeight(null)
    writeInputHeight(browserStorage(), storageKey, null)
  }, [storageKey])

  return { height, startDrag, reset }
}
