import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { TextSelection } from '@tiptap/pm/state'
import { MarginImage } from './MarginImageExtension'
import { insertStoredImageAt, replaceImageSrc } from '../../lib/media'

const editors: Editor[] = []
afterEach(() => {
  while (editors.length) editors.pop()?.destroy()
})

function createEditor(content: string | object): Editor {
  const editor = new Editor({
    extensions: [StarterKit, MarginImage, Markdown.configure({ html: false, tightLists: true })],
    content,
  })
  editors.push(editor)
  return editor
}

function getMarkdown(editor: Editor): string {
  return (editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown()
}

const IMG = '![generated image](assets/generated/x.png)'
const SRC = 'First para.\n\n*Dear Ms. Blossom,* the message began.\n\nLast.'

describe('image markdown serialization', () => {
  it('writes a block image on its own line before a following paragraph', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Before.' }] },
        { type: 'image', attrs: { src: 'assets/generated/x.png', alt: 'generated image' } },
        { type: 'paragraph', content: [{ type: 'text', text: 'Dear Ms.' }] },
      ],
    })
    expect(getMarkdown(editor)).toBe(`Before.\n\n${IMG}\n\nDear Ms.`)
  })

  it('repairs a legacy glued line on the next save', () => {
    const editor = createEditor(`Before.\n\n${IMG}*Dear Ms. Blossom,* the message began.`)
    expect(getMarkdown(editor)).toBe(`Before.\n\n${IMG}\n\n*Dear Ms. Blossom,* the message began.`)
  })
})

describe('replaceImageSrc (Re-imagine)', () => {
  it('swaps only the src, keeping caption, size and alignment', () => {
    const editor = createEditor('Before.\n\n![generated image|400](assets/generated/old.png "A caption"){align=right}\n\nAfter.')
    expect(replaceImageSrc(editor, 'assets/generated/old.png', 'assets/generated/new.png')).toBe(true)
    expect(getMarkdown(editor)).toBe('Before.\n\n![generated image|400](assets/generated/new.png "A caption"){align=right}\n\nAfter.')
  })

  it('reports when the image is gone', () => {
    const editor = createEditor('No images here.')
    expect(replaceImageSrc(editor, 'assets/generated/old.png', 'assets/generated/new.png')).toBe(false)
    expect(getMarkdown(editor)).toBe('No images here.')
  })
})

describe('insertStoredImageAt', () => {
  it('puts the image on its own line at every cursor position without losing text', () => {
    const size = createEditor(SRC).state.doc.content.size
    for (let pos = 1; pos < size; pos++) {
      const editor = createEditor(SRC)
      const textBefore = editor.state.doc.textContent
      const $pos = editor.state.doc.resolve(pos)
      if (!$pos.parent.isTextblock) continue
      insertStoredImageAt(editor, pos, 'assets/generated/x.png', 'generated image')

      const md = getMarkdown(editor)
      const imageLines = md.split('\n').filter((l) => l.includes(IMG))
      expect(imageLines, `pos ${pos}:\n${md}`).toEqual([IMG])
      expect(editor.state.doc.textContent).toBe(textBefore)

      // Cursor lands at the start of the paragraph directly below the image
      // (a fresh empty one, or the rest of a split paragraph) — never left
      // as a NodeSelection on the image.
      const sel = editor.state.selection
      expect(sel, `pos ${pos}`).toBeInstanceOf(TextSelection)
      expect(sel.$from.parent.type.name).toBe('paragraph')
      expect(sel.$from.parentOffset).toBe(0)
      const index = sel.$from.index(0)
      expect(editor.state.doc.child(index - 1).type.name).toBe('image')
    }
  })

  it('inserts into an empty paragraph (slash on a blank line)', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Above.' }] },
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: 'Below.' }] },
      ],
    })
    insertStoredImageAt(editor, 9, 'assets/generated/x.png', 'generated image')
    const md = getMarkdown(editor)
    expect(md.split('\n').filter((l) => l.includes(IMG))).toEqual([IMG])
    expect(md.startsWith('Above.')).toBe(true)
    expect(md.trimEnd().endsWith('Below.')).toBe(true)
  })
})
