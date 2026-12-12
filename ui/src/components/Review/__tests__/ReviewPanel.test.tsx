import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ReviewPanel, getReviewLogSummaryText } from '../ReviewPanel'
import { useReviewIssueStore, type ReviewIssue } from '../../../stores/reviewIssueStore'
import { useEditorStore } from '../../../stores/editorStore'
import { saveCurrentFile } from '../../../lib/saveFile'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('ReviewPanel sorting', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    useEditorStore.setState({
      currentFilePath: 'chapters/chapter-1.md',
      openedFiles: [
        {
          name: 'chapter-1.md',
          path: 'chapters/chapter-1.md',
          content: 'The beginning of the story. Then the middle came next. Finally the conclusion arrived.',
          originalContent: '',
        },
      ],
    })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    useReviewIssueStore.setState({ issues: [] })
  })

  it('sorts chapters from earlier to later and issues in document occurrence order', async () => {
    // Issues added in mixed order across chapters and within chapter-1
    const testIssues: ReviewIssue[] = [
      {
        id: 'iss-ch2',
        chapter: 'chapters/chapter-2.md',
        category: 'continuity',
        diagnosis: 'Issue in ch2',
        prefix: '',
        exact_quote: 'second chapter quote',
        suffix: '',
        suggested_replacement: 'fix',
        status: 'pending',
        range: null,
      },
      {
        id: 'iss-ch1-end',
        chapter: 'chapters/chapter-1.md',
        category: 'pacing',
        diagnosis: 'Late issue in ch1',
        prefix: 'Finally the ',
        exact_quote: 'conclusion',
        suffix: ' arrived.',
        suggested_replacement: 'ending',
        status: 'pending',
        range: { from: 60, to: 70 }, // occurs late
      },
      {
        id: 'iss-prologue',
        chapter: 'chapters/prologue.md',
        category: 'character',
        diagnosis: 'Issue in prologue',
        prefix: '',
        exact_quote: 'prologue quote',
        suffix: '',
        suggested_replacement: 'fix',
        status: 'pending',
        range: null,
      },
      {
        id: 'iss-ch1-start',
        chapter: 'chapters/chapter-1.md',
        category: 'style',
        diagnosis: 'Early issue in ch1',
        prefix: 'The ',
        exact_quote: 'beginning',
        suffix: ' of the story.',
        suggested_replacement: 'start',
        status: 'pending',
        range: { from: 4, to: 13 }, // occurs early
      },
      {
        id: 'iss-ch10',
        chapter: 'chapters/chapter-10.md',
        category: 'continuity',
        diagnosis: 'Issue in ch10',
        prefix: '',
        exact_quote: 'chapter 10 quote',
        suffix: '',
        suggested_replacement: 'fix',
        status: 'pending',
        range: null,
      },
    ]

    useReviewIssueStore.setState({
      issues: testIssues,
      selectedIssueId: null,
      selectedCategory: null,
      maxIssues: 10,
    })

    await act(async () => {
      root.render(<ReviewPanel />)
    })

    // Check chapter accordion order in DOM
    const chapterHeaders = Array.from(container.querySelectorAll('[title^="chapters/"]'))
    const chapterTitles = chapterHeaders.map(el => el.getAttribute('title'))

    expect(chapterTitles).toEqual([
      'chapters/prologue.md',
      'chapters/chapter-1.md',
      'chapters/chapter-2.md',
      'chapters/chapter-10.md',
    ])

    // Check issue cards within chapter-1
    const ch1CardElements = Array.from(
      container.querySelectorAll('[data-testid^="review-issue-card-"]')
    )
    const cardIds = ch1CardElements.map(el => el.getAttribute('data-testid'))

    // In chapter 1, iss-ch1-start (from: 4) should come before iss-ch1-end (from: 60)
    const ch1StartIdx = cardIds.indexOf('review-issue-card-iss-ch1-start')
    const ch1EndIdx = cardIds.indexOf('review-issue-card-iss-ch1-end')

    expect(ch1StartIdx).toBeGreaterThanOrEqual(0)
    expect(ch1EndIdx).toBeGreaterThanOrEqual(0)
    expect(ch1StartIdx).toBeLessThan(ch1EndIdx)
  })

  it('opens application ClearQueueModal and confirms clearing triage queue without window.confirm', async () => {
    useReviewIssueStore.setState({
      issues: [
        {
          id: 'test-iss-1',
          chapter: 'chapters/chapter-1.md',
          category: 'continuity',
          diagnosis: 'Diag 1',
          prefix: '',
          exact_quote: 'quote',
          suffix: '',
          suggested_replacement: 'repl',
          status: 'pending',
        },
      ],
    })

    await act(async () => {
      root.render(<ReviewPanel />)
    })

    // Click Clear All button
    const clearAllBtn = container.querySelector('[data-testid="clear-all-issues-button"]') as HTMLButtonElement
    expect(clearAllBtn).not.toBeNull()

    await act(async () => {
      clearAllBtn.click()
    })

    // Verify ClearQueueModal is rendered in document.body
    const confirmBtn = document.body.querySelector('[data-testid="confirm-clear-queue-btn"]') as HTMLButtonElement
    expect(confirmBtn).not.toBeNull()
    expect(document.body.textContent).toContain('Clear Triage Queue?')

    // Click Confirm
    await act(async () => {
      confirmBtn.click()
    })

    expect(useReviewIssueStore.getState().issues.length).toBe(0)
  })

  it('shows a quote with no suggestion plainly, in the card and its preview', async () => {
    useReviewIssueStore.setState({
      issues: [
        {
          id: 'iss-no-suggestion', chapter: 'chapters/chapter-1.md', category: 'structure',
          diagnosis: 'The scene repeats a beat.', prefix: '', exact_quote: 'the quoted passage',
          suffix: '', suggested_replacement: '', status: 'pending',
        },
        {
          id: 'iss-with-suggestion', chapter: 'chapters/chapter-1.md', category: 'ai_patterns',
          diagnosis: 'Stock phrase.', prefix: '', exact_quote: 'a stock phrase',
          suffix: '', suggested_replacement: 'a fresh one', status: 'pending',
        },
      ],
      selectedCategory: null,
      maxIssues: 10,
    })
    await act(async () => {
      root.render(<ReviewPanel />)
    })
    const plain = container.querySelector('[data-testid="quote-snippet-iss-no-suggestion"]') as HTMLElement
    const struck = container.querySelector('[data-testid="quote-snippet-iss-with-suggestion"]') as HTMLElement
    expect(plain.dataset.quoteStyle).toBe('plain')
    expect(plain.className).not.toContain('line-through')
    expect(struck.dataset.quoteStyle).toBe('struck')
    expect(struck.className).toContain('line-through')

    await act(async () => {
      plain.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      plain.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    })
    const popup = document.body.querySelector('[data-testid="snippet-hover-popup"]') as HTMLElement
    expect(popup.textContent).toContain('Quoted Text')
    expect(popup.textContent).not.toContain('Original Text')
    expect(popup.innerHTML).not.toContain('line-through')
  })

  it('displays hover preview popup with Issue Description and Original Text', async () => {
    useReviewIssueStore.setState({
      issues: [
        {
          id: 'iss-hover-test',
          chapter: 'chapters/chapter-1.md',
          category: 'continuity',
          diagnosis: 'This is a detailed diagnosis that explains why this line has a continuity error in chapter 1.',
          prefix: '',
          exact_quote: 'the original text excerpt',
          suffix: '',
          suggested_replacement: 'the suggested fix',
          status: 'pending',
        },
      ],
      selectedCategory: null,
      maxIssues: 10,
    })

    await act(async () => {
      root.render(<ReviewPanel />)
    })

    // 1. Hover on description snippet
    const descEl = container.querySelector('[data-testid="description-snippet-iss-hover-test"]') as HTMLElement
    expect(descEl).not.toBeNull()

    await act(async () => {
      descEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      descEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    })

    let popup = document.body.querySelector('[data-testid="snippet-hover-popup"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(popup.textContent).toContain('Issue Description')
    expect(popup.textContent).toContain('This is a detailed diagnosis that explains why this line has a continuity error')

    // Leave
    await act(async () => {
      descEl.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
      descEl.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))
    })
    // Note: leave handler has a 300ms timer
    await act(async () => {
      await new Promise(r => setTimeout(r, 350))
    })
    expect(document.body.querySelector('[data-testid="snippet-hover-popup"]')).toBeNull()

    // 2. Hover on quote snippet (Original Text)
    const quoteEl = container.querySelector('[data-testid="quote-snippet-iss-hover-test"]') as HTMLElement
    expect(quoteEl).not.toBeNull()

    await act(async () => {
      quoteEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      quoteEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    })

    popup = document.body.querySelector('[data-testid="snippet-hover-popup"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(popup.textContent).toContain('Original Text')
    expect(popup.textContent).not.toContain('Deleted')
    expect(popup.textContent).toContain('the original text excerpt')

    // Leave
    await act(async () => {
      quoteEl.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
      quoteEl.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))
    })
    await act(async () => {
      await new Promise(r => setTimeout(r, 350))
    })
    expect(document.body.querySelector('[data-testid="snippet-hover-popup"]')).toBeNull()
  })

  it('renders failure telemetry button in empty state when latestReviewLog is failed', async () => {
    const onOpenTelemetryMock = vi.fn()
    const failedLog = {
      id: 'log-failed-123',
      timestamp: '2026-10-13T18:00:00Z',
      mode: 'review' as const,
      system_prompt: 'System prompt',
      user_prompt: 'User prompt',
      output: 'Failure: Request timed out after 300s',
      success: false,
    }

    await act(async () => {
      root.render(
        <ReviewPanel
          latestReviewLog={failedLog as any}
          onOpenTelemetry={onOpenTelemetryMock}
        />
      )
    })

    const btn = container.querySelector('[data-testid="empty-review-telemetry-btn"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.textContent).toContain('Inspect Failure Telemetry')

    await act(async () => {
      btn.click()
    })

    expect(onOpenTelemetryMock).toHaveBeenCalledWith(failedLog)
  })

  it('renders telemetry button when review log is present and not working', async () => {
    const mockLog = {
      id: 'rev-log-1',
      timestamp: '2026-10-12T10:00:00Z',
      mode: 'review' as const,
      system_prompt: '',
      user_prompt: '',
      output: '',
      total_tokens: 1500,
    }

    await act(async () => {
      root.render(
        <ReviewPanel
          latestReviewLog={mockLog}
          onOpenTelemetry={vi.fn()}
          isWorking={false}
        />
      )
    })

    const telemetryBtn = container.querySelector('[data-testid="open-telemetry-button"]')
    expect(telemetryBtn).not.toBeNull()
    expect(telemetryBtn?.textContent).toContain('Telemetry')
    expect(telemetryBtn?.textContent).toContain('1,500 toks')
  })

  it('removes telemetry button at start of a new review when logs and identifiers are cleared', async () => {
    const mockLog = {
      id: 'rev-log-1',
      timestamp: '2026-10-12T10:00:00Z',
      mode: 'review' as const,
      system_prompt: '',
      user_prompt: '',
      output: '',
      total_tokens: 1500,
    }

    // 1. Initial review finished with telemetry button visible
    await act(async () => {
      root.render(
        <ReviewPanel
          latestReviewLog={mockLog}
          onOpenTelemetry={vi.fn()}
          isWorking={false}
        />
      )
    })
    expect(container.querySelector('[data-testid="open-telemetry-button"]')).not.toBeNull()

    // 2. Start of new review: previous review logs are reset to null and review starts
    await act(async () => {
      useReviewIssueStore.getState().clearAllIssues()
      root.render(
        <ReviewPanel
          latestReviewLog={null}
          onOpenTelemetry={vi.fn()}
          isWorking={true}
        />
      )
    })

    // Telemetry button must be removed!
    expect(container.querySelector('[data-testid="open-telemetry-button"]')).toBeNull()

    // 3. Even after working transition, if no review log exists yet, button remains absent
    await act(async () => {
      root.render(
        <ReviewPanel
          latestReviewLog={null}
          onOpenTelemetry={vi.fn()}
          isWorking={false}
        />
      )
    })
    expect(container.querySelector('[data-testid="open-telemetry-button"]')).toBeNull()
  })

  it('suppresses JSON output from getReviewLogSummaryText while preserving commentary and thinking', () => {
    // 1. Raw JSON output is completely suppressed
    const rawJsonLog = {
      id: 'log-1',
      mode: 'review' as const,
      system_prompt: '',
      user_prompt: '',
      output: '{\n  "issues": [\n    {"id": "issue-1"}\n  ]\n}',
      timestamp: '2026-10-18T00:00:00Z',
    }
    expect(getReviewLogSummaryText(rawJsonLog)).toBe('')

    // 2. Code-fenced JSON output is suppressed
    const fencedJsonLog = {
      id: 'log-2',
      mode: 'review' as const,
      system_prompt: '',
      user_prompt: '',
      output: '```json\n{\n  "issues": []\n}\n```',
      timestamp: '2026-10-18T00:00:00Z',
    }
    expect(getReviewLogSummaryText(fencedJsonLog)).toBe('')

    // 3. Preceding narrative commentary before JSON is preserved
    const commentaryWithJsonLog = {
      id: 'log-3',
      mode: 'review' as const,
      system_prompt: '',
      user_prompt: '',
      output: 'The timeline in chapter 1 matches well.\n\n```json\n{\n  "issues": []\n}\n```',
      timestamp: '2026-10-18T00:00:00Z',
    }
    expect(getReviewLogSummaryText(commentaryWithJsonLog)).toBe('The timeline in chapter 1 matches well.')

    // 4. Preceding commentary before unfenced JSON is preserved
    const unfencedCommentaryLog = {
      id: 'log-4',
      mode: 'review' as const,
      system_prompt: '',
      user_prompt: '',
      output: 'Character voice is consistent throughout.\n{\n  "issues": []\n}',
      timestamp: '2026-10-18T00:00:00Z',
    }
    expect(getReviewLogSummaryText(unfencedCommentaryLog)).toBe('Character voice is consistent throughout.')

    // 5. Thinking output is preferred and preserved
    const thinkingLog = {
      id: 'log-5',
      mode: 'review' as const,
      system_prompt: '',
      user_prompt: '',
      thinking_output: 'Auditing dialogue against character profile...',
      output: '{\n  "issues": []\n}',
      timestamp: '2026-10-18T00:00:00Z',
    }
    expect(getReviewLogSummaryText(thinkingLog)).toBe('Auditing dialogue against character profile...')
  })

  it('does not render ThinkingDropdown with raw JSON when latestReviewLog has JSON output', async () => {
    const rawJsonLog = {
      id: 'log-json',
      mode: 'review' as const,
      system_prompt: '',
      user_prompt: '',
      output: '{\n  "issues": [\n    {"id": "issue-1"}\n  ]\n}',
      timestamp: '2026-10-18T00:00:00Z',
      success: true,
    }

    await act(async () => {
      root.render(
        <ReviewPanel
          latestReviewLog={rawJsonLog}
          onOpenTelemetry={vi.fn()}
          isWorking={false}
        />
      )
    })

    // Neither the JSON text nor a ThinkingDropdown containing JSON should be in the DOM
    expect(container.textContent).not.toContain('"issues"')
    expect(container.querySelector('[data-testid="thinking-dropdown"]')).toBeNull()
  })
})


