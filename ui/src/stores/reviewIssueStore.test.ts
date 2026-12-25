import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useReviewIssueStore, PATCH_DEBOUNCE_MS, type ReviewIssue } from './reviewIssueStore'
import { recountIssue, type RunMeta } from '../lib/reviewApi'
import { canAcceptIssue, issueFromApi } from '../lib/reviewIssueMigration'
import { applyReviewRunEvent } from '../lib/reviewRunEvents'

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

  it('points the open review at its renamed chapter, so its letter still finds the plan', () => {
    const meta = { run_id: 'rev_1', target: 'chapters/01-arrival.md' } as unknown as RunMeta
    useReviewIssueStore.setState({ runMeta: meta })
    useReviewIssueStore.getState().handleDocumentRename('chapters/02.md', 'chapters/03.md')
    expect(useReviewIssueStore.getState().runMeta?.target).toBe('chapters/01-arrival.md')
    useReviewIssueStore.getState().handleDocumentRename('chapters/01-arrival.md', 'chapters/01-new.md')
    expect(useReviewIssueStore.getState().runMeta?.target).toBe('chapters/01-new.md')
    useReviewIssueStore.setState({ runMeta: null })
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

describe('reviewStore Phase 3a runs', () => {
  const originalFetch = globalThis.fetch

  const runIssue = (id: string, extra: Partial<ReviewIssue> = {}): ReviewIssue => ({
    id,
    chapter: 'chapters/01.md',
    category: 'style',
    diagnosis: `Diagnosis ${id}`,
    prefix: 'Before ',
    exact_quote: `quote ${id}`,
    suffix: ' after',
    suggested_replacement: `fix ${id}`,
    status: 'pending',
    runId: 'rev_test',
    kind: 'span',
    anchors: [{ file: 'chapters/01.md', prefix: 'Before ', exactQuote: `quote ${id}`, suffix: ' after', role: 'primary' }],
    placement: 'queue',
    ...extra,
  })

  const okJson = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })

  beforeEach(() => {
    localStorage.clear()
    useReviewIssueStore.getState().clearAllIssues()
    useReviewIssueStore.setState({ activeWorkspaceKey: 'run-ws', maxIssues: 10, scopePrefs: {}, selectedTemplateId: null })
  })

  afterEach(async () => {
    await useReviewIssueStore.getState().flushIssuePatches()
    vi.useRealTimers()
    globalThis.fetch = originalFetch
    useReviewIssueStore.getState().clearAllIssues()
    localStorage.clear()
  })

  it('restores an old payload with issues and no run id, migrated, without losing them', () => {
    const legacy = {
      issues: [
        {
          id: 'old-1',
          chapter: 'chapters/01.md',
          category: 'continuity',
          diagnosis: 'Old issue',
          prefix: 'P ',
          exact_quote: 'Q',
          suffix: ' S',
          suggested_replacement: 'R',
          status: 'dismissed',
        },
      ],
      selectedCategory: 'continuity',
      maxIssues: 15,
    }
    localStorage.setItem('margin-review-state::legacy-ws', JSON.stringify(legacy))

    useReviewIssueStore.getState().restoreReviewState('legacy-ws')

    const state = useReviewIssueStore.getState()
    expect(state.activeRunId).toBeNull()
    expect(state.issues).toHaveLength(1)
    expect(state.issues[0]).toMatchObject({ id: 'old-1', kind: 'span', status: 'dismissed', exact_quote: 'Q', placement: 'queue' })
    expect(state.issues[0].anchors).toEqual([{ file: 'chapters/01.md', prefix: 'P ', exactQuote: 'Q', suffix: ' S', role: 'primary' }])
    expect(state.selectedCategory).toBe('continuity')
    expect(state.maxIssues).toBe(15)
  })

  it('keeps only UI state in localStorage while a backend run is open', () => {
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'windowed', notes: ['Reviewed in windows.'], template: null })
    store.addIssues([runIssue('a')])
    store.markRunSaved('rev_test')
    store.setSelectedCategory('style')
    store.setPanelCollapsed('held', false)

    const saved = JSON.parse(localStorage.getItem('margin-review-state::run-ws') || '{}')
    expect(saved.activeRunId).toBe('rev_test')
    expect(saved.selectedCategory).toBe('style')
    expect(saved.panelCollapse).toEqual({ letter: false, held: false })
    expect(saved.issues).toBeUndefined()
    expect(saved.lastReviewTelemetryLog).toBeUndefined()
  })

  it('keeps issues in localStorage until the backend confirms it saved the run (m9)', () => {
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_unsaved', tier: 'agent', notes: [], template: null })
    store.addIssues([runIssue('a')])
    const saved = JSON.parse(localStorage.getItem('margin-review-state::run-ws') || '{}')
    expect(saved.activeRunId).toBe('rev_unsaved')
    expect(saved.issues).toHaveLength(1)
  })

  it('unlinks the issues and keeps them locally when the backend has no such run', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({ detail: 'Run not found' }) })
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_missing', tier: 'agent', notes: [], template: null })
    store.addIssues([runIssue('a')])

    expect(await useReviewIssueStore.getState().verifyRunSaved('rev_missing')).toBe(false)

    const state = useReviewIssueStore.getState()
    expect(state.activeRunId).toBeNull()
    expect(state.issues.map(i => i.id)).toEqual(['a'])
    expect(state.issues[0].runId).toBeNull()
    const saved = JSON.parse(localStorage.getItem('margin-review-state::run-ws') || '{}')
    expect(saved.issues).toHaveLength(1)
  })

  it('replaces an issue or held item resent with the same id (m16)', () => {
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addHeld([runIssue('h1', { placement: 'held', diagnosis: 'old' })])
    store.addHeld([runIssue('h1', { placement: 'held', diagnosis: 'new' })])
    expect(useReviewIssueStore.getState().held).toHaveLength(1)
    expect(useReviewIssueStore.getState().held[0].diagnosis).toBe('new')

    store.addIssues([runIssue('q1', { diagnosis: 'old' })])
    store.addIssues([runIssue('q1', { diagnosis: 'new' })])
    expect(useReviewIssueStore.getState().issues).toHaveLength(1)
    expect(useReviewIssueStore.getState().issues[0].diagnosis).toBe('new')
  })

  it('persists scope-row prefs per template and the selected template', () => {
    const store = useReviewIssueStore.getState()
    store.setSelectedTemplateId('line-edit')
    store.setScopePrefs('line-edit', { scope: 'scenes', focusSections: ['craft'], show: 5, minSeverity: 'major', depth: 'quick' })
    store.setScopePrefs('freeform', { scope: 'chapter', focusSections: null, show: 10, minSeverity: 'minor', depth: 'full' })

    useReviewIssueStore.setState({ scopePrefs: {}, selectedTemplateId: null })
    useReviewIssueStore.getState().restoreReviewState('run-ws')

    const state = useReviewIssueStore.getState()
    expect(state.selectedTemplateId).toBe('line-edit')
    expect(state.scopePrefs['line-edit']).toEqual({ scope: 'scenes', focusSections: ['craft'], show: 5, minSeverity: 'major', depth: 'quick' })
    expect(state.scopePrefs.freeform.show).toBe(10)
  })

  it('debounces status and replacement changes into one PATCH per issue', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockResolvedValue(okJson({ id: 'a', run_id: 'rev_test' }))
    globalThis.fetch = fetchMock
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addIssues([runIssue('a'), runIssue('b')])

    store.resolveIssue('a', 'applied')
    store.updateIssueReplacement('a', 'hand edited')
    await vi.advanceTimersByTimeAsync(PATCH_DEBOUNCE_MS - 100)
    expect(fetchMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(100)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toContain('/api/assist/review/runs/rev_test/issues/a')
    expect(init.method).toBe('PATCH')
    const body = JSON.parse(init.body)
    expect(body.status).toBe('applied')
    expect(body.suggested_replacement).toBe('hand edited')
    expect(body.anchors[0]).toEqual({ file: 'chapters/01.md', prefix: 'Before ', exact_quote: 'quote a', suffix: ' after', role: 'primary' })
  })

  it('saves a kept location with the run and can unkeep it', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockResolvedValue(okJson({ id: 'rep', run_id: 'rev_test' }))
    globalThis.fetch = fetchMock
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    const anchors = [0, 1, 2].map(i => ({
      file: 'chapters/01.md', prefix: `p${i} `, exactQuote: 'lamp', suffix: ` s${i}`, role: (i === 0 ? 'primary' : 'occurrence') as 'primary' | 'occurrence',
    }))
    store.addIssues([runIssue('rep', { kind: 'chapter', anchors, suggested_replacement: '' })])

    store.setLocationKept('rep', 2, true)
    expect(useReviewIssueStore.getState().issues.find(i => i.id === 'rep')?.anchors?.[2].kept).toBe(true)
    await vi.advanceTimersByTimeAsync(PATCH_DEBOUNCE_MS)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.anchors.map((a: { kept?: boolean }) => a.kept ?? false)).toEqual([false, false, true])

    store.setLocationKept('rep', 2, false)
    expect(useReviewIssueStore.getState().issues.find(i => i.id === 'rep')?.anchors?.[2].kept).toBeUndefined()
  })

  it('saves which side of a conflict is right, moves the choice, and blocks accepting a right first passage', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockResolvedValue(okJson({ id: 'cont', run_id: 'rev_test' }))
    globalThis.fetch = fetchMock
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    const anchors = [
      { file: 'chapters/01.md', prefix: '', exactQuote: 'She slept until four', suffix: ' and', role: 'primary' as const },
      { file: 'chapters/01.md', prefix: '', exactQuote: "I didn't sleep", suffix: ',', role: 'evidence' as const },
    ]
    store.addIssues([runIssue('cont', { category: 'continuity', anchors, suggested_replacement: 'She lay awake until four' })])
    const get = () => useReviewIssueStore.getState().issues.find(i => i.id === 'cont')!

    store.chooseRightLocation('cont', 1)
    expect(get().anchors?.map(a => [a.right ?? false, a.kept ?? false])).toEqual([[false, false], [true, true]])
    expect(canAcceptIssue(get())).toBe(true)
    await vi.advanceTimersByTimeAsync(PATCH_DEBOUNCE_MS)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.anchors.map((a: { right?: boolean }) => a.right ?? false)).toEqual([false, true])

    store.chooseRightLocation('cont', 0)
    expect(get().anchors?.map(a => [a.right ?? false, a.kept ?? false])).toEqual([[true, true], [false, false]])
    expect(canAcceptIssue(get())).toBe(false)

    store.chooseRightLocation('cont', null)
    expect(get().anchors?.some(a => a.right || a.kept)).toBe(false)
    expect(canAcceptIssue(get())).toBe(true)
  })

  it('recounts an issue: fresh occurrences, count and title replace the old ones', async () => {
    const stored = {
      id: 'rep', run_id: 'rev_test', chapter: 'chapters/01.md', kind: 'chapter', origin: 'mechanical', category: 'repetition',
      title: 'Repeated word: “lamp” ×5', diagnosis: '“lamp” appears 5 times.', status: 'pending',
      metric: { kind: 'word', text: 'lamp', count: 5, threshold: 5 },
      anchors: [
        { file: 'chapters/01.md', prefix: 'The ', exact_quote: 'lamp', suffix: ' turned', role: 'primary' },
        { file: 'chapters/01.md', prefix: 'one ', exact_quote: 'lamp', suffix: ' more', role: 'occurrence', kept: true },
      ],
    }
    const fetchMock = vi.fn().mockResolvedValue(okJson({
      issue: stored, flagged: true, count: 5, previous_count: 6, threshold: 5, note: 'Recounted: 6 → 5 uses, flagged at 5.',
    }))
    globalThis.fetch = fetchMock
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    const old = [0, 1, 2].map(i => ({ file: 'chapters/01.md', prefix: `p${i} `, exactQuote: 'lamp', suffix: ` s${i}`, role: (i ? 'occurrence' : 'primary') as 'primary' | 'occurrence', range: { from: i * 10 + 1, to: i * 10 + 5 } }))
    store.addIssues([runIssue('rep', { kind: 'chapter', origin: 'mechanical', anchors: old, range: { from: 1, to: 5 }, suggested_replacement: '' })])
    store.selectIssueLocation('rep', 2)

    const result = await recountIssue('rev_test', 'rep')
    expect(String(fetchMock.mock.calls[0][0])).toContain('/runs/rev_test/issues/rep/recount')
    expect(result).toMatchObject({ flagged: true, count: 5, previousCount: 6, threshold: 5 })
    useReviewIssueStore.getState().applyRecount(result.issue!)

    const issue = useReviewIssueStore.getState().issues.find(i => i.id === 'rep')!
    expect(issue.anchors?.map(a => [a.prefix, a.kept ?? false, a.range ?? null])).toEqual([['The ', false, null], ['one ', true, null]])
    expect(issue).toMatchObject({ title: 'Repeated word: “lamp” ×5', prefix: 'The ', range: null, metricInfo: { kind: 'word', count: 5, threshold: 5 } })
    expect(useReviewIssueStore.getState().selectedAnchorIndex).toBe(0)
  })

  it('does not PATCH issues that have no backend run', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock
    const store = useReviewIssueStore.getState()
    store.setIssues([runIssue('local', { runId: null })])
    store.resolveIssue('local', 'dismissed')
    await vi.advanceTimersByTimeAsync(PATCH_DEBOUNCE_MS * 2)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(useReviewIssueStore.getState().issues[0].status).toBe('dismissed')
  })

  it('routes held placements to the Held list and does not cap a backend run', () => {
    const store = useReviewIssueStore.getState()
    store.setMaxIssues(2)
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addIssues([runIssue('q1'), runIssue('q2'), runIssue('q3'), runIssue('h1', { placement: 'held' })])

    const state = useReviewIssueStore.getState()
    expect(state.issues.map(i => i.id)).toEqual(['q1', 'q2', 'q3'])
    expect(state.held.map(i => i.id)).toEqual(['h1'])
  })

  it('moves the legacy span and anchors[0] together when a regenerated suggestion covers new words', () => {
    const store = useReviewIssueStore.getState()
    store.setIssues([runIssue('a', { runId: null })])
    store.addSuggestionVersion('a', { suggested_replacement: 'new', prefix: 'X ', exact_quote: 'wider quote', suffix: ' Y', source: 'regenerate' })
    const issue = useReviewIssueStore.getState().issues[0]
    expect(issue.exact_quote).toBe('wider quote')
    expect(issue.anchors?.[0]).toMatchObject({ prefix: 'X ', exactQuote: 'wider quote', suffix: ' Y' })
  })

  it('leaves a finding held when Promote is not available yet (501)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 501, json: async () => ({ detail: 'Not implemented' }) })
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addHeld([runIssue('h1', { placement: 'held' })])

    const outcome = await useReviewIssueStore.getState().promoteHeld('h1')

    expect(outcome.status).toBe('not_available')
    expect(useReviewIssueStore.getState().held.map(i => i.id)).toEqual(['h1'])
    expect(useReviewIssueStore.getState().issues).toHaveLength(0)
    expect(useReviewIssueStore.getState().promotingIds).toEqual({})
  })

  const promoteStream = (id: string, complete: string) => ({
    ok: true,
    status: 200,
    text: async () => `data: {"status":"issues","issues":[{"id":"${id}","exact_quote":"quote ${id}"}]}\n\ndata: ${complete}\n`,
  })

  it('moves a finding into the queue when no suggestion was written, as the backend does', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(promoteStream('h1', '{"status":"complete","written":false,"note":null}'))
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addHeld([runIssue('h1', { placement: 'held' })])

    expect(await useReviewIssueStore.getState().promoteHeld('h1')).toEqual({ status: 'promoted' })
    expect(useReviewIssueStore.getState().held).toHaveLength(0)
    expect(useReviewIssueStore.getState().issues.map(i => i.id)).toEqual(['h1'])
  })

  it('passes on why a suggestion is missing, and Promote top 5 carries on past it', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) =>
      promoteStream(url.includes('/h1/') ? 'h1' : 'h2', '{"status":"complete","written":false,"note":"Could not write it."}')
    )
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addHeld([runIssue('h1', { placement: 'held' }), runIssue('h2', { placement: 'held' })])

    const outcome = await useReviewIssueStore.getState().promoteNextHeld(5)

    expect(outcome).toEqual({ status: 'promoted', promoted: 2, message: 'Could not write it.' })
    expect(useReviewIssueStore.getState().held).toHaveLength(0)
  })

  it('refreshes an out-of-date Held list when the backend has already moved the finding', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) =>
      url.includes('/promote')
        ? { ok: false, status: 404, json: async () => ({ detail: 'Held finding not found.' }) }
        : okJson({
            run: { run_id: 'rev_test', target: 'chapters/01.md', tier: 'agent', notes: [] },
            issues: [{ id: 'h1', exact_quote: 'quote h1' }],
            held: [],
          })
    )
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addHeld([runIssue('h1', { placement: 'held' })])

    expect(await useReviewIssueStore.getState().promoteHeld('h1')).toEqual({ status: 'promoted' })
    expect(useReviewIssueStore.getState().held).toHaveLength(0)
    expect(useReviewIssueStore.getState().issues.map(i => i.id)).toEqual(['h1'])
  })

  it('shows the backend message when promote fails with an HTTP error (I8)', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) =>
      url.includes('/promote')
        ? { ok: false, status: 404, json: async () => ({ detail: 'Template not found' }) }
        : okJson({
            run: { run_id: 'rev_test', target: 'chapters/01.md', tier: 'agent', notes: [] },
            issues: [],
            held: [{ id: 'h1', exact_quote: 'quote h1' }],
          })
    )
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addHeld([runIssue('h1', { placement: 'held' })])

    expect(await useReviewIssueStore.getState().promoteHeld('h1')).toEqual({ status: 'failed', message: 'Template not found' })
  })

  it('says the review is gone and unlinks its findings when the run was deleted', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({ detail: 'Review run or issue not found.' }) })
    globalThis.fetch = fetchMock
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_deleted', tier: 'agent', notes: [], template: null })
    store.addIssues([runIssue('q1', { runId: 'rev_deleted' })])
    store.addHeld([runIssue('h1', { placement: 'held', runId: 'rev_deleted' })])

    const first = await useReviewIssueStore.getState().promoteHeld('h1')

    expect(first).toEqual({ status: 'failed', message: expect.stringContaining('no longer exists') })
    const state = useReviewIssueStore.getState()
    expect(state.activeRunId).toBeNull()
    expect([...state.issues, ...state.held].map(i => [i.id, i.runId])).toEqual([['q1', null], ['h1', null]])

    fetchMock.mockClear()
    state.resolveIssue('q1', 'dismissed')
    await useReviewIssueStore.getState().flushIssuePatches()
    const second = await useReviewIssueStore.getState().promoteHeld('h1')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(second).toEqual({ status: 'failed', message: expect.stringContaining("isn't saved") })
  })

  it('merges a Continue stream without resetting the run (m1)', async () => {
    const body =
      'data: {"status":"run","run_id":"rev_test"}\n\n' +
      'data: {"status":"issues","issues":[{"id":"n1","exact_quote":"new one","suggested_replacement":"x"}]}\n\n' +
      'data: {"status":"held","held":[{"id":"n2","exact_quote":"held one"}]}\n\n' +
      'data: {"status":"complete"}\n\n'
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body))
          controller.close()
        },
      }),
    })
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addIssues([runIssue('a')])

    const outcome = await useReviewIssueStore.getState().continueRun('rev_test')

    expect(outcome.status).toBe('done')
    const state = useReviewIssueStore.getState()
    expect(state.issues.map(i => i.id)).toEqual(['a', 'n1'])
    expect(state.held.map(i => i.id)).toEqual(['n2'])
    expect(state.activeRunId).toBe('rev_test')
    expect(state.continuingRunId).toBeNull()
  })

  it('moves a promoted finding into the queue', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => 'data: {"status":"issues","issues":[{"id":"h1","exact_quote":"quote h1","suggested_replacement":"written"}]}\n\n',
    })
    const store = useReviewIssueStore.getState()
    store.beginRun({ runId: 'rev_test', tier: 'agent', notes: [], template: null })
    store.addHeld([runIssue('h1', { placement: 'held' }), runIssue('h2', { placement: 'held' })])

    const outcome = await useReviewIssueStore.getState().promoteHeld('h1')

    expect(outcome.status).toBe('promoted')
    expect(useReviewIssueStore.getState().held.map(i => i.id)).toEqual(['h2'])
    expect(useReviewIssueStore.getState().issues[0]).toMatchObject({ id: 'h1', placement: 'queue', suggested_replacement: 'written', runId: 'rev_test' })
  })

  it('loads a run from the backend into the queue, Held list and letter', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      okJson({
        run: { run_id: 'rev_load', target: 'chapters/01.md', tier: 'chunked', notes: ['Reviewed in 3 chunks.'] },
        summary_markdown: '## Verdict\nStrong.',
        issues: [{ id: 'a', exact_quote: 'q' }],
        held: [{ id: 'b', exact_quote: 'r' }],
      })
    )
    const ok = await useReviewIssueStore.getState().loadRun('rev_load')
    const state = useReviewIssueStore.getState()
    expect(ok).toBe(true)
    expect(state.activeRunId).toBe('rev_load')
    expect(state.runTier).toBe('chunked')
    expect(state.runNotes).toEqual(['Reviewed in 3 chunks.'])
    expect(state.summaryMarkdown).toBe('## Verdict\nStrong.')
    expect(state.issues.map(i => i.id)).toEqual(['a'])
    expect(state.held.map(i => i.id)).toEqual(['b'])
  })

  it('forgets an open run that the backend no longer has', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({ detail: 'Run not found' }) })
    useReviewIssueStore.setState({ activeRunId: 'rev_gone' })
    const ok = await useReviewIssueStore.getState().loadRun('rev_gone')
    expect(ok).toBe(false)
    expect(useReviewIssueStore.getState().activeRunId).toBeNull()
  })

  it('verifyRunSaved updates runNotes from backend metadata', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      okJson({
        run: { run_id: 'rev_notes', target: 'chapters/01.md', status: 'stopped', notes: ['Watchdog stopped.'] },
        issues: [],
        held: [],
      })
    )
    useReviewIssueStore.setState({ activeRunId: 'rev_notes', runNotes: [] })
    const ok = await useReviewIssueStore.getState().verifyRunSaved('rev_notes')
    expect(ok).toBe(true)
    expect(useReviewIssueStore.getState().runNotes).toEqual(['Watchdog stopped.'])
    expect(useReviewIssueStore.getState().runMeta?.status).toBe('stopped')
  })

  it('loadRun resets selectedCategory to all', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      okJson({
        run: { run_id: 'rev_cat', target: 'chapters/01.md', status: 'complete', notes: [] },
        issues: [],
        held: [],
      })
    )
    useReviewIssueStore.setState({ selectedCategory: 'continuity' })
    await useReviewIssueStore.getState().loadRun('rev_cat')
    expect(useReviewIssueStore.getState().selectedCategory).toBe('all')
  })
})

