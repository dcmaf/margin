import type { IssueSeverity, ReviewIssue } from '../stores/reviewIssueStore'
import type { RunMeta } from './reviewApi'

/**
 * Ordering and grouping for the review queue (design 4.3: "priority, then severity") and the
 * Held list (9.3). Issues without priority or severity (every legacy issue) fall back to
 * document order, which is how the queue was sorted before Phase 3.
 */

const SEVERITY_RANK: Record<IssueSeverity, number> = { critical: 0, major: 1, minor: 2 }
const NO_RANK = Number.MAX_SAFE_INTEGER

export function severityRank(severity: IssueSeverity | undefined): number {
  return severity ? SEVERITY_RANK[severity] : NO_RANK
}

function priorityRank(priority: number | undefined): number {
  return typeof priority === 'number' && priority > 0 ? priority : NO_RANK
}

/** Priority (1 first), then severity (critical first), then position in the document. */
export function compareQueueIssues(a: ReviewIssue, b: ReviewIssue, offsetOf: (issue: ReviewIssue) => number): number {
  const byPriority = priorityRank(a.priority) - priorityRank(b.priority)
  if (byPriority !== 0) return byPriority
  const bySeverity = severityRank(a.severity) - severityRank(b.severity)
  if (bySeverity !== 0) return bySeverity
  const posA = offsetOf(a)
  const posB = offsetOf(b)
  if (posA === posB) return 0
  if (posA === Infinity) return 1
  if (posB === Infinity) return -1
  return posA - posB
}

export function sortQueueIssues(issues: ReviewIssue[], offsetOf: (issue: ReviewIssue) => number): ReviewIssue[] {
  return [...issues].sort((a, b) => compareQueueIssues(a, b, offsetOf))
}

export interface IssueGroup {
  /** The letter section the issues belong to; empty for ungrouped issues. */
  group: string
  issues: ReviewIssue[]
}

/**
 * Groups already-sorted issues by `group`, keeping the sort order: a group appears where its
 * best-ranked issue does. Ungrouped issues form one unnamed group.
 */
export function groupQueueIssues(sorted: ReviewIssue[]): IssueGroup[] {
  const groups = new Map<string, ReviewIssue[]>()
  for (const issue of sorted) {
    const key = issue.group ?? ''
    const list = groups.get(key)
    if (list) list.push(issue)
    else groups.set(key, [issue])
  }
  return [...groups.entries()].map(([group, issues]) => ({ group, issues }))
}

export function hasNamedGroups(issues: ReviewIssue[]): boolean {
  return issues.some(i => Boolean(i.group))
}

/**
 * Held findings in rank order. The backend stores them ranked, so their order is kept unless they
 * carry a priority, which then wins.
 */
export function rankHeld(held: ReviewIssue[]): ReviewIssue[] {
  return held
    .map((issue, order) => ({ issue, order }))
    .sort((a, b) => {
      const byPriority = priorityRank(a.issue.priority) - priorityRank(b.issue.priority)
      return byPriority !== 0 ? byPriority : a.order - b.order
    })
    .map(e => e.issue)
}

/** "Promote top 5" moves the five highest-ranked held findings into the queue (design 9.3). */
export const PROMOTE_TOP_COUNT = 5

/** Why Margin set a finding aside instead of ranking it; other held reasons have no label. */
const SET_ASIDE_LABELS: Record<string, string> = {
  settled: 'Settled earlier',
  out_of_scope: 'Outside this review',
  against_ruling: 'Against a ruling',
}

export function setAsideLabel(issue: Pick<ReviewIssue, 'heldReason'>): string | null {
  return SET_ASIDE_LABELS[issue.heldReason ?? ''] ?? null
}

/** The server's codes for why a finding is held (review_rank.py, review_pipeline.py), in the author's terms. */
const HELD_REASONS: Record<string, string> = {
  rank: 'It ranked below the number of findings you chose to show.',
  diversity: 'The queue already has enough findings about the same paragraph.',
  below_severity: 'It is less severe than the minimum you set.',
  settled: 'You settled this in an earlier review.',
  out_of_scope: 'It is about something this type of review leaves to another one.',
  against_ruling: 'It argues against one of your rulings.',
}

/** What pointing at a held finding shows: the finding, then why it isn't in the queue. An unknown code is left out. */
export function heldTooltip(issue: Pick<ReviewIssue, 'diagnosis' | 'heldReason'>): string {
  const reason = HELD_REASONS[issue.heldReason ?? '']
  return reason ? `${issue.diagnosis}\n\nNot in the queue: ${reason}` : issue.diagnosis
}

/**
 * What the button under the held list promotes: the highest-ranked findings, passing over set-aside ones.
 * Near the end of the list (few left, or only set-aside ones) it is everything that is left.
 */
export function nextHeldToPromote(held: ReviewIssue[], count = PROMOTE_TOP_COUNT): ReviewIssue[] {
  const all = rankHeld(held)
  const ranked = all.filter(issue => setAsideLabel(issue) === null)
  return all.length <= count || ranked.length === 0 ? all : ranked.slice(0, count)
}

/** One-line label for a held finding: the quote (or title), shortened. */
export function heldLine(issue: ReviewIssue, max = 80): string {
  const text = (issue.exact_quote || issue.title || issue.diagnosis || '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

/** Shown while the backend's promote endpoint still answers 501 (it ships in wave 2). */
export const PROMOTE_UNAVAILABLE_MESSAGE = 'Promote arrives with the next update'

/** Continue resumes a stopped harness run, so it needs the run to be `stopped` and to have a harness session. */
export function canContinueRun(run: Pick<RunMeta, 'status' | 'harnessSessionId'> | null): boolean {
  return run !== null && run.status === 'stopped' && run.harnessSessionId.trim() !== ''
}