describe('ReviewPanel partial queue indicator', () => {
  let container: HTMLDivElement
  let root: Root

  const issue: ReviewIssue = {
    id: 'iss-1',
    chapter: 'chapters/chapter-1.md',
    category: 'style',
    diagnosis: 'Flat',
    prefix: 'The ',
    exact_quote: 'beginning',
    suffix: ' of',
    suggested_replacement: 'start',
    status: 'pending',
    range: null,
  }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useEditorStore.setState({ currentFilePath: 'chapters/chapter-1.md', openedFiles: [] })
    useReviewIssueStore.setState({ issues: [issue] })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    useReviewIssueStore.setState({ issues: [] })
  })

  const indicator = () => container.querySelector('[data-testid="review-partial-queue-indicator"]')

  it('shows how many suggestions are still being written while the review runs', () => {
    act(() => {
      root.render(<ReviewPanel isWorking suggestionProgress={{ ready: 5, total: 10 }} />)
    })
    expect(indicator()?.textContent).toContain('5 of 10 suggestions ready')
    expect(indicator()?.textContent).toContain('5 still being written')
  })

  it('hides once every suggestion has arrived or the run has ended', () => {
    act(() => {
      root.render(<ReviewPanel isWorking suggestionProgress={{ ready: 10, total: 10 }} />)
    })
    expect(indicator()).toBeNull()

    act(() => {
      root.render(<ReviewPanel isWorking={false} suggestionProgress={null} />)
    })
    expect(indicator()).toBeNull()
  })
})

