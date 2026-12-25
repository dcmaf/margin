import { Node, type Editor } from '@tiptap/core'
import { Selection, TextSelection } from '@tiptap/pm/state'
import {
  addRowAfter,
  CellSelection,
  deleteTable,
  goToNextCell,
  isInTable,
  nextCell,
  selectionCell,
  tableEditing,
} from '@tiptap/pm/tables'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { delimiterAligns, delimiterLine, rowLine, type CellAlign } from '../../lib/tableMarkdown'

/**
 * Markdown tables. Without these nodes the editor has nowhere to put rows and cells, so it ran a
 * table's text together and saved it that way.
 *
 * Each row remembers its line from the file (`source`) and is saved as that line until one of its
 * cells changes (see `rowLine`). Markdown cells hold one line, so breaks are saved as `<br>`.
 */

/** The parts of tiptap-markdown's serializer state used here. */
interface SerializerState {
  out: string
  delim: string
  closed: unknown
  /** Marks written lately, as offsets into `out` */
  inlines: unknown[]
  nodes: Record<string, (state: SerializerState, node: ProseMirrorNode, parent: ProseMirrorNode, index: number) => void>
  flushClose: (size?: number) => void
  write: (text: string) => void
  ensureNewLine: () => void
  closeBlock: (node: ProseMirrorNode) => void
  renderInline: (node: ProseMirrorNode, fromBlockStart?: boolean) => void
  render: (node: ProseMirrorNode, parent: ProseMirrorNode, index: number) => void
}

interface MarkdownToken {
  type: string
  level: number
  map: [number, number] | null
  attrSet: (name: string, value: string) => void
}

interface MarkdownItLike {
  core: { ruler: { push: (name: string, rule: (state: { src: string; tokens: MarkdownToken[] }) => void) => void } }
}

/** What `render` writes, on its own. The output starts mid-line, where nothing needs escaping as a block. */
function rendered(state: SerializerState, render: () => void): string {
  const { out, delim, closed, inlines } = state
  Object.assign(state, { out: '.', delim: '', closed: null, inlines: [] })
  render()
  const text = state.out.slice(1)
  Object.assign(state, { out, delim, closed, inlines })
  return text
}

function cellText(state: SerializerState, cell: ProseMirrorNode): string {
  const parts: string[] = []
  cell.forEach((child, _offset, i) => {
    const text = rendered(state, () => (child.isTextblock ? state.renderInline(child, false) : state.render(child, cell, i)))
    if (text.trim()) parts.push(text.trim())
  })
  return parts.join('<br>').replace(/\s*\\?\n\s*/g, ' ').replace(/\|/g, '\\|')
}

const childrenOf = (node: ProseMirrorNode) => Array.from({ length: node.childCount }, (_, i) => node.child(i))
const textAttr = (value: unknown) => (typeof value === 'string' ? value : null)

function tableLines(state: SerializerState, table: ProseMirrorNode): string[] {
  const rows = childrenOf(table)
  // Deleting across the table's edge can leave a row short, and a short header would end the table
  const width = Math.max(...rows.map(row => row.childCount))
  const padded = <T,>(items: T[], filler: T) => [...items, ...Array<T>(width - items.length).fill(filler)]
  const delimiter = textAttr(table.attrs.delimiter)
  const opened = delimiter === null ? width : delimiterAligns(delimiter)?.length ?? width
  const [header, ...body] = rows.map(row => rowLine(padded(childrenOf(row).map(cell => cellText(state, cell)), ''), textAttr(row.attrs.source), opened))
  const aligns = padded(childrenOf(table.child(0)).map(cell => cell.attrs.align as CellAlign), null)
  const same = delimiter !== null && JSON.stringify(delimiterAligns(delimiter)) === JSON.stringify(aligns)
  return [header, same ? delimiter : delimiterLine(aligns), ...body]
}

function serializeTable(state: SerializerState, table: ProseMirrorNode) {
  const hardBreak = state.nodes.hardBreak
  state.flushClose(2)
  state.nodes.hardBreak = s => s.write('<br>')
  const lines = tableLines(state, table)
  state.nodes.hardBreak = hardBreak
  lines.forEach((line, i) => {
    if (i > 0) state.ensureNewLine()
    state.write(line)
  })
  state.closeBlock(table)
}

const prepared = new WeakSet<MarkdownItLike>()

/** Puts each row's own line on its element. Rows inside a quote or list have a prefix, so they get none. */
function keepSourceLines(md: MarkdownItLike) {
  if (prepared.has(md)) return
  prepared.add(md)
  md.core.ruler.push('margin_table_source', state => {
    const lines = state.src.split('\n')
    let topLevel = false
    for (const token of state.tokens) {
      if (token.type === 'table_open') topLevel = token.level === 0
      if (!topLevel || !token.map) continue
      if (token.type === 'table_open') token.attrSet('data-delimiter', lines[token.map[0] + 1].trim())
      if (token.type === 'tr_open') token.attrSet('data-source', lines[token.map[0]].trim())
    }
  })
}

