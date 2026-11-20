import { describe, it, expect } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'

import { clearEditorHistory } from '../../../lib/editorHistory'

describe('clearEditorHistory', () => {
  it('resets undo depth so ctrl-Z has no effect after programmatic content load', () => {
    // 1. Initialize editor with empty content (like before restoration)
    const editor = new Editor({
      extensions: [
        StarterKit,
        Markdown.configure({ html: false }),
      ],
      content: '',
    })

    // 2. Programmatically set content
    editor.commands.setContent('# Chapter 1\n\nRestored content.', { emitUpdate: false })

    // Verify undo is possible before clearing history
    expect(editor.can().undo()).toBe(true)

    // 3. Clear history
    clearEditorHistory(editor)

    // 4. Verify undo is no longer possible
    expect(editor.can().undo()).toBe(false)

    // Executing undo command does nothing and content stays intact
    editor.commands.undo()
    const storage = editor.storage as unknown as { markdown: { getMarkdown: () => string } }
    expect(storage.markdown.getMarkdown().trim()).toBe('# Chapter 1\n\nRestored content.')

    editor.destroy()
  })

  it('initializes fresh editor with loaded content without undo history', () => {
    // When NovelEditor mounts with restored content
    const editor = new Editor({
      extensions: [
        StarterKit,
        Markdown.configure({ html: false }),
      ],
      content: '# Chapter 1\n\nAlready loaded content.',
    })

    // Assert that undoDepth is 0 and undo is not possible
    expect(editor.can().undo()).toBe(false)
    editor.commands.undo()
    const storage = editor.storage as unknown as { markdown: { getMarkdown: () => string } }
    expect(storage.markdown.getMarkdown().trim()).toBe('# Chapter 1\n\nAlready loaded content.')

    editor.destroy()
  })
})
