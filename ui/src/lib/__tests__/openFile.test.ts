import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { openWorkspaceFile } from '../openFile'
import { saveCurrentFile } from '../saveFile'
import { useEditorStore } from '../../stores/editorStore'

const CH5 = 'chapters/0005-A_Minor_Logistical_Detour.md'
const CH10 = 'chapters/0010-Locker_Room_Encounter.md'

type FetchCall = { url: string; method: string; body: string | null }

function installFetch(fileBodies: Record<string, string> = {}) {
  const calls: FetchCall[] = []
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : null })
    const path = Object.keys(fileBodies).find((p) => url.includes(encodeURIComponent(p)))
    const payload = method === 'GET' && path ? { content: fileBodies[path] } : { status: 'ok', files: [] }
    return { ok: true, json: async () => payload } as Response
  }) as typeof fetch
  return calls
}

const putsTo = (calls: FetchCall[], path: string) =>
  calls.filter((c) => c.method === 'PUT' && c.url.includes(encodeURIComponent(path)))

describe('openWorkspaceFile', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    localStorage.clear()
    useEditorStore.setState({
      currentFilePath: CH5,
      content: 'Chapter five text.',
      aiPendingEdit: null,
      fileStatusMap: {},
      isSaving: false,
      openedFiles: [
        { name: '0005', path: CH5, content: 'Chapter five text.', originalContent: 'Chapter five text.' },
        { name: '0010', path: CH10, content: 'Chapter ten text.', originalContent: 'Chapter ten text.' },
      ],
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('swaps path and content together so a later save cannot write the old chapter into the new one', async () => {
    const calls = installFetch()

    expect(await openWorkspaceFile(CH10)).toBe(true)
    const state = useEditorStore.getState()
    expect(state.currentFilePath).toBe(CH10)
    expect(state.content).toBe('Chapter ten text.')

    await saveCurrentFile()
    expect(putsTo(calls, CH10)).toHaveLength(0)
  })

  it('flushes unsaved edits to the outgoing chapter, not the incoming one', async () => {
    const calls = installFetch()
    useEditorStore.setState({ content: 'Chapter five, edited.' })

    await openWorkspaceFile(CH10)

    const ch5Puts = putsTo(calls, CH5)
    expect(ch5Puts).toHaveLength(1)
    expect(ch5Puts[0].body).toContain('Chapter five, edited.')
    expect(putsTo(calls, CH10)).toHaveLength(0)
  })

  it('lazy-loads a chapter that was never fetched', async () => {
    installFetch({ [CH10]: 'Fetched ten.' })
    useEditorStore.setState({
      openedFiles: [
        { name: '0005', path: CH5, content: 'Chapter five text.', originalContent: 'Chapter five text.' },
        { name: '0010', path: CH10, content: '', originalContent: '' },
      ],
    })

    await openWorkspaceFile(CH10)
    expect(useEditorStore.getState().content).toBe('Fetched ten.')
  })

  it('leaves the editor alone for a path that is not an opened file', async () => {
    installFetch()
    expect(await openWorkspaceFile('chapters/missing.md')).toBe(false)
    const state = useEditorStore.getState()
    expect(state.currentFilePath).toBe(CH5)
    expect(state.content).toBe('Chapter five text.')
  })

  it('refuses to leave while an AI edit runs on the open chapter', async () => {
    const calls = installFetch()
    useEditorStore.setState({ aiRun: { path: CH5 } })
    expect(await openWorkspaceFile(CH10)).toBe(false)
    expect(useEditorStore.getState().currentFilePath).toBe(CH5)
    expect(calls).toHaveLength(0)
    useEditorStore.setState({ aiRun: null })
  })

  it('treats opening the open chapter as a no-op that keeps its AI preview', async () => {
    installFetch()
    const pending = { filePath: CH5, previousContent: 'Chapter five text.' }
    useEditorStore.setState({ content: 'Chapter five, AI preview.', aiPendingEdit: pending })
    expect(await openWorkspaceFile(CH5)).toBe(true)
    expect(useEditorStore.getState().aiPendingEdit).toBe(pending)
    expect(useEditorStore.getState().content).toBe('Chapter five, AI preview.')
  })

  it('stays on the chapter when its save fails, keeping the unsaved text', async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }) as Response) as typeof fetch
    useEditorStore.setState({ content: 'Chapter five, edited.' })
    expect(await openWorkspaceFile(CH10)).toBe(false)
    const state = useEditorStore.getState()
    expect(state.currentFilePath).toBe(CH5)
    expect(state.content).toBe('Chapter five, edited.')
  })

  it('lets the newest switch win when two overlap', async () => {
    installFetch()
    const first = openWorkspaceFile(CH10)
    const second = openWorkspaceFile(CH5)
    expect(await first).toBe(false)
    expect(await second).toBe(true)
    const state = useEditorStore.getState()
    expect(state.currentFilePath).toBe(CH5)
    expect(state.content).toBe('Chapter five text.')
  })
})
