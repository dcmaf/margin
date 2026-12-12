import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { ParagraphNumbersExtension, RENUMBER_DELAY_MS } from '../ParagraphNumbersExtension'
import { useEditorStore } from '../../../stores/editorStore'

const FILE = '**Title**\n\nShe had gone to the harbour.\n\n# Part two\n\n- a\n- b\n\n"I didn\'t sleep," Ada said.\n'

const settle = (ms = 0) => new Promise(r => setTimeout(r, ms + 20))

describe('ParagraphNumbersExtension', () => {
  let editor: Editor

  const numbers = () =>
    Array.from(editor.view.dom.querySelectorAll('.margin-para-num')).map(el => [
      el.tagName.toLowerCase(),
      (el as HTMLElement).dataset.paraLine,
    ])

  beforeEach(() => {
    useEditorStore.setState({ mode: 'review', content: FILE, currentFilePath: 'chapters/01.md' })
    editor = new Editor({
      extensions: [StarterKit, Markdown.configure({ html: false, tightLists: true }), ParagraphNumbersExtension],
      content: FILE,
    })
  })

  afterEach(() => {
    editor.destroy()
    useEditorStore.setState({ mode: 'edit', content: '', currentFilePath: null })
  })

  it('marks each block with the file line it starts on, without touching the text', async () => {
    await settle()
    expect(numbers()).toEqual([['p', '1'], ['p', '3'], ['h1', '5'], ['li', '7'], ['li', '8'], ['p', '10']])
    const md = (editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown()
    expect(md).not.toContain('margin-para-num')
    expect(editor.state.doc.textContent).not.toMatch(/\b(1|3|5|7|10)\b(?!,)/)
  })

  it('shows nothing outside review mode, and comes back on entering it', async () => {
    useEditorStore.setState({ mode: 'edit' })
    await settle()
    expect(numbers()).toEqual([])
    useEditorStore.setState({ mode: 'review' })
    await settle()
    expect(numbers()).toHaveLength(6)
  })

  it('renumbers after an edit adds a paragraph, skipping empty ones', async () => {
    await settle()
    editor.commands.insertContentAt(editor.state.doc.content.size, [
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'New ending.' }] },
    ])
    // The store follows the editor's Markdown as NovelEditor does on every update
    const md = (editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown()
    useEditorStore.setState({ content: md })
    await settle(RENUMBER_DELAY_MS)
    expect(numbers().map(([, line]) => line)).toEqual(['1', '3', '5', '7', '8', '10', '12'])
    expect(editor.view.dom.querySelectorAll(':scope > p:not(.margin-para-num)')).toHaveLength(1)
    // A list item's own paragraph is not numbered again: the item has the number
    expect(editor.view.dom.querySelectorAll('li > p.margin-para-num')).toHaveLength(0)
  })

  it('keeps its numbers when the whole text is replaced with the same layout (a change applied, a reload)', async () => {
    await settle()
    const before = numbers()
    expect(before).toHaveLength(6)
    const changed = FILE.replace('She had gone to the harbour.', 'She went to the harbour.')
    useEditorStore.setState({ content: changed })
    editor.commands.setContent(changed, { emitUpdate: false })
    await settle(RENUMBER_DELAY_MS)
    expect(numbers()).toEqual(before)
  })

  it('keeps its numbers when an edit replaces a whole numbered block', async () => {
    await settle()
    // Select the second paragraph whole (block to block) and replace it, as an applied change can
    let from = 0
    let to = 0
    editor.state.doc.forEach((node, offset, index) => {
      if (index === 1) { from = offset; to = offset + node.nodeSize }
    })
    editor.commands.insertContentAt({ from, to }, { type: 'paragraph', content: [{ type: 'text', text: 'Rewritten.' }] })
    useEditorStore.setState({ content: (editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown() })
    await settle(RENUMBER_DELAY_MS)
    expect(numbers().map(([, line]) => line)).toEqual(['1', '3', '5', '7', '8', '10'])
  })

  it('keeps numbering after a suggestion with a paragraph break is accepted into one paragraph', async () => {
    await settle()
    // Applying a review suggestion inserts its text as is, blank line included
    const start = editor.state.doc.child(0).nodeSize
    const para = editor.state.doc.child(1)
    editor.view.dispatch(editor.state.tr.insertText('She went.\n\nShe stayed.', start + 1, start + para.nodeSize - 1))
    await settle(RENUMBER_DELAY_MS)
    expect(numbers().map(([, line]) => line)).toEqual(['1', '3', '7', '9', '10', '12'])
  })

  it('falls back to the editor\'s Markdown when the saved text does not line up', async () => {
    // The text Margin holds is behind the editor (one paragraph where the editor has three units)
    useEditorStore.setState({ content: 'Only one.\n' })
    editor.commands.setContent('One.\n\n- a\n- b\n')
    await settle(RENUMBER_DELAY_MS)
    expect(numbers()).toEqual([['p', '1'], ['li', '3'], ['li', '4']])
  })
})
