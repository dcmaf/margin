import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import type { ReviewIssue } from '../../stores/reviewIssueStore'
import { conflictBetween } from '../fixContext'
import { placeFix, readChapter, textBeside } from '../fixPlaces'

const CH = 'chapters/a.md'
const issue = (exact_quote: string, suggested_replacement = 'x', extra: Partial<ReviewIssue> = {}): ReviewIssue => ({
  id: exact_quote, chapter: CH, category: 'craft', diagnosis: '', prefix: '', exact_quote, suffix: '', suggested_replacement, status: 'pending', ...extra,
} as ReviewIssue)

describe('fixes in the open chapter', () => {
  let editor: Editor

  beforeEach(() => {
    editor = new Editor({
      extensions: [StarterKit],
      content: '<h1>The Quay</h1><p>The <em>ferry</em> turned.<br>Slowly.</p><ul><li><p>one rope</p></li><li><p>two ropes</p></li></ul><p>It turned.</p>',
    })
  })
  afterEach(() => editor.destroy())

  it('are found across emphasis and line breaks, with offsets into the paragraph as shown', () => {
    const chapter = readChapter(editor)
    expect(chapter.blocks.map(b => b.text)).toEqual(['The Quay', 'The ferry turned.\nSlowly.', 'one rope', 'two ropes', 'It turned.'])
    const slowly = placeFix(editor, chapter, issue('Slowly.', '*Slow.*'))!
    expect(slowly.range).toEqual({ from: { block: 1, offset: 18 }, to: { block: 1, offset: 25 } })
    expect(slowly.replacement).toBe('Slow.')
    expect(placeFix(editor, chapter, issue('*ferry* turned'))!.range.from).toEqual({ block: 1, offset: 4 })
  })

  it('in one list count as one paragraph', () => {
    const chapter = readChapter(editor)
    const [one, two] = ['one rope', 'two ropes'].map(q => placeFix(editor, chapter, issue(q))!)
    expect(conflictBetween(chapter.blocks, one, two)).toContain('this paragraph')
  })

  it('have no place once their words are gone, whatever range was tracked', () => {
    const range = { from: 1, to: 5 }
    expect(placeFix(editor, readChapter(editor), issue('The boat sank.', 'x', { range }))).toBeNull()
  })

  it('are sent with the text around them, across paragraphs', () => {
    const at = placeFix(editor, readChapter(editor), issue('one rope'))!
    expect(at.range.from).toEqual({ block: 2, offset: 0 })
    const found = { from: 0, to: 0 }
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'one rope') Object.assign(found, { from: pos, to: pos + node.nodeSize })
    })
    const { before, after } = textBeside(editor.state, found)
    expect(before.replace(/\s+/g, ' ').trim()).toBe('The Quay The ferry turned. Slowly.')
    expect(after.replace(/\s+/g, ' ').trim()).toBe('two ropes It turned.')
  })

  it('know what a cut repeats only when it is in this chapter', () => {
    const cut = (file: string) => issue('It turned.', '', { suggestionAction: 'cut', restates: { file, exactQuote: 'The *ferry* turned.', found: true } })
    const chapter = readChapter(editor)
    expect(placeFix(editor, chapter, cut(CH))!.said?.from).toEqual({ block: 1, offset: 0 })
    expect(placeFix(editor, chapter, cut('chapters/b.md'))!.said).toBeNull()
  })
})
