import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isWritingTurnActive } from '../lib/aiRunGuard'
import { changeSourceFor } from './activeChangeSource'
import { planHarness, usePlanThreadStore } from './planThreadStore'
import { useSettingsStore } from './settingsStore'
import { useThreadStore } from './threadStore'

const ID = 'pln_0123456789ab'
const PLAN = 'plans/chapter-2-plan.md'
const META = { id: ID, title: 'The letter', docs: [PLAN], keep_updated: true, updated_at: '2026-12-01T10:00:00Z', running: false }
const TURN = { id: 't1', turn: 1, issue_id: 'general', at: '2026-12-01T10:00:00Z', mode: 'update', message: 'At dusk.', reply: 'Done.', status: 'ok', written_paths: [] }
const CHANGE = {
  id: 'cs_1', run_id: ID, issue_id: 'general', turn: 1, mode: 'update', status: 'pending', created_at: '',
  files: [{ path: PLAN, kind: 'modified', summary: '+1', hunks: [] }],
}

let streamed: Record<string, unknown>[] = []
let duringStream: () => void = () => {}
const requests: { url: string; method: string; body: Record<string, unknown> }[] = []

function sse() {
  const bytes = new TextEncoder().encode(streamed.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''))
  let sent = false
  return {
    ok: true,
    status: 200,
    body: { getReader: () => ({ read: async () => {
      duringStream()
      if (sent) return { done: true, value: undefined }
      sent = true
      return { done: false, value: bytes }
    } }) },
  }
}

function reply(url: string, method: string): unknown {
  if (url.endsWith('/api/plans')) return { plans: [{ path: PLAN, title: 'The letter', status: 'Exploring', words: 40, word_limit: 600, chapters: ['chapters/chapter-2.md'], to_redraft: ['chapters/chapter-2.md'] }] }
  if (url.endsWith('/threads')) return method === 'POST' ? META : { threads: [{ ...META, turns: 1 }] }
  if (url.includes('/changesets/')) return { ...CHANGE, files: [{ ...CHANGE.files[0], before: 'a', after: 'b', current: 'b' }] }
  return { ...META, turns: [TURN], changesets: [CHANGE] }
}

