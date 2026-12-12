import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createPatchQueue, mergeIssuePatch, type PatchSender, type QueuedPatch } from '../reviewPatchQueue'

describe('mergeIssuePatch', () => {
  it('keeps earlier fields and lets later ones win', () => {
    expect(mergeIssuePatch({ status: 'applied', suggestedReplacement: 'a' }, { suggestedReplacement: 'b', historyIndex: 2 })).toEqual({
      status: 'applied',
      suggestedReplacement: 'b',
      historyIndex: 2,
    })
  })

  it('ignores undefined fields in the later patch', () => {
    expect(mergeIssuePatch({ status: 'dismissed' }, { status: undefined })).toEqual({ status: 'dismissed' })
  })
})

describe('createPatchQueue', () => {
  let send: Mock<PatchSender>

  beforeEach(() => {
    vi.useFakeTimers()
    send = vi.fn<PatchSender>().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces and merges changes to one issue into a single PATCH', async () => {
    const queue = createPatchQueue({ delayMs: 800, send })
    queue.enqueue('rev_1', 'a', { status: 'applied' })
    await vi.advanceTimersByTimeAsync(500)
    queue.enqueue('rev_1', 'a', { suggestedReplacement: 'new text' })
    await vi.advanceTimersByTimeAsync(500)
    expect(send).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(300)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('rev_1', 'a', { status: 'applied', suggestedReplacement: 'new text' }, {})
    expect(queue.pending()).toBe(0)
  })

  it('sends one PATCH per issue', async () => {
    const queue = createPatchQueue({ delayMs: 800, send })
    queue.enqueue('rev_1', 'a', { status: 'dismissed' })
    queue.enqueue('rev_1', 'b', { status: 'applied' })
    await vi.advanceTimersByTimeAsync(800)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('flushes immediately with keepalive on page hide', async () => {
    const queue = createPatchQueue({ delayMs: 800, send })
    queue.enqueue('rev_1', 'a', { status: 'dismissed' })
    await queue.flush({ keepalive: true })
    expect(send).toHaveBeenCalledWith('rev_1', 'a', { status: 'dismissed' }, { keepalive: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('discards a deleted run without sending', async () => {
    const queue = createPatchQueue({ delayMs: 800, send })
    queue.enqueue('rev_1', 'a', { status: 'dismissed' })
    queue.enqueue('rev_2', 'b', { status: 'applied' })
    queue.discardRun('rev_1')
    await vi.advanceTimersByTimeAsync(800)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toBe('rev_2')
  })

  it('reports a failed PATCH without throwing', async () => {
    const onError = vi.fn()
    send.mockRejectedValueOnce(new Error('offline'))
    const queue = createPatchQueue({ delayMs: 800, send, onError })
    queue.enqueue('rev_1', 'a', { status: 'dismissed' })
    await queue.flush()
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'rev_1', 'a')
  })

  it('retries a failed PATCH after 2s, 5s and 15s, then stops but keeps it queued (I3)', async () => {
    send.mockRejectedValue(new Error('offline'))
    const queue = createPatchQueue({ delayMs: 800, send })
    queue.enqueue('rev_1', 'a', { status: 'dismissed' })
    await vi.advanceTimersByTimeAsync(800)
    expect(send).toHaveBeenCalledTimes(1)
    expect(queue.hasUnsaved()).toBe(true)

    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5000)
    expect(send).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(15000)
    expect(send).toHaveBeenCalledTimes(4)

    await vi.advanceTimersByTimeAsync(60000)
    expect(send).toHaveBeenCalledTimes(4)
    expect(queue.pending()).toBe(1)
    expect(queue.hasUnsaved()).toBe(true)
  })

  it('clears the unsaved flag once a retry succeeds', async () => {
    send.mockRejectedValueOnce(new Error('offline'))
    const flags: boolean[] = []
    const queue = createPatchQueue({ delayMs: 800, send, onUnsavedChange: u => flags.push(u) })
    queue.enqueue('rev_1', 'a', { status: 'dismissed' })
    await vi.advanceTimersByTimeAsync(800)
    expect(queue.hasUnsaved()).toBe(true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenCalledTimes(2)
    expect(queue.hasUnsaved()).toBe(false)
    expect(flags).toEqual([true, false])
  })

  it('merges a failed patch with a newer one for the same issue, newer fields winning', async () => {
    let rejectFirst: (err: Error) => void = () => {}
    send.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject }))
    const queue = createPatchQueue({ delayMs: 800, send })
    queue.enqueue('rev_1', 'a', { status: 'applied', suggestedReplacement: 'old' })
    await vi.advanceTimersByTimeAsync(800)
    queue.enqueue('rev_1', 'a', { suggestedReplacement: 'newer' })

    rejectFirst(new Error('offline'))
    await vi.advanceTimersByTimeAsync(2000)

    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][2]).toEqual({ status: 'applied', suggestedReplacement: 'newer' })
  })

  it('sends one issue at a time so patches cannot arrive out of order', async () => {
    const order: string[] = []
    let releaseFirst: () => void = () => {}
    send.mockImplementationOnce(async (_r, _i, patch) => {
      order.push(`start:${patch.status}`)
      await new Promise<void>(resolve => { releaseFirst = resolve })
      order.push(`end:${patch.status}`)
    })
    send.mockImplementationOnce(async (_r, _i, patch) => {
      order.push(`start:${patch.status}`)
    })
    const queue = createPatchQueue({ delayMs: 800, send })
    queue.enqueue('rev_1', 'a', { status: 'applied' })
    await vi.advanceTimersByTimeAsync(800)
    queue.enqueue('rev_1', 'a', { status: 'pending' })
    await vi.advanceTimersByTimeAsync(800)
    expect(order).toEqual(['start:applied'])

    releaseFirst()
    await vi.advanceTimersByTimeAsync(0)
    expect(order).toEqual(['start:applied', 'end:applied', 'start:pending'])
  })

  it('flushes within the max wait even when edits keep arriving', async () => {
    const queue = createPatchQueue({ delayMs: 800, send, maxWaitMs: 5000 })
    for (let i = 0; i < 12; i++) {
      queue.enqueue('rev_1', 'a', { suggestedReplacement: `v${i}` })
      await vi.advanceTimersByTimeAsync(500)
    }
    expect(send).toHaveBeenCalled()
    expect(send.mock.calls[0][2]).toMatchObject({ suggestedReplacement: expect.stringMatching(/^v\d+$/) })
  })

  it('persists unsent patches and restores them beneath newer ones after a reload', async () => {
    const saved: QueuedPatch[][] = []
    const first = createPatchQueue({ delayMs: 800, send, persist: entries => saved.push(entries) })
    first.enqueue('rev_1', 'a', { status: 'applied', suggestedReplacement: 'old' })
    expect(saved.at(-1)).toEqual([{ runId: 'rev_1', issueId: 'a', patch: { status: 'applied', suggestedReplacement: 'old' } }])

    const second = createPatchQueue({ delayMs: 800, send })
    second.enqueue('rev_1', 'a', { suggestedReplacement: 'newer' })
    second.restore(saved.at(-1) ?? [])
    await vi.advanceTimersByTimeAsync(800)
    expect(send).toHaveBeenCalledWith('rev_1', 'a', { status: 'applied', suggestedReplacement: 'newer' }, {})

    await first.flush()
    expect(saved.at(-1)).toEqual([])
  })

  it('drops a patch the backend rejects for good instead of retrying it', async () => {
    send.mockRejectedValue(new Error('gone'))
    const queue = createPatchQueue({ delayMs: 800, send, shouldRetry: () => false })
    queue.enqueue('rev_1', 'a', { status: 'dismissed' })
    await vi.advanceTimersByTimeAsync(20000)
    expect(send).toHaveBeenCalledTimes(1)
    expect(queue.hasUnsaved()).toBe(false)
  })
})