describe('ReviewPanel Accept needs a replacement (B1)', () => {
  let container: HTMLDivElement
  let root: Root

  const base: ReviewIssue = {
    id: 'iss-empty',
    chapter: 'chapters/chapter-1.md',
    category: 'style',
    diagnosis: 'Flat',
    prefix: 'The ',
    exact_quote: 'beginning',
    suffix: ' of',
    suggested_replacement: '',
    kind: 'span',
    status: 'pending',
    range: null,
  }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useEditorStore.setState({ currentFilePath: 'chapters/chapter-1.md', openedFiles: [] })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    useReviewIssueStore.setState({ issues: [] })
  })

  it('offers Write suggestion instead of Accept for a span issue with no replacement', () => {
    useReviewIssueStore.setState({ issues: [base] })
    act(() => {
      root.render(<ReviewPanel />)
    })
    expect(container.querySelector('[data-testid="accept-issue-iss-empty"]')).toBeNull()
    expect(container.querySelector('[data-testid="write-suggestion-iss-empty"]')?.textContent).toContain('Write suggestion')
  })

  it('offers Accept once a replacement exists', () => {
    useReviewIssueStore.setState({ issues: [{ ...base, suggested_replacement: 'start' }] })
    act(() => {
      root.render(<ReviewPanel />)
    })
    expect(container.querySelector('[data-testid="accept-issue-iss-empty"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="write-suggestion-iss-empty"]')).toBeNull()
  })
})

