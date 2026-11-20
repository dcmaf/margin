import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { saveCurrentFile, flushActiveFile } from '../saveFile'
import { useEditorStore } from '../../stores/editorStore'

describe('saveCurrentFile', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    localStorage.clear()
    useEditorStore.setState({
      currentFilePath: null,
      content: '',
      openedFiles: [],
      fileStatusMap: {},
      aiPendingEdit: null,
      isSaving: false,
      isDocumentLoading: false,
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('never saves an active file the editor has not loaded (restored path, no file list yet)', async () => {
    // Regression: on a page load while the backend was down, the restored path
    // had no entry and empty text, and a window blur saved '' over CHAPTERS.md.
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock
    useEditorStore.setState({ currentFilePath: 'chapters/CHAPTERS.md', content: '', openedFiles: [] })

    expect(await saveCurrentFile()).toBe(true)
    expect(await saveCurrentFile({ keepalive: true })).toBe(true)
    expect(await saveCurrentFile({ force: true })).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never saves while the active document is still loading', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock
    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: '',
      isDocumentLoading: true,
      openedFiles: [{ name: 'chapter-1.md', path: 'chapter-1.md', content: 'Text', originalContent: 'Text' }],
    })

    expect(await saveCurrentFile({ force: true })).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('marks a deliberate clear of a loaded file so the backend accepts the empty text', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok' }) })
    globalThis.fetch = fetchMock
    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: '',
      openedFiles: [{ name: 'chapter-1.md', path: 'chapter-1.md', content: 'Text', originalContent: 'Text' }],
    })

    expect(await saveCurrentFile()).toBe(true)
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(JSON.parse(put![1].body)).toEqual({ content: '', allow_empty: true })
  })

  it('returns true immediately when no currentFilePath is active', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock

    const result = await saveCurrentFile()
    expect(result).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('skips saving when file is clean and force is not set (skip-if-clean guard)', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock

    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: 'Hello world',
      openedFiles: [
        {
          name: 'chapter-1.md',
          path: 'chapter-1.md',
          content: 'Hello world',
          originalContent: 'Hello world',
        },
      ],
    })

    const result = await saveCurrentFile()
    expect(result).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('saves file when content is dirty and marks file clean', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'ok' }),
    })
    globalThis.fetch = fetchMock

    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: 'Hello modified world',
      openedFiles: [
        {
          name: 'chapter-1.md',
          path: 'chapter-1.md',
          content: 'Hello world',
          originalContent: 'Hello world',
        },
      ],
    })

    const result = await saveCurrentFile()
    expect(result).toBe(true)

    const putCalls = fetchMock.mock.calls.filter((c) => c[1]?.method === 'PUT')
    expect(putCalls).toHaveLength(1)

    const [url, init] = putCalls[0]
    expect(url).toContain('/api/workspace/files/chapter-1.md')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ content: 'Hello modified world' })
    expect(init.keepalive).toBe(false)

    // Check that file was marked clean
    const state = useEditorStore.getState()
    const file = state.openedFiles.find((f) => f.path === 'chapter-1.md')
    expect(file?.originalContent).toBe('Hello modified world')
  })

  it('forces save when force option is true, even if clean', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'ok' }),
    })
    globalThis.fetch = fetchMock

    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: 'Clean text',
      openedFiles: [
        {
          name: 'chapter-1.md',
          path: 'chapter-1.md',
          content: 'Clean text',
          originalContent: 'Clean text',
        },
      ],
    })

    const result = await saveCurrentFile({ force: true })
    expect(result).toBe(true)

    const putCalls = fetchMock.mock.calls.filter((c) => c[1]?.method === 'PUT')
    expect(putCalls).toHaveLength(1)
  })

  it('passes keepalive: true for unload safety net requests', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'ok' }),
    })
    globalThis.fetch = fetchMock

    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: 'Unsaved text on tab close',
      openedFiles: [
        {
          name: 'chapter-1.md',
          path: 'chapter-1.md',
          content: 'Clean text',
          originalContent: 'Clean text',
        },
      ],
    })

    const result = await saveCurrentFile({ keepalive: true })
    expect(result).toBe(true)

    const putCalls = fetchMock.mock.calls.filter((c) => c[1]?.method === 'PUT')
    expect(putCalls).toHaveLength(1)
    expect(putCalls[0][1].keepalive).toBe(true)
  })

  it('routes prompt files to /api/assist/prompts/{filename} using POST', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'ok' }),
    })
    globalThis.fetch = fetchMock

    useEditorStore.setState({
      currentFilePath: 'prompts/custom-agent.md',
      content: 'New prompt instructions',
      openedFiles: [
        {
          name: 'custom-agent.md',
          path: 'prompts/custom-agent.md',
          content: 'Old prompt instructions',
          originalContent: 'Old prompt instructions',
        },
      ],
    })

    const result = await saveCurrentFile()
    expect(result).toBe(true)

    const postCalls = fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST')
    expect(postCalls).toHaveLength(1)

    const [url, init] = postCalls[0]
    expect(url).toContain('/api/assist/prompts/custom-agent.md')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ content: 'New prompt instructions' })
  })

  it('saves previousContent if an unaccepted AI pending edit is active', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'ok' }),
    })
    globalThis.fetch = fetchMock

    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: 'AI generated draft in editor',
      aiPendingEdit: {
        filePath: 'chapter-1.md',
        previousContent: 'Original user text before AI rewrite',
        editorContent: 'AI generated draft in editor',
      },
      openedFiles: [
        {
          name: 'chapter-1.md',
          path: 'chapter-1.md',
          content: 'Original user text before AI rewrite',
          originalContent: 'Old baseline',
        },
      ],
    })

    const result = await saveCurrentFile({ force: true })
    expect(result).toBe(true)

    const putCalls = fetchMock.mock.calls.filter((c) => c[1]?.method === 'PUT')
    expect(putCalls).toHaveLength(1)

    const [, init] = putCalls[0]
    // Crucial safety check: The unaccepted AI edit must NOT be written to disk!
    expect(JSON.parse(init.body)).toEqual({ content: 'Original user text before AI rewrite' })
  })

  it('skips saving when file is marked deleted in fileStatusMap', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock

    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: 'Deleted text',
      openedFiles: [{ name: 'chapter-1.md', path: 'chapter-1.md', content: 'Old text', originalContent: 'Old text' }],
      fileStatusMap: {
        'chapter-1.md': 'unstaged_deleted',
      },
    })

    const result = await saveCurrentFile()
    expect(result).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('deduplicates overlapping in-flight saves to prevent duplicate PUT requests', async () => {
    let resolveFirstFetch!: (val: unknown) => void
    const fetchPromise = new Promise((resolve) => {
      resolveFirstFetch = resolve
    })

    const fetchMock = vi.fn().mockImplementation(() => fetchPromise)
    globalThis.fetch = fetchMock

    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content: 'Modified text',
      openedFiles: [
        {
          name: 'chapter-1.md',
          path: 'chapter-1.md',
          content: 'Clean',
          originalContent: 'Clean',
        },
      ],
    })

    // Trigger save 1
    const p1 = saveCurrentFile()
    // Trigger save 2 immediately while save 1 is in-flight
    const p2 = saveCurrentFile()

    resolveFirstFetch({ ok: true, json: async () => ({}) })

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toBe(true)
    expect(r2).toBe(true)
    // Overlapping save should be deduplicated: exactly 1 PUT request issued
    const putCalls = fetchMock.mock.calls.filter((c) => c[1]?.method === 'PUT')
    expect(putCalls).toHaveLength(1)
  })

  const openDirty = (content: string) =>
    useEditorStore.setState({
      currentFilePath: 'chapter-1.md',
      content,
      openedFiles: [{ name: 'chapter-1.md', path: 'chapter-1.md', content: 'Clean', originalContent: 'Clean' }],
    })

  it('keeps text typed while a save is in flight unsaved, so the next save writes it', async () => {
    let finish!: (val: unknown) => void
    globalThis.fetch = vi.fn().mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    openDirty('First version')

    const save = saveCurrentFile()
    useEditorStore.getState().setContent('First version, and more')
    finish({ ok: true, json: async () => ({}) })
    await save

    const state = useEditorStore.getState()
    expect(state.content).toBe('First version, and more')
    expect(state.openedFiles[0].originalContent).toBe('First version')
  })

  it('writes overlapping saves one after another, newest last', async () => {
    const pending: Array<(val: unknown) => void> = []
    const bodies: string[] = []
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return Promise.resolve({ ok: true, json: async () => ({}) })
      bodies.push(JSON.parse(String(init.body)).content)
      return new Promise((resolve) => pending.push(resolve))
    })
    openDirty('Older text')

    const first = saveCurrentFile()
    useEditorStore.getState().setContent('Newer text')
    const second = saveCurrentFile()
    await Promise.resolve()
    expect(bodies).toEqual(['Older text'])

    pending[0]({ ok: true, json: async () => ({}) })
    await first
    await vi.waitFor(() => expect(bodies).toEqual(['Older text', 'Newer text']))
    pending[1]({ ok: true, json: async () => ({}) })
    expect(await second).toBe(true)
    expect(useEditorStore.getState().openedFiles[0].originalContent).toBe('Newer text')
  })
})

describe('flushActiveFile', () => {
  const originalFetch = globalThis.fetch
  const CH10 = 'chapters/0010-Locker_Room_Encounter.md'

  beforeEach(() => {
    localStorage.clear()
    useEditorStore.setState({
      currentFilePath: CH10,
      content: 'Stale text held by the tab.',
      aiPendingEdit: null,
      fileStatusMap: {},
      isSaving: false,
      openedFiles: [
        { name: '0010', path: CH10, content: 'Stale text held by the tab.', originalContent: 'Stale text held by the tab.' },
      ],
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('does not rewrite a clean file on blur (the file may have been restored on disk meanwhile)', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock
    expect(await flushActiveFile(CH10)).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('skips a flush for a file that is no longer active', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock
    useEditorStore.setState({ content: 'Edited.' })
    expect(await flushActiveFile('chapters/0005-A_Minor_Logistical_Detour.md')).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('still saves real edits to the active file', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok', files: [] }) })
    globalThis.fetch = fetchMock
    useEditorStore.setState({ content: 'Edited.' })
    expect(await flushActiveFile(CH10)).toBe(true)
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(put?.[0]).toContain(encodeURIComponent(CH10))
  })
})
