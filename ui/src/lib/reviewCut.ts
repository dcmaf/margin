import type { Editor } from '@tiptap/core'
import { DOMParser as ProseMirrorDOMParser, Fragment, NodeRange, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Selection, type Transaction } from '@tiptap/pm/state'
import { canonicalText, stripMarkdownFormatting } from './anchorResolver'
import { blockCharOffsetToDocPos, extractTextBlocks } from './docBlocks'

/**
 * Cutting a passage and putting it back. An applied cut has no text of its own to search for, so
 * it is a point in the document: tracked through edits while the file is open, and found again
 * after a reload by the text left on either side of it (`CutContext`).
 */

export type Range = { from: number; to: number }

/** The text beside a cut. `block`: whole paragraphs went, so the point is between two blocks. */
export interface CutContext {
  before: string
  after: string
  block: boolean
}

/** Characters kept on either side of a cut. */
const CONTEXT_CHARS = 60
/** Characters that must still be beside a tracked point for it to be believed. */
const CHECK_CHARS = 12

/** Whether `text` is the quoted words, Markdown marks, quote styles and outer spaces aside. */
export function isQuoteText(text: string, quote: string): boolean {
  const wanted = canonicalText(quote).trim()
  return wanted !== '' && canonicalText(text).trim() === wanted
}

function textBetween(doc: ProseMirrorNode, from: number, to: number): string {
  return doc.textBetween(from, to, ' ', '\ufffc')
}

/** The whole blocks a range covers, so that cutting it doesn't leave an empty paragraph; null when it covers less. */
function coveredBlocks(doc: ProseMirrorNode, range: Range): Range | null {
  const $from = doc.resolve(range.from)
  const $to = doc.resolve(range.to)
  let blocks = $from.blockRange($to)
  if (!blocks) return null
  const nothingElse = (b: NodeRange) =>
    !textBetween(doc, b.start, range.from).trim() && !textBetween(doc, range.to, b.end).trim()
  if (!nothingElse(blocks)) return null
  // The only paragraph of a list item takes the item with it; the document keeps its last block
  while (blocks.startIndex === 0 && blocks.endIndex === blocks.parent.childCount) {
    if (blocks.depth === 0) return null
    blocks = new NodeRange($from, $to, blocks.depth - 1)
  }
  return { from: blocks.start, to: blocks.end }
}

function neighbours(doc: ProseMirrorNode, at: Range, block: boolean): CutContext {
  if (!block) {
    const $from = doc.resolve(at.from)
    const $to = doc.resolve(at.to)
    return {
      before: $from.parent.textBetween(0, $from.parentOffset).slice(-CONTEXT_CHARS),
      after: $to.parent.textBetween($to.parentOffset, $to.parent.content.size).slice(0, CONTEXT_CHARS),
      block,
    }
  }
  const blocks = extractTextBlocks(doc)
  const before = blocks.filter(b => b.pos + b.nodeSize <= at.from).at(-1)
  const after = blocks.find(b => b.pos >= at.to)
  return { before: before?.text.slice(-CONTEXT_CHARS) ?? '', after: after?.text.slice(0, CONTEXT_CHARS) ?? '', block }
}

export interface PlannedCut {
  /** What to delete: the passage, or the whole paragraphs it fills. */
  range: Range
  context: CutContext
  slice: Slice
}

/** What cutting a passage removes, and what is needed to find the place and put it back. */
export function planCut(doc: ProseMirrorNode, passage: Range): PlannedCut {
  const blocks = coveredBlocks(doc, passage)
  const range = blocks ?? passage
  return { range, context: neighbours(doc, range, Boolean(blocks)), slice: doc.slice(range.from, range.to) }
}

/** The text positions inside a range that may start or end between blocks. */
export function innerTextRange(doc: ProseMirrorNode, range: Range): Range {
  let from: number | null = null
  let to = range.to
  doc.nodesBetween(range.from, range.to, (node, pos) => {
    if (!node.isTextblock) return true
    const start = pos + 1
    const end = start + node.content.size
    from ??= Math.max(range.from, start)
    to = Math.min(range.to, end)
    return false
  })
  return { from: from ?? range.from, to }
}

/** Whether the transaction did nothing but delete this passage (Cut, a redo, or the author's own Delete). */
export function deletesExactly(tr: Transaction, before: ProseMirrorNode, passage: Range): boolean {
  if (tr.steps.length !== 1) return false
  const deleted: Range[] = []
  let inserted = 0
  tr.steps[0].getMap().forEach((from, to, newFrom, newTo) => {
    deleted.push({ from, to })
    inserted += newTo - newFrom
  })
  const [only] = deleted
  if (deleted.length !== 1 || inserted > 0 || only.from > passage.from || only.to < passage.to) return false
  return textBetween(before, only.from, only.to).trim() === textBetween(before, passage.from, passage.to).trim()
}

// ── Finding a cut again ──────────────────────────────────────────

