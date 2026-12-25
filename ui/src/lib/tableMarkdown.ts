/**
 * Markdown tables as text: how a row splits into cells, and which lines are a table. Pure, and in
 * step with markdown-it, which the editor parses tables with.
 */

export type CellAlign = 'left' | 'center' | 'right' | null

/** The cells of a table line, with escaped pipes left escaped. */
export function rowCells(line: string): string[] {
  const cells = line.trim().split(/(?<!\\)\|/).map(c => c.trim())
  if (cells.length > 1 && cells[0] === '') cells.shift()
  if (cells.length > 1 && cells.at(-1) === '') cells.pop()
  return cells
}

const DELIMITER_CELL = /^:?-+:?$/

/** The alignments of a table's delimiter line (`|---|:-:|`), or null when it isn't one. */
export function delimiterAligns(line: string): CellAlign[] | null {
  if (!/[|:]/.test(line)) return null
  const cells = rowCells(line)
  if (!cells.every(c => DELIMITER_CELL.test(c))) return null
  return cells.map(c => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : c.startsWith(':') ? 'left' : null))
}

const MARKS: Record<NonNullable<CellAlign> | 'none', string> = { left: ':---', center: ':---:', right: '---:', none: '---' }

export function delimiterLine(aligns: ReadonlyArray<CellAlign>): string {
  return `| ${aligns.map(a => MARKS[a ?? 'none']).join(' | ')} |`
}

/** Whether a table starts at this line: a header with as many cells as the delimiter line below it. */
export function tableStartsAt(lines: ReadonlyArray<string>, i: number): boolean {
  const aligns = lines[i + 1] === undefined ? null : delimiterAligns(lines[i + 1])
  return aligns !== null && lines[i].trim() !== '' && rowCells(lines[i]).length === aligns.length
}

/** A table's rows as cells, without the delimiter line. `lines` starts at its header. */
export function tableRows(lines: ReadonlyArray<string>): string[][] {
  return lines.filter((_, i) => i !== 1).map(line => rowCells(line).map(c => c.replace(/\\\|/g, '|')))
}

/**
 * A row as it is saved: its line from the file when no cell changed, so an edit elsewhere never
 * reformats it. Cells past the last of the `columns` it was opened with, which the editor doesn't
 * show, are kept.
 */
export function rowLine(cells: ReadonlyArray<string>, source: string | null, columns: number): string {
  const raw = source === null ? [] : rowCells(source)
  if (source !== null && cells.every((cell, i) => cell === (raw[i] ?? ''))) return source
  return `| ${[...cells, ...raw.slice(Math.max(columns, cells.length))].join(' | ')} |`
}

/**
 * AI output as Markdown that fits in a cell. A cell holds only text and images, so each line becomes
 * a paragraph (saved with `<br>`) and list numbers and dashes stay as plain text. Anything else, such
 * as a heading or a list, would end the table there.
 */
export function cellMarkdown(output: string): string {
  const lines = output.split('\n').map(line => line.trim())
  return lines
    .filter(line => line && !/^(```|~~~|#{1,6}$)/.test(line) && !/^([-*_=])(\s*\1){2,}$/.test(line) && !(line.includes('|') && delimiterAligns(line)))
    .map(line => line
      .replace(/^(?:#{1,6}\s+|>\s*)+/, '')
      .replace(/^([-+*])(?=\s|$)/, '\\$1')
      .replace(/^(\d+)([.)])(?=\s|$)/, '$1\\$2'))
    .join('\n\n')
}
