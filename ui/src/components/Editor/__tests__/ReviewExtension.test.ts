import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { ReviewExtension, reviewPluginKey } from '../ReviewExtension'
import { useReviewIssueStore, type ReviewIssue } from '../../../stores/reviewIssueStore'
import { useEditorStore } from '../../../stores/editorStore'

describe('ReviewExtension', () => {
  let editor: Editor

  beforeEach(() => {
    useEditorStore.setState({
      currentFilePath: 'chapters/01-arrival.md',
      mode: 'review',
    })

    const initialIssue: ReviewIssue = {
      id: 'issue-1',
      chapter: 'chapters/01-arrival.md',
      category: 'continuity',
      diagnosis: 'Incorrect arrival time',
      prefix: 'She entered at ',
      exact_quote: 'nine o clock',
      suffix: ' sharp.',
      suggested_replacement: 'eleven o clock',
      status: 'pending',
      range: { from: 16, to: 28 }, // "nine o clock"
    }

    useReviewIssueStore.setState({
      issues: [initialIssue],
      selectedIssueId: null,
      selectedCategory: null,
      maxIssues: 10,
    })

    editor = new Editor({
      extensions: [
        StarterKit,
        Markdown.configure({ html: false }),
        ReviewExtension,
      ],
      content: 'She entered at nine o clock sharp.',
    })
  })

  afterEach(() => {
    editor.destroy()
    useEditorStore.setState({ currentFilePath: null })
    useReviewIssueStore.setState({ issues: [] })
  })

  it('renders review highlight decoration for active pending issue', () => {
    const pluginState = reviewPluginKey.getState(editor.state)
    expect(pluginState).toBeDefined()
    expect(pluginState?.decorations).toBeDefined()

    const decos = pluginState!.decorations.find()
    expect(decos.length).toBe(1)
    expect(decos[0].from).toBe(16)
    expect(decos[0].to).toBe(28)
  })

  it('shifts decoration positions when typing occurs before the issue range', () => {
    // Insert text at beginning: "Suddenly, " (10 characters)
    editor.commands.insertContentAt(1, 'Suddenly, ')

    const pluginState = reviewPluginKey.getState(editor.state)
    const decos = pluginState!.decorations.find()
    expect(decos.length).toBe(1)
    // The range should have shifted forward by 10 positions
    expect(decos[0].from).toBe(26)
    expect(decos[0].to).toBe(38)
  })

  it('invalidates decoration when an edit directly intersects the issue range', async () => {
    // Replace text inside the issue range: from 18 to 22 ("ne o")
    editor.commands.insertContentAt({ from: 18, to: 22 }, 'xx')

    const pluginState = reviewPluginKey.getState(editor.state)
    expect(pluginState?.invalidatedIssueIds).toContain('issue-1')

    // Wait for microtask / timeout queue for store update
    await new Promise(r => setTimeout(r, 10))

    const issue = useReviewIssueStore.getState().issues.find(i => i.id === 'issue-1')
    expect(issue?.status).toBe('stale')
  })

  it('atomically applies replacement and supports single-step undo', () => {
    // Apply suggestion via command
    const res = editor.commands.applyReviewIssue('issue-1')
    expect(res).toBe(true)

    // Check editor content
    expect(editor.getText()).toContain('eleven o clock')
    expect(editor.getText()).not.toContain('nine o clock')

    // Check store status
    const issue = useReviewIssueStore.getState().issues.find(i => i.id === 'issue-1')
    expect(issue?.status).toBe('applied')

    // Single step undo (Ctrl+Z)
    editor.commands.undo()

    expect(editor.getText()).toContain('nine o clock')
    expect(editor.getText()).not.toContain('eleven o clock')
  })

  it('highlights replacement text with applied status after accepting, and editing replacement text makes it stale', async () => {
    editor.commands.applyReviewIssue('issue-1')

    const pluginState = reviewPluginKey.getState(editor.state)
    const decos = pluginState!.decorations.find()
    expect(decos.length).toBe(1)
    expect((decos[0] as any).type?.attrs?.class).toContain('applied')
    // Replacement "eleven o clock" is 14 characters: from 16 to 30
    expect(decos[0].from).toBe(16)
    expect(decos[0].to).toBe(30)

    // Edit inside the applied replacement text: between 18 and 22
    editor.commands.insertContentAt({ from: 18, to: 22 }, 'xx')
    expect(reviewPluginKey.getState(editor.state)?.invalidatedIssueIds).toContain('issue-1')

    await new Promise(r => setTimeout(r, 10))
    expect(useReviewIssueStore.getState().issues.find(i => i.id === 'issue-1')?.status).toBe('stale')
  })

  it('highlights original text with dismissed status after dismissing, and editing original text makes it stale', async () => {
    editor.commands.dismissReviewIssue('issue-1')

    const pluginState = reviewPluginKey.getState(editor.state)
    const decos = pluginState!.decorations.find()
    expect(decos.length).toBe(1)
    expect((decos[0] as any).type?.attrs?.class).toContain('dismissed')
    // Original "nine o clock" remains from 16 to 28
    expect(decos[0].from).toBe(16)
    expect(decos[0].to).toBe(28)

    // Edit inside the dismissed original text
    editor.commands.insertContentAt({ from: 18, to: 22 }, 'xx')
    expect(reviewPluginKey.getState(editor.state)?.invalidatedIssueIds).toContain('issue-1')

    await new Promise(r => setTimeout(r, 10))
    expect(useReviewIssueStore.getState().issues.find(i => i.id === 'issue-1')?.status).toBe('stale')
  })

  it('reverts applied review issue back to original text and pending status', () => {
    editor.commands.applyReviewIssue('issue-1')
    expect(editor.getText()).toContain('eleven o clock')
    expect(useReviewIssueStore.getState().issues[0].status).toBe('applied')

    editor.commands.revertReviewIssue('issue-1')
    expect(editor.getText()).toContain('nine o clock')
    expect(editor.getText()).not.toContain('eleven o clock')
    expect(useReviewIssueStore.getState().issues[0].status).toBe('pending')

    const pluginState = reviewPluginKey.getState(editor.state)
    const decos = pluginState!.decorations.find()
    expect(decos.length).toBe(1)
    expect(decos[0].from).toBe(16)
    expect(decos[0].to).toBe(28)
  })

  it('does not mark issues stale when setContent programmatically loads or resets content', async () => {
    // Simulate programmatic setContent as occurs on page refresh or doc load
    editor.commands.setContent('She entered at nine o clock sharp.', { emitUpdate: false })

    const pluginState = reviewPluginKey.getState(editor.state)
    expect(pluginState?.invalidatedIssueIds).toEqual([])

    // Wait to verify no async stale transition was triggered
    await new Promise(r => setTimeout(r, 20))

    const issue = useReviewIssueStore.getState().issues.find(i => i.id === 'issue-1')
    expect(issue?.status).toBe('pending')

    // Reanchoring should keep it pending
    useReviewIssueStore.getState().reanchorActiveIssues(editor, 'chapters/01-arrival.md')
    expect(useReviewIssueStore.getState().issues[0].status).toBe('pending')
  })

  it('clears decorations when switched to edit or chat mode and restores them in review mode', () => {
    // In review mode, decorations exist
    let pluginState = reviewPluginKey.getState(editor.state)
    expect(pluginState?.decorations.find().length).toBe(1)

    // Switch to edit mode and sync decorations
    useEditorStore.setState({ mode: 'edit' })
    editor.commands.syncReviewDecorations()
    pluginState = reviewPluginKey.getState(editor.state)
    expect(pluginState?.decorations.find().length).toBe(0)

    // Switch to chat mode and sync decorations
    useEditorStore.setState({ mode: 'chat' })
    editor.commands.syncReviewDecorations()
    pluginState = reviewPluginKey.getState(editor.state)
    expect(pluginState?.decorations.find().length).toBe(0)

    // Return to review mode and sync decorations
    useEditorStore.setState({ mode: 'review' })
    editor.commands.syncReviewDecorations()
    pluginState = reviewPluginKey.getState(editor.state)
    expect(pluginState?.decorations.find().length).toBe(1)
  })
})

