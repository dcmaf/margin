/**
 * Heights for the prompt inputs the author can drag taller (AI Assist and review threads).
 * Pure helpers: clamping, the drag arithmetic and reading/writing the remembered height.
 */

export const INPUT_MIN_HEIGHT = 40
export const INPUT_MAX_HEIGHT = 600
/** Never taller than this share of the window, so the conversation above stays visible. */
const MAX_VIEWPORT_SHARE = 0.7

export function maxInputHeight(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return INPUT_MAX_HEIGHT
  return Math.max(INPUT_MIN_HEIGHT, Math.min(INPUT_MAX_HEIGHT, Math.round(viewportHeight * MAX_VIEWPORT_SHARE)))
}

export function clampInputHeight(height: number, viewportHeight: number): number {
  if (!Number.isFinite(height)) return INPUT_MIN_HEIGHT
  return Math.max(INPUT_MIN_HEIGHT, Math.min(maxInputHeight(viewportHeight), Math.round(height)))
}

/** The handle sits on the input's top edge: dragging up (a smaller clientY) makes it taller. */
export function dragHeight(startHeight: number, startY: number, currentY: number, viewportHeight: number): number {
  return clampInputHeight(startHeight + (startY - currentY), viewportHeight)
}

/** The remembered height, or null (the input sizes itself) when none is stored or it is unreadable. */
export function readInputHeight(storage: Pick<Storage, 'getItem'> | null, key: string): number | null {
  try {
    const raw = storage?.getItem(key)
    if (!raw) return null
    const n = Number(raw)
    return Number.isFinite(n) && n >= INPUT_MIN_HEIGHT ? Math.round(n) : null
  } catch (err) {
    console.warn('[inputHeight] could not read stored height', err)
    return null
  }
}

export function writeInputHeight(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, key: string, height: number | null): void {
  try {
    if (height === null) storage?.removeItem(key)
    else storage?.setItem(key, String(Math.round(height)))
  } catch (err) {
    console.warn('[inputHeight] could not store height', err)
  }
}
