import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Markdown } from 'tiptap-markdown'
import { CellSelection } from '@tiptap/pm/tables'
import { docUnits, sourceUnitLines, type BlockToken } from '../../../lib/paragraphLines'
import { buildProposedChangeDecorations } from '../../../lib/proposedChangeDecorations'
import { sourceUnits } from '../../../lib/proposedChanges'
import { blockKind, normalizePlain, plainBlockText } from '../../../lib/markdownPlain'
import { buildReviewDecorations, collectBlock, findHunkIdsByGroupKey } from '../../../lib/reviewDecorations'
import { diffHunks, hashContent, type ReviewState } from '../../../lib/diffReview'
import { crossesCells, cursorText, outputFor, selectedPart } from '../../../lib/tableSelection'
import { MarginImage } from '../MarginImageExtension'
import { TableExtensions } from '../TableExtensions'

const TABLE = '| Chapter | What happens |\n| --- | --- |\n| 12 | Mara finds the letter |\n| 13 | Tom lies |'
let editor: Editor

const open = (content: string) => {
  editor = new Editor({ extensions: [StarterKit, MarginImage, ...TableExtensions, Markdown.configure({ html: false, tightLists: true })], content })
  return editor
}
const storage = () => (editor.storage as unknown as { markdown: { getMarkdown: () => string; parser: { md: { parse: (s: string, e: object) => BlockToken[] } } } }).markdown
const saved = () => storage().getMarkdown()
const posOf = (text: string) => {
  let at = -1
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text?.includes(text)) at = pos + (node.text?.indexOf(text) ?? 0)
  })
  return at
}
const press = (key: string, shiftKey = false) => editor.view.someProp('handleKeyDown', f => f(editor.view, new KeyboardEvent('keydown', { key, shiftKey })))

afterEach(() => editor.destroy())

