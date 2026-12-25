import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { openWorkspaceFile } from '../openFile'
import { saveCurrentFile } from '../saveFile'
import { useEditorStore } from '../../stores/editorStore'
import { useToastStore } from '../../stores/toastStore'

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

  describe('when the file cannot be loaded', () => {
    const INDEX = 'chapters/CHAPTERS.md'
    const failures: [string, () => Promise<Response>][] = [
      ['the server is not running', async () => { throw new TypeError('Failed to fetch') }],
      ['the server fails', async () => ({ ok: false, status: 500, json: async () => ({}) }) as Response],
      ['the file is not readable', async () => ({ ok: false, status: 404, json: async () => ({}) }) as Response],
      ['the answer holds no text', async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response],
    ]
    const withIndex = (content: string) => useEditorStore.setState((s) => ({
      openedFiles: [...s.openedFiles, { name: 'CHAPTERS.md', path: INDEX, content, originalContent: content }],
    }))

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      useToastStore.setState({ toasts: [] })
    })

    it.each(failures)('stays on the open file and offers a retry: %s', async (_name, answer) => {
      withIndex('')
      globalThis.fetch = vi.fn(answer) as typeof fetch
      expect(await openWorkspaceFile(INDEX)).toBe(false)
      const state = useEditorStore.getState()
      expect(state.currentFilePath).toBe(CH5)
      expect(state.content).toBe('Chapter five text.')
      expect(state.isDocumentLoading).toBe(false)

      const [shown] = useToastStore.getState().toasts
      expect(shown.message).toContain('CHAPTERS.md')
      installFetch({ [INDEX]: '- 0005.md — Five' })
      shown.action!.run()
      await vi.waitFor(() => expect(useEditorStore.getState().currentFilePath).toBe(INDEX))
      expect(useEditorStore.getState().content).toBe('- 0005.md — Five')
    })

    it('does not write typing into the file that did not load', async () => {
      withIndex('')
      globalThis.fetch = vi.fn(failures[0][1]) as typeof fetch
      await openWorkspaceFile(INDEX)
      const calls = installFetch()
      useEditorStore.setState({ content: 'hm' })
      await saveCurrentFile()
      expect(putsTo(calls, INDEX)).toHaveLength(0)
    })

    it('does not show an old copy of an index that changed on disk', async () => {
      withIndex('- old.md — Old')
      globalThis.fetch = vi.fn(failures[0][1]) as typeof fetch
      expect(await openWorkspaceFile(INDEX)).toBe(false)
      expect(useEditorStore.getState().currentFilePath).toBe(CH5)
    })

    it('opens a file that really is empty', async () => {
      withIndex('')
      installFetch({ [INDEX]: '' })
      expect(await openWorkspaceFile(INDEX)).toBe(true)
      expect(useEditorStore.getState().content).toBe('')
    })

    it('says nothing about a load that a newer switch replaced', async () => {
      withIndex('')
      let fail = () => {}
      globalThis.fetch = vi.fn((input: RequestInfo | URL) => String(input).includes('CHAPTERS')
        ? new Promise<Response>((_, reject) => { fail = () => reject(new TypeError('Failed to fetch')) })
        : Promise.resolve({ ok: true, json: async () => ({ files: [] }) } as Response)) as typeof fetch
      const first = openWorkspaceFile(INDEX)
      await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
      expect(await openWorkspaceFile(CH10)).toBe(true)
      fail()
      expect(await first).toBe(false)
      expect(useEditorStore.getState().currentFilePath).toBe(CH10)
      expect(useToastStore.getState().toasts).toHaveLength(0)
    })
  })
})
