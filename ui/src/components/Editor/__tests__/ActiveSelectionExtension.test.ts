import { describe, it, expect } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { ActiveSelectionExtension, activeSelectionPluginKey } from '../ActiveSelectionExtension'

describe('ActiveSelectionExtension', () => {
  it('initializes with empty decoration set', () => {
    const editor = new Editor({
      extensions: [StarterKit, ActiveSelectionExtension],
      content: '<p>Hello world this is a test document</p>',
    })

    const pluginState = activeSelectionPluginKey.getState(editor.state)
    expect(pluginState).toBeDefined()
    expect(pluginState?.find().length).toBe(0)
    editor.destroy()
  })

  it('setPromptSelectionHighlight creates an inline decoration with correct class and bounds', () => {
    const editor = new Editor({
      extensions: [StarterKit, ActiveSelectionExtension],
      content: '<p>Hello world this is a test document</p>',
    })

    editor.commands.setPromptSelectionHighlight(1, 12)

    const pluginState = activeSelectionPluginKey.getState(editor.state)
    const decos = pluginState?.find()
    expect(decos).toBeDefined()
    expect(decos?.length).toBe(1)
    expect(decos?.[0].from).toBe(1)
    expect(decos?.[0].to).toBe(12)
    expect((decos?.[0].type as { attrs?: { class?: string } }).attrs?.class).toBe('editor-active-selection')

    editor.destroy()
  })

  it('clearPromptSelectionHighlight removes all decorations', () => {
    const editor = new Editor({
      extensions: [StarterKit, ActiveSelectionExtension],
      content: '<p>Hello world this is a test document</p>',
    })

    editor.commands.setPromptSelectionHighlight(1, 12)
    expect(activeSelectionPluginKey.getState(editor.state)?.find().length).toBe(1)

    editor.commands.clearPromptSelectionHighlight()
    expect(activeSelectionPluginKey.getState(editor.state)?.find().length).toBe(0)

    editor.destroy()
  })

  it('handles invalid or out-of-bounds ranges gracefully without error', () => {
    const editor = new Editor({
      extensions: [StarterKit, ActiveSelectionExtension],
      content: '<p>Short</p>',
    })

    // from >= to
    editor.commands.setPromptSelectionHighlight(10, 5)
    expect(activeSelectionPluginKey.getState(editor.state)?.find().length).toBe(0)

    // from < 0
    editor.commands.setPromptSelectionHighlight(-5, 3)
    expect(activeSelectionPluginKey.getState(editor.state)?.find().length).toBe(0)

    // to > doc.content.size
    editor.commands.setPromptSelectionHighlight(1, 9999)
    expect(activeSelectionPluginKey.getState(editor.state)?.find().length).toBe(0)

    editor.destroy()
  })

  it('maps decoration range across document transactions', () => {
    const editor = new Editor({
      extensions: [StarterKit, ActiveSelectionExtension],
      content: '<p>Hello world</p>',
    })

    // Highlight "world"
    editor.commands.setPromptSelectionHighlight(7, 12)
    let decos = activeSelectionPluginKey.getState(editor.state)?.find()
    expect(decos?.[0].from).toBe(7)
    expect(decos?.[0].to).toBe(12)

    // Insert text before the decoration at position 1
    editor.commands.insertContentAt(1, 'Super ')
    decos = activeSelectionPluginKey.getState(editor.state)?.find()
    expect(decos?.length).toBe(1)
    expect(decos?.[0].from).toBe(7 + 6) // shifted by length of "Super "
    expect(decos?.[0].to).toBe(12 + 6)

    editor.destroy()
  })
})
