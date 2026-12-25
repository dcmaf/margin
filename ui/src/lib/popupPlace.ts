const MAX_WIDTH = 440
const MIN_BESIDE_WIDTH = 300
const GAP = 10

export interface PopupPlace {
  left: number
  top?: number
  bottom?: number
  width: number
  maxHeight: number
}

/** Where the pop-up goes: right of the window level with the row, or under or over the row when there is no room. */
export function placeBeside(row: DOMRect, windowRight: number, view: { width: number; height: number }): PopupPlace {
  const room = view.width - windowRight - 2 * GAP
  if (room >= MIN_BESIDE_WIDTH) {
    const maxHeight = Math.min(560, view.height - 2 * GAP)
    // Level with the row, moved up as far as it takes to keep a tall pop-up on screen
    const top = Math.max(GAP, Math.min(row.top, view.height - GAP - Math.min(maxHeight, 420)))
    return { left: windowRight + GAP, top, width: Math.min(MAX_WIDTH, room), maxHeight: view.height - GAP - top }
  }
  const width = Math.min(560, view.width - 2 * GAP)
  const left = Math.max(GAP, Math.min(row.left + 32, view.width - width - GAP))
  const below = view.height - row.bottom - GAP
  const above = row.top - GAP
  return below >= Math.min(260, above)
    ? { left, top: row.bottom, width, maxHeight: below }
    : { left, bottom: view.height - row.top, width, maxHeight: above }
}
