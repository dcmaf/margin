import { describe, expect, it } from 'vitest'
import {
  conflictBetween, findSaid, fixContext, heldBackBy, initialTicks, rowSegments,
  type ChapterBlock, type PlacedFix, type Segment, type TextRange,
} from '../fixContext'

const TEXTS = [
  'The Quay',
  'The ferry turned slowly in the channel. Water slapped the pilings.',
  '',
  'It took its time in turning there.',
  'She sat down heavily on the bench. Nobody spoke.',
  'The last bell rang.',
]
const BLOCKS: ChapterBlock[] = TEXTS.map((text, i) => ({ text, group: i, line: i * 2 + 1 }))

function rangeOf(quote: string, blocks = BLOCKS): TextRange {
  const block = blocks.findIndex(b => b.text.includes(quote))
  const offset = blocks[block].text.indexOf(quote)
  return { from: { block, offset }, to: { block, offset: offset + quote.length } }
}
const fix = (id: string, quote: string, replacement = '', said: string | null = null): PlacedFix =>
  ({ id, range: rangeOf(quote), replacement, said: said ? rangeOf(said) : null })
const show = (segments: Segment[]) => segments.map(s => (s.mark === 'same' ? s.text : `[${s.mark}:${s.text}]`)).join('')

const BENCH = fix('bench', 'sat down heavily on', 'dropped onto')
const AGAIN = fix('again', 'It took its time in turning there.', '', 'The ferry turned slowly in the channel.')

describe('a fix in its context', () => {
  it('shows the whole paragraph with the change, and the ones before and after it', () => {
    const { paragraphs, saidElsewhere } = fixContext(BLOCKS, BENCH, [])
    expect(paragraphs.map(p => show(p.segments))).toEqual([
      'It took its time in turning there.',
      'She [cut:sat down heavily on][new:dropped onto] the bench. Nobody spoke.',
      'The last bell rang.',
    ])
    expect(paragraphs.map(p => p.line)).toEqual([7, 9, 11])
    expect(saidElsewhere).toBeNull()
  })

  it('stops at the start and the end of the chapter', () => {
    const last = fixContext(BLOCKS, fix('l', 'last ', ''), []).paragraphs
    expect(last.map(p => show(p.segments))).toEqual([TEXTS[4], 'The [cut:last ]bell rang.'])
    expect(fixContext(BLOCKS, fix('t', 'Quay', 'Pier'), []).paragraphs[0].segments[1]).toEqual({ text: 'Quay', mark: 'cut' })
  })

  it('marks the words a cut repeats, past an empty paragraph', () => {
    expect(fixContext(BLOCKS, AGAIN, []).paragraphs.map(p => show(p.segments))).toEqual([
      '[said:The ferry turned slowly in the channel.] Water slapped the pilings.',
      '[cut:It took its time in turning there.]',
      TEXTS[4],
    ])
  })

  it('quotes them with their number when they are further away', () => {
    const far = fix('far', 'Nobody spoke.', '', 'The ferry turned slowly in the channel.')
    expect(fixContext(BLOCKS, far, []).saidElsewhere).toEqual({ text: 'The ferry turned slowly in the channel.', line: 3 })
  })

  it('shows the other ticked fixes as they will read, and its own only once', () => {
    const water = fix('water', 'Water slapped', 'Water knocked at')
    const cut = fix('cut', ' Nobody spoke.')
    const text = fixContext(BLOCKS, AGAIN, [water, cut, AGAIN]).paragraphs.map(p => show(p.segments))
    expect(text[0]).toBe('[said:The ferry turned slowly in the channel.] [other:Water knocked at] the pilings.')
    expect(text[2]).toBe('She sat down heavily on the bench.')
  })

  it('shows a change that spans paragraphs', () => {
    const range = { from: { block: 4, offset: 35 }, to: { block: 5, offset: 4 } }
    const wide: PlacedFix = { id: 'w', range, replacement: 'No one spoke until the ', said: null }
    expect(fixContext(BLOCKS, wide, []).paragraphs.slice(1).map(p => show(p.segments))).toEqual([
      'She sat down heavily on the bench. [cut:Nobody spoke.][new:No one spoke until the ]',
      '[cut:The ]last bell rang.',
    ])
    expect(show(rowSegments(BLOCKS, wide))).toContain('[cut:Nobody spoke.\nThe ]')
  })

  it('keeps a few whole words around the change in a row', () => {
    const long = [{ text: `${'one two three '.repeat(9)}HERE${' four five six'.repeat(9)}`, group: 0, line: 1 }]
    const segments = rowSegments(long, { id: 'x', range: rangeOf('HERE', long), replacement: 'there', said: null })
    expect(segments.map(s => s.mark)).toEqual(['same', 'cut', 'new', 'same'])
    expect(segments[0].text).toMatch(/^…(one|two|three) .* three $/)
    expect(segments[3].text).toMatch(/^ four .* (four|five|six)…$/)
  })
})

describe('the words a cut repeats', () => {
  const blocks: ChapterBlock[] = ['She waited.', 'Rain. She waited. Rain.', 'Then—“no,” she said.'].map((text, i) => ({ text, group: i, line: null }))

  it('are the nearest ones outside the passage itself', () => {
    const passage = { from: { block: 1, offset: 6 }, to: { block: 1, offset: 17 } }
    expect(findSaid(blocks, 'She waited.', passage)?.from).toEqual({ block: 0, offset: 0 })
    expect(findSaid(blocks, 'Rain.', passage)?.from.block).toBe(1)
  })

  it('are found whatever quote marks and dashes they were given with', () => {
    expect(findSaid(blocks, 'then-"no,"', rangeOf('Rain.', blocks))).toEqual({ from: { block: 2, offset: 0 }, to: { block: 2, offset: 10 } })
    expect(findSaid(blocks, 'nothing like it', rangeOf('Rain.', blocks))).toBeNull()
    expect(findSaid(blocks, ' ', rangeOf('Rain.', blocks))).toBeNull()
  })
})

describe('fixes that cannot go in together', () => {
  const slow = fix('slow', 'The ferry turned slowly', 'The ferry swung')
  const water = fix('water', 'Water slapped', 'Water knocked at')

  it('are those in one paragraph, or in one list', () => {
    expect(conflictBetween(BLOCKS, slow, water)).toContain('this paragraph')
    expect(conflictBetween(BLOCKS, slow, BENCH)).toBeNull()
    const list = BLOCKS.map((b, i) => (i > 3 ? { ...b, group: 4 } : b))
    expect(conflictBetween(list, BENCH, fix('bell', 'last bell', 'bell'))).toContain('this paragraph')
  })

  it('are a cut and a change to the words it relies on, whichever comes first', () => {
    expect(conflictBetween(BLOCKS, AGAIN, slow)).toContain('repeats')
    expect(conflictBetween(BLOCKS, slow, AGAIN)).toContain('repeats')
    expect(conflictBetween(BLOCKS, AGAIN, water)).toBeNull()
  })

  it('are two whole paragraphs cut side by side', () => {
    const next = fix('next', TEXTS[4])
    expect(conflictBetween(BLOCKS, AGAIN, next)).toContain('beside it')
    expect(conflictBetween(BLOCKS, AGAIN, BENCH)).toBeNull()
  })

  it('so the higher-ranked one starts ticked', () => {
    expect(initialTicks(BLOCKS, [water, slow, BENCH, AGAIN])).toEqual(['water', 'bench', 'again'])
    expect(heldBackBy(BLOCKS, slow, [water, slow])).toContain('this paragraph')
    expect(heldBackBy(BLOCKS, water, [water])).toBeNull()
  })
})
