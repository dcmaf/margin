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

  it('hides the highlight once the issue is applied, and shows it again while the issue is open', () => {
    window.__marginEditor = editor
    try {
      editor.commands.applyReviewIssue('issue-1')
      editor.commands.syncReviewDecorations()
      expect(reviewPluginKey.getState(editor.state)!.decorations.find()).toHaveLength(0)

      useReviewIssueStore.getState().setSelectedIssueId('issue-1')
      const shown = reviewPluginKey.getState(editor.state)!.decorations.find()
      expect(shown.map(d => editor.state.doc.textBetween(d.from, d.to))).toEqual(['eleven o clock'])

      useReviewIssueStore.getState().setSelectedIssueId(null)
      expect(reviewPluginKey.getState(editor.state)!.decorations.find()).toHaveLength(0)
    } finally {
      delete window.__marginEditor
    }
  })

  it('an edit to a dismissed issue\'s text drops its location instead of making it stale', async () => {
    useReviewIssueStore.setState(state => ({ issues: state.issues.map(i => ({ ...i, status: 'dismissed' as const })) }))
    editor.commands.syncReviewDecorations()
    editor.commands.insertContentAt({ from: 18, to: 22 }, 'xx')
    expect(reviewPluginKey.getState(editor.state)?.invalidatedIssueIds).toEqual([])

    await new Promise(r => setTimeout(r, 10))
    const issue = useReviewIssueStore.getState().issues.find(i => i.id === 'issue-1')
    expect(issue?.status).toBe('dismissed')
    expect(issue?.range).toBeNull()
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

  it('refuses to apply an empty replacement and leaves the text and issue untouched (B1)', () => {
    for (const replacement of ['', '   ']) {
      useReviewIssueStore.setState(state => ({
        issues: state.issues.map(i => (i.id === 'issue-1' ? { ...i, kind: 'span' as const, suggested_replacement: replacement, status: 'pending' as const } : i)),
      }))
      const before = editor.getText()

      expect(editor.commands.applyReviewIssue('issue-1')).toBe(false)

      expect(editor.getText()).toBe(before)
      expect(editor.getText()).toContain('nine o clock')
      expect(useReviewIssueStore.getState().issues.find(i => i.id === 'issue-1')?.status).toBe('pending')
    }
  })

  it('highlights replacement text with applied status while open, and editing replacement text makes it stale', async () => {
    editor.commands.applyReviewIssue('issue-1')
    useReviewIssueStore.setState({ selectedIssueId: 'issue-1' })
    editor.commands.syncReviewDecorations()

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

  it('highlights original text with dismissed status only while the dismissed issue is open', () => {
    editor.commands.dismissReviewIssue('issue-1')
    expect(reviewPluginKey.getState(editor.state)!.decorations.find()).toHaveLength(0)

    useReviewIssueStore.setState({ selectedIssueId: 'issue-1' })
    editor.commands.syncReviewDecorations()
    const decos = reviewPluginKey.getState(editor.state)!.decorations.find()
    expect(decos.length).toBe(1)
    expect((decos[0] as any).type?.attrs?.class).toContain('dismissed')
    // Original "nine o clock" remains from 16 to 28
    expect(decos[0].from).toBe(16)
    expect(decos[0].to).toBe(28)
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

  describe('a suggestion with italics', () => {
    const markdown = () => (editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown()
    const suggest = (content: string, fields: Partial<ReviewIssue>) => {
      editor.commands.setContent(content)
      const [issue] = useReviewIssueStore.getState().issues
      useReviewIssueStore.setState({ issues: [{ ...issue, status: 'pending', range: null, prefix: '', suffix: '', ...fields }] })
    }

    it('goes in as italics, not as asterisks, and Revert restores the line', () => {
      const before = '"Oh. Oh *no*. Nora!"'
      suggest(before, { exact_quote: 'Oh. Oh *no*', suggested_replacement: 'Your *hand*' })
      expect(editor.commands.applyReviewIssue('issue-1')).toBe(true)
      expect(markdown()).toBe('"Your *hand*. Nora!"')
      const { range } = useReviewIssueStore.getState().issues[0]
      expect(editor.state.doc.textBetween(range!.from, range!.to)).toBe('Your hand')
      expect(editor.commands.revertReviewIssue('issue-1')).toBe(true)
      expect(markdown()).toBe(before)
    })

    it('stays whole when the stored quote and wording both stop inside the italics', () => {
      const before = '"Oh. Oh *no*. Nora!"'
      suggest(before, { exact_quote: 'Oh. Oh *no', suggested_replacement: 'Your hand. Oh, your *hand' })
      expect(editor.commands.applyReviewIssue('issue-1')).toBe(true)
      expect(markdown()).toBe('"Your hand. Oh, your *hand*. Nora!"')
      expect(editor.commands.revertReviewIssue('issue-1')).toBe(true)
      expect(markdown()).toBe(before)
    })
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

describe('ReviewExtension multi-anchor issues', () => {
  let editor: Editor
  // "The phone rang. Her phone again. A phone." — each "phone" sits at a known position
  const OCCURRENCES = [
    { from: 5, to: 10 },
    { from: 21, to: 26 },
    { from: 36, to: 41 },
  ]

  const inlineDecos = () =>
    reviewPluginKey
      .getState(editor.state)!
      .decorations.find()
      .filter(d => d.from !== d.to)

  beforeEach(() => {
    useEditorStore.setState({ currentFilePath: 'chapters/03-calls.md', mode: 'review' })
    const repetition: ReviewIssue = {
      id: 'rep-1',
      chapter: 'chapters/03-calls.md',
      category: 'repetition',
      diagnosis: 'phone ×3',
      prefix: 'The ',
      exact_quote: 'phone',
      suffix: ' rang',
      suggested_replacement: '',
      status: 'pending',
      kind: 'chapter',
      placement: 'queue',
      range: OCCURRENCES[0],
      anchors: OCCURRENCES.map((range, i) => ({
        file: 'chapters/03-calls.md',
        prefix: '',
        exactQuote: 'phone',
        suffix: '',
        role: 'occurrence' as const,
        range: i === 0 ? undefined : range,
      })),
    }
    const held: ReviewIssue = { ...repetition, id: 'held-1', placement: 'held', range: { from: 1, to: 4 }, anchors: undefined, kind: 'span' }
    useReviewIssueStore.setState({ issues: [repetition, held], selectedIssueId: null, revisionStatus: {} })
    editor = new Editor({ extensions: [StarterKit, ReviewExtension], content: 'The phone rang. Her phone again. A phone.' })
  })

  afterEach(() => {
    editor.destroy()
    useEditorStore.setState({ currentFilePath: null })
    useReviewIssueStore.setState({ issues: [], selectedIssueId: null })
  })

  it('underlines every occurrence and draws nothing for held issues', () => {
    const decos = inlineDecos()
    expect(decos.map(d => [d.from, d.to])).toEqual(OCCURRENCES.map(r => [r.from, r.to]))
  })

  it('marks all anchors active when the issue is selected', () => {
    useReviewIssueStore.setState({ selectedIssueId: 'rep-1' })
    editor.commands.syncReviewDecorations()
    expect(editor.view.dom.querySelectorAll('.margin-review-occurrence.active').length).toBe(3)
  })

  it('drops only an edited occurrence and keeps the issue open', async () => {
    editor.commands.insertContentAt({ from: 22, to: 24 }, 'xx')
    const state = reviewPluginKey.getState(editor.state)!
    expect(state.invalidatedIssueIds).toEqual([])
    expect(inlineDecos()).toHaveLength(2)

    await new Promise(r => setTimeout(r, 10))
    const issue = useReviewIssueStore.getState().issues.find(i => i.id === 'rep-1')!
    expect(issue.status).toBe('pending')
    expect(issue.anchors?.[1].range).toBeNull()
  })

  it('does not bring an edited occurrence back when decorations resync before the store catches up', async () => {
    editor.commands.insertContentAt({ from: 22, to: 24 }, 'xx')
    // A SYNC in the same tick rebuilds from the store, which still holds the old range
    editor.commands.syncReviewDecorations()
    expect(inlineDecos()).toHaveLength(2)

    await new Promise(r => setTimeout(r, 10))
    editor.commands.syncReviewDecorations()
    expect(inlineDecos()).toHaveLength(2)
  })

  it('keeps the issue open when the first occurrence is edited: only that location drops', async () => {
    editor.commands.insertContentAt({ from: 6, to: 8 }, 'xx')
    expect(reviewPluginKey.getState(editor.state)!.invalidatedIssueIds).toEqual([])
    expect(inlineDecos()).toHaveLength(2)

    await new Promise(r => setTimeout(r, 10))
    const issue = useReviewIssueStore.getState().issues.find(i => i.id === 'rep-1')!
    expect(issue.status).toBe('pending')
    expect(issue.range).toBeNull()
  })

  it('draws the navigator location as current and selects the clicked occurrence', () => {
    useReviewIssueStore.getState().selectIssueLocation('rep-1', 2)
    editor.commands.syncReviewDecorations()
    const current = editor.view.dom.querySelectorAll('.margin-review-occurrence.current')
    expect(current).toHaveLength(1)
    expect((current[0] as HTMLElement).dataset.anchorIndex).toBe('2')

    const second = editor.view.dom.querySelector('[data-anchor-index="1"]') as HTMLElement
    editor.view.someProp('handleClick', f => f(editor.view, 22, { target: second } as unknown as MouseEvent))
    expect(useReviewIssueStore.getState().selectedAnchorIndex).toBe(1)
  })
})

describe('ReviewExtension after the document is replaced (a thread change lands)', () => {
  let editor: Editor
  const PATH = 'chapters/05-plain-speaking.md'
  const BEFORE = "I was so angry I couldn't see. I didn't know if she'd done it.\n\nWhy? I didn't know. I lay awake.\n\nHer voice was quiet. I didn't ask."
  // The thread rewrites the first and third uses; the second is left alone
  const AFTER = "I was so angry I couldn't see. Maybe she'd done it.\n\nWhy? I didn't know. I lay awake.\n\nHer voice was quiet. I said nothing."

  const highlighted = () =>
    reviewPluginKey.getState(editor.state)!
      .decorations.find()
      .filter(d => d.from !== d.to)
      .map(d => editor.state.doc.textBetween(d.from, d.to))

  /** What NovelEditor does when the open file's content changes */
  const replaceContent = (text: string) => {
    editor.commands.setContent(text, { emitUpdate: false })
    useReviewIssueStore.getState().reanchorActiveIssues(editor, PATH)
    editor.commands.syncReviewDecorations()
  }

  beforeEach(() => {
    useEditorStore.setState({ currentFilePath: PATH, mode: 'review' })
    const context: Array<[string, string]> = [
      ["so angry I couldn't see. ", ' know if she'],
      ['Why? ', ' know. I lay'],
      ['was quiet. ', ' ask.'],
    ]
    const issue: ReviewIssue = {
      id: 'rep-didnt',
      chapter: PATH,
      category: 'repetition',
      diagnosis: "sentences open with “I didn't”",
      prefix: context[0][0],
      exact_quote: "I didn't",
      suffix: context[0][1],
      suggested_replacement: '',
      status: 'resolved',
      kind: 'chapter',
      placement: 'queue',
      anchors: context.map(([prefix, suffix]) => ({
        file: PATH, prefix, exactQuote: "I didn't", suffix, role: 'occurrence' as const,
      })),
    }
    useReviewIssueStore.setState({ issues: [issue], selectedIssueId: 'rep-didnt', revisionStatus: {} })
    editor = new Editor({ extensions: [StarterKit, Markdown.configure({ html: false }), ReviewExtension], content: BEFORE })
    useReviewIssueStore.getState().reanchorActiveIssues(editor, PATH)
    editor.commands.syncReviewDecorations()
  })

  afterEach(() => {
    editor.destroy()
    useEditorStore.setState({ currentFilePath: null })
    useReviewIssueStore.setState({ issues: [], selectedIssueId: null })
  })

  it('highlights every use before the change', () => {
    expect(highlighted()).toEqual(["I didn't", "I didn't", "I didn't"])
  })

  it('highlights only the use still in the text, never the words that replaced the others', () => {
    replaceContent(AFTER)
    expect(highlighted()).toEqual(["I didn't"])
    const issue = useReviewIssueStore.getState().issues[0]
    expect(issue.range).toBeNull()
    expect(issue.anchors?.[1].range).not.toBeNull()
    expect(issue.anchors?.[2].range).toBeNull()
  })

  it('finds a rewritten use again when the change is reverted', () => {
    replaceContent(AFTER)
    replaceContent(BEFORE)
    expect(highlighted()).toEqual(["I didn't", "I didn't", "I didn't"])
  })
})

describe('ReviewExtension: rewritten lines of dialogue in a repetition', () => {
  let editor: Editor
  const PATH = 'chapters/05-plain-speaking.md'
  const BEFORE = `"I didn't ask."\n\n"I didn't care that he was watching."\n\n"I didn't sleep," Ada said.`
  // The last use is rewritten; its prefix is only the opening quote mark, which the kept ones share
  const AFTER = `"I didn't ask."\n\n"I didn't care that he was watching."\n\n"I was up all night," Ada said.`

  const issueWith = (context: Array<[string, string]>): ReviewIssue => ({
    id: 'rep-dialogue',
    chapter: PATH,
    category: 'repetition',
    diagnosis: "sentences open with “I didn't”",
    prefix: context[0][0],
    exact_quote: "I didn't",
    suffix: context[0][1],
    suggested_replacement: '',
    status: 'pending',
    kind: 'chapter',
    placement: 'queue',
    anchors: context.map(([prefix, suffix]) => ({ file: PATH, prefix, exactQuote: "I didn't", suffix, role: 'occurrence' as const })),
  })

  const open = (issue: ReviewIssue) => {
    useEditorStore.setState({ currentFilePath: PATH, mode: 'review' })
    useReviewIssueStore.setState({ issues: [issue], selectedIssueId: issue.id, revisionStatus: {} })
    editor = new Editor({ extensions: [StarterKit, Markdown.configure({ html: false }), ReviewExtension], content: BEFORE })
    useReviewIssueStore.getState().reanchorActiveIssues(editor, PATH)
  }

  const replaceContent = (text: string) => {
    editor.commands.setContent(text, { emitUpdate: false })
    useReviewIssueStore.getState().reanchorActiveIssues(editor, PATH)
    editor.commands.syncReviewDecorations()
  }

  const ranges = () => {
    const issue = useReviewIssueStore.getState().issues[0]
    return [issue.range, ...(issue.anchors ?? []).slice(1).map(a => a.range ?? null)]
  }

  afterEach(() => {
    editor.destroy()
    useEditorStore.setState({ currentFilePath: null })
    useReviewIssueStore.setState({ issues: [], selectedIssueId: null })
  })

  it('counts the rewritten use as edited instead of moving it onto a kept one', () => {
    open(issueWith([['', ' ask.'], ['"', ' care that he'], ['"', ' sleep," Ada']]))
    expect(ranges().every(Boolean)).toBe(true)
    replaceContent(AFTER)
    const [first, second, third] = ranges()
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(third).toBeNull()
  })

  it('never lets two uses share one place, even with no words around them', () => {
    // No letter either side: the context cannot tell the uses apart, so only one may hold each place
    open(issueWith([['"', '."'], ['"', '."'], ['"', '."']]))
    const held = ranges().filter((r): r is { from: number; to: number } => Boolean(r))
    expect(new Set(held.map(r => `${r.from}:${r.to}`)).size).toBe(held.length)
  })
})
