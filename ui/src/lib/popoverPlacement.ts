/**
 * Which edge of its anchor a dropdown popover lines up with so it stays inside a container
 * (a narrow side panel clips anything that spills over its edge). Pure.
 */
export interface Edges {
  left: number
  right: number
}

export interface PopoverPlacement {
  /** 'start': the popover's left edge meets the anchor's left edge; 'end': right edges meet */
  align: 'start' | 'end'
  /** Narrower than wanted when neither side has room, so it still fits */
  maxWidth: number
}

const MARGIN = 4

export function popoverPlacement(anchor: Edges, bounds: Edges, width: number): PopoverPlacement {
  const roomRight = bounds.right - anchor.left - MARGIN
  const roomLeft = anchor.right - bounds.left - MARGIN
  if (roomLeft >= width) return { align: 'end', maxWidth: width }
  if (roomRight >= width) return { align: 'start', maxWidth: width }
  return roomRight >= roomLeft
    ? { align: 'start', maxWidth: Math.max(0, roomRight) }
    : { align: 'end', maxWidth: Math.max(0, roomLeft) }
}
