import type { IssuePatch } from './reviewApi'

/**
 * Debounced issue PATCHes (design 12: "persistState becomes a debounced PATCH").
 *
 * Changes to the same issue merge (later fields win), and nothing is sent until the queue has
 * been idle for `delayMs`, or `maxWaitMs` has passed since the first unsent change (so a steady
 * stream of edits still flushes). `flush()` sends everything at once: call it on run switch,
 * workspace switch and page hide so no edit is lost.
 *
 * Sends for one issue are serialized so they cannot arrive out of order. A failed send is put
 * back (merged with any newer patch for that issue) and retried with backoff; after the last
 * retry it stays queued until the next edit or flush. `persist` mirrors every unsent patch so a
 * reload can `restore()` them.
 */

export type PatchSender = (
  runId: string,
  issueId: string,
  patch: IssuePatch,
  opts: { keepalive?: boolean }
) => Promise<unknown>

export interface QueuedPatch {
  runId: string
  issueId: string
  patch: IssuePatch
}

export interface PatchQueueOptions {
  delayMs: number
  send: PatchSender
  onError?: (err: unknown, runId: string, issueId: string) => void
  /** Wait before retry n (0-based); retries stop after the last entry. Defaults to 2s, 5s, 15s. */
  retryDelaysMs?: number[]
  /** Longest an unsent change may wait while edits keep arriving. Defaults to 5s. */
  maxWaitMs?: number
  /** Return false to drop a patch that can never succeed (e.g. its run was deleted). */
  shouldRetry?: (err: unknown) => boolean
  /** Called with every unsent patch whenever that set changes. */
  persist?: (entries: QueuedPatch[]) => void
  /** Called when "has unsent changes" flips. */
  onUnsavedChange?: (unsaved: boolean) => void
}

export interface PatchQueue {
  enqueue: (runId: string, issueId: string, patch: IssuePatch) => void
  /** Adds patches saved by an earlier page load beneath any newer ones already queued. */
  restore: (entries: QueuedPatch[]) => void
  flush: (opts?: { keepalive?: boolean }) => Promise<void>
  /** Drops queued changes without sending them (e.g. the run was deleted). */
  discardRun: (runId: string) => void
  pending: () => number
  hasUnsaved: () => boolean
}

export const DEFAULT_RETRY_DELAYS_MS = [2000, 5000, 15000]
export const DEFAULT_MAX_WAIT_MS = 5000

/** Later fields override earlier ones; fields absent from `next` are kept. */
export function mergeIssuePatch(prev: IssuePatch, next: IssuePatch): IssuePatch {
  const merged: IssuePatch = { ...prev }
  for (const key of Object.keys(next) as (keyof IssuePatch)[]) {
    if (next[key] !== undefined) {
      Object.assign(merged, { [key]: next[key] })
    }
  }
  return merged
}

const keyOf = (runId: string, issueId: string) => `${runId}\u0000${issueId}`