describe('suggestions written one by one', () => {
  const CH = 'chapters/ch1.md'
  const raw = (extra: Record<string, unknown> = {}) => ({
    id: 'w1', run_id: 'rev_w', chapter: CH, exact_quote: 'She was afraid. ', prefix: '', suffix: '', suggested_replacement: '', ...extra,
  })
  const load = (extra: Record<string, unknown> = {}) => {
    useReviewIssueStore.setState({ issues: [issueFromApi(raw(extra))!], activeRunId: 'rev_w', revisionStatus: {}, selectedIssueId: null })
  }
  const store = () => useReviewIssueStore.getState()
  const issue = () => store().issues[0]

  afterEach(() => {
    vi.unstubAllGlobals()
    useReviewIssueStore.setState({ issues: [], activeRunId: null, revisionStatus: {}, selectedIssueId: null })
  })

  it('fills an issue in when its suggestion arrives, and keeps what the author did meanwhile', () => {
    load()
    applyReviewRunEvent('suggestions', { issue_ids: ['w1', 'w2'] }, CH)
    expect(store().revisionStatus).toEqual({ w1: 'write', w2: 'write' })
    store().resolveIssue('w1', 'dismissed')
    applyReviewRunEvent('suggestion', { issue_id: 'w1', issue: raw({ suggestion_action: 'cut', status: 'pending' }) }, CH)
    expect(issue()).toMatchObject({ suggestionAction: 'cut', status: 'dismissed' })
    applyReviewRunEvent('suggestion', { issue_id: 'w2', issue: null }, CH)
    expect(store().revisionStatus).toEqual({})
  })

  it("does not replace the author's own wording with a late suggestion", () => {
    load()
    store().startWriting(['w1'])
    store().updateIssueReplacement('w1', 'Mine.')
    store().finishWriting('w1', issueFromApi(raw({ suggested_replacement: 'Theirs.' })))
    expect(issue().suggested_replacement).toBe('Mine.')
    expect(store().revisionStatus).toEqual({})
  })

  it('leaves nothing marked as being written when the review ends, but keeps a Regenerate in flight', () => {
    load()
    store().startWriting(['w1'])
    store().setRevisionStatus('other', 'regenerate')
    store().stopWriting()
    expect(store().revisionStatus).toEqual({ other: 'regenerate' })
  })

  it('moves an issue the author opens to the front, once', () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{"moved": true}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    load()
    store().startWriting(['w1'])
    store().setSelectedIssueId('w1')
    store().setSelectedIssueId('w1')
    const calls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/prioritize'))
    expect(calls.map(([url]) => String(url).replace(/^.*\/api/, '/api'))).toEqual(['/api/assist/review/runs/rev_w/issues/w1/prioritize'])
  })

  it('steps between a cut and other wordings with their action', () => {
    load({
      suggestion_action: 'cut', suggestion_reason: 'Repeats.',
      alternatives: [{ prefix: '', exact_quote: 'afraid', suffix: '.', suggested_replacement: 'cold' }],
    })
    expect(issue().history?.map(v => v.action)).toEqual(['cut', undefined])
    store().selectSuggestionVersion('w1', 1)
    expect(issue()).toMatchObject({ suggestionAction: 'replace', suggested_replacement: 'cold', exact_quote: 'afraid' })
    store().selectSuggestionVersion('w1', 0)
    expect(issue()).toMatchObject({ suggestionAction: 'cut', suggestionReason: 'Repeats.', suggested_replacement: '' })
  })

  it('reads an older run as replacements', () => {
    load({ suggested_replacement: 'She shook. ' })
    expect(issue().suggestionAction).toBeUndefined()
    expect(canAcceptIssue(issue())).toBe(true)
    store().addSuggestionVersion('w1', { suggested_replacement: 'New.', prefix: '', exact_quote: 'She', suffix: '', source: 'regenerate' })
    expect(issue().suggestionAction).toBeUndefined()
  })
})