/** Where the text on both sides of an inline cut now meets; only a single match counts. */
function inlinePoint(doc: ProseMirrorNode, context: CutContext): number | null {
  const needle = context.before + context.after
  if (!needle) return null
  const found: number[] = []
  for (const block of extractTextBlocks(doc)) {
    if (block.type === 'image') continue
    for (let at = block.text.indexOf(needle); at !== -1; at = block.text.indexOf(needle, at + 1)) {
      // Text shorter than the limit ran to the edge of its paragraph, so it must still do so
      if (context.before.length < CONTEXT_CHARS && at !== 0) continue
      if (context.after.length < CONTEXT_CHARS && at + needle.length !== block.text.length) continue
      found.push(blockCharOffsetToDocPos(block.node, block.pos, at + context.before.length))
    }
  }
  return found.length === 1 ? found[0] : null
}

/** The gap between the two blocks a cut left side by side; only a single match counts. */
function blockPoint(doc: ProseMirrorNode, context: CutContext): number | null {
  const blocks = extractTextBlocks(doc)
  const found: number[] = []
  for (let gap = 0; gap <= blocks.length; gap++) {
    const before = blocks[gap - 1]
    const after = blocks[gap]
    if (Boolean(before) !== Boolean(context.before) || Boolean(after) !== Boolean(context.after)) continue
    if (before && !before.text.endsWith(context.before)) continue
    if (after && !after.text.startsWith(context.after)) continue
    if (after) found.push(after.pos)
    else if (before) found.push(before.pos + before.nodeSize)
  }
  return found.length === 1 ? found[0] : null
}

/** Where a cut was made, from the text beside it. Null when that text changed or is in several places. */
export function locateCut(doc: ProseMirrorNode, context: CutContext | null | undefined): Range | null {
  if (!context) return null
  const point = context.block ? blockPoint(doc, context) : inlinePoint(doc, context)
  return point === null ? null : { from: point, to: point }
}

/** Whether a tracked point still has the cut's text on at least one side. */
function pointFits(doc: ProseMirrorNode, range: Range, context: CutContext): boolean {
  if (range.from !== range.to || range.to > doc.content.size) return false
  if (doc.resolve(range.from).parent.isTextblock === context.block) return false
  const now = neighbours(doc, range, context.block)
  const before = context.before.slice(-CHECK_CHARS)
  const after = context.after.slice(0, CHECK_CHARS)
  return (before.trim() !== '' && now.before.endsWith(before)) || (after.trim() !== '' && now.after.startsWith(after))
}

/** An applied cut's place in the document as it is now, or null. */
export function resolveCut(
  doc: ProseMirrorNode,
  issue: { range?: Range | null; cutContext?: CutContext | null },
): Range | null {
  const { range, cutContext } = issue
  if (range && cutContext && pointFits(doc, range, cutContext)) return range
  return locateCut(doc, cutContext)
}

/** The nearest place a cursor can go: a point between two paragraphs can't hold one. */
export function caretPosition(doc: ProseMirrorNode, pos: number): number {
  return Selection.near(doc.resolve(Math.min(pos, doc.content.size))).from
}

// ── Putting the words back ───────────────────────────────────────

/** What each cut removed, by issue, so Revert brings back its formatting too. Lost on reload. */
const removed = new Map<string, Slice>()

export function rememberCut(issueId: string, slice: Slice) {
  removed.set(issueId, slice)
}

interface MarkdownStorage {
  markdown?: { parser?: { parse?: (content: string, options?: { inline?: boolean }) => string } }
}

/** The quote as document content: through the editor's Markdown parser, else as plain text. */
export function sliceFromQuote(editor: Editor, quote: string, block: boolean): Slice {
  const { schema } = editor.state
  const parser = (editor.storage as MarkdownStorage).markdown?.parser
  const html = parser?.parse?.(quote, { inline: !block })
  if (html === undefined) {
    const text = schema.text(stripMarkdownFormatting(quote))
    return new Slice(Fragment.from(block ? schema.nodes.paragraph.create(null, text) : text), 0, 0)
  }
  // The browser's parser builds an inert document: nothing in it loads or runs. The wrapper keeps
  // a leading space, which it would drop at the start of the body.
  const body = new window.DOMParser().parseFromString(`<div>${html}</div>`, 'text/html').body.firstElementChild
  if (!body) return Slice.empty
  const parsed = ProseMirrorDOMParser.fromSchema(schema).parseSlice(body, { preserveWhitespace: 'full' })
  return block ? new Slice(parsed.content, 0, 0) : parsed
}

/** What Revert puts back at an issue's cut. */
export function sliceForRevert(editor: Editor, issueId: string, quote: string, block: boolean): Slice {
  const kept = removed.get(issueId)
  // A slice belongs to the editor it was cut from: another one has its own schema
  if (kept && kept.content.firstChild?.type.schema === editor.schema && isQuoteText(textOfSlice(kept), quote)) return kept
  return sliceFromQuote(editor, quote, block)
}

function textOfSlice(slice: Slice): string {
  return slice.content.textBetween(0, slice.content.size, ' ', '\ufffc')
}
