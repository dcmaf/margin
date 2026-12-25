/**
 * Where a proposed change sits in the open document. An undecided change is already in the text,
 * so it is found by its "after" wording; its "before" wording comes from the changeset. Pure: the
 * document is read only as a list of text blocks. `proposedChangeDecorations` draws the result.
 */
import { splitParas } from './changesetDiff'
import { blockKind, normalizePlain, plainBlockText, type BlockKind } from './markdownPlain'
import type { ChangesetDetail, ChangesetManifest } from './reviewChangesetApi'
import { diffSequences } from './sequence'
import { tableRows, tableStartsAt } from './tableMarkdown'
import { tokenizeWords } from './wordDiff'

/** One rendered block's worth of source text: a paragraph, a heading, one list item, one table cell. */
export interface SourceUnit {
  text: string
  key: string
  kind: BlockKind
}

/** An undecided change to the open file, with the unchanged neighbours that tell repeats apart. */
export interface ProposedHunk {
  changesetId: string
  path: string
  hunkId: string
  before: SourceUnit[]
  after: SourceUnit[]
  /** Key of the block just above / below the change; null at the file's edge */
  above: string | null
  below: string | null
  /** Roughly which block the change starts at, for breaking ties */
  expectedIndex: number
}

/** Blocks [from, to) of the document hold the change; from === to when it only deletes. */
export interface HunkPlace {
  from: number
  to: number
}

/** One edit inside a block: `removed` was at `at`, where [from, to) now stands. */
export interface InlineEdit {
  from: number
  to: number
  removed: string
}

