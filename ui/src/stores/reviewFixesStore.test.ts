import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyFixes } from '../lib/reviewFixesApi'
import { issuesFromApi } from '../lib/reviewIssueMigration'
import { useEditorStore } from './editorStore'
import { undoneIssues, useReviewFixesStore } from './reviewFixesStore'
import { useReviewIssueStore } from './reviewIssueStore'
import type { ChangesetManifest } from '../lib/reviewChangesetApi'

vi.mock('../lib/reviewFixesApi', () => ({
  applyFixes: vi.fn(async () => ({ applied: [], skipped: [], issues: [], updatedFiles: [] })),
  undoFix: vi.fn(),
}))

const CH = 'chapters/a.md'
const fromRun = (runId: string, status: string) => issuesFromApi(
  [{ id: 'issue_2', kind: 'span', chapter: CH, status, category: 'craft', diagnosis: '', exact_quote: 'old', suggested_replacement: 'new' }],
  { fallbackRunId: runId },
)

beforeEach(() => {
  vi.mocked(applyFixes).mockClear()
  useEditorStore.setState({
    currentFilePath: CH, content: 'Text.', editor: null, aiRun: null, aiPendingEdit: null,
    openedFiles: [{ name: 'a.md', path: CH, content: 'Text.', originalContent: 'Text.' }],
  })
})
afterEach(() => useEditorStore.setState({ aiRun: null, aiPendingEdit: null }))

describe('fixes applied together', () => {
  it('wait for an AI edit that is running or not accepted yet', async () => {
    const { apply } = useReviewFixesStore.getState()
    useEditorStore.setState({ aiRun: { path: CH } })
    await expect(apply('rev_a', [])).rejects.toThrow('AI edit to finish')
    useEditorStore.setState({ aiRun: null, aiPendingEdit: { filePath: CH, previousContent: 'Text.', harness: 'claude' } })
    await expect(apply('rev_a', [])).rejects.toThrow('Accept or reject')
    expect(applyFixes).not.toHaveBeenCalled()
    expect(useReviewFixesStore.getState().busy).toBe(false)

    useEditorStore.setState({ aiPendingEdit: null })
    await apply('rev_a', [])
    expect(applyFixes).toHaveBeenCalledOnce()
  })

  it('change only findings of their own review, though others use the same ids', () => {
    useReviewIssueStore.setState({ issues: fromRun('rev_b', 'dismissed') })
    const { applyFixResults } = useReviewIssueStore.getState()
    applyFixResults(fromRun('rev_a', 'pending'))
    expect(useReviewIssueStore.getState().issues[0].status).toBe('dismissed')
    applyFixResults(fromRun('rev_b', 'pending'))
    expect(useReviewIssueStore.getState().issues[0].status).toBe('pending')
  })

  it('are known once they are undone', () => {
    const cs = (id: string, status: string, batchId?: string) => ({ id, issueId: id, status, batchId }) as ChangesetManifest
    expect(undoneIssues({ a: cs('a', 'rejected', 'bat'), b: cs('b', 'accepted', 'bat'), c: cs('c', 'rejected') })).toEqual(['a'])
  })
})
