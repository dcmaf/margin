/**
 * What the Review fixes window shows (docs/design/review-automation.md, section 2): each fix in its
 * paragraph, and which fixes can't go in together. Pure text work: `fixPlaces.ts` reads the editor.
 */

/** A paragraph of the chapter as it reads in the editor. */
export interface ChapterBlock {
  text: string
  /** Blocks of one list or quote share a group: Margin compares and undoes text by group. */
  group: number
  /** The number in the editor's margin, when it shows them */
  line: number | null
}

/** A place in the text: a block and the characters before it there. */
export interface TextPoint {
  block: number
  offset: number
}

export interface TextRange {
  from: TextPoint
  to: TextPoint
}

export interface PlacedFix {
  id: string
  range: TextRange
  /** What the words become; '' for a cut */
  replacement: string
  /** The words that already say what a cut removes, when they are in this chapter */
  said: TextRange | null
}

/** `cut` and `new` belong to the fix shown, `said` is what it repeats, `other` another ticked fix's wording. */
export type SegmentMark = 'same' | 'cut' | 'new' | 'said' | 'other'

export interface Segment {
  text: string
  mark: SegmentMark
}

export interface ShownParagraph {
  block: number
  line: number | null
  segments: Segment[]
}

export interface FixContext {
  /** The paragraph before, the ones the fix is in, and the one after */
  paragraphs: ShownParagraph[]
  /** The words a cut repeats, when they are further away than that */
  saidElsewhere: { text: string; line: number | null } | null
}

/** Characters shown on either side of the change in a row. */
const ROW_CONTEXT_CHARS = 60

interface Piece {
  start: number
  end: number
  segments: Segment[]
}

/** The part of a range that is in one block, or null. */
function inBlock(range: TextRange, block: number, length: number): { start: number; end: number } | null {
  if (block < range.from.block || block > range.to.block) return null
  return {
    start: block === range.from.block ? range.from.offset : 0,
    end: block === range.to.block ? range.to.offset : length,
  }
}

const filled = (segments: Segment[]) => segments.filter(s => s.text !== '')

function changePiece(fix: PlacedFix, block: number, length: number, shown: boolean): Piece[] {
  const at = inBlock(fix.range, block, length)
  if (!at) return []
  const wording = block === fix.range.from.block ? fix.replacement : ''
  return [{ ...at, segments: [{ text: wording, mark: shown ? 'new' : 'other' }] }]
}

/** One paragraph with the fix marked in it; `others` read as they will once they are applied. */
export function markParagraph(text: string, block: number, fix: PlacedFix, others: PlacedFix[]): Segment[] {
  const [own] = changePiece(fix, block, text.length, true)
  const pieces: Piece[] = own
    ? [{ ...own, segments: [{ text: text.slice(own.start, own.end), mark: 'cut' }, ...own.segments] }]
    : []
  const addIfFree = (piece: Piece) => {
    if (!pieces.some(p => piece.start < p.end && piece.end > p.start)) pieces.push(piece)
  }
  others.flatMap(o => changePiece(o, block, text.length, false)).forEach(addIfFree)
  const said = fix.said && inBlock(fix.said, block, text.length)
  if (said) addIfFree({ ...said, segments: [{ text: text.slice(said.start, said.end), mark: 'said' }] })

  pieces.sort((a, b) => a.start - b.start)
  const segments: Segment[] = []
  let at = 0
  for (const piece of pieces) {
    segments.push({ text: text.slice(at, piece.start), mark: 'same' }, ...piece.segments)
    at = piece.end
  }
  return filled([...segments, { text: text.slice(at), mark: 'same' }])
}

/** Up to `max` characters from one side of a text, ending at a word, with … where it was shortened. */
function trimSide(text: string, max: number, side: 'start' | 'end'): string {
  if (text.length <= max) return text
  if (side === 'end') return `…${text.slice(-max).replace(/^\S*\s+/, '')}`
  return `${text.slice(0, max).replace(/\s+\S*$/, '')}…`
}

/** The change in one line: what goes, what comes, and a few words around them. */
export function rowSegments(blocks: ChapterBlock[], fix: PlacedFix): Segment[] {
  const { from, to } = fix.range
  const removed = blocks.slice(from.block, to.block + 1)
    .map((b, i) => {
      const at = inBlock(fix.range, from.block + i, b.text.length)
      return at ? b.text.slice(at.start, at.end) : ''
    })
    .join('\n')
  return filled([
    { text: trimSide(blocks[from.block].text.slice(0, from.offset), ROW_CONTEXT_CHARS, 'end'), mark: 'same' },
    { text: removed, mark: 'cut' },
    { text: fix.replacement, mark: 'new' },
    { text: trimSide(blocks[to.block].text.slice(to.offset), ROW_CONTEXT_CHARS, 'start'), mark: 'same' },
  ])
}

