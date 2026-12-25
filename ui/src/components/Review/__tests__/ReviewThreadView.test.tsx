import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ReviewThreadView } from '../ReviewThreadView'
import { ReviewThreadTabs } from '../ReviewThreadTabs'
import { emptyThread, useThreadStore } from '../../../stores/threadStore'
import { useReviewIssueStore, type ReviewIssue } from '../../../stores/reviewIssueStore'
import type { ThreadTurn } from '../../../lib/reviewThreadApi'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ISSUE: ReviewIssue = {
  id: 'iss_1',
  chapter: 'ch1.md',
  category: 'continuity',
  diagnosis: 'The runner is in the wrong hallway.',
  prefix: '',
  exact_quote: 'kneeling on the runner',
  suffix: '',
  suggested_replacement: '',
  status: 'in_discussion',
  runId: 'r1',
  title: 'Kneeling runner continuity',
  priority: 1,
}

const TURN: ThreadTurn = {
  turn: 1,
  id: 't1',
  issueId: 'iss_1',
  at: '',
  mode: 'discuss',
  message: 'It is only Wednesday.',
  selectedText: 'kneeling on the runner',
  reply: 'Then the **runner** cannot be there yet.',
  status: 'cut_short',
  note: 'finish=length',
  tier: 'whole',
  logId: null,
  writtenPaths: [],
}

function setInput(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('ReviewThreadView', () => {
  let container: HTMLDivElement
  let root: Root
  const sendTurn = vi.fn(async () => true)
  const original = useThreadStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    localStorage.clear()
    useReviewIssueStore.setState({ issues: [ISSUE], activeRunId: null })
    useThreadStore.setState({
      runId: 'r1',
      openTabs: ['iss_1'],
      activeView: 'iss_1',
      threads: { iss_1: { ...emptyThread(), loaded: true, turns: [TURN] } },
      selections: { iss_1: 'swung across the asphalt' },
      sendTurn,
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    sendTurn.mockClear()
    useThreadStore.setState({ ...original, threads: {}, selections: {}, openTabs: [], runId: null })
    useReviewIssueStore.setState({ issues: [] })
  })

  const render = async () => {
    await act(async () => {
      root.render(<ReviewThreadView issueId="iss_1" onJump={() => {}} />)
    })
  }

  it('shows the issue, the stored turns and how a turn ended', async () => {
    await render()
    expect(container.textContent).toContain('Kneeling runner continuity')
    expect(container.querySelector('[data-testid="thread-reply"] strong')?.textContent).toBe('runner')
    expect(container.textContent).toContain('Cut short: finish=length')
    expect(container.querySelector('[data-testid="thread-selection-chip"]')?.textContent).toContain('swung across the asphalt')
  })

  it('switches between Discuss, Propose, and Apply modes (3c)', async () => {
    await render()
    const propose = container.querySelector<HTMLButtonElement>('[data-testid="thread-mode-propose"]')!
    const apply = container.querySelector<HTMLButtonElement>('[data-testid="thread-mode-apply"]')!
    expect(propose.disabled).toBe(false)
    expect(apply.disabled).toBe(false)
    await act(async () => propose.click())
    expect(propose.getAttribute('aria-pressed')).toBe('true')
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="thread-input"]')!
    await act(async () => setInput(input, 'Tighten this paragraph.'))
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(sendTurn).toHaveBeenCalledWith('iss_1', 'Tighten this paragraph.', 'propose')
  })

  it('sends on Enter, not Shift+Enter', async () => {
    await render()
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="thread-input"]')!
    await act(async () => setInput(input, 'Is this fixed by moving the scene?'))
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
    })
    expect(sendTurn).not.toHaveBeenCalled()
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(sendTurn).toHaveBeenCalledWith('iss_1', 'Is this fixed by moving the scene?', 'discuss')
  })

  it('always says that the AI is working while a turn runs', async () => {
    const status = () => container.querySelector('[data-testid="thread-status"]')?.textContent
    const live = { ...emptyThread(), loaded: true, running: true, pending: { message: 'Why?', selectedText: null } }
    useThreadStore.setState({ threads: { iss_1: live } })
    await render()
    expect(status()).toBe('Working…')
    await act(async () => useThreadStore.setState({ threads: { iss_1: { ...live, streamText: 'Because' } } }))
    expect(status()).toBe('Writing…')
    await act(async () => useThreadStore.setState({ threads: { iss_1: { ...live, status: 'Waiting for the endpoint' } } }))
    expect(status()).toBe('Waiting for the endpoint')
    await act(async () => useThreadStore.setState({ threads: { iss_1: { ...live, running: false, pending: null } } }))
    expect(status()).toBeUndefined()
  })

  it('shows Stop while a turn runs, with the live reply', async () => {
    useThreadStore.setState({
      threads: { iss_1: { ...emptyThread(), loaded: true, running: true, pending: { message: 'Why?', selectedText: null }, streamText: 'Becau', status: null } },
    })
    await render()
    expect(container.querySelector('[data-testid="thread-stop"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="thread-send"]')).toBeNull()
    expect(container.querySelector('[data-testid="thread-live-turn"]')?.textContent).toContain('Becau')
  })

  it('resolves in one click', async () => {
    await render()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="thread-resolve"]')?.click()
    })
    expect(useReviewIssueStore.getState().issues[0].status).toBe('resolved')
    expect(container.querySelector('[data-testid="thread-issue-status"]')?.textContent).toBe('resolved')
  })

  it('resolves with a note', async () => {
    await render()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="thread-resolve-with-note"]')?.click()
    })
    const note = container.querySelector<HTMLInputElement>('[data-testid="thread-resolve-note"]')!
    await act(async () => setInput(note, 'Moved to Thursday'))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="thread-resolve-confirm"]')?.click()
    })
    const issue = useReviewIssueStore.getState().issues[0]
    expect(issue.status).toBe('resolved')
    expect(issue.resolution?.note).toBe('Moved to Thursday')
    // A resolved issue no longer offers Resolve / Dismiss
    expect(container.querySelector('[data-testid="thread-resolve"]')).toBeNull()
  })

  it('renders the tab strip with a badge for unseen replies and a General opener', async () => {
    useThreadStore.setState({
      activeView: 'queue',
      threads: { iss_1: { ...emptyThread(), running: true, unseen: 2 } },
    })
    await act(async () => {
      root.render(<ReviewThreadTabs />)
    })
    expect(container.querySelector('[data-testid="thread-tab-iss_1"]')?.textContent).toContain('#1 Kneeling runner continuity')
    expect(container.querySelector('[data-testid="thread-tab-unseen-iss_1"]')?.textContent).toBe('2')
    expect(container.querySelector('[data-testid="thread-tab-running-iss_1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="thread-tab-general-open"]')).not.toBeNull()
  })
})
