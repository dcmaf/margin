import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { MarginImage } from './MarginImageExtension'

// The bug only exists with the real React node view, which Tiptap mounts
// only inside <EditorContent>, so this test renders the editor for real.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: { root: Root; host: HTMLElement }[] = []
afterEach(() => {
  while (mounted.length) {
    const m = mounted.pop()!
    act(() => m.root.unmount())
    m.host.remove()
  }
})

const frames = (n = 2) => act(async () => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => requestAnimationFrame(() => r()))
})

async function mountEditor(): Promise<Editor> {
  let editor: Editor | null = null
  function Harness() {
    const e = useEditor({
      extensions: [StarterKit, MarginImage, Markdown.configure({ html: false })],
      content: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Before.' }] },
          { type: 'image', attrs: { src: 'assets/generated/x.png', alt: 'x' } },
          { type: 'paragraph', content: [{ type: 'text', text: 'After.' }] },
        ],
      },
      immediatelyRender: true,
    })
    editor = e
    return <EditorContent editor={e} />
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => root.render(<Harness />))
  await frames()
  return editor!
}

function imagePos(editor: Editor): number {
  let pos = -1
  editor.state.doc.forEach((n, off) => {
    if (n.type.name === 'image') pos = off
  })
  return pos
}

/** What the user sees: the node view's own selected state (controls). */
function viewSelected(editor: Editor): boolean {
  const dom = editor.view.nodeDOM(imagePos(editor)) as HTMLElement | null
  return Boolean(dom?.classList.contains('ProseMirror-selectednode'))
}

const run = (fn: () => void) => act(() => { fn() })

describe('selecting an image after editing the text before it', () => {
  it('uses the real React node view', async () => {
    const editor = await mountEditor()
    const dom = editor.view.nodeDOM(imagePos(editor)) as HTMLElement
    expect(dom.classList.contains('node-image')).toBe(true)
  })

  it('stays selected after a line break before it shifts its position', async () => {
    const editor = await mountEditor()
    // Select it once so ProseMirror remembers this node view as selected.
    await run(() => editor.commands.setNodeSelection(imagePos(editor)))
    await frames()
    expect(viewSelected(editor)).toBe(true)
    // Shift+Enter at the end of the paragraph before: the image moves by
    // one without changing, so its node view is reused.
    await run(() => editor.chain().setTextSelection(8).setHardBreak().run())
    await frames()
    expect(viewSelected(editor)).toBe(false)
    // Clicking it again must select it — and keep it selected.
    await run(() => editor.commands.setNodeSelection(imagePos(editor)))
    await frames(3)
    expect(editor.state.selection.from).toBe(imagePos(editor))
    expect(viewSelected(editor)).toBe(true)
  })

  it('stays selected after text is typed before it', async () => {
    const editor = await mountEditor()
    await run(() => editor.chain().setTextSelection(8).insertContent(' More words.').run())
    await frames()
    await run(() => editor.commands.setNodeSelection(imagePos(editor)))
    await frames(3)
    expect(viewSelected(editor)).toBe(true)
  })
})
