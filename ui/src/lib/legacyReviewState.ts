/**
 * Review state used to be saved under one label, `custom`, shared by every linked folder, so
 * nothing says which folder it came from. A review run does: it exists in only one. State is
 * therefore handed over once the backend has confirmed the run in the folder that is open, and
 * stays where it is until then.
 */
const OLD_LABEL = 'custom'
const OLD_STATE_KEY = `margin-review-state::${OLD_LABEL}`
const THREAD_PREFIXES = ['margin-review-threads', 'margin-review-thread-drafts']
/** The second is from before a folder was part of the key at all. */
const OLD_PATCH_KEYS = [`margin-review-unsent-patches:${OLD_LABEL}`, 'margin-review-unsent-patches']

function moveItem(from: string, to: string) {
  const value = localStorage.getItem(from)
  if (value === null) return
  if (localStorage.getItem(to) === null) localStorage.setItem(to, value)
  localStorage.removeItem(from)
}

function runOf(raw: string): string | null {
  const parsed: unknown = JSON.parse(raw)
  const runId = parsed && typeof parsed === 'object' && 'activeRunId' in parsed ? parsed.activeRunId : null
  return typeof runId === 'string' && runId ? runId : null
}

/** The run the old state was about, or null. State without a run can't be matched to a folder. */
export function legacyRunId(): string | null {
  try {
    const raw = localStorage.getItem(OLD_STATE_KEY)
    return raw ? runOf(raw) : null
  } catch (err) {
    console.warn('[review] could not read the earlier review state', err)
    return null
  }
}

/** Moves the old state about `runId`, if it is about that run, to this folder's key. */
export function adoptLegacyState(runId: string, stateKey: string): boolean {
  if (legacyRunId() !== runId) return false
  try {
    moveItem(OLD_STATE_KEY, stateKey)
    return true
  } catch (err) {
    console.warn('[review] could not move the earlier review state', err)
    return false
  }
}

/** Moves a confirmed run's open tabs and unsent messages to this folder. */
export function adoptLegacyThreads(runId: string, workspaceKey: string) {
  if (workspaceKey === OLD_LABEL) return
  try {
    for (const prefix of THREAD_PREFIXES) moveItem(`${prefix}::${OLD_LABEL}::${runId}`, `${prefix}::${workspaceKey}::${runId}`)
  } catch (err) {
    console.warn('[review] could not move earlier thread drafts', err)
  }
}

/** Takes a confirmed run's unsent issue changes out of the old lists, and returns them as stored. */
export function takeLegacyPatches(runId: string): unknown[] {
  const taken: unknown[] = []
  for (const key of OLD_PATCH_KEYS) {
    try {
      const raw = localStorage.getItem(key)
      const entries: unknown = raw ? JSON.parse(raw) : null
      if (!Array.isArray(entries)) continue
      const isOurs = (e: unknown) => Boolean(e && typeof e === 'object' && 'runId' in e && e.runId === runId)
      const rest = entries.filter(e => !isOurs(e))
      if (rest.length === entries.length) continue
      taken.push(...entries.filter(isOurs))
      if (rest.length > 0) localStorage.setItem(key, JSON.stringify(rest))
      else localStorage.removeItem(key)
    } catch (err) {
      console.warn('[review] could not read earlier unsent changes', err)
    }
  }
  return taken
}
