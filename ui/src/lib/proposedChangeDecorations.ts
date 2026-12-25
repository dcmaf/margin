/**
 * Draws undecided proposed changes in the live editor: added words marked, removed words struck
 * through in place (or the old paragraph above it, when most of it was rewritten), and a button to
 * review the change. Everything removed is a widget, never part of the document or its Markdown.
 */
import type { Node as PMNode } from '@tiptap/pm/model'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { inlineEdits, locateHunk, unitKey, type InlineEdit, type ProposedHunk, type SourceUnit } from './proposedChanges'
import { collectBlock, ghostElement, type CurrentBlock } from './reviewDecorations'
import { diffSequences } from './sequence'

export type ReviewProposedChange = (hunk: ProposedHunk) => void

/** Typing redraws the layer, so word diffs of unchanged blocks are kept. */
const editCache = new Map<string, InlineEdit[] | null>()
const MAX_CACHED_DIFFS = 200

function cachedInlineEdits(before: string, after: string): InlineEdit[] | null {
  const key = `${before}\u0000${after}`
  const hit = editCache.get(key)
  if (hit !== undefined) return hit
  if (editCache.size >= MAX_CACHED_DIFFS) editCache.clear()
  const edits = inlineEdits(before, after)
  editCache.set(key, edits)
  return edits
}

function textBlocks(doc: PMNode): CurrentBlock[] {
  const blocks: CurrentBlock[] = []
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    const block = collectBlock(node, pos)
    if (unitKey(block.text)) blocks.push(block)
    return false
  })
  return blocks
}

function markAdded(block: CurrentBlock, from: number, to: number): Decoration[] {
  const start = block.charPos[from]
  const end = block.charPos[to - 1]
  if (start === undefined || end === undefined || to <= from) return []
  return [Decoration.inline(start, end + 1, { class: 'review-add-word proposed-add' })]
}

function removedWords(text: string): HTMLElement {
  const el = document.createElement('del')
  el.className = 'proposed-del'
  el.contentEditable = 'false'
  el.textContent = text
  return el
}

function ghost(unit: SourceUnit, pos: number): Decoration {
  // A list item's old text is drawn inside its own item, so it needs no bullet of its own
  const kind = unit.kind === 'list' || unit.kind === 'blockquote' ? 'paragraph' : unit.kind
  const el = ghostElement({ plain: unit.text, kind }, [])
  return Decoration.widget(pos, el, { side: -1, ignoreSelection: true })
}

const textEnd = (block: CurrentBlock) => (block.charPos.at(-1) ?? block.pos) + 1

function rewrittenBlock(unit: SourceUnit, block: CurrentBlock): Decoration[] {
  const edits = cachedInlineEdits(unit.text, block.text)
  if (edits === null) return [ghost(unit, block.pos), ...markAdded(block, 0, block.text.length)]
  return edits.flatMap(edit => {
    const added = markAdded(block, edit.from, edit.to)
    if (!edit.removed.trim()) return added
    const pos = block.charPos[edit.from] ?? textEnd(block)
    return [Decoration.widget(pos, removedWords(edit.removed), { side: -1, ignoreSelection: true }), ...added]
  })
}

function reviewButton(hunk: ProposedHunk, onReview: ReviewProposedChange): HTMLElement {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = 'proposed-review'
  el.contentEditable = 'false'
  el.dataset.testid = `proposed-review-${hunk.hunkId}`
  el.textContent = 'Review'
  el.title = 'Proposed change: open it in the diff to accept, edit or reject it'
  el.addEventListener('mousedown', e => e.preventDefault())
  el.addEventListener('click', e => {
    e.preventDefault()
    e.stopPropagation()
    onReview(hunk)
  })
  return el
}

/** A block's start, or its table's when it is the first cell: what was removed above a table isn't drawn in it. */
function outsideTable(doc: PMNode, pos: number): number {
  const $pos = doc.resolve(pos)
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name === 'table') return pos === $pos.start(depth) + 2 ? $pos.before(depth) : pos
  }
  return pos
}

function hunkDecorations(doc: PMNode, blocks: CurrentBlock[], keys: string[], hunk: ProposedHunk, onReview: ReviewProposedChange): Decoration[] {
  const place = locateHunk(keys, hunk)
  if (!place) return []
  const now = blocks.slice(place.from, place.to)
  const next = blocks[place.to]
  const gap = now.length > 0 ? now[now.length - 1].endPos : next ? outsideTable(doc, next.pos) : doc.content.size
  const out: Decoration[] = []
  for (const op of diffSequences(hunk.before.map(u => u.key), now.map(b => unitKey(b.text)))) {
    if (op.tag === 'equal') continue
    const was = hunk.before.slice(op.i1, op.i2)
    const is = now.slice(op.j1, op.j2)
    is.forEach((block, k) => {
      out.push(...(was[k] ? rewrittenBlock(was[k], block) : markAdded(block, 0, block.text.length)))
    })
    const after = is.at(-1)?.endPos ?? now[op.j1]?.pos ?? gap
    out.push(...was.slice(is.length).map(unit => ghost(unit, after)))
  }
  if (out.length === 0) return []
  const last = now.at(-1)
  out.push(Decoration.widget(last ? textEnd(last) : gap, () => reviewButton(hunk, onReview), {
    side: 1,
    ignoreSelection: true,
    key: `proposed-review-${hunk.changesetId}-${hunk.hunkId}`,
  }))
  return out
}

export function buildProposedChangeDecorations(doc: PMNode, hunks: ReadonlyArray<ProposedHunk>, onReview: ReviewProposedChange): DecorationSet {
  if (hunks.length === 0) return DecorationSet.empty
  const blocks = textBlocks(doc)
  const keys = blocks.map(b => unitKey(b.text))
  return DecorationSet.create(doc, hunks.flatMap(h => hunkDecorations(doc, blocks, keys, h, onReview)))
}
