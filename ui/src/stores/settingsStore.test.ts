import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { resolveParagraphSpacing, useSettingsStore, cancelSettingsRetry } from './settingsStore'
import { useToastStore } from './toastStore'

describe('resolveParagraphSpacing', () => {
  it('defaults to normal when the setting is missing', () => {
    expect(resolveParagraphSpacing(undefined)).toBe('normal')
    expect(resolveParagraphSpacing(null)).toBe('normal')
  })

  it('defaults to normal for unknown values', () => {
    expect(resolveParagraphSpacing('huge')).toBe('normal')
    expect(resolveParagraphSpacing('')).toBe('normal')
    expect(resolveParagraphSpacing(42)).toBe('normal')
  })

  it('passes through known values', () => {
    expect(resolveParagraphSpacing('compact')).toBe('compact')
    expect(resolveParagraphSpacing('normal')).toBe('normal')
    expect(resolveParagraphSpacing('relaxed')).toBe('relaxed')
  })
})

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const down = () => Promise.reject(new TypeError('Failed to fetch'))

describe('fetchSettings when the backend is not up yet', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.useFakeTimers()
    cancelSettingsRetry()
    useSettingsStore.setState({ settings: null, isLoading: true })
    useToastStore.setState({ toasts: [] })
  })

  afterEach(() => {
    cancelSettingsRetry()
    globalThis.fetch = originalFetch
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('retries with backoff until settings load, and warns only once', async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(down)
      .mockImplementationOnce(down)
      .mockImplementationOnce(async () => ok({ linked_workspace_dir: 'C:/ws' }))
    globalThis.fetch = fetchMock

    await useSettingsStore.getState().fetchSettings()
    expect(useSettingsStore.getState().settings).toBeNull()

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2000)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    expect(useSettingsStore.getState().settings).toEqual({ linked_workspace_dir: 'C:/ws' })
    expect(useToastStore.getState().toasts).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(60000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('does not store an error response as settings', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({ detail: 'Bad gateway' }) })
      .mockResolvedValueOnce(ok({ theme: 'sand' }))

    await useSettingsStore.getState().fetchSettings()
    expect(useSettingsStore.getState().settings).toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    expect(useSettingsStore.getState().settings).toEqual({ theme: 'sand' })
  })
})