/** The nearest block with text in one direction, or null at the end of the chapter. */
function neighbour(blocks: ChapterBlock[], from: number, step: 1 | -1): number | null {
  for (let i = from + step; i >= 0 && i < blocks.length; i += step) {
    if (blocks[i].text.trim()) return i
  }
  return null
}

/** The pop-up's text: whole paragraphs around the fix, with the other ticked fixes in place. */
export function fixContext(blocks: ChapterBlock[], fix: PlacedFix, ticked: PlacedFix[]): FixContext {
  const { from, to } = fix.range
  const first = neighbour(blocks, from.block, -1) ?? from.block
  const last = neighbour(blocks, to.block, 1) ?? to.block
  const others = ticked.filter(o => o.id !== fix.id)
  const paragraphs: ShownParagraph[] = []
  for (let i = first; i <= last; i++) {
    const segments = markParagraph(blocks[i].text, i, fix, others)
    if (segments.length > 0) paragraphs.push({ block: i, line: blocks[i].line, segments })
  }
  const { said } = fix
  const isShown = !said || (said.from.block >= first && said.to.block <= last)
  return {
    paragraphs,
    saidElsewhere: isShown ? null : {
      text: blocks[said.from.block].text.slice(said.from.offset, said.to.offset),
      line: blocks[said.from.block].line,
    },
  }
}

// ── Finding the words a cut repeats ──────────────────────────────

/** Quote marks and dashes made alike, one character for one, so that offsets stay true. */
function alike(text: string): string {
  return text.replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"').replace(/[‐-―]/g, '-').replace(/\s/g, ' ').toLowerCase()
}

function isBefore(a: TextPoint, b: TextPoint): boolean {
  return a.block < b.block || (a.block === b.block && a.offset < b.offset)
}

export function overlaps(a: TextRange, b: TextRange): boolean {
  return isBefore(a.from, b.to) && isBefore(b.from, a.to)
}

/** Where `quote` is said outside `passage`: the occurrence nearest to it. */
export function findSaid(blocks: ChapterBlock[], quote: string, passage: TextRange): TextRange | null {
  const needle = alike(quote).trim()
  if (!needle) return null
  const found: TextRange[] = []
  blocks.forEach((block, i) => {
    const text = alike(block.text)
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      const range = { from: { block: i, offset: at }, to: { block: i, offset: at + needle.length } }
      if (!overlaps(range, passage)) found.push(range)
    }
  })
  const distance = (r: TextRange) => Math.abs(r.from.block - passage.from.block)
  return found.reduce<TextRange | null>((best, r) => (best && distance(best) <= distance(r) ? best : r), null)
}

// ── Which fixes can go in together ───────────────────────────────

function groups(blocks: ChapterBlock[], fix: PlacedFix): { first: number; last: number } {
  return { first: blocks[fix.range.from.block].group, last: blocks[fix.range.to.block].group }
}

function cutsWholeParagraphs(blocks: ChapterBlock[], fix: PlacedFix): boolean {
  const { from, to } = fix.range
  return !fix.replacement && !blocks[from.block].text.slice(0, from.offset).trim() && !blocks[to.block].text.slice(to.offset).trim()
}

/** Why two fixes can't go in the same batch, or null. The server refuses the same pairs. */
export function conflictBetween(blocks: ChapterBlock[], a: PlacedFix, b: PlacedFix): string | null {
  const ga = groups(blocks, a)
  const gb = groups(blocks, b)
  if (ga.first <= gb.last && gb.first <= ga.last) return 'Waits for the other fix in this paragraph.'
  if ((a.said && overlaps(a.said, b.range)) || (b.said && overlaps(b.said, a.range))) {
    return 'Waits for a fix that changes the words this one repeats, or the other way round.'
  }
  const touching = ga.last + 1 === gb.first || gb.last + 1 === ga.first
  if (touching && cutsWholeParagraphs(blocks, a) && cutsWholeParagraphs(blocks, b)) return 'Waits for the cut beside it.'
  return null
}

/** What holds a fix back: the first ticked one it can't go in with. */
export function heldBackBy(blocks: ChapterBlock[], fix: PlacedFix, ticked: PlacedFix[]): string | null {
  for (const other of ticked) {
    const reason = other.id === fix.id ? null : conflictBetween(blocks, fix, other)
    if (reason) return reason
  }
  return null
}

/** The fixes that start ticked: `candidates` in rank order, leaving out what conflicts with a higher one. */
export function initialTicks(blocks: ChapterBlock[], candidates: PlacedFix[]): string[] {
  const ticked: PlacedFix[] = []
  for (const fix of candidates) {
    if (!heldBackBy(blocks, fix, ticked)) ticked.push(fix)
  }
  return ticked.map(f => f.id)
}
