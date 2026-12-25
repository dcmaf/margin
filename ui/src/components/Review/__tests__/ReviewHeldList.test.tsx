import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ReviewHeldList } from '../ReviewHeldList'
import { useReviewIssueStore, type ReviewIssue } from '../../../stores/reviewIssueStore'
import { useToastStore } from '../../../stores/toastStore'
import { PROMOTE_UNAVAILABLE_MESSAGE } from '../../../lib/reviewQueue'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

function heldIssue(id: string): ReviewIssue {
  return {
    id,
    chapter: 'chapters/01.md',
    category: 'style',
    diagnosis: `Held finding ${id}`,
    prefix: '',
    exact_quote: `held quote ${id}`,
    suffix: '',
    suggested_replacement: '',
    status: 'pending',
    severity: 'minor',
    runId: 'rev_held',
    placement: 'held',
  }
}

describe('ReviewHeldList', () => {
  const originalFetch = globalThis.fetch
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useToastStore.setState({ toasts: [] })
    useReviewIssueStore.setState({
      activeRunId: 'rev_held',
      issues: [],
      held: [heldIssue('h1'), heldIssue('h2')],
      promotingIds: {},
      panelCollapse: { letter: false, held: false },
    })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    globalThis.fetch = originalFetch
    useReviewIssueStore.setState({ activeRunId: null, held: [], issues: [], promotingIds: {} })
    useToastStore.setState({ toasts: [] })
  })

  it('labels set-aside findings and offers only Promote for them', async () => {
    useReviewIssueStore.setState({ held: [{ ...heldIssue('h1'), heldReason: 'settled' }] })
    await act(async () => {
      root.render(<ReviewHeldList />)
    })
    expect(container.querySelector('[data-testid="held-set-aside-h1"]')?.textContent).toBe('Settled earlier')
    expect(container.querySelector('[data-testid="promote-held-h1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="review-promote-top-held"]')).toBeNull()
  })

  it('offers the top five while the list is long, and all that are left at the end', async () => {
    const button = () => container.querySelector('[data-testid="review-promote-top-held"]')?.textContent
    const settled = (n: number) => Array.from({ length: n }, (_, i) => ({ ...heldIssue(`s${i}`), heldReason: 'settled' }))
    const ranked = (n: number) => Array.from({ length: n }, (_, i) => heldIssue(`r${i}`))
    const show = (held: ReviewIssue[]) => act(async () => useReviewIssueStore.setState({ held }))
    await act(async () => {
      root.render(<ReviewHeldList />)
    })
    await show([...ranked(7), ...settled(4)])
    expect(button()).toBe('Promote top 5')
    await show([...ranked(2), ...settled(4)])
    expect(button()).toBe('Promote top 2')
    await show([...ranked(1), ...settled(4)])
    expect(button()).toBe('Promote all 5')
    await show(settled(4))
    expect(button()).toBe('Promote all 4')
    await show(settled(8))
    expect(button()).toBe('Promote all 8')
  })

  it('shows a collapsed count that expands to one line per finding', async () => {
    useReviewIssueStore.setState({ panelCollapse: { letter: false, held: true } })
    await act(async () => {
      root.render(<ReviewHeldList />)
    })
    expect(container.textContent).toContain('2 more lower-priority findings')
    expect(container.querySelector('[data-testid="held-item-h1"]')).toBeNull()

    await act(async () => {
      ;(container.querySelector('[data-testid="review-held-toggle"]') as HTMLButtonElement).click()
    })
    expect(container.querySelector('[data-testid="held-item-h1"]')?.textContent).toContain('held quote h1')
    expect(useReviewIssueStore.getState().panelCollapse.held).toBe(false)
  })

  it('keeps the finding held and explains when Promote returns 501', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 501, json: async () => ({ detail: 'Not implemented' }) })
    await act(async () => {
      root.render(<ReviewHeldList />)
    })

    await act(async () => {
      ;(container.querySelector('[data-testid="promote-held-h1"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      await new Promise(r => setTimeout(r, 0))
    })

    expect(useReviewIssueStore.getState().held.map(i => i.id)).toEqual(['h1', 'h2'])
    expect(useReviewIssueStore.getState().issues).toHaveLength(0)
    expect(useToastStore.getState().toasts.map(t => t.message)).toContain(PROMOTE_UNAVAILABLE_MESSAGE)
  })

  it('Promote top stops at the first 501 so only one message is shown', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 501, json: async () => ({ detail: 'Not implemented' }) })
    globalThis.fetch = fetchMock
    await act(async () => {
      root.render(<ReviewHeldList />)
    })

    // It says that it moves findings, not that the list has more of them
    expect(container.querySelector('[data-testid="review-promote-top-held"]')?.textContent).toBe('Promote all 2')
    await act(async () => {
      ;(container.querySelector('[data-testid="review-promote-top-held"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      await new Promise(r => setTimeout(r, 0))
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(useToastStore.getState().toasts.filter(t => t.message === PROMOTE_UNAVAILABLE_MESSAGE)).toHaveLength(1)
    expect(useReviewIssueStore.getState().held).toHaveLength(2)
  })
})
