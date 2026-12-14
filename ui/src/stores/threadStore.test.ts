import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_OPEN_TABS, QUEUE_VIEW, applyThreadEvent, emptyThread, readStoredDrafts, readStoredTabs, useThreadStore, withTab, type ThreadState } from './threadStore'
import { useReviewIssueStore, type ReviewIssue } from './reviewIssueStore'
import type { ThreadTurn } from '../lib/reviewThreadApi'
import { useEditorStore } from './editorStore'
import { isWritingTurnActive } from '../lib/aiRunGuard'

const TURN: ThreadTurn = {
  turn: 1,
  id: 't1',
  issueId: 'iss_1',
  at: '2026-12-08T10:00:00Z',
  mode: 'discuss',
  message: 'Why?',
  selectedText: null,
  reply: 'Because.',
  status: 'ok',
  note: null,
  tier: 'whole',
  logId: null,
  writtenPaths: [],
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
}

function sseResponse(events: Record<string, unknown>[]) {
  const bytes = new TextEncoder().encode(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''))
  let sent = false
  return {
    ok: true,
    status: 200,
    body: { getReader: () => ({ read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: bytes })) }) },
  }
}

function issue(id: string): ReviewIssue {
  return {
    id,
    chapter: 'ch1.md',
    category: 'continuity',
    diagnosis: '',
    prefix: '',
    exact_quote: 'q',
    suffix: '',
    suggested_replacement: '',
    status: 'pending',
    runId: 'r1',
    range: { from: 3, to: 9 },
  }
}

describe('applyThreadEvent', () => {
  it('accumulates a streaming reply and clears it when the turn is stored', () => {
    let t: ThreadState = { ...emptyThread(), running: true, pending: { message: 'Why?', selectedText: null } }
    t = applyThreadEvent(t, { kind: 'start', issueId: 'iss_1', threadId: 'thr_r1__iss_1', turn: 1 })
    t = applyThreadEvent(t, { kind: 'queued', position: 1, message: '' })
    expect(t.status).toContain('1 ahead')
    t = applyThreadEvent(t, { kind: 'chunk', text: 'Be' })
    t = applyThreadEvent(t, { kind: 'chunk', text: 'cause.' })
    expect(t.streamText).toBe('Because.')
    expect(t.status).toBeNull()
    t = applyThreadEvent(t, { kind: 'done', issueId: 'iss_1', turn: TURN, issue: null })
    expect(t.threadId).toBe('thr_r1__iss_1')
    expect(t.turns).toEqual([TURN])
    expect(t.pending).toBeNull()
    expect(t.streamText).toBe('')
  })

  it('keeps one entry per running tool and records warnings', () => {
    let t = emptyThread()
    t = applyThreadEvent(t, { kind: 'tool', name: 'Read', detail: 'a.md', state: 'running' })
    t = applyThreadEvent(t, { kind: 'tool', name: 'Read', detail: 'a.md', state: 'done' })
    expect(t.tools).toHaveLength(1)
    t = applyThreadEvent(t, { kind: 'write_warning', paths: ['ch1.md'], message: '' })
    expect(t.warning).toContain('ch1.md')
  })
})

describe('withTab', () => {
  it('drops the oldest idle tab past the cap, never a running one', () => {
    const tabs = Array.from({ length: MAX_OPEN_TABS }, (_, i) => `t${i}`)
    expect(withTab(tabs, 'new', id => id === 't0')).toEqual(['t0', 't2', 't3', 't4', 'new'])
    expect(withTab(tabs, 't3', () => false)).toBe(tabs)
  })
})

