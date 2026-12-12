import type { ReviewIssue } from '../stores/reviewIssueStore'
import { pathsMatch } from './reviewIssueMigration'
import { GENERAL_THREAD as GENERAL } from './reviewThreadApi'

/**
 * Selection routing for issue threads (design 6.1): which open issue a selection belongs to,
 * and the prefix / quote / suffix anchor for a new issue made from a selection. Pure.
 */

export interface DocRange {
  from: number
  to: number
}

/** Issues the author can still talk about; closed ones never capture a selection. */
const ROUTABLE = new Set(['pending', 'in_discussion', 'affected'])
export const ANCHOR_CONTEXT_CHARS = 60

function overlap(a: DocRange, b: DocRange): number {
  return Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from))
}

/** Every editor range the issue is decorated at: its primary range and any anchor ranges. */
export function issueRanges(issue: ReviewIssue, file: string): DocRange[] {
  const ranges: DocRange[] = []
  if (issue.range && pathsMatch(issue.chapter, file)) ranges.push(issue.range)
  for (const anchor of issue.anchors ?? []) {
    if (anchor.range && pathsMatch(anchor.file, file)) ranges.push(anchor.range)
  }
  return ranges
}

/** The open issue whose anchors overlap the selection most, or null. */
export function findOverlappingIssue(issues: ReviewIssue[], file: string, selection: DocRange): ReviewIssue | null {
  if (selection.to <= selection.from) return null
  let best: ReviewIssue | null = null
  let bestOverlap = 0
  for (const issue of issues) {
    if (!ROUTABLE.has(issue.status)) continue
    const most = Math.max(0, ...issueRanges(issue, file).map(r => overlap(r, selection)))
    if (most > bestOverlap) {
      best = issue
      bestOverlap = most
    }
  }
  return best
}

export interface SelectionAnchor {
  prefix: string
  exactQuote: string
  suffix: string
}

/**
 * Builds the anchor for "New issue from selection" from the plain text before, inside and after
 * the selection. Prefix and suffix are cut at a line break so they stay inside the paragraph.
 */
export function selectionAnchor(before: string, selected: string, after: string, maxContext = ANCHOR_CONTEXT_CHARS): SelectionAnchor {
  const tail = before.slice(-maxContext)
  const prefix = tail.includes('\n') ? tail.slice(tail.lastIndexOf('\n') + 1) : tail
  const head = after.slice(0, maxContext)
  const suffix = head.includes('\n') ? head.slice(0, head.indexOf('\n')) : head
  return { prefix, exactQuote: selected, suffix }
}

/** Short title for an ad-hoc issue: the note's first line, else the quote's start. */
export function adhocIssueTitle(note: string, quote: string, max = 60): string {
  const source = note.trim().split('\n')[0] || quote.trim().replace(/\s+/g, ' ')
  return source.length > max ? `${source.slice(0, max - 1).trimEnd()}…` : source
}

/** Short tab label for an issue thread. */
export function threadTabLabel(issueId: string, issue: ReviewIssue | undefined): string {
  if (issueId === GENERAL) return 'General'
  if (!issue) return 'Issue'
  const label = issue.title || issue.category || 'Issue'
  return issue.priority !== undefined ? `#${issue.priority} ${label}` : label
}
