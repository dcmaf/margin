import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { MarginImage } from './MarginImageExtension'

// Moving an image rebuilds its React node view, so this needs the real one,
// which Tiptap mounts only inside <EditorContent>.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OLD = 'assets/generated/old.png'
const NEW = 'assets/generated/new.png'

const mounted: { root: Root; host: HTMLElement }[] = []
afterEach(() => {
  while (mounted.length) {
    const m = mounted.pop()!
    act(() => m.root.unmount())
    m.host.remove()
  }
  vi.unstubAllGlobals()
})

const frames = (n = 3) => act(async () => {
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
          { type: 'image', attrs: { src: OLD, alt: 'x' } },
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

/** Stubs fetch; the generate request stays open until `finish` is called
 *  and rejects when aborted, like the browser's. */
function stubGenerate() {
  const state: { signal: AbortSignal | null; finish: () => void } = { signal: null, finish: () => {} }
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/api/images/generate')) {
      return Promise.resolve(new Response('{}', { status: 200 }))
    }
    return new Promise<Response>((resolve, reject) => {
      const signal = init!.signal!
      state.signal = signal
      state.finish = () => resolve(new Response(JSON.stringify({ path: NEW }), { status: 200 }))
      signal.addEventListener('abort', () => reject(signal.reason))
    })
  }))
  return state
}

function imagePos(editor: Editor): number {
  let pos = -1
  editor.state.doc.forEach((n, off) => {
    if (n.type.name === 'image') pos = off
  })
  return pos
}

function imageSrc(editor: Editor): unknown {
  return editor.state.doc.nodeAt(imagePos(editor))?.attrs.src
}

async function startImagineAgain(editor: Editor) {
  await act(async () => { editor.commands.setNodeSelection(imagePos(editor)) })
  await frames()
  const pencil = document.querySelector<HTMLButtonElement>('button[aria-label="Imagine again"]')!
  await act(async () => pencil.click())
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Describe image changes"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'at night')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
}

describe('Imagine again while the document changes', () => {
  // Moving it down makes ProseMirror rebuild the view; moving it up reuses it.
  it.each(['up', 'down'])('still swaps in the result after the image was moved %s', async (way) => {
    const request = stubGenerate()
    const editor = await mountEditor()
    await startImagineAgain(editor)
    expect(request.signal).not.toBeNull()

    // What dropping a dragged image does: delete and insert in one step.
    await act(async () => {
      const pos = imagePos(editor)
      const node = editor.state.doc.nodeAt(pos)!
      const tr = editor.state.tr.delete(pos, pos + node.nodeSize)
      editor.view.dispatch(tr.insert(way === 'up' ? 0 : tr.doc.content.size, node))
    })
    await frames()
    expect(request.signal!.aborted).toBe(false)

    await act(async () => request.finish())
    await frames()
    expect(imageSrc(editor)).toBe(NEW)
  })

  it('cancels the request once the image is gone from the document', async () => {
    const request = stubGenerate()
    const editor = await mountEditor()
    await startImagineAgain(editor)
    await act(async () => { editor.commands.setContent('<p>Another file.</p>') })
    await frames()
    expect(request.signal!.aborted).toBe(true)
  })
})
