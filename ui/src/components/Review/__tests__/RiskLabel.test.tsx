import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ReviewPanel } from '../ReviewPanel'
import { useReviewIssueStore, type ReviewIssue } from '../../../stores/reviewIssueStore'
import { useEditorStore } from '../../../stores/editorStore'
import { issueFromApi, withVersion } from '../../../lib/reviewIssueMigration'
import { issuePatchToApi } from '../../../lib/reviewApi'
import { riskExplanation, riskOf } from '../../../lib/reviewRisk'

const issue = (id: string, extra: Record<string, unknown> = {}): ReviewIssue =>
  issueFromApi({
    id, run_id: 'r1', chapter: 'chapters/1.md', category: 'style', diagnosis: `About ${id}.`, exact_quote: `Quote ${id}.`,
    suggested_replacement: `New ${id}.`, suggestion_action: 'replace', status: 'pending', ...extra,
  })!

let host: HTMLDivElement
let root: Root
const find = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`)
const store = () => useReviewIssueStore.getState()
const cards = () => [...host.querySelectorAll('[data-testid^="review-issue-card-"]')].map(c => c.getAttribute('data-testid')!.slice(18))

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  useReviewIssueStore.setState({
    selectedCategory: 'all', activeRunId: 'r1',
    issues: [
      issue('a', { risk: 'low', risk_reasons: [] }),
      issue('b', { risk: 'medium', risk_reasons: ['changes dialogue'] }),
      issue('c', { risk: 'high', risk_reasons: ['explicit passage'], status: 'applied' }),
      issue('old'),
    ],
  })
  act(() => root.render(<ReviewPanel />))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useReviewIssueStore.setState({ issues: [], activeRunId: null })
  vi.unstubAllGlobals()
})

describe('risk labels in the queue', () => {
  it('shows each level with its reasons, and nothing on older suggestions', () => {
    expect(find<HTMLSelectElement>('risk-a')!.value).toBe('low')
    expect(find('risk-b')!.title).toBe('Medium risk: changes dialogue')
    expect(find('risk-c')!.tagName).toBe('SPAN')
    expect(find('risk-old')).toBeNull()
  })

  it('lets the author change a level and go back to Margin’s', () => {
    const choose = (value: string) => act(() => {
      const select = find<HTMLSelectElement>('risk-b')!
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    choose('low')
    expect(riskOf(store().issues[1])).toBe('low')
    expect(find('risk-b')!.title).toBe('Low risk, set by you. Margin\'s label was Medium risk: changes dialogue')
    expect(find('risk-filter-low')!.textContent).toBe('Low risk (2)')
    choose('margin')
    expect(store().issues[1].riskOverride).toBeNull()
    expect(riskOf(store().issues[1])).toBe('medium')
  })

  it('filters by level, and stops when that level is empty', () => {
    act(() => find('risk-filter-low')!.click())
    expect(cards()).toEqual(['a'])
    act(() => store().setRiskOverride('a', 'high'))
    expect(cards()).toHaveLength(4)
  })

  it('opens another review unfiltered', () => {
    act(() => find('risk-filter-low')!.click())
    expect(cards()).toEqual(['a'])
    act(() => useReviewIssueStore.setState({ activeRunId: 'r2' }))
    expect(cards()).toHaveLength(4)
  })
})

describe('a level belongs to one wording', () => {
  it('takes the backend’s level only while that wording is shown', () => {
    act(() => store().setRiskOverride('a', 'high'))
    act(() => store().updateIssueReplacement('a', 'Newer.'))
    expect(store().issues[0].riskOverride).toBeUndefined()
    const saved = (text: string) => issue('a', { suggested_replacement: text, risk: 'medium', risk_reasons: ['x'] })
    act(() => store().applyServerRisk('r1', saved('An older one.')))
    expect(store().issues[0].risk).toBe('low')
    act(() => store().applyServerRisk('r1', saved('Newer.')))
    expect(store().issues[0].risk).toBe('medium')
  })

  it('is refreshed when the chapter is saved', async () => {
    const raw = { id: 'a', run_id: 'r1', chapter: 'chapters/1.md', exact_quote: 'Quote a.', suggested_replacement: 'New a.', suggestion_action: 'replace', status: 'pending', risk: 'high', risk_reasons: ['x'] }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ run: { run_id: 'r1' }, issues: [raw], held: [] }), { status: 200 })))
    useEditorStore.setState({ currentFilePath: 'chapters/1.md', openedFiles: [{ name: '1.md', path: 'chapters/1.md', content: 'b', originalContent: 'a' }] })
    await act(async () => useEditorStore.getState().markFileClean('chapters/1.md', 'b'))
    await vi.waitFor(() => expect(store().issues[0].risk).toBe('high'))
    expect(store().issues[1].risk).toBe('medium')
    useEditorStore.setState({ currentFilePath: null, openedFiles: [] })
  })

  it('drops the author’s level when another version is shown, and sends the change', () => {
    const own = { ...issue('a', { risk: 'low', risk_override: 'high' }) }
    expect(own.riskOverride).toBe('high')
    expect(withVersion(own, { prefix: '', exact_quote: 'Q', suffix: '', suggested_replacement: 'V', source: 'alternative' }).riskOverride).toBeUndefined()
    expect(issuePatchToApi({ riskOverride: null })).toEqual({ risk_override: null })
    expect(riskExplanation(issue('old'))).toBe('')
  })
})