/** `<br>` is the only way to break a line in a cell; everywhere else HTML stays text. */
function readBreaks(element: HTMLElement) {
  element.querySelectorAll('td, th').forEach(cell => {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
    const texts: Text[] = []
    while (walker.nextNode()) texts.push(walker.currentNode as Text)
    for (const text of texts) {
      const parts = text.data.split(/<br\s*\/?>/i)
      if (parts.length === 1 || text.parentElement?.closest('code')) continue
      text.replaceWith(...parts.flatMap((part, i) => (i === 0 ? [part] : [document.createElement('br'), part])))
    }
  })
}

/** What prosemirror-tables knows the nodes by. */
const ROLES = new Map([['table', 'table'], ['tableRow', 'row'], ['tableHeader', 'header_cell'], ['tableCell', 'cell']])

const fromAttribute = (name: string) => ({ default: null, rendered: false, parseHTML: (el: HTMLElement) => el.getAttribute(name) })

/** To the next cell (1) or the one before (-1), with the caret after its text rather than all of it selected. */
function moveAcross(editor: Editor, direction: 1 | -1): boolean {
  if (!goToNextCell(direction)(editor.state, editor.view.dispatch)) return false
  const { state, view } = editor
  view.dispatch(state.tr.setSelection(TextSelection.near(state.selection.$to, -1)))
  return true
}

/** To the cell below, or past the table from its last row. */
function moveDown(editor: Editor): boolean {
  const { state, view } = editor
  if (!isInTable(state)) return false
  const $cell = selectionCell(state)
  const $below = nextCell($cell, 'vert', 1)
  const target = $below ? TextSelection.near(state.doc.resolve($below.pos + 1)) : Selection.near(state.doc.resolve($cell.after(-1)))
  view.dispatch(state.tr.setSelection(target).scrollIntoView())
  return true
}

function deleteWholeTable(editor: Editor): boolean {
  const { state, view } = editor
  if (!(state.selection instanceof CellSelection) || !state.selection.isColSelection() || !state.selection.isRowSelection()) return false
  return deleteTable(state, view.dispatch)
}

const Table = Node.create({
  name: 'table',
  group: 'block',
  content: 'tableRow+',
  isolating: true,
  // Its keys come before those of a list the table may be in
  priority: 1000,
  // Called for every node of the editor, not only this one
  extendNodeSchema: extension => (ROLES.has(extension.name) ? { tableRole: ROLES.get(extension.name) } : {}),
  addAttributes: () => ({ delimiter: fromAttribute('data-delimiter') }),
  parseHTML: () => [{ tag: 'table' }],
  // The paragraph number hangs outside the block, so only the inner box scrolls
  renderHTML: () => ['div', { class: 'margin-table' }, ['div', { class: 'margin-table-scroll' }, ['table', ['tbody', 0]]]],
  addStorage: () => ({ markdown: { serialize: serializeTable, parse: { setup: keepSourceLines, updateDOM: readBreaks } } }),
  addKeyboardShortcuts() {
    return {
      Tab: ({ editor }) => {
        if (!isInTable(editor.state)) return false
        if (moveAcross(editor, 1)) return true
        addRowAfter(editor.state, editor.view.dispatch)
        return moveAcross(editor, 1)
      },
      'Shift-Tab': ({ editor }) => isInTable(editor.state) && (moveAcross(editor, -1) || true),
      Enter: ({ editor }) => moveDown(editor),
      Backspace: ({ editor }) => deleteWholeTable(editor),
      Delete: ({ editor }) => deleteWholeTable(editor),
    }
  },
  addProseMirrorPlugins: () => [tableEditing()],
})

const TableRow = Node.create({
  name: 'tableRow',
  content: '(tableCell | tableHeader)+',
  addAttributes: () => ({ source: fromAttribute('data-source') }),
  parseHTML: () => [{ tag: 'tr' }],
  renderHTML: () => ['tr', 0],
})

const cellNode = (name: string, tag: 'td' | 'th') => Node.create({
  name,
  content: '(paragraph | image)+',
  isolating: true,
  addAttributes: () => ({
    // Markdown has no merged cells or widths; prosemirror-tables reads these on every cell
    colspan: { default: 1, rendered: false, parseHTML: () => 1 },
    rowspan: { default: 1, rendered: false, parseHTML: () => 1 },
    colwidth: { default: null, rendered: false, parseHTML: () => null },
    align: {
      default: null,
      parseHTML: (el: HTMLElement) => (['left', 'center', 'right'].includes(el.style.textAlign) ? el.style.textAlign : null),
      renderHTML: ({ align }: Record<string, unknown>) => (align ? { style: `text-align: ${String(align)}` } : {}),
    },
  }),
  parseHTML: () => [{ tag }],
  renderHTML: ({ HTMLAttributes }) => [tag, HTMLAttributes, 0],
})

export const TableExtensions = [Table, TableRow, cellNode('tableHeader', 'th'), cellNode('tableCell', 'td')]