describe('tables in the editor', () => {
  it.each([
    ['a plain one', TABLE],
    ['one between other text', `# Arc\n\nBefore.\n\n${TABLE}\n\nAfter.\n\n- a\n- b`],
    ['its own column padding and alignment', '| Name   | Age |\n|:-------|----:|\n| Mara   |  41 |\n| Tom    |     |'],
    ['one without outer pipes', 'a | b\n--- | ---\n1 | 2'],
    ['marks, links, escaped pipes and breaks', '| A | B |\n| --- | --- |\n| **bold** and *soft* | [x](http://a.b) |\n| one \\| two | first<br>second |'],
    ['images', '| A | B |\n| --- | --- |\n| ![Mara](assets/m.png) | text |'],
    ['rows with too few or too many cells', '| A | B |\n| --- | --- |\n| 1 |\n| 1 | 2 | 3 |'],
    ['a numbered start and a leading dash', '| A | B |\n| --- | --- |\n| 1. first | - none |\n| #4 | + |'],
    ['one in a quote', '> | A | B |\n> | --- | --- |\n> | 1 | 2 |'],
  ])('keeps %s as written', (_name, markdown) => {
    open(markdown)
    expect(saved()).toBe(markdown)
    editor.commands.setContent(saved())
    expect(saved()).toBe(markdown)
  })

  it('rewrites only the row that was edited', () => {
    open('| Name   | Note |\n|--------|------|\n| Mara   | a \\| b |\n| Tom    | none |')
    editor.commands.insertContentAt(posOf('Tom') + 3, ' | Tomas')
    expect(saved()).toBe('| Name   | Note |\n|--------|------|\n| Mara   | a \\| b |\n| Tom \\| Tomas | none |')
    open('| A | B |\n| --- | --- |\n| 1 | 2 | 3 |')
    editor.commands.insertContentAt(posOf('2') + 1, '2')
    expect(saved(), 'a cell past the last column').toContain('| 1 | 22 | 3 |')
  })

  it('stays a table when a deletion runs into it', () => {
    open('Top.\n\n| a | b |\n|---|---|\n| one | two |\n| three | four |\n| five | six |\n\nEnd.')
    editor.chain().setTextSelection({ from: 2, to: posOf('three') + 2 }).deleteSelection().run()
    const text = saved()
    expect(text.match(/four/g)).toHaveLength(1)
    expect(text).toContain('|  | four |\n|---|---|\n| five | six |')
    editor.commands.setContent(text)
    expect(editor.state.doc.toString()).toContain('table(')
    expect(saved()).toBe(text)
  })

  it.each([
    ['- x\n- y', '| - x<br>- y | two |'],
    ['# Head\n\nPara **bold**', '| Head<br>Para **bold** | two |'],
    ['> quote', '| quote | two |'],
    ['1. first\n2. second', '| 1. first<br>2. second | two |'],
    ['```\ncode\n```\n---', '| code | two |'],
    ['| q | r |\n|---|---|\n| 1 | 2 |', '| \\| q \\| r \\|<br>\\| 1 \\| 2 \\| | two |'],
    ['p1\n\np2', '| p1<br>p2 | two |'],
  ])('keeps an AI edit of a cell in the cell: %j', (output, row) => {
    const before = '| a | b |\n|---|---|\n| one | two |'
    open(before)
    const at = posOf('one')
    editor.chain().deleteRange({ from: at, to: at + 3 }).insertContentAt(at, outputFor(editor.state.doc, at, output)).run()
    const text = saved()
    expect(text).toBe(before.replace('| one | two |', row))
    editor.commands.setContent(text)
    expect(saved()).toBe(text)
    expect(editor.view.dom.querySelectorAll('table')).toHaveLength(1)
  })

  it('gives the AI every selected cell, and the row the cursor is in', () => {
    const markdown = 'Top.\n\n| a | b |\n|---|---|\n| **one**  | two |\n| three | four \\| 4 |\n\n## Head'
    open(markdown)
    const cells: number[] = []
    editor.state.doc.descendants((node, pos) => { if (node.type.name === 'tableCell') cells.push(pos) })
    const pick = (a: number, b: number) => editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[a], cells[b])))
    for (const [a, b] of [[0, 3], [3, 0]]) {
      pick(a, b)
      const { from, to, text } = selectedPart(editor.state)
      expect(text).toBe('one | two |\n| three | four | 4')
      expect(editor.state.doc.textBetween(from, to, ' ')).toBe('one two three four | 4')
      expect(crossesCells(editor.state.doc, from, to)).toBe(true)
    }
    pick(1, 1)
    const one = selectedPart(editor.state)
    expect(one.text).toBe('two')
    expect(crossesCells(editor.state.doc, one.from, one.to)).toBe(false)
    expect(crossesCells(editor.state.doc, 2, posOf('two'))).toBe(true)
    expect(crossesCells(editor.state.doc, 0, 9999)).toBe(false)

    expect(cursorText(editor.state.doc, posOf('two'), saved())).toBe('| **one**  | two |')
    expect(cursorText(editor.state.doc, posOf('four'), saved())).toBe('| three | four \\| 4 |')
    expect(cursorText(editor.state.doc, posOf('four'), 'something else')).toBe('three | four | 4')
    expect(cursorText(editor.state.doc, 2, saved())).toBe('Top.')
    expect(cursorText(editor.state.doc, posOf('Head'), saved())).toBe('Head')
  })

  it.each([
    ['one row', TABLE.replace('Tom lies', 'Tom lies badly'), 1],
    ['two rows apart', TABLE.replace('What happens', 'Events').replace('Tom lies', 'Tom lies badly'), 2],
    ['a row added at the end', `${TABLE}\n| 14 | Rain |`, 1],
    ['the whole table removed', '', 1],
  ])('offers Accept and Reject in the diff for %s', async (_name, table, count) => {
    const [base, current] = [TABLE, table].map(t => ['Before.', t, 'After.'].filter(Boolean).join('\n\n'))
    open(current)
    const review: ReviewState = {
      key: 'k', workspace: '', filePath: 'a.md', baseContent: base, baseHash: hashContent(base), source: 'manual', decisions: {}, hunks: diffHunks(base, current),
    }
    expect(review.hunks).toHaveLength(count)
    const decided = (r: ReviewState) => {
      const ids: string[] = []
      const set = buildReviewDecorations(editor.state.doc, r, {
        onDecide: id => { ids.push(id) },
        onDecideGroup: key => { ids.push(...findHunkIdsByGroupKey(review, key)) },
      })
      const buttons = set.find().flatMap(d => {
        const el = (d as unknown as { type: { toDOM?: unknown } }).type.toDOM
        return el instanceof HTMLElement ? [...el.querySelectorAll<HTMLButtonElement>('.dv-btn-reject')] : []
      })
      return { ids, buttons }
    }
    for (const hunks of [review.hunks, []]) {
      const { ids, buttons } = decided({ ...review, hunks })
      expect(buttons).toHaveLength(1)
      buttons[0].click()
      await vi.waitFor(() => expect([...new Set(ids)].sort()).toEqual(review.hunks.map(h => h.id).sort()))
    }
  })

  it('offers nothing in the diff once every changed row is decided', () => {
    const base = `Before.\n\n${TABLE}`
    const current = base.replace('Tom lies', 'Tom lies badly')
    open(current)
    const hunks = diffHunks(base, current)
    const review: ReviewState = {
      key: 'k', workspace: '', filePath: 'a.md', baseContent: base, baseHash: hashContent(base), source: 'manual', hunks,
      decisions: { [hunks[0].id]: { id: hunks[0].id, decision: 'accepted' } },
    }
    expect(buildReviewDecorations(editor.state.doc, review, { onDecide: () => {} }).find()).toHaveLength(0)
  })

  it('moves with Tab and Enter, and adds a row at the end', () => {
    open(`${TABLE}\n\nAfter.`)
    editor.commands.setTextSelection(posOf('Chapter'))
    press('Tab')
    expect(editor.state.selection.$from.parent.textContent).toBe('What happens')
    expect(editor.state.selection.empty).toBe(true)
    press('Enter')
    expect(editor.state.selection.$from.parent.textContent).toBe('Mara finds the letter')
    press('Tab', true)
    expect(editor.state.selection.$from.parent.textContent).toBe('12')
    editor.commands.setTextSelection(posOf('Tom lies'))
    press('Enter')
    expect(editor.state.selection.$from.parent.textContent).toBe('After.')
    editor.commands.setTextSelection(posOf('Tom lies'))
    press('Tab')
    editor.commands.insertContent('14')
    expect(saved()).toBe(`${TABLE}\n| 14 |  |\n\nAfter.`)
  })

  it('gets one paragraph number, so those after it stay right', () => {
    const markdown = `One.\n\n${TABLE}\n\nTwo.`
    open(markdown)
    expect(docUnits(editor.state.doc)).toHaveLength(3)
    expect(sourceUnitLines(storage().parser.md.parse(markdown, {}))).toEqual([1, 3, 8])
  })

  it('reads as the same text in the file and in the editor', () => {
    const markdown = TABLE.replace('Tom lies', '**Tom** lies')
    open(markdown)
    expect(blockKind(markdown)).toBe('table')
    expect(normalizePlain(plainBlockText(markdown))).toBe(normalizePlain(collectBlock(editor.state.doc.child(0), 0).text))
    const cells: string[] = []
    editor.state.doc.descendants(node => { if (node.isTextblock && node.textContent) cells.push(node.textContent) })
    expect(sourceUnits(`Intro\n${markdown}`).map(u => u.text)).toEqual(['Intro', ...cells])
  })

  it('marks a proposed change in its cell, and draws what was removed above it outside', () => {
    open(TABLE)
    const hunk = { changesetId: 'c', path: 'p', above: null, below: null, expectedIndex: 0 }
    const changed = buildProposedChangeDecorations(editor.state.doc, [
      { ...hunk, hunkId: 'h1', before: sourceUnits(TABLE.replace('Tom lies', 'Tom lies badly')), after: sourceUnits(TABLE) },
    ], () => {})
    expect(changed.find().length).toBeGreaterThan(0)
    expect(changed.find().every(d => d.from >= posOf('Tom lies') - 1)).toBe(true)
    const removed = buildProposedChangeDecorations(editor.state.doc, [
      { ...hunk, hunkId: 'h2', before: sourceUnits('Gone.'), after: [], below: 'Chapter' },
    ], () => {})
    expect(removed.find().map(d => d.from)).toEqual([0, 0])
  })
})
