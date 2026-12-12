import { describe, it, expect } from 'vitest'
import { hunkContext, splitParas, wordDiff, MAX_WORD_DIFF_CELLS } from '../changesetDiff'

const join = (segs: { text: string }[]) => segs.map(s => s.text).join('')
const changed = (segs: { text: string; changed: boolean }[]) => segs.filter(s => s.changed).map(s => s.text)

describe('splitParas', () => {
  it('matches the backend split: CRLF normalized, trailing newlines dropped', () => {
    expect(splitParas('One.\r\n\r\nTwo.\n\n')).toEqual(['One.', 'Two.'])
    expect(splitParas('')).toEqual([])
  })
})

describe('hunkContext', () => {
  const before = 'Para one.\n\nPara two.\n\nPara three.\n'

  it('gives the unchanged paragraphs above and below the change', () => {
    expect(hunkContext(before, { beforeStart: 1, beforeEnd: 2 })).toEqual({ above: 'Para one.', below: 'Para three.' })
  })

  it('has nothing above the first paragraph or below the last', () => {
    expect(hunkContext(before, { beforeStart: 0, beforeEnd: 1 })).toEqual({ above: null, below: 'Para two.' })
    expect(hunkContext(before, { beforeStart: 2, beforeEnd: 3 })).toEqual({ above: 'Para two.', below: null })
  })

  it('places an insertion between its neighbours', () => {
    expect(hunkContext(before, { beforeStart: 1, beforeEnd: 1 })).toEqual({ above: 'Para one.', below: 'Para two.' })
  })

  it('keeps the end of a long paragraph above and the start of one below, at word breaks', () => {
    const long = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ')
    const ctx = hunkContext(`${long}\n\nMiddle.\n\n${long}`, { beforeStart: 1, beforeEnd: 2 }, 60)
    expect(ctx.above?.startsWith('…word')).toBe(true)
    expect(ctx.above?.endsWith('word79')).toBe(true)
    expect(ctx.below?.startsWith('word0 word1')).toBe(true)
    expect(ctx.below?.endsWith('…')).toBe(true)
    expect(ctx.below?.length).toBeLessThanOrEqual(61)
  })
})

describe('wordDiff', () => {
  it('marks only the words that differ, keeping both texts whole', () => {
    const before = 'She glanced at the door. The wind was cold.'
    const after = 'She watched the door. The wind was cold.'
    const d = wordDiff(before, after)
    expect(join(d.before)).toBe(before)
    expect(join(d.after)).toBe(after)
    expect(changed(d.before)).toEqual(['glanced at'])
    expect(changed(d.after)).toEqual(['watched'])
  })

  it('marks nothing when the texts are the same', () => {
    const d = wordDiff('Same text.', 'Same text.')
    expect(changed(d.before)).toEqual([])
    expect(changed(d.after)).toEqual([])
  })

  it('marks a whole side for a pure insertion or deletion', () => {
    expect(wordDiff('', 'New text.').after).toEqual([{ text: 'New text.', changed: true }])
    expect(wordDiff('Old text.', '').before).toEqual([{ text: 'Old text.', changed: true }])
  })

  it('shows a very large change whole instead of comparing every word', () => {
    const big = (w: string) => Array.from({ length: Math.ceil(Math.sqrt(MAX_WORD_DIFF_CELLS)) }, (_, i) => `${w}${i}`).join(' ')
    const d = wordDiff(`Start ${big('a')} end`, `Start ${big('b')} end`)
    expect(changed(d.before)).toHaveLength(1)
    expect(d.before[0]).toEqual({ text: 'Start ', changed: false })
  })
})
