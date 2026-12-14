import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ReviewPopover } from '../ReviewPopover'
import { useReviewIssueStore, withReviewAlternatives, type ReviewIssue } from '../../../stores/reviewIssueStore'
import { useEditorStore } from '../../../stores/editorStore'
import { useThreadStore } from '../../../stores/threadStore'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('ReviewPopover Refine button and input bar', () => {
  let container: HTMLDivElement
  let root: Root

  const mockIssue: ReviewIssue = {
    id: 'issue-test-1',
    chapter: 'chapters/chapter-1.md',
    category: 'style',
    diagnosis: 'Tone is overly conversational here.',
    prefix: 'She walked into the room, ',
    exact_quote: 'feeling like a total mess',
    suffix: ', and slumped into the armchair.',
    suggested_replacement: 'disheveled and exhausted',
    status: 'pending',
    range: { from: 10, to: 35 },
  }

  let mockEditor: any

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    mockEditor = {
      view: {
        dom: document.createElement('div'),
        coordsAtPos: vi.fn().mockReturnValue({ top: 100, bottom: 120, left: 150, right: 200 }),
      },
      commands: {
        applyReviewIssue: vi.fn(),
        dismissReviewIssue: vi.fn(),
        syncReviewDecorations: vi.fn(),
      },
    }

    useEditorStore.setState({
      currentFilePath: 'chapters/chapter-1.md',
      mode: 'review',
      openedFiles: [
        {
          name: 'chapter-1.md',
          path: 'chapters/chapter-1.md',
          content: 'She walked into the room, feeling like a total mess, and slumped into the armchair.',
          originalContent: '',
        },
      ],
    })

    useReviewIssueStore.setState({
      issues: [mockIssue],
      selectedIssueId: 'issue-test-1',
      reviewLogId: null,
      lastReviewTelemetryLog: null,
    })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    vi.restoreAllMocks()
    useReviewIssueStore.setState({
      issues: [],
      selectedIssueId: null,
      reviewLogId: null,
      lastReviewTelemetryLog: null,
      revisionStatus: {},
    })
  })

  it('renders popover with Original Text, surrounding before/after text, Suggested Replacement, and Refine button', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const popover = document.body.querySelector('[data-testid="review-refine-button"]')
    expect(popover).not.toBeNull()
    expect(popover?.textContent).toContain('Refine')
    expect(document.body.textContent).toContain('Original Text:')
    expect(document.body.textContent).toContain('She walked into the room,')
    expect(document.body.textContent).toContain('feeling like a total mess')
    expect(document.body.textContent).toContain(', and slumped into the armchair.')
    expect(document.body.textContent).toContain('Suggested Replacement:')
    expect(document.body.textContent).toContain('disheveled and exhausted')
  })

  it('without a suggestion, shows the quote plainly instead of as text to delete', async () => {
    useReviewIssueStore.setState({ issues: [{ ...mockIssue, suggested_replacement: '' }] })
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    const quote = document.body.querySelector('[data-testid="review-quote-text"]') as HTMLElement
    expect(quote.dataset.quoteStyle).toBe('plain')
    expect(quote.className).not.toContain('line-through')
    expect(document.body.textContent).toContain('Quoted Text:')
    expect(document.body.textContent).not.toContain('Original Text:')
  })

  it('with a suggestion, strikes the quote through as the text it replaces', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    const quote = document.body.querySelector('[data-testid="review-quote-text"]') as HTMLElement
    expect(quote.dataset.quoteStyle).toBe('struck')
    expect(quote.className).toContain('line-through')
  })

  it('toggles the refine input bar and auto-focuses input when Refine is clicked', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    expect(document.body.querySelector('[data-testid="refine-input-bar"]')).toBeNull()

    const refineBtn = document.body.querySelector('[data-testid="review-refine-button"]') as HTMLButtonElement
    await act(async () => {
      refineBtn.click()
    })

    const inputBar = document.body.querySelector('[data-testid="refine-input-bar"]')
    expect(inputBar).not.toBeNull()

    const input = document.body.querySelector('[data-testid="refine-instruction-input"]') as HTMLTextAreaElement
    expect(input).not.toBeNull()
    expect(input.placeholder).toContain('How should this be altered?')

    // Toggle off
    await act(async () => {
      refineBtn.click()
    })
    expect(document.body.querySelector('[data-testid="refine-input-bar"]')).toBeNull()
  })

  it('submits user guidance to /api/assist/review/refine and updates suggested_replacement', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        suggested_replacement: 'weary and visibly shaken',
      }),
    } as Response)

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    // Open Refine bar
    const refineBtn = document.body.querySelector('[data-testid="review-refine-button"]') as HTMLButtonElement
    await act(async () => {
      refineBtn.click()
    })

    const input = document.body.querySelector('[data-testid="refine-instruction-input"]') as HTMLTextAreaElement
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      nativeSetter?.call(input, 'make it darker and more psychological')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const submitBtn = document.body.querySelector('[data-testid="refine-submit-button"]') as HTMLButtonElement
    await act(async () => {
      submitBtn.click()
    })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [callUrl, callInit] = fetchSpy.mock.calls[0]
    expect(callUrl).toContain('/api/assist/review/refine')

    const body = JSON.parse(callInit?.body as string)
    expect(body.user_guidance).toBe('make it darker and more psychological')
    expect(body.quote).toBe('feeling like a total mess')
    expect(body.previous_replacement).toBe('disheveled and exhausted')

    // Expect store replacement to be updated
    const updatedIssue = useReviewIssueStore.getState().issues.find(i => i.id === 'issue-test-1')
    expect(updatedIssue?.suggested_replacement).toBe('weary and visibly shaken')

    // Input bar should close on successful refinement
    expect(document.body.querySelector('[data-testid="refine-input-bar"]')).toBeNull()
  })

  it('regenerate sends the review context and moves the issue to the span the revision changed', async () => {
    useReviewIssueStore.setState({ reviewReferenceChapters: ['chapters/chapter-0.md'] })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        suggested_replacement: 'room and, worn ragged',
        prefix: 'She walked into the ',
        exact_quote: 'room, feeling like a total mess',
        suffix: ', and slumped into the armchair.',
      }),
    } as Response)

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    const regenBtn = Array.from(document.body.querySelectorAll('button')).find(b =>
      b.textContent?.includes('Regenerate')
    ) as HTMLButtonElement
    await act(async () => {
      regenBtn.click()
    })

    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string)
    expect(fetchSpy.mock.calls[0][0]).toContain('/api/assist/review/regenerate')
    expect(body.category).toBe('style')
    expect(body.reference_chapters).toEqual(['chapters/chapter-0.md'])

    const updated = useReviewIssueStore.getState().issues.find(i => i.id === 'issue-test-1')
    expect(updated?.suggested_replacement).toBe('room and, worn ragged')
    expect(updated?.exact_quote).toBe('room, feeling like a total mess')
    expect(updated?.prefix).toBe('She walked into the ')
    expect(mockEditor.commands.syncReviewDecorations).toHaveBeenCalled()
    useReviewIssueStore.setState({ reviewReferenceChapters: [] })
  })

  it('shows Write suggestion instead of Accept when the issue has no replacement, and it runs the regenerate flow (B1)', async () => {
    useReviewIssueStore.setState({ issues: [{ ...mockIssue, kind: 'span', suggested_replacement: '' }] })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ suggested_replacement: 'disheveled and exhausted' }),
    } as Response)

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    expect(document.body.querySelector('[data-testid="review-accept-button"]')).toBeNull()
    const writeBtn = document.body.querySelector('[data-testid="review-regenerate-button"]') as HTMLButtonElement
    expect(writeBtn.textContent).toContain('Write suggestion')

    await act(async () => {
      writeBtn.click()
    })
    expect(fetchSpy.mock.calls[0][0]).toContain('/api/assist/review/regenerate')
    expect(useReviewIssueStore.getState().issues[0].suggested_replacement).toBe('disheveled and exhausted')
    // It is the first suggestion: there is no earlier one to go back to
    expect(document.body.querySelector('[data-testid="suggestion-history-nav"]')).toBeNull()

    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ suggested_replacement: 'worn out' }),
    } as Response)
    await act(async () => {
      ;(document.body.querySelector('[data-testid="review-regenerate-button"]') as HTMLButtonElement).click()
    })
    expect(document.body.querySelector('[data-testid="suggestion-history-position"]')?.textContent).toBe('2 / 2')
    await act(async () => {
      ;(document.body.querySelector('[data-testid="suggestion-history-prev"]') as HTMLButtonElement).click()
    })
    expect(useReviewIssueStore.getState().issues[0].suggested_replacement).toBe('disheveled and exhausted')
  })

  it('closes refine input bar when cancel button is clicked', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const refineBtn = document.body.querySelector('[data-testid="review-refine-button"]') as HTMLButtonElement
    await act(async () => {
      refineBtn.click()
    })

    expect(document.body.querySelector('[data-testid="refine-input-bar"]')).not.toBeNull()

    const cancelBtn = document.body.querySelector('[data-testid="refine-cancel-button"]') as HTMLButtonElement
    await act(async () => {
      cancelBtn.click()
    })

    expect(document.body.querySelector('[data-testid="refine-input-bar"]')).toBeNull()
  })

  it('includes author_goal, context_files, and surrounding scene context in refine payload', async () => {
    useReviewIssueStore.setState({
      reviewAuthorGoal: 'Focus on noir tension',
      reviewContextFiles: ['characters/elena.md'],
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        suggested_replacement: 'pale, hands trembling faintly',
      }),
    } as Response)

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const refineBtn = document.body.querySelector('[data-testid="review-refine-button"]') as HTMLButtonElement
    await act(async () => {
      refineBtn.click()
    })

    const input = document.body.querySelector('[data-testid="refine-instruction-input"]') as HTMLTextAreaElement
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      nativeSetter?.call(input, 'add physical tell of anxiety')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const submitBtn = document.body.querySelector('[data-testid="refine-submit-button"]') as HTMLButtonElement
    await act(async () => {
      submitBtn.click()
    })

    const callInit = fetchSpy.mock.calls[0][1]
    const body = JSON.parse(callInit?.body as string)
    expect(body.author_goal).toBe('Focus on noir tension')
    expect(body.context_files).toEqual(['characters/elena.md'])
    expect(body.preceding_context).toContain('She walked into the room, ')
    expect(body.following_context).toContain(', and slumped into the armchair.')
  })

  it('renders telemetry icon button and keeps it disabled when no telemetry exists', async () => {
    useReviewIssueStore.setState({
      reviewLogId: null,
      lastReviewTelemetryLog: null,
      issues: [mockIssue],
    })

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const telemetryBtn = document.body.querySelector('[data-testid="review-telemetry-button"]') as HTMLButtonElement
    expect(telemetryBtn).not.toBeNull()
    expect(telemetryBtn.disabled).toBe(true)
    expect(telemetryBtn.title).toContain('No telemetry available yet')
  })

  it('enables telemetry button after refine returns telemetry log, and opens AssistTelemetryModal on click', async () => {
    const mockTelemetryLog = {
      id: 'simple_test_refine_123',
      timestamp: new Date().toISOString(),
      mode: 'review_refine',
      system_prompt: 'You are an editor.',
      user_prompt: 'PRIMARY OBJECTIVE: REVISE ACCORDING TO AUTHOR GUIDANCE',
      output: 'weary and visibly shaken',
      instruction: 'make it darker and more psychological',
      prompt_tokens: 150,
      completion_tokens: 12,
      total_tokens: 162,
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/assist/review/refine')) {
        return {
          ok: true,
          json: async () => ({
            suggested_replacement: 'weary and visibly shaken',
            log_id: 'simple_test_refine_123',
            log: mockTelemetryLog,
          }),
        } as Response
      }
      return {
        ok: true,
        json: async () => [],
      } as Response
    })

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const telemetryBtn = document.body.querySelector('[data-testid="review-telemetry-button"]') as HTMLButtonElement
    expect(telemetryBtn.disabled).toBe(true)

    // Open refine bar and submit
    const refineBtn = document.body.querySelector('[data-testid="review-refine-button"]') as HTMLButtonElement
    await act(async () => {
      refineBtn.click()
    })

    const input = document.body.querySelector('[data-testid="refine-instruction-input"]') as HTMLTextAreaElement
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      nativeSetter?.call(input, 'make it darker and more psychological')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const submitBtn = document.body.querySelector('[data-testid="refine-submit-button"]') as HTMLButtonElement
    await act(async () => {
      submitBtn.click()
    })

    // Button should now be enabled
    expect(telemetryBtn.disabled).toBe(false)
    expect(telemetryBtn.title).toContain('View telemetry for last regenerate or refine')

    // Click telemetry button to open modal
    await act(async () => {
      telemetryBtn.click()
    })

    // AssistTelemetryModal should be rendered in document.body
    expect(document.body.textContent).toContain('Telemetry & Context')
    expect(document.body.textContent).toContain('weary and visibly shaken')
    expect(document.body.textContent).toContain('make it darker and more psychological')
  })

  it('enables telemetry button after regenerate returns telemetry log, and opens modal on click', async () => {
    const mockTelemetryLog = {
      id: 'simple_test_regen_456',
      timestamp: new Date().toISOString(),
      mode: 'review_regenerate',
      system_prompt: 'You are an editor.',
      user_prompt: 'Generate an alternative phrasing',
      output: 'Miller stepped quietly through the doorway.',
      instruction: 'Regenerate alternative suggestion',
      prompt_tokens: 140,
      completion_tokens: 15,
      total_tokens: 155,
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/assist/review/regenerate')) {
        return {
          ok: true,
          json: async () => ({
            suggested_replacement: 'Miller stepped quietly through the doorway.',
            log_id: 'simple_test_regen_456',
            log: mockTelemetryLog,
          }),
        } as Response
      }
      return {
        ok: true,
        json: async () => [],
      } as Response
    })

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const telemetryBtn = document.body.querySelector('[data-testid="review-telemetry-button"]') as HTMLButtonElement
    expect(telemetryBtn.disabled).toBe(true)

    // Find regenerate button
    const regenBtn = document.body.querySelector('[data-testid="review-regenerate-button"]') as HTMLButtonElement
    expect(regenBtn).not.toBeNull()

    await act(async () => {
      regenBtn.click()
    })

    // Telemetry button should now be enabled
    const updatedTelemetryBtn = document.body.querySelector('[data-testid="review-telemetry-button"]') as HTMLButtonElement
    expect(updatedTelemetryBtn.disabled).toBe(false)

    // Click telemetry button
    await act(async () => {
      updatedTelemetryBtn.click()
    })

    expect(document.body.textContent).toContain('Telemetry & Context')
    expect(document.body.textContent).toContain('Miller stepped quietly through the doorway.')
    expect(document.body.textContent).toContain('Regenerate alternative suggestion')
  })

  it('renders nothing when mode is not review', async () => {
    useEditorStore.setState({ mode: 'edit' })

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    expect(document.body.querySelector('[data-testid="review-refine-button"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="review-popover"]')).toBeNull()
  })

  it('clicking Accept button applies suggestion and isolates mousedown events', async () => {
    mockEditor.commands.applyReviewIssue.mockReturnValue(true)

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const buttons = Array.from(document.body.querySelectorAll('button'))
    const acceptBtn = buttons.find(b => b.textContent?.includes('Accept'))
    expect(acceptBtn).not.toBeUndefined()

    // Test mousedown event isolation
    const mousedownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    const preventDefaultSpy = vi.spyOn(mousedownEvent, 'preventDefault')
    const stopPropagationSpy = vi.spyOn(mousedownEvent, 'stopPropagation')

    acceptBtn!.dispatchEvent(mousedownEvent)
    expect(preventDefaultSpy).toHaveBeenCalled()
    expect(stopPropagationSpy).toHaveBeenCalled()

    // Test click executes applyReviewIssue
    await act(async () => {
      acceptBtn!.click()
    })

    expect(mockEditor.commands.applyReviewIssue).toHaveBeenCalledWith('issue-test-1')
    expect(useReviewIssueStore.getState().selectedIssueId).toBeNull()
  })

  it('header drag handler ignores mousedown on buttons inside header', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const closeBtn = document.body.querySelector('button[aria-label="Close"]') as HTMLButtonElement
    expect(closeBtn).not.toBeNull()

    const mousedownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    const stopPropagationSpy = vi.spyOn(mousedownEvent, 'stopPropagation')

    closeBtn.dispatchEvent(mousedownEvent)
    expect(stopPropagationSpy).toHaveBeenCalled()

    // Click closes popover
    await act(async () => {
      closeBtn.click()
    })

    expect(useReviewIssueStore.getState().selectedIssueId).toBeNull()
  })

  it('allows manual editing of the suggested replacement in the textarea', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const textarea = document.body.querySelector('[data-testid="suggested-replacement-input"]') as HTMLTextAreaElement
    expect(textarea).not.toBeNull()
    expect(textarea.value).toBe('disheveled and exhausted')

    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      nativeSetter?.call(textarea, 'visibly shaken and unkempt')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const issue = useReviewIssueStore.getState().issues.find(i => i.id === 'issue-test-1')
    expect(issue?.suggested_replacement).toBe('visibly shaken and unkempt')
  })

  it('renders Applied badge and Revert button when issue is applied', async () => {
    mockEditor.commands.revertReviewIssue = vi.fn().mockReturnValue(true)
    useReviewIssueStore.setState({
      issues: [{ ...mockIssue, status: 'applied' }],
      selectedIssueId: 'issue-test-1',
    })

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    expect(document.body.textContent).toContain('Applied')
    const revertBtn = document.body.querySelector('[data-testid="review-revert-button"]') as HTMLButtonElement
    expect(revertBtn).not.toBeNull()

    await act(async () => {
      revertBtn.click()
    })

    expect(mockEditor.commands.revertReviewIssue).toHaveBeenCalledWith('issue-test-1')
    expect(useReviewIssueStore.getState().selectedIssueId).toBeNull()
  })

  it('renders Dismissed badge and Reopen button when issue is dismissed', async () => {
    useReviewIssueStore.setState({
      issues: [{ ...mockIssue, status: 'dismissed' }],
      selectedIssueId: 'issue-test-1',
    })

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    expect(document.body.textContent).toContain('Dismissed')
    const reopenBtn = document.body.querySelector('[data-testid="review-reopen-button"]') as HTMLButtonElement
    expect(reopenBtn).not.toBeNull()

    await act(async () => {
      reopenBtn.click()
    })

    expect(useReviewIssueStore.getState().issues.find(i => i.id === 'issue-test-1')?.status).toBe('pending')
  })

  const typeRefine = async (text: string) => {
    const input = document.body.querySelector('[data-testid="refine-instruction-input"]') as HTMLTextAreaElement
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      nativeSetter?.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    return input
  }

  it('grows the refine box to fit a long instruction, then scrolls past the cap', async () => {
    let scrollHeight = 40
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    try {
      await act(async () => {
        root.render(<ReviewPopover editor={mockEditor} />)
      })
      const refineBtn = document.body.querySelector('[data-testid="review-refine-button"]') as HTMLButtonElement
      await act(async () => {
        refineBtn.click()
      })

      const input = await typeRefine('keep the second half but make the first clause quieter and more tentative')
      expect(input.tagName).toBe('TEXTAREA')
      expect(input.style.height).toBe('40px')
      expect(input.style.overflowY).toBe('hidden')

      scrollHeight = 400
      await typeRefine('a much longer instruction '.repeat(20))
      expect(input.style.height).toBe('160px')
      expect(input.style.overflowY).toBe('auto')

      // Shift+Enter is a new line, not a submit
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
      })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      delete (HTMLTextAreaElement.prototype as any).scrollHeight
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', descriptor)
    }
  })

  it('keeps every suggestion so the author can step back to an earlier one', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          suggested_replacement: 'room and, worn ragged',
          prefix: 'She walked into the ',
          exact_quote: 'room, feeling like a total mess',
          suffix: ', and slumped into the armchair.',
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          suggested_replacement: 'worn thin',
          prefix: 'She walked into the room, ',
          exact_quote: 'feeling like a total mess',
          suffix: ', and slumped into the armchair.',
        }),
      } as Response)

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    // No history yet: nothing to browse
    expect(document.body.querySelector('[data-testid="suggestion-history-nav"]')).toBeNull()

    const regenBtn = Array.from(document.body.querySelectorAll('button')).find(b =>
      b.textContent?.includes('Regenerate')
    ) as HTMLButtonElement
    await act(async () => {
      regenBtn.click()
    })

    await act(async () => {
      ;(document.body.querySelector('[data-testid="review-refine-button"]') as HTMLButtonElement).click()
    })
    await typeRefine('shorter')
    await act(async () => {
      ;(document.body.querySelector('[data-testid="refine-submit-button"]') as HTMLButtonElement).click()
    })

    const position = () => document.body.querySelector('[data-testid="suggestion-history-position"]')?.textContent
    const label = () => document.body.querySelector('[data-testid="suggestion-history-label"]')?.textContent
    const issue = () => useReviewIssueStore.getState().issues.find(i => i.id === 'issue-test-1')!
    const prev = document.body.querySelector('[data-testid="suggestion-history-prev"]') as HTMLButtonElement
    const next = document.body.querySelector('[data-testid="suggestion-history-next"]') as HTMLButtonElement

    expect(position()).toBe('3 / 3')
    expect(label()).toBe('Refined: shorter')
    expect(next.disabled).toBe(true)

    await act(async () => {
      prev.click()
    })
    expect(position()).toBe('2 / 3')
    expect(label()).toBe('Regenerated')
    expect(issue().suggested_replacement).toBe('room and, worn ragged')
    // The highlight moves back to the words that suggestion replaces
    expect(issue().exact_quote).toBe('room, feeling like a total mess')
    expect(issue().prefix).toBe('She walked into the ')

    await act(async () => {
      prev.click()
    })
    expect(position()).toBe('1 / 3')
    expect(label()).toBe('Original suggestion')
    expect(prev.disabled).toBe(true)
    expect(issue().suggested_replacement).toBe('disheveled and exhausted')
    expect(issue().exact_quote).toBe('feeling like a total mess')

    // A hand edit sticks to the suggestion it was made on
    const textarea = document.body.querySelector('[data-testid="suggested-replacement-input"]') as HTMLTextAreaElement
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      nativeSetter?.call(textarea, 'disheveled and spent')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      next.click()
    })
    await act(async () => {
      prev.click()
    })
    expect(issue().suggested_replacement).toBe('disheveled and spent')
    expect(mockEditor.commands.syncReviewDecorations).toHaveBeenCalled()
  })

  it("lets the author switch to the review's other options without regenerating", async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    useReviewIssueStore.setState({
      issues: [
        withReviewAlternatives(mockIssue, [
          {
            suggested_replacement: 'ragged',
            prefix: 'She walked into the room, feeling like a ',
            exact_quote: 'total mess',
            suffix: ', and slumped into the armchair.',
          },
          { suggested_replacement: 'spent', prefix: 'She walked into the room, ', exact_quote: 'feeling like a total mess', suffix: ', and' },
          { bogus: true },
        ]),
      ],
    })

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    const position = () => document.body.querySelector('[data-testid="suggestion-history-position"]')?.textContent
    const label = () => document.body.querySelector('[data-testid="suggestion-history-label"]')?.textContent
    const issue = () => useReviewIssueStore.getState().issues.find(i => i.id === 'issue-test-1')!

    expect(position()).toBe('1 / 3')
    expect(label()).toBe("Review's pick")

    await act(async () => {
      ;(document.body.querySelector('[data-testid="suggestion-history-next"]') as HTMLButtonElement).click()
    })
    expect(position()).toBe('2 / 3')
    expect(label()).toBe("Review's option 2")
    expect(issue().suggested_replacement).toBe('ragged')
    expect(issue().exact_quote).toBe('total mess')

    await act(async () => {
      ;(document.body.querySelector('[data-testid="suggestion-history-next"]') as HTMLButtonElement).click()
    })
    expect(label()).toBe("Review's option 3")
    expect(issue().suggested_replacement).toBe('spent')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('hides suggestion browsing once the suggestion is applied', async () => {
    useReviewIssueStore.setState({
      issues: [
        {
          ...mockIssue,
          status: 'applied',
          history: [
            { ...mockIssue, source: 'original' },
            { ...mockIssue, suggested_replacement: 'worn thin', source: 'regenerate' },
          ],
          historyIndex: 1,
        },
      ],
    })
    mockEditor.commands.revertReviewIssue = vi.fn()
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    expect(document.body.querySelector('[data-testid="suggestion-history-nav"]')).toBeNull()
  })

  it("shows another issue's own suggestion while the first is still regenerating", async () => {
    const otherIssue: ReviewIssue = {
      ...mockIssue,
      id: 'issue-test-2',
      exact_quote: 'slumped into the armchair',
      suggested_replacement: 'sank into the armchair',
      range: { from: 40, to: 60 },
    }
    useReviewIssueStore.setState({ issues: [mockIssue, otherIssue] })
    let respond: (r: Response) => void = () => {}
    vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise<Response>(r => { respond = r }))

    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    const regenButton = () =>
      Array.from(document.body.querySelectorAll('button')).find(b => b.textContent?.includes('Regenerat')) as HTMLButtonElement
    await act(async () => {
      regenButton().click()
    })
    expect(document.body.textContent).toContain('Generating alternative...')

    expect(useReviewIssueStore.getState().revisionStatus).toEqual({ 'issue-test-1': 'regenerate' })

    // Selecting the other issue shows its suggestion, with its own buttons free to use
    await act(async () => {
      useReviewIssueStore.setState({ selectedIssueId: 'issue-test-2' })
    })
    expect(document.body.textContent).not.toContain('Generating alternative...')
    const textarea = document.body.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.value).toBe('sank into the armchair')
    expect(regenButton().disabled).toBe(false)
    expect(regenButton().textContent).toContain('Regenerate')

    // The first request lands on the issue it was made for
    await act(async () => {
      respond({ ok: true, json: async () => ({ suggested_replacement: 'worn ragged' }) } as Response)
    })
    const issues = useReviewIssueStore.getState().issues
    expect(issues.find(i => i.id === 'issue-test-1')?.suggested_replacement).toBe('worn ragged')
    expect(issues.find(i => i.id === 'issue-test-2')?.suggested_replacement).toBe('sank into the armchair')
    // Its highlight is marked until the author looks at it
    expect(useReviewIssueStore.getState().revisionStatus).toEqual({ 'issue-test-1': 'ready' })

    // Going back shows the first issue's new suggestion rather than a spinner
    await act(async () => {
      useReviewIssueStore.getState().setSelectedIssueId('issue-test-1')
    })
    expect(useReviewIssueStore.getState().revisionStatus).toEqual({})
    expect(document.body.textContent).not.toContain('Generating alternative...')
    expect((document.body.querySelector('textarea') as HTMLTextAreaElement).value).toBe('worn ragged')
  })

  it('offers Discuss as a secondary action on a span issue from a saved run, and opens its thread (5.3)', async () => {
    const original = useThreadStore.getState().openThread
    const openThread = vi.fn()
    useThreadStore.setState({ openThread })
    onTestFinished(() => useThreadStore.setState({ openThread: original }))
    useReviewIssueStore.setState({ issues: [{ ...mockIssue, runId: 'run-1', kind: 'span' }] })
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    const buttons = Array.from(document.body.querySelectorAll('button')).map(b => b.getAttribute('data-testid'))
    const discuss = document.body.querySelector<HTMLButtonElement>('[data-testid="review-discuss-button"]')
    expect(discuss?.textContent).toContain('Discuss')
    // After Accept / Regenerate / Refine on a span issue
    expect(buttons.indexOf('review-discuss-button')).toBeGreaterThan(buttons.indexOf('review-refine-button'))
    await act(async () => {
      discuss?.click()
    })
    expect(openThread).toHaveBeenCalledWith('issue-test-1')
    expect(useReviewIssueStore.getState().selectedIssueId).toBeNull()
  })

  it('leads with Discuss on a passage issue', async () => {
    useReviewIssueStore.setState({ issues: [{ ...mockIssue, runId: 'run-1', kind: 'passage', suggested_replacement: '' }] })
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    const buttons = Array.from(document.body.querySelectorAll('button')).map(b => b.getAttribute('data-testid'))
    expect(buttons.indexOf('review-discuss-button')).toBeGreaterThan(-1)
    expect(buttons.indexOf('review-discuss-button')).toBeLessThan(buttons.indexOf('review-regenerate-button'))
  })

  it('has no Discuss button for an issue outside a saved run', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    expect(document.body.querySelector('[data-testid="review-discuss-button"]')).toBeNull()
  })

  it('switches between review and edit mode without violating Rules of Hooks', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    expect(document.body.querySelector('[data-testid="review-accept-button"]')).not.toBeNull()
    await act(async () => {
      useEditorStore.setState({ mode: 'edit' })
    })
    expect(document.body.querySelector('[data-testid="review-accept-button"]')).toBeNull()
    await act(async () => {
      useEditorStore.setState({ mode: 'review' })
    })
    expect(document.body.querySelector('[data-testid="review-accept-button"]')).not.toBeNull()
  })

  it('shows Resolved badge and Reopen (without Dismiss/Regenerate) for resolved issues', async () => {
    useReviewIssueStore.setState({ issues: [{ ...mockIssue, runId: 'run-1', status: 'resolved' }] })
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    expect(document.body.textContent).toContain('Resolved')
    expect(document.body.querySelector('[data-testid="review-reopen-button"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="review-regenerate-button"]')).toBeNull()
  })

  it('hides single-span replacement controls on chapter-level issues', async () => {
    useReviewIssueStore.setState({
      issues: [{ ...mockIssue, runId: 'run-1', kind: 'chapter', suggested_replacement: '' }],
    })
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    expect(document.body.querySelector('[data-testid="review-discuss-button"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="suggested-replacement-input"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="review-regenerate-button"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="review-refine-button"]')).toBeNull()
  })

  it('hides the popover when switching to an unanchored issue instead of reusing stale coords', async () => {
    const unanchored: ReviewIssue = { ...mockIssue, id: 'issue-unanchored', range: null }
    useReviewIssueStore.setState({ issues: [mockIssue, unanchored] })
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })
    expect(document.body.querySelector('[data-testid="review-accept-button"]')).not.toBeNull()
    await act(async () => {
      useReviewIssueStore.setState({ selectedIssueId: 'issue-unanchored' })
    })
    expect(document.body.querySelector('[data-testid="review-accept-button"]')).toBeNull()
  })
})
