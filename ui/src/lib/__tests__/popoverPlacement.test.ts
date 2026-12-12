import { describe, it, expect } from 'vitest'
import { popoverPlacement } from '../popoverPlacement'

describe('popoverPlacement', () => {
  const panel = { left: 300, right: 700 }

  it('keeps the usual right-edge alignment when there is room to the left', () => {
    expect(popoverPlacement({ left: 600, right: 680 }, panel, 260)).toEqual({ align: 'end', maxWidth: 260 })
  })

  it('opens rightwards for a chip near the panel\'s left edge', () => {
    expect(popoverPlacement({ left: 310, right: 420 }, panel, 260)).toEqual({ align: 'start', maxWidth: 260 })
  })

  it('narrows to the larger side when neither side has room', () => {
    expect(popoverPlacement({ left: 430, right: 480 }, { left: 300, right: 600 }, 260)).toEqual({ align: 'end', maxWidth: 176 })
  })
})
