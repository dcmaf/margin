import { describe, expect, it, vi } from 'vitest'
import { defaultTarget, hideRulingBlock, offerFromMessage, parseRulingOffer, type RulingPlace } from '../rulings'

const block = (json: string) => `Then she stays.\n\n\`\`\`margin-ruling\n${json}\n\`\`\``
const PLACES: RulingPlace[] = [
  { path: 'plans/a-plan.md', kind: 'chapter', label: 'A', sections: ['Must stay true', 'Ruled out'], exists: true },
  { path: 'plans/story-arc.md', kind: 'story', label: 'the story arc', sections: ['Must stay true', 'Ruled out'], exists: false },
]

describe('rulings', () => {
  it('takes the offer out of the reply', () => {
    const { text, offer } = parseRulingOffer(block('{"ruling": "She never\\nleaves.", "section": "Ruled out", "scope": "story"}'))
    expect(text).toBe('Then she stays.')
    expect(offer).toEqual({ text: 'She never leaves.', section: 'Ruled out', kind: 'story' })
    expect(parseRulingOffer('No offer.')).toEqual({ text: 'No offer.', offer: null })
  })

  it('leaves a block it cannot read in the text', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const json of ['{oops', '{"ruling": " "}', '[]']) expect(parseRulingOffer(block(json))).toEqual({ text: block(json), offer: null })
    warn.mockRestore()
  })

  it('hides the block while it streams in', () => {
    expect(hideRulingBlock('Yes.\n\n```margin-ruling\n{"rul')).toBe('Yes.\n')
    expect(hideRulingBlock('```js\ncode')).toBe('```js\ncode')
  })

  it('chooses the offered place, and falls back to the first', () => {
    expect(defaultTarget({ text: 'x', section: 'ruled out', kind: 'story' }, PLACES)).toEqual({ path: 'plans/story-arc.md', section: 'Ruled out' })
    expect(defaultTarget({ text: 'x', section: 'Nope', kind: 'prose' }, PLACES)).toEqual({ path: 'plans/a-plan.md', section: 'Must stay true' })
    expect(defaultTarget(offerFromMessage(' She\n stays. '), [])).toBeNull()
    expect(offerFromMessage(' She\n stays. ').text).toBe('She stays.')
  })
})
