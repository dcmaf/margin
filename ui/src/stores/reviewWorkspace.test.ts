import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareWorkspaceSwitch } from '../lib/workspaceSwitch'
import { useReviewIssueStore } from './reviewIssueStore'
import { useSettingsStore } from './settingsStore'
import { useThreadStore } from './threadStore'

/** Review state belongs to one linked folder. Run `rev_a` exists only in folder A. */
const A = 'C:\\Novels\\A'
const B = 'C:\\Novels\\B'
const KEY_A = 'c:/novels/a'
const KEY_B = 'c:/novels/b'

const ISSUE = {
  id: 'iss_1', run_id: 'rev_a', title: 'Two bells', category: 'continuity', diagnosis: 'The bell rings twice.', status: 'pending', placement: 'queue',
  anchors: [{ file: 'chapters/01.md', prefix: '', exactQuote: 'the bell', suffix: '', role: 'primary' }],
}

let backendFolder = A
const patches: { folder: string; url: string }[] = []

function respond(status: number, body: unknown) {
  return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) } as Response
}

async function backend(url: string, init: RequestInit = {}): Promise<Response> {
  if (init.method === 'PATCH' && url.includes('/issues/')) {
    patches.push({ folder: backendFolder, url })
    return backendFolder === A ? respond(200, ISSUE) : respond(404, { detail: 'No such run' })
  }
  if (/\/runs\/rev_a$/.test(url) && backendFolder === A) {
    return respond(200, { run: { run_id: 'rev_a', status: 'complete' }, issues: [ISSUE], held: [] })
  }
  if (/\/runs\/rev_a/.test(url)) return respond(404, { detail: 'No such run' })
  return respond(200, {})
}

const link = (dir: string | null) => {
  backendFolder = dir ?? 'sample'
  useSettingsStore.setState({ settings: { linked_workspace_dir: dir } as never })
}
const review = () => useReviewIssueStore.getState()
const settled = () => vi.waitFor(() => expect(review().isLoadingRun).toBe(false))

beforeEach(() => {
  localStorage.clear()
  patches.length = 0
  vi.stubGlobal('fetch', vi.fn(backend))
})

afterEach(async () => {
  await review().flushIssuePatches()
  useSettingsStore.setState({ settings: null })
  review().clearAllIssues()
  useReviewIssueStore.setState({ activeWorkspaceKey: null })
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('review state per linked folder', () => {
  it('shows nothing from folder A in folder B, and brings A back on return', async () => {
    link(A)
    expect(review().activeWorkspaceKey).toBe(KEY_A)
    expect(await review().openRun('rev_a')).toBe(true)
    review().setPromptInput('Check the bells')
    useThreadStore.getState().openThread('iss_1')
    useThreadStore.getState().setDraft('iss_1', 'half a thought')

    link(B)
    expect(review()).toMatchObject({ activeWorkspaceKey: KEY_B, activeRunId: null, issues: [], promptInput: '' })
    expect(useThreadStore.getState()).toMatchObject({ runId: null, openTabs: [], drafts: {} })

    link(A)
    await settled()
    expect(review().activeRunId).toBe('rev_a')
    expect(review().issues).toHaveLength(1)
    expect(review().promptInput).toBe('Check the bells')
    expect(useThreadStore.getState()).toMatchObject({ openTabs: ['iss_1'], drafts: { iss_1: 'half a thought' } })
  })

  it('waits for the settings before choosing a folder', () => {
    useSettingsStore.setState({ settings: null, isLoading: false })
    expect(review().activeWorkspaceKey).toBeNull()
    link(null)
    expect(review().activeWorkspaceKey).toBe('default')
  })

  it('sends the last issue changes before the backend changes folder', async () => {
    link(A)
    await review().openRun('rev_a')
    review().resolveIssue('iss_1', 'dismissed')
    expect(await prepareWorkspaceSwitch()).toBe(true)
    link(B)
    await review().flushIssuePatches()
    expect(patches.map(p => p.folder)).toEqual([A])
  })

  it('sends issue changes that an earlier session could not', async () => {
    localStorage.setItem(`margin-review-unsent-patches:${KEY_A}`, JSON.stringify([{ runId: 'rev_a', issueId: 'iss_1', patch: { status: 'dismissed' } }]))
    link(A)
    await review().flushIssuePatches()
    expect(patches).toHaveLength(1)
    expect(localStorage.getItem(`margin-review-unsent-patches:${KEY_A}`)).toBeNull()
  })
})

describe('state saved under the old shared label', () => {
  const OLD_STATE = 'margin-review-state::custom'
  const OLD_DRAFTS = 'margin-review-thread-drafts::custom::rev_a'
  const OLD_PATCHES = 'margin-review-unsent-patches:custom'

  beforeEach(() => {
    localStorage.setItem(OLD_STATE, JSON.stringify({ activeRunId: 'rev_a', promptInput: 'Check the bells' }))
    localStorage.setItem(OLD_DRAFTS, JSON.stringify({ iss_1: 'half a thought' }))
    localStorage.setItem(OLD_PATCHES, JSON.stringify([{ runId: 'rev_a', issueId: 'iss_1', patch: { status: 'dismissed' } }]))
  })

  it('moves to the folder that holds the run', async () => {
    link(A)
    await vi.waitFor(() => expect(review().activeRunId).toBe('rev_a'))
    expect(review().promptInput).toBe('Check the bells')
    expect(useThreadStore.getState().drafts).toEqual({ iss_1: 'half a thought' })
    await review().flushIssuePatches()
    expect(patches).toHaveLength(1)
    for (const key of [OLD_STATE, OLD_DRAFTS, OLD_PATCHES]) expect(localStorage.getItem(key)).toBeNull()
  })

  it('is kept, unseen, while another folder is open', async () => {
    link(B)
    await settled()
    expect(review()).toMatchObject({ activeRunId: null, issues: [], promptInput: '' })
    expect(patches).toHaveLength(0)
    link(A)
    await vi.waitFor(() => expect(review().activeRunId).toBe('rev_a'))
    expect(useThreadStore.getState().drafts).toEqual({ iss_1: 'half a thought' })
  })

  it('is not shown in the sample workspace', async () => {
    link(null)
    await settled()
    expect(review()).toMatchObject({ activeRunId: null, promptInput: '' })
    expect(localStorage.getItem(OLD_STATE)).not.toBeNull()
  })
})
