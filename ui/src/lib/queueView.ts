import type { ReviewIssue } from '../stores/reviewIssueStore'

/**
 * How the review queue is shown: which issues are folded to one line, and whether closed
 * (applied, resolved or dismissed) issues are hidden. Pure helpers; the hook lives in useQueueView.ts.
 */

/** Runs whose folded issues are remembered; older runs are dropped first. */
export const MAX_REMEMBERED_RUNS = 20

/** Applied, resolved and dismissed issues: nothing is left to do on them (an applied one can still be reverted). */
export function isClosedIssue(issue: Pick<ReviewIssue, 'status'>): boolean {
  return issue.status === 'applied' || issue.status === 'resolved' || issue.status === 'dismissed'
}

/** The issues the queue lists: all of them, or only the open ones when closed ones are hidden. */
export function visibleQueueIssues<T extends Pick<ReviewIssue, 'status'>>(issues: T[], hideClosed: boolean): T[] {
  return hideClosed ? issues.filter(i => !isClosedIssue(i)) : issues
}

/** `ids` with `id` added, or removed when it is already there. */
export function toggleId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]
}

export type FoldedByRun = Record<string, string[]>

/** Parses the stored folded-issue map, dropping anything that is not a list of ids per run. */
export function parseFolded(raw: string | null): FoldedByRun {
  if (!raw) return {}
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (err) {
    if (err instanceof SyntaxError) return {}
    throw err
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const out: FoldedByRun = {}
  for (const [run, ids] of Object.entries(data as Record<string, unknown>)) {
    if (Array.isArray(ids)) out[run] = ids.filter((x): x is string => typeof x === 'string')
  }
  return out
}

/** The map with `runId`'s folded ids set (moved to the end, so it is the newest), capped in size. */
export function withFolded(map: FoldedByRun, runId: string, ids: string[]): FoldedByRun {
  const rest = Object.entries(map).filter(([run]) => run !== runId)
  const entries = ids.length > 0 ? [...rest, [runId, ids] as [string, string[]]] : rest
  return Object.fromEntries(entries.slice(-MAX_REMEMBERED_RUNS))
}