describe('ReviewPanel cross-chapter navigation', () => {
  const CH5 = 'chapters/0005-A_Minor_Logistical_Detour.md'
  const CH10 = 'chapters/0010-Locker_Room_Encounter.md'
  const originalFetch = globalThis.fetch
  let container: HTMLDivElement
  let root: Root
  let puts: { url: string; body: string }[]

  const ch10Issue: ReviewIssue = {
    id: 'iss-ch10',
    chapter: CH10,
    category: 'style',
    diagnosis: 'Flat',
    prefix: '',
    exact_quote: 'Chapter ten',
    suffix: '',
    suggested_replacement: 'Ten',
    status: 'pending',
    range: null,
  }

  beforeEach(() => {
    localStorage.clear()
    puts = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') puts.push({ url: String(input), body: String(init.body) })
      return { ok: true, json: async () => ({ status: 'ok', files: [] }) } as Response
    }) as typeof fetch
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useEditorStore.setState({
      currentFilePath: CH5,
      content: 'Chapter five text.',
      aiPendingEdit: null,
      fileStatusMap: {},
      openedFiles: [
        { name: '0005', path: CH5, content: 'Chapter five text.', originalContent: 'Chapter five text.' },
        { name: '0010', path: CH10, content: 'Chapter ten text.', originalContent: 'Chapter ten text.' },
      ],
    })
    useReviewIssueStore.setState({ issues: [ch10Issue], selectedIssueId: null, selectedCategory: null })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    globalThis.fetch = originalFetch
    useReviewIssueStore.setState({ issues: [] })
    vi.restoreAllMocks()
  })

  it('loads the target chapter text, so a later save cannot overwrite it with the previous chapter', async () => {
    await act(async () => {
      root.render(<ReviewPanel />)
    })
    const card = container.querySelector('[data-testid="review-issue-card-iss-ch10"]') as HTMLElement
    await act(async () => {
      card.click()
    })

    const state = useEditorStore.getState()
    expect(state.currentFilePath).toBe(CH10)
    expect(state.content).toBe('Chapter ten text.')

    await saveCurrentFile()
    expect(puts.filter(p => p.url.includes(encodeURIComponent(CH10)))).toHaveLength(0)
  })
})