describe('useThreadStore', () => {
  beforeEach(() => {
    localStorage.clear()
    useReviewIssueStore.setState({ activeRunId: null, activeWorkspaceKey: 'ws', issues: [] })
    useThreadStore.getState().bindRun(null, null)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('follows the review store run and restores open tabs from localStorage', () => {
    localStorage.setItem('margin-review-threads::ws::r1', JSON.stringify({ openTabs: ['iss_1', 'general'], activeView: 'general' }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ turns: [] })))
    useReviewIssueStore.setState({ activeRunId: 'r1' })
    const state = useThreadStore.getState()
    expect(state.runId).toBe('r1')
    expect(state.openTabs).toEqual(['iss_1', 'general'])
    expect(state.activeView).toBe('general')
  })

  it('keeps each thread\'s unsent draft across switches, run changes and restarts', () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ turns: [] })))
    useReviewIssueStore.setState({ activeRunId: 'r1' })
    const store = useThreadStore.getState()
    store.setDraft('iss_1', 'Half-written question')
    store.setDraft('general', 'Another')
    store.setView('general')
    expect(useThreadStore.getState().drafts).toEqual({ iss_1: 'Half-written question', general: 'Another' })
    expect(readStoredDrafts('ws', 'r1')).toEqual({ iss_1: 'Half-written question', general: 'Another' })

    // Another run has its own drafts; coming back restores these (as after a restart)
    useReviewIssueStore.setState({ activeRunId: 'r2' })
    expect(useThreadStore.getState().drafts).toEqual({})
    useReviewIssueStore.setState({ activeRunId: 'r1' })
    expect(useThreadStore.getState().drafts.iss_1).toBe('Half-written question')

    // Emptying a draft forgets it
    useThreadStore.getState().setDraft('iss_1', '')
    expect(readStoredDrafts('ws', 'r1')).toEqual({ general: 'Another' })
  })

  it('ignores stored drafts that are not text', () => {
    localStorage.setItem('margin-review-thread-drafts::ws::r3', JSON.stringify({ a: 'kept', b: 7, c: '' }))
    expect(readStoredDrafts('ws', 'r3')).toEqual({ a: 'kept' })
    localStorage.setItem('margin-review-thread-drafts::ws::r4', 'not json')
    expect(readStoredDrafts('ws', 'r4')).toEqual({})
  })

  it('ignores a stored view that is not an open tab', () => {
    localStorage.setItem('margin-review-threads::ws::r2', JSON.stringify({ openTabs: ['a'], activeView: 'b' }))
    expect(readStoredTabs('ws', 'r2')).toEqual({ openTabs: ['a'], activeView: QUEUE_VIEW })
  })

  it('opens a thread, loads its turns and persists the tab', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ run_id: 'r1', issue_id: 'iss_1', session_id: 'thr_r1__iss_1', turns: [{ turn: 1, reply: 'x' }] }))
    vi.stubGlobal('fetch', fetchMock)
    useReviewIssueStore.setState({ activeRunId: 'r1' })
    useThreadStore.getState().openThread('iss_1', { selectedText: 'kneeling' })
    expect(useThreadStore.getState().activeView).toBe('iss_1')
    expect(useThreadStore.getState().selections.iss_1).toBe('kneeling')
    await vi.waitFor(() => expect(useThreadStore.getState().threads.iss_1?.loaded).toBe(true))
    expect(useThreadStore.getState().threads.iss_1.turns).toHaveLength(1)
    expect(JSON.parse(localStorage.getItem('margin-review-threads::ws::r1') ?? '{}').openTabs).toEqual(['iss_1'])
    useThreadStore.getState().closeTab('iss_1')
    expect(useThreadStore.getState().activeView).toBe(QUEUE_VIEW)
  })

  it('sends a Discuss turn, updates the issue and badges a hidden tab', async () => {
    const stored = { turn: 1, id: 't1', issue_id: 'iss_1', message: 'Why?', reply: 'Because.', status: 'ok', mode: 'discuss' }
    const fetchMock = vi.fn((url: string, _init?: RequestInit) => {
      void _init
      if (url.endsWith('/thread')) {
        return Promise.resolve(sseResponse([
          { status: 'thread_start', issue_id: 'iss_1', thread_id: 'thr_r1__iss_1', turn: 1 },
          { status: 'chunk', chunk: 'Because.' },
          { status: 'thread_done', issue_id: 'iss_1', turn: stored, issue: { id: 'iss_1', chapter: 'ch1.md', exact_quote: 'q', status: 'in_discussion', thread_id: 'thr_r1__iss_1' } },
        ]))
      }
      return Promise.resolve(jsonResponse({ turns: [stored], session_id: 'thr_r1__iss_1' }))
    })
    vi.stubGlobal('fetch', fetchMock)
    useReviewIssueStore.setState({ activeRunId: 'r1', issues: [issue('iss_1')] })
    useThreadStore.getState().openThread('iss_1', { selectedText: 'kneeling' })
    useThreadStore.getState().setView(QUEUE_VIEW)

    const ok = await useThreadStore.getState().sendTurn('iss_1', '  Why?  ')
    expect(ok).toBe(true)
    const body = JSON.parse(String(fetchMock.mock.calls.find(c => c[0].endsWith('/thread'))?.[1]?.body ?? '{}'))
    expect(body).toMatchObject({ run_id: 'r1', issue_id: 'iss_1', message: 'Why?', mode: 'discuss', selected_text: 'kneeling' })
    const thread = useThreadStore.getState().threads.iss_1
    expect(thread.running).toBe(false)
    expect(thread.unseen).toBe(1)
    expect(useThreadStore.getState().selections.iss_1).toBeNull()
    const updated = useReviewIssueStore.getState().issues[0]
    expect(updated.status).toBe('in_discussion')
    expect(updated.threadId).toBe('thr_r1__iss_1')
    // The local range survives the server copy
    expect(updated.range).toEqual({ from: 3, to: 9 })
  })

  it('keeps the error when the stream fails', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => url.endsWith('/thread')
      ? Promise.resolve({ ok: false, status: 409, json: async () => ({ detail: 'This thread is already answering.' }) })
      : Promise.resolve(jsonResponse({ turns: [] }))))
    useReviewIssueStore.setState({ activeRunId: 'r1', issues: [issue('iss_1')] })
    const ok = await useThreadStore.getState().sendTurn('iss_1', 'hi')
    expect(ok).toBe(false)
    expect(useThreadStore.getState().threads.iss_1.error).toBe('This thread is already answering.')
  })

  it('does nothing without a run or a message', async () => {
    expect(await useThreadStore.getState().sendTurn('iss_1', 'hi')).toBe(false)
    useReviewIssueStore.setState({ activeRunId: 'r1' })
    expect(await useThreadStore.getState().sendTurn('iss_1', '   ')).toBe(false)
  })

  it('holds autosaves during a Propose turn and saves the merged text once the changeset is folded in', async () => {
    const manifest = { id: 'cs_1', run_id: 'r1', issue_id: 'iss_1', turn: 1, mode: 'propose', status: 'pending', files: [{ path: 'ch1.md', status: 'modified' }] }
    const stored = { turn: 1, id: 't1', issue_id: 'iss_1', message: 'Fix it', reply: 'Done.', status: 'ok', mode: 'propose' }
    const puts: { body: string; heldAtPut: boolean }[] = []
    let heldDuringStream = false
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/thread')) {
        heldDuringStream = isWritingTurnActive()
        return Promise.resolve(sseResponse([
          { status: 'thread_start', issue_id: 'iss_1', thread_id: 'thr_r1__iss_1', turn: 1 },
          { status: 'changeset', changeset: manifest },
          { status: 'thread_done', issue_id: 'iss_1', turn: stored },
        ]))
      }
      if (url.includes('/changesets/cs_1')) {
        return Promise.resolve(jsonResponse({ run_id: 'r1', manifest, files: [{ path: 'ch1.md', status: 'modified', before: 'Old line.', after: 'New line.', current: 'New line.' }] }))
      }
      if (init?.method === 'PUT') {
        puts.push({ body: String(init.body), heldAtPut: isWritingTurnActive() })
        return Promise.resolve(jsonResponse({}))
      }
      return Promise.resolve(jsonResponse({ turns: [stored], session_id: 'thr_r1__iss_1' }))
    })
    vi.stubGlobal('fetch', fetchMock)
    useEditorStore.setState({
      currentFilePath: 'ch1.md',
      content: 'Old line.\n\nTyped while the turn ran.',
      editor: null,
      aiRun: null,
      aiPendingEdit: null,
      isDocumentLoading: false,
      openedFiles: [{ name: 'ch1.md', path: 'ch1.md', content: 'Old line.', originalContent: 'Old line.' }],
    })
    useReviewIssueStore.setState({ activeRunId: 'r1', issues: [issue('iss_1')] })

    expect(await useThreadStore.getState().sendTurn('iss_1', 'Fix it', 'propose')).toBe(true)
    expect(heldDuringStream).toBe(true)
    expect(isWritingTurnActive()).toBe(false)
    // The editor holds the turn's edit with the typing merged in, and only then is it saved
    expect(useEditorStore.getState().content).toBe('New line.\n\nTyped while the turn ran.')
    await vi.waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0].heldAtPut).toBe(false)
    expect(JSON.parse(puts[0].body).content).toBe('New line.\n\nTyped while the turn ran.')
  })

  it('does not hold saves for a Discuss turn', async () => {
    let held = true
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.endsWith('/thread')) {
        held = isWritingTurnActive()
        return Promise.resolve(sseResponse([{ status: 'thread_done', issue_id: 'iss_1', turn: { turn: 1, reply: 'ok', status: 'ok' } }]))
      }
      return Promise.resolve(jsonResponse({ turns: [] }))
    }))
    useReviewIssueStore.setState({ activeRunId: 'r1', issues: [issue('iss_1')] })
    await useThreadStore.getState().sendTurn('iss_1', 'Why?')
    expect(held).toBe(false)
  })
})

