/**
 * Paragraph numbers for review mode. A paragraph's number is the file line it starts on: reviews
 * read chapters with line numbers, and the blank line between two paragraphs takes a number of
 * its own, so paragraphs usually go 1, 3, 5. Each list item and each paragraph of a quote starts
 * its own line in the file, so each gets its own number too.
 *
 * Pure: the source side reads markdown-it block tokens (the parser the editor itself uses), the
 * document side reads ProseMirror nodes; the editor extension pairs the two lists in order.
 */
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'

/** The fields of a markdown-it token this needs. */
export interface BlockToken {
  type: string
  /** [first line, line after the last], 0-based; null for inline and closing tokens */
  map: [number, number] | null
}

// Blocks that start a numbered line when they are not inside a list item (that item has the number)
const LEAF_BLOCKS = new Set(['paragraph_open', 'heading_open', 'hr', 'fence', 'code_block', 'html_block', 'table_open'])

/** 1-based line of each numbered unit in the Markdown, in document order. */
export function sourceUnitLines(tokens: ReadonlyArray<BlockToken>): number[] {
  const lines: number[] = []
  let itemDepth = 0
  for (const t of tokens) {
    if (t.type === 'list_item_open') {
      if (t.map) lines.push(t.map[0] + 1)
      itemDepth++
    } else if (t.type === 'list_item_close') {
      itemDepth--
    } else if (itemDepth === 0 && LEAF_BLOCKS.has(t.type) && t.map) {
      lines.push(t.map[0] + 1)
    }
  }
  return lines
}

export interface DocUnit {
  /** Position of the node in the document */
  pos: number
  node: ProseMirrorNode
  /**
   * Units it saves as: 1, or more for a paragraph whose text holds blank-line breaks (an
   * accepted suggestion is inserted as plain text, so its paragraph breaks stay inside one node)
   */
  span: number
}

const BLANK_LINE = /\n[ \t]*\n/g

function spanOf(node: ProseMirrorNode): number {
  if (node.type.spec.code || !node.isTextblock) return 1
  return 1 + (node.textContent.match(BLANK_LINE)?.length ?? 0)
}

function isListItem(node: ProseMirrorNode): boolean {
  return node.type.name === 'listItem' || node.type.name === 'taskItem'
}

/** Empty paragraphs are not written to the file, so they get no number. */
function isEmptyParagraph(node: ProseMirrorNode): boolean {
  return node.type.name === 'paragraph' && node.childCount === 0
}

/**
 * The document's numbered units, matching `sourceUnitLines`: every list item, and every
 * paragraph, heading or other leaf block that is not inside a list item. Lists and quotes are
 * containers: their contents are numbered, not they. A table has one number, for its first line.
 */
export function docUnits(doc: ProseMirrorNode): DocUnit[] {
  const units: DocUnit[] = []
  const walk = (parent: ProseMirrorNode, base: number, inItem: boolean) => {
    parent.forEach((node, offset) => {
      const pos = base + offset
      if (isListItem(node)) {
        units.push({ pos, node, span: 1 })
        walk(node, pos + 1, true)
      } else if (node.isTextblock || node.isLeaf || node.isAtom || node.type.name === 'table') {
        if (!inItem && !isEmptyParagraph(node)) units.push({ pos, node, span: spanOf(node) })
      } else {
        walk(node, pos + 1, inItem)
      }
    })
  }
  walk(doc, 0, false)
  return units
}

/** The line of each unit's first source unit, when `spans` covers `lines` exactly. */
function firstLines(lines: number[], spans: ReadonlyArray<number>): number[] | null {
  const total = spans.reduce((sum, n) => sum + n, 0)
  if (total !== lines.length) return null
  const out: number[] = []
  let at = 0
  for (const n of spans) {
    out.push(lines[at])
    at += n
  }
  return out
}

/**
 * Lines for the document units (`spans`: how many source units each saves as) from the first
 * candidate whose units pair with them; null when none does (then no numbers are shown rather
 * than wrong ones).
 */
export function alignedUnitLines(
  candidates: ReadonlyArray<() => ReadonlyArray<BlockToken> | null | undefined>,
  spans: ReadonlyArray<number>
): number[] | null {
  for (const candidate of candidates) {
    // Each candidate is parsed only when the ones before it did not line up
    const tokens = candidate()
    if (!tokens) continue
    const lines = firstLines(sourceUnitLines(tokens), spans)
    if (lines) return lines
  }
  return null
}
