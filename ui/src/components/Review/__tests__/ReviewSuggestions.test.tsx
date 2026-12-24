import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Editor } from '@tiptap/core'
import { ReviewPopover } from '../ReviewPopover'
import { ReviewPanel } from '../ReviewPanel'
import { useReviewIssueStore, type ReviewIssue } from '../../../stores/reviewIssueStore'
import { useEditorStore } from '../../../stores/editorStore'
import { useSettingsStore } from '../../../stores/settingsStore'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

/** What each kind of suggestion looks like and offers, in the popover and on its queue card. */

const CH = 'chapters/chapter-1.md'
const QUOTE = 'She was afraid. '

const base: ReviewIssue = {
  id: 'i1',
  runId: 'rev_1',
  chapter: CH,
  category: 'style',
  diagnosis: 'Says it twice.',
  prefix: 'The gulls were loud. ',
  exact_quote: QUOTE,
  suffix: 'He waved.',
  suggested_replacement: '',
  status: 'pending',
  range: { from: 10, to: 26 },
}

let container: HTMLDivElement
let root: Root
const commands = { applyReviewIssue: vi.fn(() => true), revertReviewIssue: vi.fn(() => true), dismissReviewIssue: vi.fn(), syncReviewDecorations: vi.fn() }

const editor = {
  view: {
    dom: document.createElement('div'),
    coordsAtPos: () => ({ top: 100, bottom: 120, left: 150, right: 200 }),
  },
  commands,
} as unknown as Editor

const at = (testId: string) => document.body.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
const issue = () => useReviewIssueStore.getState().issues[0]

function setIssue(extra: Partial<ReviewIssue>, state: Partial<ReturnType<typeof useReviewIssueStore.getState>> = {}) {
  useReviewIssueStore.setState({ issues: [{ ...base, ...extra }], selectedIssueId: 'i1', activeRunId: 'rev_1', revisionStatus: {}, ...state })
}

async function render(node: React.ReactNode) {
  await act(async () => root.render(node))
}

const click = (testId: string) => act(async () => at(testId)!.click())