/** Comparison form: leftover emphasis marks and escapes differ between source and editor. */
export function unitKey(text: string): string {
  return normalizePlain(text.replace(/[*_~`\\]/g, ''))
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/
const HEADING = /^\s{0,3}#{1,6}\s+/
const FENCE = /^\s*```/

/** Groups a source paragraph's lines into the blocks the editor renders for them. */
function groupLines(para: string): string[] {
  const groups: string[][] = []
  let current: string[] | null = null
  let inFence = false
  const lines = para.split('\n')
  for (const [i, line] of lines.entries()) {
    if (!inFence && tableStartsAt(lines, i)) {
      groups.push(...tableRows(lines.slice(i)).flat().map(cell => [cell]))
      break
    }
    const fence = FENCE.test(line)
    const blank = line.replace(/^\s*>\s?/, '').trim() === ''
    const startsBlock = !current || (!inFence && (fence || HEADING.test(line) || LIST_ITEM.test(line)))
    if (blank && !inFence) {
      current = null
      continue
    }
    if (startsBlock || !current) {
      current = []
      groups.push(current)
    }
    current.push(line)
    if (fence) inFence = !inFence
    if (!inFence && (fence || HEADING.test(line))) current = null
  }
  return groups.map(g => g.join('\n'))
}

/** Any emphasis marks `plainBlockText` left behind (it only strips them after a space). */
function dropEmphasis(text: string): string {
  return text.replace(/(\*{1,3})([^*\n]+)\1/g, '$2').replace(/\\([^\w\s])/g, '$1')
}

/** The blocks a piece of Markdown renders as, in order; rules and blank ones are left out. */
export function sourceUnits(markdown: string): SourceUnit[] {
  return splitParas(markdown)
    .flatMap(groupLines)
    .map(src => {
      const text = dropEmphasis(plainBlockText(src)).trim()
      return { text, key: unitKey(text), kind: blockKind(src) }
    })
    .filter(u => u.key !== '')
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '')
}

/** The run's changesets with an undecided change to an existing file open at `path`. */
export function undecidedChangesets(changesets: ReadonlyArray<ChangesetManifest>, path: string | null): ChangesetManifest[] {
  if (!path) return []
  const open = normalizePath(path)
  return changesets.filter(cs =>
    cs.files.some(f => f.kind === 'modified' && normalizePath(f.path) === open && f.hunks.some(h => h.status === 'pending'))
  )
}

/** The undecided changes one changeset makes to the file at `path`. */
export function proposedHunks(detail: ChangesetDetail, path: string): ProposedHunk[] {
  const file = detail.files.find(f => f.kind === 'modified' && normalizePath(f.path) === normalizePath(path))
  if (!file) return []
  const paras = splitParas(file.before)
  const afterParas = splitParas(file.after)
  return file.hunks
    .filter(h => h.status === 'pending')
    .map(h => ({
      changesetId: detail.manifest.id,
      path: file.path,
      hunkId: h.id,
      before: sourceUnits(h.beforeText),
      after: sourceUnits(h.afterText),
      above: sourceUnits(paras[h.beforeStart - 1] ?? '').at(-1)?.key ?? null,
      below: sourceUnits(paras[h.beforeEnd] ?? '')[0]?.key ?? null,
      expectedIndex: sourceUnits(afterParas.slice(0, h.afterStart).join('\n\n')).length,
    }))
}

function runMatches(keys: ReadonlyArray<string>, at: number, after: ReadonlyArray<SourceUnit>): boolean {
  return after.every((unit, k) => keys[at + k] === unit.key)
}

/**
 * The blocks holding a change, or null when its wording is no longer there (the author edited it,
 * or it was rejected). A deletion has no wording, so it needs a neighbour to place it by.
 */
export function locateHunk(keys: ReadonlyArray<string>, hunk: ProposedHunk): HunkPlace | null {
  let best: { at: number; score: number; distance: number } | null = null
  const length = hunk.after.length
  for (let at = 0; at + length <= keys.length; at++) {
    if (!runMatches(keys, at, hunk.after)) continue
    const above = (keys[at - 1] ?? null) === hunk.above
    const below = (keys[at + length] ?? null) === hunk.below
    if (length === 0 && !above && !below) continue
    const score = Number(above) + Number(below)
    const distance = Math.abs(at - hunk.expectedIndex)
    if (!best || score > best.score || (score === best.score && distance < best.distance)) best = { at, score, distance }
  }
  return best ? { from: best.at, to: best.at + length } : null
}

/** Past this many token comparisons a block is marked whole rather than word by word. */
const MAX_DIFF_CELLS = 400_000

/**
 * Word-level edits that turn `before` into `after`, positioned in `after`. Edits with only a
 * space between them are joined. Null when too little is shared for that to be readable: the old
 * wording is then better shown whole.
 */
export function inlineEdits(before: string, after: string): InlineEdit[] | null {
  const a = tokenizeWords(before)
  const b = tokenizeWords(after)
  if (a.length * b.length > MAX_DIFF_CELLS) return null
  const startOf = (tokens: typeof a, i: number, text: string) => tokens[i]?.start ?? text.length
  const edits: Array<InlineEdit & { start: number; end: number }> = []
  for (const op of diffSequences(a.map(t => t.text), b.map(t => t.text))) {
    if (op.tag === 'equal') continue
    const start = startOf(a, op.i1, before)
    const end = startOf(a, op.i2, before)
    const from = startOf(b, op.j1, after)
    const to = startOf(b, op.j2, after)
    const last = edits[edits.length - 1]
    if (last && /^\s*$/.test(after.slice(last.to, from)) && /^\s*$/.test(before.slice(last.end, start))) {
      last.end = end
      last.to = to
      last.removed = before.slice(last.start, end)
    } else {
      edits.push({ start, end, from, to, removed: before.slice(start, end) })
    }
  }
  const removed = edits.reduce((n, e) => n + e.removed.trim().length, 0)
  if (removed * 2 > before.trim().length) return null
  return edits
    .filter(e => e.removed.trim() !== '' || after.slice(e.from, e.to).trim() !== '')
    .map(({ from, to, removed: text }) => {
      // A space both sides end with is not part of the change
      const added = after.slice(from, to)
      const shared = added.trim() && text.trim() && /\s$/.test(added) && /\s$/.test(text)
      return shared ? { from, to: from + added.trimEnd().length, removed: text.trimEnd() } : { from, to, removed: text }
    })
}