export function createPatchQueue({
  delayMs,
  send,
  onError,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  shouldRetry,
  persist,
  onUnsavedChange,
}: PatchQueueOptions): PatchQueue {
  const queued = new Map<string, QueuedPatch>()
  const inFlight = new Map<string, QueuedPatch>()
  const drains = new Map<string, Promise<void>>()
  const failures = new Map<string, number>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let windowStart = 0
  const discarded = new Set<string>()
  let lastUnsaved = false

  const unsentEntries = (): QueuedPatch[] => {
    const merged = new Map<string, QueuedPatch>()
    for (const [key, entry] of inFlight) merged.set(key, entry)
    for (const [key, entry] of queued) {
      const sending = merged.get(key)
      merged.set(key, sending ? { ...entry, patch: mergeIssuePatch(sending.patch, entry.patch) } : entry)
    }
    return [...merged.values()]
  }

  const changed = () => {
    const entries = unsentEntries()
    persist?.(entries)
    const unsaved = entries.length > 0
    if (unsaved !== lastUnsaved) {
      lastUnsaved = unsaved
      onUnsavedChange?.(unsaved)
    }
  }

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const clearRetry = (key: string) => {
    const t = retryTimers.get(key)
    if (t !== undefined) {
      clearTimeout(t)
      retryTimers.delete(key)
    }
  }

  const scheduleRetry = (key: string) => {
    const attempt = failures.get(key) ?? 0
    if (attempt < 1 || attempt > retryDelaysMs.length) return
    clearRetry(key)
    retryTimers.set(
      key,
      setTimeout(() => {
        retryTimers.delete(key)
        void drain(key, {})
      }, retryDelaysMs[attempt - 1])
    )
  }

  const requeueFailed = (key: string, entry: QueuedPatch) => {
    if (discarded.has(entry.runId)) return
    // Anything queued while the send was in flight is newer, so its fields win
    const newer = queued.get(key)
    queued.set(key, newer ? { ...entry, patch: mergeIssuePatch(entry.patch, newer.patch) } : entry)
    failures.set(key, (failures.get(key) ?? 0) + 1)
  }

  const sendOne = async (key: string, entry: QueuedPatch, opts: { keepalive?: boolean }): Promise<boolean> => {
    try {
      await send(entry.runId, entry.issueId, entry.patch, opts)
      failures.delete(key)
      return true
    } catch (err) {
      onError?.(err, entry.runId, entry.issueId)
      if (shouldRetry && !shouldRetry(err)) {
        failures.delete(key)
        return true
      }
      requeueFailed(key, entry)
      return false
    }
  }

  const run = async (key: string, opts: { keepalive?: boolean }) => {
    for (;;) {
      const entry = queued.get(key)
      if (!entry) return
      queued.delete(key)
      inFlight.set(key, entry)
      changed()
      const ok = await sendOne(key, entry, opts)
      inFlight.delete(key)
      changed()
      if (!ok) {
        scheduleRetry(key)
        return
      }
    }
  }

  function drain(key: string, opts: { keepalive?: boolean }): Promise<void> {
    const existing = drains.get(key)
    if (existing) return existing
    clearRetry(key)
    const p = run(key, opts).finally(() => {
      drains.delete(key)
    })
    drains.set(key, p)
    return p
  }

  const flush = async (opts: { keepalive?: boolean } = {}) => {
    clearTimer()
    windowStart = 0
    const keys = new Set<string>([...queued.keys(), ...drains.keys()])
    await Promise.all([...keys].map(key => drain(key, opts)))
  }

  const arm = () => {
    clearTimer()
    const now = Date.now()
    if (windowStart === 0) windowStart = now
    const wait = Math.max(0, Math.min(delayMs, maxWaitMs - (now - windowStart)))
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, wait)
  }

  const enqueue = (runId: string, issueId: string, patch: IssuePatch) => {
    const key = keyOf(runId, issueId)
    const prev = queued.get(key)
    queued.set(key, { runId, issueId, patch: prev ? mergeIssuePatch(prev.patch, patch) : patch })
    // A fresh edit restarts the retry budget
    failures.delete(key)
    clearRetry(key)
    changed()
    arm()
  }

  const restore = (entries: QueuedPatch[]) => {
    for (const e of entries) {
      const key = keyOf(e.runId, e.issueId)
      const prev = queued.get(key)
      queued.set(key, { ...e, patch: prev ? mergeIssuePatch(e.patch, prev.patch) : e.patch })
    }
    if (entries.length > 0) {
      changed()
      arm()
    }
  }

  const discardRun = (runId: string) => {
    discarded.add(runId)
    for (const map of [queued, inFlight]) {
      for (const [key, entry] of map) {
        if (entry.runId !== runId) continue
        map.delete(key)
        failures.delete(key)
        clearRetry(key)
      }
    }
    if (queued.size === 0) {
      clearTimer()
      windowStart = 0
    }
    changed()
  }

  return {
    enqueue,
    restore,
    flush,
    discardRun,
    pending: () => queued.size,
    hasUnsaved: () => lastUnsaved,
  }
}