describe("an issue's status after its own thread's proposals are decided", () => {
  type Status = 'pending' | 'accepted' | 'rejected' | 'superseded' | 'partial'
  // The fix keeps the issue's quote ('q') and changes the text around it
  const change = (id: string, turn: number, status: Status, hunks: Status[] = [status]) => ({
    id, run_id: 'r1', issue_id: 'iss_1', turn, mode: 'propose', status,
    files: [{
      path: 'ch1.md', status, kind: 'modified',
      hunks: hunks.map((s, i) => ({ id: `h${i}`, op: 'replace', status: s, before_text: 'a', after_text: 'b' })),
    }],
  })
  type Change = ReturnType<typeof change>

  let server: Change[]
  let resolved: Change
  const statusOf = () => useReviewIssueStore.getState().issues[0].status

  const start = async (initial: Change[], status: ReviewIssue['status'] = 'in_discussion') => {
    server = initial
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.includes('/resolve')) {
        server = server.map(c => (c.id === resolved.id ? resolved : c))
        return Promise.resolve(jsonResponse({ run_id: 'r1', manifest: resolved, updated_files: [] }))
      }
      if (url.includes('/runs/r1/changesets')) return Promise.resolve(jsonResponse({ changesets: server }))
      if (url.includes('/changesets/')) {
        return Promise.resolve(jsonResponse({ run_id: 'r1', manifest: resolved, files: [{ path: 'ch1.md', status: 'accepted', before: 'a q', after: 'b q', current: 'b q' }] }))
      }
      return Promise.resolve(jsonResponse({}))
    }))
    useReviewIssueStore.setState({ activeRunId: 'r1', issues: [{ ...issue('iss_1'), status }] })
    await useThreadStore.getState().loadChangesets()
  }
  const decide = async (next: Change, accept: boolean) => {
    resolved = next
    await useThreadStore.getState().resolveChangeset(next.id, { accept })
  }

  it('is applied once the second proposal is accepted, with the first one superseded and the quote still in the text', async () => {
    await start([change('cs_1', 1, 'superseded'), change('cs_2', 2, 'pending')])
    await decide(change('cs_2', 2, 'accepted'), true)
    expect(statusOf()).toBe('applied')
  })

  it('stays in discussion while part of the proposal is undecided', async () => {
    await start([change('cs_1', 1, 'pending', ['pending', 'pending'])])
    await decide(change('cs_1', 1, 'partial', ['accepted', 'pending']), true)
    expect(statusOf()).toBe('in_discussion')
    // The last one is rejected: the proposal is decided and something was accepted
    await decide(change('cs_1', 1, 'partial', ['accepted', 'rejected']), false)
    expect(statusOf()).toBe('applied')
  })

  it('stays in discussion when the proposal is rejected, and goes back to it when an accepted one is reverted', async () => {
    await start([change('cs_1', 1, 'pending')])
    await decide(change('cs_1', 1, 'rejected'), false)
    expect(statusOf()).toBe('in_discussion')
    await decide(change('cs_1', 1, 'accepted'), true)
    expect(statusOf()).toBe('applied')
    await decide(change('cs_1', 1, 'rejected'), false)
    expect(statusOf()).toBe('in_discussion')
  })

  it('keeps an issue the author already resolved', async () => {
    await start([change('cs_1', 1, 'pending')], 'resolved')
    await decide(change('cs_1', 1, 'accepted'), true)
    expect(statusOf()).toBe('resolved')
  })

  it('is applied after an auto-accepted Apply turn, though the turn reports the issue as in discussion', async () => {
    const accepted = change('cs_1', 1, 'accepted')
    const serverIssue = { id: 'iss_1', chapter: 'ch1.md', exact_quote: 'q', status: 'in_discussion' }
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.endsWith('/thread')) {
        return Promise.resolve(sseResponse([
          { status: 'changeset', changeset: accepted },
          { status: 'thread_done', issue_id: 'iss_1', turn: { turn: 1, reply: 'ok', status: 'ok' }, issue: serverIssue },
        ]))
      }
      if (url.includes('/runs/r1/changesets')) return Promise.resolve(jsonResponse({ changesets: [accepted] }))
      if (url.includes('/changesets/')) {
        return Promise.resolve(jsonResponse({ run_id: 'r1', manifest: accepted, files: [{ path: 'ch1.md', status: 'accepted', before: 'a q', after: 'b q', current: 'b q' }] }))
      }
      return Promise.resolve(jsonResponse({ turns: [] }))
    }))
    useReviewIssueStore.setState({ activeRunId: 'r1', issues: [issue('iss_1')] })
    await useThreadStore.getState().sendTurn('iss_1', 'Fix it', 'apply')
    expect(statusOf()).toBe('applied')
  })
})

describe('reviewStore thread actions', () => {
  beforeEach(() => {
    localStorage.clear()
    useReviewIssueStore.setState({ activeRunId: null, activeWorkspaceKey: 'ws', issues: [issue('iss_1')] })
  })

  it('resolves with a note', () => {
    useReviewIssueStore.getState().resolveIssueWithNote('iss_1', '  Fixed by moving the scene ')
    const updated = useReviewIssueStore.getState().issues[0]
    expect(updated.status).toBe('resolved')
    expect(updated.resolution?.note).toBe('Fixed by moving the scene')
    expect(updated.resolution?.changesetIds).toEqual([])
  })

  it('adds a new server issue that is not in the queue yet', () => {
    useReviewIssueStore.getState().applyServerIssue({ ...issue('iss_new'), origin: 'author', kind: 'passage' })
    expect(useReviewIssueStore.getState().issues.map(i => i.id)).toEqual(['iss_1', 'iss_new'])
  })
})
