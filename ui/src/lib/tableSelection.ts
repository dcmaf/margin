import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'
import { CellSelection } from '@tiptap/pm/tables'
import { normalizePlain, stripInline } from './markdownPlain'
import { cellMarkdown, rowCells } from './tableMarkdown'

/** What the AI is told about a selection or the cursor when a table is involved. */

export const ONE_CELL_ONLY = 'An endpoint can edit one table cell at a time. Select text inside one cell, or use an agent helper such as Claude Code.'

export interface SelectedPart {
  from: number
  to: number
  empty: boolean
  text: string
}

/** The position of the table cell or row around a place in the document, or null outside tables. */
function around($pos: ResolvedPos, names: ReadonlyArray<string>): number | null {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if (names.includes($pos.node(depth).type.name)) return $pos.before(depth)
  }
  return null
}

/** A stored position can be past the end of a document that has changed since. */
const resolved = (doc: ProseMirrorNode, pos: number) => doc.resolve(Math.max(0, Math.min(pos, doc.content.size)))
const cellAround = (doc: ProseMirrorNode, pos: number) => around(resolved(doc, pos), ['tableCell', 'tableHeader'])

/** The selection's range and text. Several selected cells are all of them, written as table rows. */
export function selectedPart(state: EditorState, separator = ' '): SelectedPart {
  const { doc, selection } = state
  const { from, to, empty } = selection
  if (!(selection instanceof CellSelection) || selection.ranges.length < 2) {
    return { from, to, empty, text: doc.textBetween(from, to, separator) }
  }
  const rows = new Map<number | null, string[]>()
  const ranges = [...selection.ranges].sort((a, b) => a.$from.pos - b.$from.pos)
  for (const { $from, $to } of ranges) {
    const row = around($from, ['tableRow'])
    rows.set(row, [...(rows.get(row) ?? []), doc.textBetween($from.pos, $to.pos, ' ')])
  }
  const text = [...rows.values()].map(cells => cells.join(' | ')).join(' |\n| ')
  return { from: ranges[0].$from.pos, to: Math.max(...ranges.map(r => r.$to.pos)), empty: false, text }
}

/** Whether replacing this range with text would run across the edge of a table cell. */
export function crossesCells(doc: ProseMirrorNode, from: number, to: number): boolean {
  return cellAround(doc, from) !== cellAround(doc, to)
}

/** AI output as it can be inserted at a place: inside a table cell, only what a cell can hold. */
export function outputFor(doc: ProseMirrorNode, pos: number, output: string): string {
  return cellAround(doc, pos) === null ? output : cellMarkdown(output)
}

/** The paragraph, heading or table row the cursor is in. A row is given as its line in `markdown`. */
export function cursorText(doc: ProseMirrorNode, pos: number, markdown: string): string {
  const $pos = resolved(doc, pos)
  const rowPos = around($pos, ['tableRow'])
  if (rowPos === null) {
    const block = $pos.depth > 0 ? $pos.node(1) : $pos.nodeAfter
    return block && ['paragraph', 'heading'].includes(block.type.name) ? block.textContent : ''
  }
  const cells: string[] = []
  doc.nodeAt(rowPos)?.forEach(cell => { cells.push(cell.textBetween(0, cell.content.size, ' ', ' ')) })
  const plain = normalizePlain(cells.join(' '))
  const plainRow = (line: string) => normalizePlain(stripInline(rowCells(line).join(' ')).replace(/\\([^\w\s])/g, '$1'))
  const inFile = markdown.split('\n').find(line => line.includes('|') && plainRow(line) === plain)
  return inFile?.trim() ?? cells.join(' | ')
}
