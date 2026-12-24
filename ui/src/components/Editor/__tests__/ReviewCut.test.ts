import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { ReviewExtension, reviewPluginKey } from '../ReviewExtension'
import { useReviewIssueStore, type ReviewIssue } from '../../../stores/reviewIssueStore'
import { useEditorStore } from '../../../stores/editorStore'

const FILE = 'chapters/01-arrival.md'
const TEXT = 'The gulls were *loud*. She was afraid. He waved.\n\nA door shut.\n\nNobody came.'

const cutIssue = (quote: string, extra: Partial<ReviewIssue> = {}): ReviewIssue => ({
  id: 'cut-1',
  chapter: FILE,
  category: 'style',
  diagnosis: 'Says it twice',
  prefix: '',
  exact_quote: quote,
  suffix: '',
  suggested_replacement: '',
  suggestionAction: 'cut',
  status: 'pending',
  ...extra,
})

let editor: Editor

const store = () => useReviewIssueStore.getState()
const issue = () => store().issues[0]
const markdown = () => (editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown()
const marked = () => {
  const r = issue().range
  return r ? editor.state.doc.textBetween(r.from, r.to, ' ') : null
}
/** The plugin updates the store after its transaction. */
const settle = () => vi.runAllTimers()

function open(quote: string, content = TEXT, extra: Partial<ReviewIssue> = {}) {
  useEditorStore.setState({ currentFilePath: FILE, mode: 'review' })
  useReviewIssueStore.setState({ issues: [cutIssue(quote, extra)], selectedIssueId: null, selectedCategory: null })
  editor?.destroy()
  editor = new Editor({ extensions: [StarterKit, Markdown.configure({ html: false }), ReviewExtension], content })
  window.__marginEditor = editor
  store().reanchorActiveIssues(editor, FILE)
  editor.commands.syncReviewDecorations()
  settle()
}

/** The same file opened again: a new editor, and the issue as it was saved. */
function reload(content: string) {
  open(issue().exact_quote, content, { ...issue(), range: null })
}

describe('cutting a passage', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    editor.destroy()
    delete window.__marginEditor
    vi.useRealTimers()
    useEditorStore.setState({ currentFilePath: null })
    useReviewIssueStore.setState({ issues: [] })
  })

  it('takes the words out, and Revert puts them back with their formatting', () => {
    open('were *loud*. ')
    expect(editor.commands.applyReviewIssue('cut-1')).toBe(true)
    settle()
    expect(markdown()).toBe(TEXT.replace('were *loud*. ', ''))
    expect(issue().status).toBe('applied')
    expect(issue().range).toEqual({ from: 11, to: 11 })
    expect(issue().cutContext).toEqual({ before: 'The gulls ', after: 'She was afraid. He waved.', block: false })

    expect(editor.commands.revertReviewIssue('cut-1')).toBe(true)
    settle()
    expect(markdown()).toBe(TEXT)
    expect(issue().status).toBe('pending')
    expect(marked()).toBe('were loud. ')
    expect(issue().cutContext).toBeNull()
  })

  it('follows undo and redo', () => {
    open('She was afraid. ')
    editor.commands.applyReviewIssue('cut-1')
    settle()
    editor.commands.undo()
    settle()
    expect(markdown()).toBe(TEXT)
    expect(issue().status).toBe('pending')
    expect(marked()).toBe('She was afraid. ')

    editor.commands.redo()
    settle()
    expect(markdown()).toBe(TEXT.replace('She was afraid. ', ''))
    expect(issue().status).toBe('applied')
    expect(issue().range?.from).toBe(issue().range?.to)

    editor.commands.revertReviewIssue('cut-1')
    settle()
    expect(markdown()).toBe(TEXT)
  })

  it("keeps the other issues' highlights on their own words", () => {
    open('She was afraid. ')
    const other = { ...cutIssue('A door shut.'), id: 'other', suggestionAction: undefined }
    useReviewIssueStore.setState({ issues: [issue(), other] })
    store().reanchorActiveIssues(editor, FILE)
    editor.commands.syncReviewDecorations()
    settle()
    const otherWords = () => {
      const { from, to } = store().issues[1].range!
      const drawn = reviewPluginKey.getState(editor.state)!.anchors.find(a => a.id === 'other')!
      expect({ from: drawn.from, to: drawn.to }).toEqual({ from, to })
      return editor.state.doc.textBetween(from, to)
    }
    const steps = [
      // Whoever runs these redraws the highlights straight away
      () => editor.commands.applyReviewIssue('cut-1') && editor.commands.syncReviewDecorations(),
      () => editor.commands.undo(),
      () => editor.commands.redo(),
      () => editor.commands.revertReviewIssue('cut-1') && editor.commands.syncReviewDecorations(),
    ]
    for (const step of steps) {
      step()
      settle()
      expect(otherWords()).toBe('A door shut.')
    }
  })

  it('keeps its place through edits before it, and beside it', () => {
    open('She was afraid. ')
    editor.commands.applyReviewIssue('cut-1')
    settle()
    editor.commands.insertContentAt(1, 'Look: ')
    editor.commands.insertContentAt(issue().range!.from + 6, 'Then ')
    settle()
    expect(issue().status).toBe('applied')
    editor.commands.revertReviewIssue('cut-1')
    expect(markdown()).toContain('Look: The gulls were *loud*. She was afraid. Then He waved.')
  })

  it('returns to its own place when a bigger deletion around it is undone', () => {
    open('She was afraid. ')
    editor.commands.applyReviewIssue('cut-1')
    settle()
    const point = issue().range!.from
    vi.advanceTimersByTime(1000) // an undo step of its own
    editor.view.dispatch(editor.state.tr.delete(1, editor.state.doc.child(0).nodeSize - 1))
    settle()
    editor.commands.undo()
    settle()
    expect(issue().status).toBe('applied')
    expect(issue().range).toEqual({ from: point, to: point })
  })

  it('removes a paragraph it fills, without leaving an empty one', () => {
    open('A door shut.')
    editor.commands.applyReviewIssue('cut-1')
    settle()
    expect(editor.state.doc.childCount).toBe(2)
    expect(issue().cutContext).toMatchObject({ after: 'Nobody came.', block: true })
    editor.commands.undo()
    settle()
    expect(markdown()).toBe(TEXT)
    expect(issue().status).toBe('pending')
    expect(marked()).toBe('A door shut.')

    editor.commands.applyReviewIssue('cut-1')
    editor.commands.revertReviewIssue('cut-1')
    expect(markdown()).toBe(TEXT)
  })

  it.each(['She was *afraid*. ', 'A *door* shut.', ' He waved.', 'The gulls were loud. '])(
    'can be reverted after the file is opened again: %s',
    quote => {
      const text = 'The gulls were loud. She was *afraid*. He waved.\n\nA *door* shut.\n\nNobody came.'
      open(quote, text)
      editor.commands.applyReviewIssue('cut-1')
      settle()
      const saved = markdown()
      expect(saved).not.toContain(quote)
      reload(saved)
      expect(issue().range).not.toBeNull()
      expect(editor.commands.revertReviewIssue('cut-1')).toBe(true)
      expect(markdown()).toBe(text)
    }
  )

  it("can't be reverted when the text around it is gone", () => {
    open('She was afraid. ')
    editor.commands.applyReviewIssue('cut-1')
    settle()
    reload('Something else entirely.')
    expect(issue().range).toBeNull()
    expect(editor.commands.revertReviewIssue('cut-1')).toBe(false)
    expect(markdown()).toBe('Something else entirely.')
  })

  it('counts as made when the author deletes the passage by hand, and goes stale when they edit it', () => {
    open('She was afraid. ')
    const { from, to } = issue().range!
    editor.view.dispatch(editor.state.tr.delete(from, to))
    settle()
    expect(issue().status).toBe('applied')
    editor.commands.revertReviewIssue('cut-1')
    expect(markdown()).toBe(TEXT)

    open('She was afraid. ')
    editor.view.dispatch(editor.state.tr.insertText('not ', from + 8))
    settle()
    expect(issue().status).toBe('stale')
  })

  it('puts the words back when an applied cut is dismissed', () => {
    open('She was afraid. ')
    editor.commands.applyReviewIssue('cut-1')
    settle()
    editor.commands.dismissReviewIssue('cut-1')
    settle()
    expect(markdown()).toBe(TEXT)
    expect(issue().status).toBe('dismissed')
    expect(marked()).toBe('She was afraid. ')
  })

  it('marks its place only while the issue is open', () => {
    open('She was afraid. ')
    const decorations = () => reviewPluginKey.getState(editor.state)!.decorations.find()
    expect(decorations()).toHaveLength(1)
    editor.commands.applyReviewIssue('cut-1')
    settle()
    expect(decorations()).toHaveLength(0)
    store().setSelectedIssueId('cut-1')
    editor.commands.syncReviewDecorations()
    expect(decorations()).toHaveLength(1)
    expect(editor.view.dom.querySelector('.margin-review-cut-point')).not.toBeNull()
  })

  it('never cuts other words than the quoted ones', () => {
    open('She was afraid. ')
    store().updateIssueRange('cut-1', { from: 1, to: 11 })
    expect(editor.commands.applyReviewIssue('cut-1')).toBe(true)
    expect(markdown()).toBe(TEXT.replace('She was afraid. ', ''))

    open('Words that are not there.')
    store().updateIssueRange('cut-1', { from: 1, to: 11 })
    expect(editor.commands.applyReviewIssue('cut-1')).toBe(false)
    expect(markdown()).toBe(TEXT)
  })

  it('never cuts for an issue that only has no replacement yet', () => {
    open('She was afraid. ', TEXT, { suggestionAction: 'discuss' })
    expect(editor.commands.applyReviewIssue('cut-1')).toBe(false)
    expect(markdown()).toBe(TEXT)
  })
})