describe('planThreadStore', () => {
  beforeEach(() => {
    localStorage.clear()
    requests.length = 0
    streamed = []
    duringStream = () => {}
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      requests.push({ url, method, body: typeof init.body === 'string' ? JSON.parse(init.body) : {} })
      if (url.endsWith('/turn')) return sse()
      return { ok: true, status: 200, json: async () => reply(url, method) }
    }))
    useSettingsStore.setState({ settings: { default_harness: 'claude-code', linked_workspace_dir: 'C:\\Novels\\A' } as never })
  })

  afterEach(() => {
    useSettingsStore.setState({ settings: null })
    usePlanThreadStore.getState().bindWorkspace(null)
    vi.unstubAllGlobals()
  })

  const store = () => usePlanThreadStore.getState()

  it('opens the latest thread about a plan, and starts one only when there is none', async () => {
    await store().openPlan(PLAN)
    expect(requests.filter(r => r.method === 'POST')).toHaveLength(1)
    expect(store().runId).toBe(ID)
    store().closeThread()
    await store().openPlan(PLAN)
    expect(requests.filter(r => r.method === 'POST')).toHaveLength(1)
    expect(store().runId).toBe(ID)
  })

  it('drafts a chapter without a message, on an endpoint too, but needs a chapter', async () => {
    await store().startThread(PLAN)
    useSettingsStore.setState({ settings: { default_harness: 'none', linked_workspace_dir: 'C:\\Novels\\A' } as never })
    streamed = [{ status: 'thread_done', issue_id: 'general', turn: { ...TURN, mode: 'draft' } }]
    expect(await store().sendTurn(ID, 'Hello', 'update')).toBe(false)
    expect(await store().sendTurn(ID, '', 'draft')).toBe(false)
    expect(requests.some(r => r.url.endsWith('/turn'))).toBe(false)
    expect(await store().sendTurn(ID, '', 'draft', 'chapters/chapter-2.md')).toBe(true)
    expect(requests.find(r => r.url.endsWith('/turn'))?.body).toMatchObject({ mode: 'draft', harness: 'none', chapter: 'chapters/chapter-2.md' })
  })

  it('starts an interview without a message, and holds saves only while answers are written', async () => {
    await store().startThread(PLAN)
    const writing: boolean[] = []
    duringStream = () => writing.push(isWritingTurnActive())
    streamed = [{ status: 'thread_done', issue_id: 'general', turn: { ...TURN, mode: 'interview' } }]
    expect(await store().sendTurn(ID, '', 'interview')).toBe(true)
    expect(requests.find(r => r.url.endsWith('/turn'))?.body).toMatchObject({ mode: 'interview', message: '' })
    expect(writing.every(w => !w)).toBe(true)
    writing.length = 0
    expect(await store().sendTurn(ID, '1. Why?\nShe is afraid.', 'answers')).toBe(true)
    expect(writing.some(Boolean)).toBe(true)
  })

  it('sends an update turn, holds saves while it writes, and shows its change and warning', async () => {
    await store().startThread(PLAN)
    streamed = [
      { status: 'thread_start', session_id: 'x', turn: 1 },
      { status: 'changeset', changeset: CHANGE },
      { status: 'write_warning', paths: [PLAN], message: 'Contains placeholder text.' },
      { status: 'thread_done', issue_id: 'general', turn: { ...TURN, warning: 'Contains placeholder text.', changeset_ids: ['cs_1'] } },
    ]
    let held = false
    duringStream = () => { held = held || isWritingTurnActive() }
    store().setSelection(ID, 'the bell')
    expect(await store().sendTurn(ID, ' At dusk. ', 'update')).toBe(true)

    const sent = requests.find(r => r.url.endsWith('/turn'))
    expect(sent?.body).toMatchObject({ message: 'At dusk.', mode: 'update', harness: 'claude-code', selected_text: 'the bell' })
    expect(held).toBe(true)
    expect(isWritingTurnActive()).toBe(false)
    expect(store().changesets.cs_1.status).toBe('pending')
    const live = store().live[ID]
    expect(live.running).toBe(false)
    expect(live.turns[0].warning).toBe('Contains placeholder text.')
    expect(live.warning).toBeNull() // shown once, on the turn itself
    expect(store().selections[ID]).toBeNull()
  })

  it('does not hold saves for a discuss turn', async () => {
    await store().startThread(PLAN)
    let held = false
    duringStream = () => { held = held || isWritingTurnActive() }
    await store().sendTurn(ID, 'Why dusk?', 'discuss')
    expect(held).toBe(false)
  })

  it('sends nothing when an endpoint is selected', async () => {
    await store().startThread(PLAN)
    useSettingsStore.setState(s => ({ settings: { ...s.settings, default_harness: 'none' } as never }))
    expect(await store().sendTurn(ID, 'Hello', 'update')).toBe(false)
    expect(requests.some(r => r.url.endsWith('/turn'))).toBe(false)
    expect([planHarness('none'), planHarness(undefined), planHarness('codex')]).toEqual([null, null, 'codex'])
  })

  it('follows the linked folder: other plans, and its own unsent messages', async () => {
    const link = (dir: string) => useSettingsStore.setState(s => ({ settings: { ...s.settings, linked_workspace_dir: dir } as never }))
    await store().startThread(PLAN)
    store().setDraft(ID, 'half a thought')
    link('C:\\Novels\\B')
    expect(store()).toMatchObject({ workspaceKey: 'c:/novels/b', runId: null, plans: [], threads: [], drafts: {} })
    link('C:\\Novels\\A')
    expect(store().drafts).toEqual({ [ID]: 'half a thought' })
  })

  it('keeps the new thread when a listing read before it arrives late', async () => {
    let release: () => void = () => {}
    const late = new Promise<void>(resolve => { release = resolve })
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await late
      return { ok: true, status: 200, json: async () => ({ plans: [] }) } as Response
    }).mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ threads: [] }) }) as Response)
    const listing = store().loadList()
    await store().startThread(PLAN)
    release()
    await listing
    expect(store().threads.map(t => t.id)).toEqual([ID])
  })

  it('forgets a deleted thread and its draft', async () => {
    await store().startThread(PLAN, { draft: 'x' })
    expect(await store().deleteThread(ID)).toBe(true)
    expect(store()).toMatchObject({ runId: null, threads: [], drafts: {}, live: {} })
  })

  it('puts the checkbox back when the server refuses the change', async () => {
    await store().startThread(PLAN)
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ detail: 'Busy' }) } as Response)
    await store().updateThread(ID, { keepUpdated: false })
    expect(store().threads[0].keepUpdated).toBe(true)
  })

  describe('a review letter', () => {
    const letter = { reviewRun: 'rev_1', chapter: 'chapters/chapter-2.md' }

    it('is attached to the conversation about its chapter, and only goes along with Revise', async () => {
      expect(await store().openPlanWithLetter({ ...letter, chapter: 'chapters/chapter-9.md' })).toBe(false)
      expect(await store().openPlanWithLetter(letter)).toBe(true)
      expect(store().runId).toBe(ID)
      expect(store().letters[ID]).toEqual(letter)
      streamed = [{ status: 'thread_done', turn: { ...TURN, mode: 'revise' } }]
      expect(await store().sendTurn(ID, '', 'revise')).toBe(true)
      expect(requests.find(r => r.url.endsWith('/turn'))?.body).toMatchObject({ mode: 'revise', message: '', review_run: 'rev_1' })
      expect(store().letters[ID]).toBeUndefined()
    })

    it('stays attached when the turn did not finish', async () => {
      await store().openPlanWithLetter(letter)
      streamed = [{ status: 'thread_done', turn: { ...TURN, mode: 'revise', status: 'stopped' } }]
      await store().sendTurn(ID, '', 'revise')
      expect(store().letters[ID]).toEqual(letter)
    })
  })

  it('needs an agent helper for a new version', async () => {
    useSettingsStore.setState({ settings: { default_harness: 'none' } as never })
    expect(await store().sendTurn(ID, '', 'redraft', 'chapters/chapter-2.md')).toBe(false)
    expect(requests.some(r => r.url.endsWith('/turn'))).toBe(false)
  })
})

describe('changeSourceFor', () => {
  it('follows the panel on screen', () => {
    expect(changeSourceFor('review', true)).toBe(useThreadStore)
    expect(changeSourceFor('chat', true)).toBe(usePlanThreadStore)
    expect(changeSourceFor('chat', false)).toBeNull()
    expect(changeSourceFor('edit', true)).toBeNull()
  })
})