describe('suggestions that are not a replacement', () => {
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useEditorStore.setState({ currentFilePath: CH, mode: 'review', openedFiles: [] })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    useReviewIssueStore.setState({ issues: [], selectedIssueId: null, activeRunId: null, revisionStatus: {} })
  })

  it('shows a cut struck through, with Cut in place of Accept and no text to edit', async () => {
    setIssue({ suggestionAction: 'cut', suggestionReason: 'The next line already shows it.' })
    await render(<ReviewPopover editor={editor} />)
    expect(at('review-quote-text')?.dataset.quoteStyle).toBe('struck')
    expect(at('review-accept-button')?.textContent).toBe('Cut')
    expect(at('suggested-replacement-input')).toBeNull()
    expect(at('suggestion-reason-i1')?.textContent).toBe('The next line already shows it.')
    expect(at('review-regenerate-button')?.textContent).toBe('Regenerate')
    await click('review-accept-button')
    expect(commands.applyReviewIssue).toHaveBeenCalledWith('i1')
  })

  it('offers only Revert for an applied cut', async () => {
    setIssue({ suggestionAction: 'cut', status: 'applied', range: { from: 10, to: 10 } })
    await render(<ReviewPopover editor={editor} />)
    expect(at('review-update-button')).toBeNull()
    await click('review-revert-button')
    expect(commands.revertReviewIssue).toHaveBeenCalledWith('i1')
  })

  it('leads with Discuss and what has to be decided', async () => {
    setIssue({ suggestionAction: 'discuss', suggestionReason: 'Does she know he is there?' })
    await render(<ReviewPopover editor={editor} />)
    expect(at('suggestion-discuss-i1')?.textContent).toContain('Does she know he is there?')
    expect(at('review-accept-button')).toBeNull()
    expect(at('suggested-replacement-input')).toBeNull()
    expect(at('review-quote-text')?.dataset.quoteStyle).toBe('plain')
    expect(at('review-discuss-button')?.className).toContain('bg-[var(--text-accent)]')
    expect(at('review-regenerate-button')?.textContent).toBe('Write suggestion')
  })

  it('shows the reason for a replacement, and why there is no suggestion', async () => {
    setIssue({ suggested_replacement: 'Her hands shook. ', suggestionReason: 'Shows it.' })
    await render(<ReviewPopover editor={editor} />)
    expect(at('review-accept-button')?.textContent).toBe('Accept')
    expect(at('suggestion-reason-i1')?.textContent).toBe('Shows it.')
    await act(async () => setIssue({ suggestionError: 'No suggestion written: the harness call failed.' }))
    expect(at('suggestion-error-i1')?.textContent).toContain('the harness call failed')
    expect(at('review-regenerate-button')?.textContent).toBe('Write suggestion')
  })

  it('marks the queue card for each', async () => {
    setIssue({ suggestionAction: 'cut' }, { selectedIssueId: null })
    await render(<ReviewPanel />)
    expect(at('accept-issue-i1')?.textContent).toBe('Cut')
    expect(at('quote-snippet-i1')?.dataset.quoteStyle).toBe('struck')
    expect(at('replacement-snippet-i1')).toBeNull()

    await act(async () => setIssue({ suggestionAction: 'discuss', suggestionReason: 'Which is true?' }, { selectedIssueId: null }))
    expect(at('suggestion-discuss-i1')?.textContent).toContain('Which is true?')
    expect(at('write-suggestion-i1')).toBeNull()
    expect(at('discuss-issue-i1')?.className).toContain('bg-[var(--text-accent)]')
  })

  it('says a suggestion is being written, and offers Write suggestion only once that has ended', async () => {
    setIssue({}, { selectedIssueId: null, revisionStatus: { i1: 'write' } })
    await render(<ReviewPanel />)
    expect(at('suggestion-writing-i1')?.textContent).toContain('Writing suggestion')
    expect(at('review-writing-indicator')?.textContent).toContain('1 to go')
    expect(at('write-suggestion-i1')).toBeNull()
    await act(async () => useReviewIssueStore.getState().stopWriting())
    expect(at('suggestion-writing-i1')).toBeNull()
    expect(at('write-suggestion-i1')).not.toBeNull()
  })

  describe('Write suggestion', () => {
    const respond = (status: number, body: unknown) => {
      const calls: Array<Record<string, unknown>> = []
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/review/regenerate')) {
          calls.push(JSON.parse(String(init?.body)))
          return new Response(JSON.stringify(body), { status })
        }
        return new Response('{}', { status: 200 })
      }))
      return calls
    }
    const apiIssue = { id: 'i1', run_id: 'rev_1', chapter: CH, exact_quote: QUOTE, prefix: '', suffix: '', suggested_replacement: '' }

    beforeEach(() => useSettingsStore.setState({ settings: { default_harness: 'claude-code' } as never }))

    it('names the saved finding, and takes the cut that comes back', async () => {
      const calls = respond(200, { issue: { ...apiIssue, suggestion_action: 'cut', suggestion_reason: 'Repeats.' } })
      setIssue({})
      await render(<ReviewPopover editor={editor} />)
      await click('review-regenerate-button')
      expect(calls[0]).toMatchObject({ run_id: 'rev_1', issue_id: 'i1' })
      expect(issue()).toMatchObject({ suggestionAction: 'cut', suggestionReason: 'Repeats.' })
    })

    it('keeps why none could be written', async () => {
      respond(500, { detail: 'No suggestion written: busy.', issue: { ...apiIssue, suggestion_error: 'No suggestion written: busy.' } })
      setIssue({})
      await render(<ReviewPopover editor={editor} />)
      await click('review-regenerate-button')
      expect(issue().suggestionError).toBe('No suggestion written: busy.')
    })

    it('asks for wording once a finding was marked for discussion, and for Regenerate', async () => {
      const calls = respond(200, { suggested_replacement: 'Her hands shook. ' })
      setIssue({ suggestionAction: 'discuss', suggestionReason: 'Which?' })
      await render(<ReviewPopover editor={editor} />)
      await click('review-regenerate-button')
      expect(calls[0].issue_id).toBeUndefined()
      expect(issue()).toMatchObject({ suggestionAction: 'replace', suggested_replacement: 'Her hands shook. ' })
      expect(issue().suggestionReason).toBeUndefined()
    })
  })
})
