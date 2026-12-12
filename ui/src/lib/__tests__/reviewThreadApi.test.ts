import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIssueFromSelection, getThread, listThreads, partHashes, reassembleLoggedPrompts, reassemblePrompt, sendThreadTurn, threadEventFromSSE, turnFromApi, type ThreadEvent } from '../reviewThreadApi'
import { ReviewApiError } from '../reviewApi'

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

function sseResponse(events: Record<string, unknown>[]) {
  const text = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')
  const bytes = new TextEncoder().encode(text)
  let sent = false
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined }
          sent = true
          return { done: false, value: bytes }
        },
      }),
    },
  }
}

const RAW_TURN = {
  turn: 2,
  id: 'turn_abc',
  issue_id: 'iss_1',
  at: '2026-12-08T10:00:00Z',
  mode: 'discuss',
  message: 'Is it Wednesday?',
  selected_text: 'kneeling on the runner',
  reply: 'Yes, so the runner cannot be there.',
  status: 'cut_short',
  note: 'finish=length',
  tier: 'windowed',
  log_id: 'log_9',
  written_paths: null,
}

describe('reviewThreadApi mapping', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('maps a stored turn to camelCase', () => {
    expect(turnFromApi(RAW_TURN)).toEqual({
      turn: 2,
      id: 'turn_abc',
      issueId: 'iss_1',
      at: '2026-12-08T10:00:00Z',
      mode: 'discuss',
      message: 'Is it Wednesday?',
      selectedText: 'kneeling on the runner',
      reply: 'Yes, so the runner cannot be there.',
      status: 'cut_short',
      note: 'finish=length',
      tier: 'windowed',
      logId: 'log_9',
      writtenPaths: [],
    })
  })

  it('rejects a turn without a number and defaults an unknown status to ok', () => {
    expect(turnFromApi({ reply: 'x' })).toBeNull()
    expect(turnFromApi({ turn: 1, status: 'weird' })?.status).toBe('ok')
  })

  it('parses SSE events, including the issue on thread_done', () => {
    expect(threadEventFromSSE('queued', { position: 2, message: 'Waiting' })).toEqual({ kind: 'queued', position: 2, message: 'Waiting' })
    expect(threadEventFromSSE('tool', { tool: 'Read', detail: 'ch1.md', state: 'running' })).toEqual({ kind: 'tool', name: 'Read', detail: 'ch1.md', state: 'running' })
    const done = threadEventFromSSE('thread_done', {
      issue_id: 'iss_1',
      turn: RAW_TURN,
      issue: { id: 'iss_1', chapter: 'ch1.md', status: 'in_discussion', thread_id: 'thr_r__iss_1', exact_quote: 'q' },
    })
    expect(done?.kind).toBe('done')
    if (done?.kind === 'done') {
      expect(done.issue?.status).toBe('in_discussion')
      expect(done.issue?.threadId).toBe('thr_r__iss_1')
      expect(done.turn?.turn).toBe(2)
    }
    expect(threadEventFromSSE('unknown_event', {})).toBeNull()
  })

  it('lists threads and reads one thread', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse([{ issue_id: 'iss_1', session_id: 's', turns: 3, last_at: 't', last_status: 'ok', running: true }]))
      .mockResolvedValueOnce(jsonResponse({ run_id: 'r1', issue_id: 'iss_1', session_id: 's', turns: [RAW_TURN], running: false }))
    vi.stubGlobal('fetch', fetchMock)
    const list = await listThreads('r1')
    expect(list).toEqual([{ issueId: 'iss_1', sessionId: 's', turns: 3, lastAt: 't', lastStatus: 'ok', running: true }])
    const detail = await getThread('r1', 'iss_1')
    expect(detail.turns).toHaveLength(1)
    expect(fetchMock.mock.calls[1][0]).toContain('/api/assist/review/runs/r1/threads/iss_1')
    // Every request carries a timeout signal
    expect(fetchMock.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal)
  })

  it('surfaces the server detail on failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ detail: 'Issue not found in this run.' }, 404)))
    await expect(getThread('r1', 'nope')).rejects.toMatchObject({ status: 404, message: 'Issue not found in this run.' })
    await expect(getThread('r1', 'nope')).rejects.toBeInstanceOf(ReviewApiError)
  })

  it('sends snake_case for a new issue from a selection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ issue: { id: 'iss_new', chapter: 'ch1.md', kind: 'passage', origin: 'author', exact_quote: 'q' } }))
    vi.stubGlobal('fetch', fetchMock)
    const issue = await createIssueFromSelection('r1', { file: 'ch1.md', prefix: 'p', exactQuote: 'q', suffix: 's', note: 'n', title: 't' })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ file: 'ch1.md', prefix: 'p', exact_quote: 'q', suffix: 's', note: 'n', title: 't' })
    expect(issue.origin).toBe('author')
    expect(issue.kind).toBe('passage')
  })

  it('streams a turn and posts the Discuss request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      { status: 'thread_start', issue_id: 'iss_1', thread_id: 'thr_r1__iss_1', turn: 1 },
      { status: 'chunk', chunk: 'Hello' },
      { status: 'thread_done', issue_id: 'iss_1', turn: { ...RAW_TURN, turn: 1, status: 'ok' } },
    ]))
    vi.stubGlobal('fetch', fetchMock)
    const events: ThreadEvent[] = []
    await sendThreadTurn({ runId: 'r1', issueId: 'iss_1', message: 'hi', mode: 'discuss', harness: 'none', content: 'text', activeFile: 'ch1.md' }, e => events.push(e))
    expect(events.map(e => e.kind)).toEqual(['start', 'chunk', 'done'])
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body).toMatchObject({ run_id: 'r1', issue_id: 'iss_1', message: 'hi', mode: 'discuss', harness: 'none', content: 'text', active_file: 'ch1.md' })
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
  })
})

describe('logged prompt parts (11.3)', () => {
  afterEach(() => vi.unstubAllGlobals())
  const A = '0123456789abcdef'
  const B = 'fedcba9876543210'
  const logged = `[[margin-part:briefing:${A}]]

[[margin-part:passage:${B}]]

Turn 3: why?

[[margin-part:briefing:${A}]]`

  it('finds each stored part once, in order', () => {
    expect(partHashes(logged)).toEqual([A, B])
    expect(partHashes('no markers [[margin-part:x:short]]')).toEqual([])
  })

  it('puts the parts back and marks a missing one', () => {
    const out = reassemblePrompt(logged, { [A]: 'BRIEF' })
    expect(out).toBe(`BRIEF

[passage part ${B} is no longer stored]

Turn 3: why?

BRIEF`)
  })

  it('fetches every part once from the run telemetry', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const hash = url.split('/').pop()
      return hash === B ? jsonResponse({ detail: 'gone' }, 404) : jsonResponse({ hash, text: `text-${hash}` })
    })
    vi.stubGlobal('fetch', fetchMock)
    const [system, user] = await reassembleLoggedPrompts('r1', ['plain system', logged])
    expect(system).toBe('plain system')
    expect(user).toContain(`text-${A}`)
    expect(user).toContain(`[passage part ${B} is no longer stored]`)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toContain(`/api/assist/review/runs/r1/telemetry/parts/${A}`)
  })
})