describe('ReviewExtension revision badges', () => {
  let editor: Editor

  const highlightClass = () =>
    reviewPluginKey
      .getState(editor.state)!
      .decorations.find()
      .map((d: any) => d.type.attrs?.class)
      .find(Boolean) as string
  const badgeKeys = () =>
    reviewPluginKey
      .getState(editor.state)!
      .decorations.find()
      .map((d: any) => d.spec?.key)
      .filter(Boolean)

  beforeEach(() => {
    useEditorStore.setState({ currentFilePath: 'chapters/01-arrival.md' })
    useReviewIssueStore.setState({
      issues: [
        {
          id: 'issue-1',
          chapter: 'chapters/01-arrival.md',
          category: 'continuity',
          diagnosis: 'Incorrect arrival time',
          prefix: 'She entered at ',
          exact_quote: 'nine o clock',
          suffix: ' sharp.',
          suggested_replacement: 'eleven o clock',
          status: 'pending',
          range: { from: 16, to: 28 },
        },
      ],
      selectedIssueId: null,
      revisionStatus: {},
    })
    editor = new Editor({ extensions: [StarterKit, ReviewExtension], content: 'She entered at nine o clock sharp.' })
    ;(window as any).__marginEditor = editor
  })

  afterEach(() => {
    delete (window as any).__marginEditor
    editor.destroy()
    useEditorStore.setState({ currentFilePath: null })
    useReviewIssueStore.setState({ issues: [], selectedIssueId: null, revisionStatus: {} })
  })

  it('marks a highlight while its revision runs with the dialog closed, then while the result waits to be seen', () => {
    const store = useReviewIssueStore.getState()
    store.setRevisionStatus('issue-1', 'regenerate')
    expect(highlightClass()).toContain('revising')
    expect(badgeKeys()).toEqual(['review-badge-issue-1-regenerate'])

    // The open dialog shows its own progress, so the highlight drops the badge while it is selected
    store.setSelectedIssueId('issue-1')
    expect(highlightClass()).not.toContain('revising')
    expect(badgeKeys()).toEqual([])
    store.setSelectedIssueId(null)
    expect(badgeKeys()).toEqual(['review-badge-issue-1-regenerate'])

    // The result lands while the dialog is closed
    store.setRevisionStatus('issue-1', 'ready')
    expect(highlightClass()).toContain('revised')
    expect(badgeKeys()).toEqual(['review-badge-issue-1-ready'])

    // Opening it marks it seen
    store.setSelectedIssueId('issue-1')
    expect(useReviewIssueStore.getState().revisionStatus).toEqual({})
    store.setSelectedIssueId(null)
    expect(highlightClass()).not.toMatch(/revis/)
    expect(badgeKeys()).toEqual([])
  })
})
