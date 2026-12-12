import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { alignedUnitLines, docUnits, sourceUnitLines, type BlockToken } from '../paragraphLines'

/** Parses `markdown` as the editor does; returns the editor, its tokens and the pairing. */
function setup(markdown: string) {
  const editor = new Editor({ extensions: [StarterKit, Markdown.configure({ html: false, tightLists: true })], content: markdown })
  const md = (editor.storage as unknown as { markdown: { parser: { md: { parse: (s: string, e: object) => BlockToken[] } } } })
    .markdown.parser.md
  const units = docUnits(editor.state.doc)
  const lines = sourceUnitLines(md.parse(markdown, {}))
  const labelled = units.map((u, i) => `${lines[i]} ${u.node.type.name}:${u.node.textContent.slice(0, 12)}`)
  return { editor, units, lines, labelled }
}

describe('paragraph numbers follow file lines', () => {
  let editor: Editor | null = null
  afterEach(() => editor?.destroy())

  it('numbers paragraphs by the line they start on (odd, with blank lines between)', () => {
    const r = setup('**Title**\n\nOne.\n\nTwo.\n')
    editor = r.editor
    expect(r.labelled).toEqual(['1 paragraph:Title', '3 paragraph:One.', '5 paragraph:Two.'])
  })

  it('gives each list item its own line, nested and numbered lists too', () => {
    const r = setup('Intro.\n\n- a\n- b\n  - nested\n- c\n\n1. one\n2. two\n\nEnd.')
    editor = r.editor
    expect(r.labelled).toEqual([
      '1 paragraph:Intro.',
      '3 listItem:a',
      '4 listItem:bnested',
      '5 listItem:nested',
      '6 listItem:c',
      '8 listItem:one',
      '9 listItem:two',
      '11 paragraph:End.',
    ])
  })

  it('keeps a loose list as one list whose items have their own lines', () => {
    const r = setup('- loose a\n\n- loose b\n\nAfter.')
    editor = r.editor
    expect(r.labelled).toEqual(['1 listItem:loose a', '3 listItem:loose b', '5 paragraph:After.'])
  })

  it('numbers each paragraph of a quote, not the quote', () => {
    const r = setup('> quote one\n>\n> quote two\n\nAfter.')
    editor = r.editor
    expect(r.labelled).toEqual(['1 paragraph:quote one', '3 paragraph:quote two', '5 paragraph:After.'])
  })

  it('handles headings (even with text right under them), rules, code with blank lines and hard breaks', () => {
    const r = setup('# Head\nUnder it.\n\n---\n\n```\ncode\n\nmore\n```\n\nLine with\\\nhard break\n\nSetext\n===\n\nEnd.')
    editor = r.editor
    expect(r.labelled).toEqual([
      '1 heading:Head',
      '2 paragraph:Under it.',
      '4 horizontalRule:',
      '6 codeBlock:code\n\nmore',
      '12 paragraph:Line withhar',
      '15 heading:Setext',
      '18 paragraph:End.',
    ])
  })

  it('pairs a table, which the editor shows as one paragraph, with its first row', () => {
    const r = setup('Before.\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nAfter.')
    editor = r.editor
    expect(r.lines).toEqual([1, 3, 7])
    expect(r.units).toHaveLength(3)
  })

  it('skips empty paragraphs, which are never written to the file', () => {
    const r = setup('One.\n\nTwo.')
    editor = r.editor
    editor.commands.insertContentAt(editor.state.doc.content.size, [{ type: 'paragraph' }])
    expect(docUnits(editor.state.doc)).toHaveLength(2)
  })

  it('counts a paragraph holding a blank-line break (an accepted suggestion) as the paragraphs it saves as', () => {
    const r = setup('One two.\n\nThree.\n')
    editor = r.editor
    editor.view.dispatch(editor.state.tr.insertText('A.\n\nB.', 1, 9))
    const units = docUnits(editor.state.doc)
    expect(units.map(u => u.span)).toEqual([2, 1])
    const md = (editor.storage as unknown as { markdown: { getMarkdown: () => string; parser: { md: { parse: (s: string, e: object) => BlockToken[] } } } }).markdown
    const lines = alignedUnitLines([() => md.parser.md.parse(md.getMarkdown(), {})], units.map(u => u.span))
    expect(lines).toEqual([1, 5])
  })

  it('never splits a code block on its blank lines', () => {
    const r = setup('```\na\n\nb\n```\n')
    editor = r.editor
    expect(docUnits(editor.state.doc).map(u => u.span)).toEqual([1])
  })
})

describe('alignedUnitLines', () => {
  const tokens = (...starts: number[]): BlockToken[] => starts.map(s => ({ type: 'paragraph_open', map: [s, s + 1] }))

  it('uses the first candidate that pairs, without parsing the rest', () => {
    let parsedSecond = false
    const lines = alignedUnitLines([() => tokens(0, 2), () => { parsedSecond = true; return tokens(0) }], [1, 1])
    expect(lines).toEqual([1, 3])
    expect(parsedSecond).toBe(false)
  })

  it('falls through to a later candidate, and gives up rather than show numbers that do not line up', () => {
    expect(alignedUnitLines([() => null, () => tokens(0, 4)], [1, 1])).toEqual([1, 5])
    expect(alignedUnitLines([() => tokens(0)], [1, 1])).toBeNull()
    // A unit that saves as two paragraphs takes the first one's line
    expect(alignedUnitLines([() => tokens(0, 2, 4)], [2, 1])).toEqual([1, 5])
  })
})
