import { describe, it, expect } from 'vitest'
import { cueAction } from '../cueAction'

describe('cueAction', () => {
  it('hands the selection to the assistant in Edit and Chat', () => {
    expect(cueAction('edit', false)).toBe('margin')
    expect(cueAction('chat', true)).toBe('margin')
  })

  it("offers a note on the selection in review mode once a review is open", () => {
    expect(cueAction('review', true)).toBe('note')
  })

  it('offers nothing in review mode before a review is open', () => {
    expect(cueAction('review', false)).toBeNull()
  })
})
