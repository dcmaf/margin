import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { useReviewIssueStore, type ReviewIssue } from './reviewIssueStore'

describe('reviewStore', () => {
  beforeEach(() => {
    localStorage.clear()
    useReviewIssueStore.setState({
      issues: [],
      selectedIssueId: null,
      selectedCategory: null,
      isReviewing: false,
      reviewProgress: null,
      reviewError: null,
      maxIssues: 10,
      promptInput: '',
      activeWorkspaceKey: 'test-ws',
      reviewThinkingText: '',
      reviewPrompt: null,
      reviewLogId: null,
    })
  })

  afterEach(() => {
    localStorage.clear()
  })

  const createDummyIssue = (id: string, chapter = 'chapters/01.md', category = 'continuity'): ReviewIssue => ({
    id,
    chapter,
    category,
    diagnosis: `Diagnosis for ${id}`,
    prefix: 'Prefix ',
    exact_quote: `Quote ${id}`,
    suffix: ' Suffix',
    suggested_replacement: `Replacement ${id}`,
    status: 'pending',
  })

  it('ingests issues and respects maxIssues capping', () => {
    useReviewIssueStore.getState().setMaxIssues(3)
    expect(useReviewIssueStore.getState().maxIssues).toBe(3)

    const fiveIssues = [
      createDummyIssue('1'),
      createDummyIssue('2'),
      createDummyIssue('3'),
      createDummyIssue('4'),
      createDummyIssue('5'),
    ]

    useReviewIssueStore.getState().setIssues(fiveIssues)
    const stored = useReviewIssueStore.getState().issues
    expect(stored.length).toBe(3)
    expect(stored.map(i => i.id)).toEqual(['1', '2', '3'])
  })

  it('transitions issue status through pending -> applied, dismissed, stale', () => {
    const issue = createDummyIssue('issue-1')
    useReviewIssueStore.getState().setIssues([issue])
    useReviewIssueStore.getState().setSelectedIssueId('issue-1')

    expect(useReviewIssueStore.getState().issues[0].status).toBe('pending')
    expect(useReviewIssueStore.getState().selectedIssueId).toBe('issue-1')

    // Transition to applied (also unselects)
    useReviewIssueStore.getState().resolveIssue('issue-1', 'applied')
    expect(useReviewIssueStore.getState().issues[0].status).toBe('applied')
    expect(useReviewIssueStore.getState().selectedIssueId).toBeNull()

    // Transition to dismissed
    useReviewIssueStore.getState().resolveIssue('issue-1', 'dismissed')
    expect(useReviewIssueStore.getState().issues[0].status).toBe('dismissed')

    // Transition to stale
    useReviewIssueStore.getState().resolveIssue('issue-1', 'stale')
    expect(useReviewIssueStore.getState().issues[0].status).toBe('stale')
  })

  it('updates suggested replacement on issue', () => {
    const issue = createDummyIssue('issue-1')
    useReviewIssueStore.getState().setIssues([issue])

    useReviewIssueStore.getState().updateIssueReplacement('issue-1', 'A Brand New Replacement')
    expect(useReviewIssueStore.getState().issues[0].suggested_replacement).toBe('A Brand New Replacement')
  })

  it('updates suggested replacement and issue telemetry without overwriting lastReviewTelemetryLog', () => {
    const issue = createDummyIssue('issue-1')
    const originalReviewLog = { id: 'orig-rev-log', mode: 'review_harness', output: 'Original review' }
    const regenLog = { id: 'regen-log', mode: 'review_regenerate', output: 'Regenerated replacement' }

    useReviewIssueStore.getState().setIssues([issue])
    useReviewIssueStore.getState().setLastReviewTelemetryLog(originalReviewLog)

    useReviewIssueStore.getState().updateIssueReplacement('issue-1', 'A Brand New Replacement', regenLog)

    expect(useReviewIssueStore.getState().issues[0].suggested_replacement).toBe('A Brand New Replacement')
    expect(useReviewIssueStore.getState().issues[0].lastTelemetryLog).toEqual(regenLog)
    expect(useReviewIssueStore.getState().lastReviewTelemetryLog).toEqual(originalReviewLog)
  })

  it('persists and restores state from localStorage', () => {
    useReviewIssueStore.getState().setActiveWorkspaceKey('my-workspace')
    useReviewIssueStore.getState().setPromptInput('Focus on style guidelines')
    useReviewIssueStore.getState().setSelectedCategory('style')
    useReviewIssueStore.getState().setReviewThinkingText('Thinking through chapter continuity...')
    useReviewIssueStore.getState().setReviewPrompt('Audit chapter style')
    useReviewIssueStore.getState().setReviewLogId('simple_test_log_123')
    useReviewIssueStore.getState().setIssues([createDummyIssue('iss-10', 'chapters/02.md', 'style')])

    // Verify localStorage has entry
    const key = 'margin-review-state::my-workspace'
    const stored = localStorage.getItem(key)
    expect(stored).not.toBeNull()

    // Reset state in memory
    useReviewIssueStore.setState({
      issues: [],
      selectedCategory: null,
      promptInput: '',
      activeWorkspaceKey: null,
      reviewThinkingText: '',
      reviewPrompt: null,
      reviewLogId: null,
    })

    // Restore state
    useReviewIssueStore.getState().restoreReviewState('my-workspace')
    expect(useReviewIssueStore.getState().promptInput).toBe('Focus on style guidelines')
    expect(useReviewIssueStore.getState().selectedCategory).toBe('style')
    expect(useReviewIssueStore.getState().reviewThinkingText).toBe('Thinking through chapter continuity...')
    expect(useReviewIssueStore.getState().reviewPrompt).toBe('Audit chapter style')
    expect(useReviewIssueStore.getState().reviewLogId).toBe('simple_test_log_123')
    expect(useReviewIssueStore.getState().issues.length).toBe(1)
    expect(useReviewIssueStore.getState().issues[0].id).toBe('iss-10')
  })

  it('migrates issue chapter references on document rename', () => {
    const issues = [
      createDummyIssue('1', 'chapters/01-arrival.md'),
      createDummyIssue('2', 'chapters/02-investigation.md'),
    ]
    useReviewIssueStore.getState().setIssues(issues)

    useReviewIssueStore.getState().handleDocumentRename('chapters/01-arrival.md', 'chapters/01-new-arrival.md')

    const updated = useReviewIssueStore.getState().issues
    expect(updated[0].chapter).toBe('chapters/01-new-arrival.md')
    expect(updated[1].chapter).toBe('chapters/02-investigation.md')
  })

  it('purges chapter issues on document delete', () => {
    const issues = [
      createDummyIssue('1', 'chapters/01.md'),
      createDummyIssue('2', 'chapters/02.md'),
      createDummyIssue('3', 'chapters/01.md'),
    ]
    useReviewIssueStore.getState().setIssues(issues)

    useReviewIssueStore.getState().handleDocumentDelete('chapters/01.md')

    const remaining = useReviewIssueStore.getState().issues
    expect(remaining.length).toBe(1)
    expect(remaining[0].id).toBe('2')
    expect(remaining[0].chapter).toBe('chapters/02.md')
  })

  it('clears all issues explicitly', () => {
    useReviewIssueStore.getState().setReviewPrompt('Audit chapter')
    useReviewIssueStore.getState().setReviewThinkingText('Thinking...')
    useReviewIssueStore.getState().setReviewLogId('log_123')
    useReviewIssueStore.getState().setIssues([createDummyIssue('1'), createDummyIssue('2')])
    expect(useReviewIssueStore.getState().issues.length).toBe(2)

    useReviewIssueStore.getState().clearAllIssues()
    expect(useReviewIssueStore.getState().issues.length).toBe(0)
    expect(useReviewIssueStore.getState().reviewPrompt).toBeNull()
    expect(useReviewIssueStore.getState().reviewThinkingText).toBe('')
    expect(useReviewIssueStore.getState().reviewLogId).toBeNull()
  })

  it('clears triage queue when switching to a different workspace', () => {
    useReviewIssueStore.getState().setActiveWorkspaceKey('workspace-1')
    useReviewIssueStore.getState().setIssues([createDummyIssue('1'), createDummyIssue('2')])
    expect(useReviewIssueStore.getState().issues.length).toBe(2)

    // Switch to another workspace
    useReviewIssueStore.getState().setActiveWorkspaceKey('workspace-2')
    expect(useReviewIssueStore.getState().issues.length).toBe(0)
    expect(useReviewIssueStore.getState().activeWorkspaceKey).toBe('workspace-2')
  })

  it('updates isReviewModeActive flag', () => {
    expect(useReviewIssueStore.getState().isReviewModeActive).toBe(false)
    useReviewIssueStore.getState().setIsReviewModeActive(true)
    expect(useReviewIssueStore.getState().isReviewModeActive).toBe(true)
    useReviewIssueStore.getState().setIsReviewModeActive(false)
    expect(useReviewIssueStore.getState().isReviewModeActive).toBe(false)
  })

  it('persists author goal and context files in review store', () => {
    useReviewIssueStore.getState().setActiveWorkspaceKey('ws-goal')
    useReviewIssueStore.getState().setReviewAuthorGoal('Improve dialog pacing')
    useReviewIssueStore.getState().setReviewContextFiles(['characters/elena.md', 'styles/noir.md'])

    expect(useReviewIssueStore.getState().reviewAuthorGoal).toBe('Improve dialog pacing')
    expect(useReviewIssueStore.getState().reviewContextFiles).toEqual(['characters/elena.md', 'styles/noir.md'])

    // Clear and restore
    useReviewIssueStore.setState({
      reviewAuthorGoal: null,
      reviewContextFiles: [],
    })

    useReviewIssueStore.getState().restoreReviewState('ws-goal')
    expect(useReviewIssueStore.getState().reviewAuthorGoal).toBe('Improve dialog pacing')
    expect(useReviewIssueStore.getState().reviewContextFiles).toEqual(['characters/elena.md', 'styles/noir.md'])
  })

  it('updateIssueRange deduplicates updates when range is unchanged', () => {
    const issue = { ...createDummyIssue('iss-range'), range: { from: 10, to: 25 } }
    useReviewIssueStore.getState().setIssues([issue])

    const stateBefore = useReviewIssueStore.getState()
    useReviewIssueStore.getState().updateIssueRange('iss-range', { from: 10, to: 25 })
    const stateAfter = useReviewIssueStore.getState()

    // State object reference should be strictly unchanged
    expect(stateAfter).toBe(stateBefore)
    expect(stateAfter.issues).toBe(stateBefore.issues)

    // Range change creates new state
    useReviewIssueStore.getState().updateIssueRange('iss-range', { from: 15, to: 30 })
    expect(useReviewIssueStore.getState().issues[0].range).toEqual({ from: 15, to: 30 })
  })
})
