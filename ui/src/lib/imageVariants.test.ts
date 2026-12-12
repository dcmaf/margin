import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { MarginImage } from '../components/Editor/MarginImageExtension'
import { useImageVariantsStore } from '../stores/imageVariantsStore'
import { availableVariants, describeVariant, stepVariant, survivingVariant } from './imageVariants'
import type { ImageVariantGroup } from './media'

const group = (paths: string[], missing: string[] = []): ImageVariantGroup => ({
  id: 'g',
  index: 0,
  variants: paths.map((path) => ({ path, kind: 'reimagine', exists: !missing.includes(path) })),
})

describe('stepVariant', () => {
  it('steps forward and back, wrapping around', () => {
    const g = group(['a', 'b', 'c'])
    expect(stepVariant(g, 'a', 1)?.path).toBe('b')
    expect(stepVariant(g, 'c', 1)?.path).toBe('a')
    expect(stepVariant(g, 'a', -1)?.path).toBe('c')
  })

  it('skips variants whose file is missing', () => {
    const g = group(['a', 'b', 'c'], ['b'])
    expect(stepVariant(g, 'a', 1)?.path).toBe('c')
    expect(availableVariants(g).map((v) => v.path)).toEqual(['a', 'c'])
  })

  it('has nowhere to go without a real group', () => {
    expect(stepVariant(null, 'a', 1)).toBeNull()
    expect(stepVariant(group(['a']), 'a', 1)).toBeNull()
    expect(stepVariant(group(['a', 'b'], ['b']), 'a', 1)).toBeNull()
  })

  it('describes a variant for the tooltip', () => {
    expect(describeVariant({ path: 'a', kind: 'edit', style: 'Cinematic', prompt: 'make it dusk' }))
      .toBe('Edited (Imagine again) · look: Cinematic\nmake it dusk')
  })
})

const editors: Editor[] = []
afterEach(() => {
  while (editors.length) editors.pop()?.destroy()
  useImageVariantsStore.setState({ byPath: {} })
})

function press(editor: Editor, key: string): boolean {
  const event = new KeyboardEvent('keydown', { key })
  return Boolean(editor.view.someProp('handleKeyDown', (f) => f(editor.view, event)))
}

describe('[ and ] on a selected image', () => {
  const setup = () => {
    const editor = new Editor({
      extensions: [StarterKit, MarginImage, Markdown.configure({ html: false })],
      content: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Before.' }] },
          { type: 'image', attrs: { src: 'a.png', alt: 'x', title: 'Cap', width: 300 } },
        ],
      },
    })
    editors.push(editor)
    const imagePos = editor.state.doc.child(0).nodeSize
    editor.commands.setNodeSelection(imagePos)
    return { editor, imagePos }
  }

  it('swaps only the src, keeping caption and size', () => {
    const { editor, imagePos } = setup()
    useImageVariantsStore.getState().put(group(['a.png', 'b.png']))
    expect(press(editor, ']')).toBe(true)
    const node = editor.state.doc.nodeAt(imagePos)!
    expect(node.attrs).toMatchObject({ src: 'b.png', title: 'Cap', width: 300 })
    expect(press(editor, '[')).toBe(true)
    expect(editor.state.doc.nodeAt(imagePos)!.attrs.src).toBe('a.png')
  })

  it('is not handled when the image has no group', () => {
    const { editor } = setup()
    expect(press(editor, ']')).toBe(false)
  })
})

describe('missing files', () => {
  it('keeps the shown variant in the count even when its file is gone', () => {
    const g = group(['a', 'b', 'c'], ['b', 'c'])
    expect(availableVariants(g).map((v) => v.path)).toEqual(['a'])
    expect(availableVariants(g, 'c').map((v) => v.path)).toEqual(['a', 'c'])
  })

  it('offers the newest surviving variant for a missing shown image', () => {
    expect(survivingVariant(group(['a', 'b', 'c'], ['c']), 'c')?.path).toBe('b')
    expect(survivingVariant(group(['a', 'b', 'c'], ['b', 'c']), 'c')?.path).toBe('a')
    expect(survivingVariant(group(['a', 'b'], ['a', 'b']), 'b')).toBeNull()
    expect(survivingVariant(null, 'a')).toBeNull()
  })
})
