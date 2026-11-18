import { useCallback, useEffect, useRef, useState } from 'react'
import type { ThumbnailSources } from '../lib/commitFiles'

export interface ThumbnailPreview {
  path: string
  anchor: DOMRect
  sources: ThumbnailSources
}

/**
 * Hover/focus preview state with a short open delay, so moving the mouse
 * across the list doesn't fetch every image. The timer is cleared on unmount.
 */
export function useThumbnailPreview(delayMs = 150) {
  const [preview, setPreview] = useState<ThumbnailPreview | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const cancel = useCallback(() => {
    if (timer.current !== undefined) {
      clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [])

  const show = useCallback(
    (path: string, el: HTMLElement, sources: ThumbnailSources, immediate = false) => {
      cancel()
      const open = () => setPreview({ path, anchor: el.getBoundingClientRect(), sources })
      if (immediate) open()
      else timer.current = setTimeout(open, delayMs)
    },
    [cancel, delayMs]
  )

  const hide = useCallback(() => {
    cancel()
    setPreview(null)
  }, [cancel])

  useEffect(() => cancel, [cancel])

  return { preview, show, hide }
}
