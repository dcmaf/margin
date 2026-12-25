import type { ReviewIssue, RevisionStatus } from '../stores/reviewIssueStore'
import { isClosedIssue } from './queueView'
import { canAcceptIssue, pathsMatch } from './reviewIssueMigration'
import { riskOf } from './reviewRisk'

/** Which fixes the Review fixes window offers (docs/design/review-automation.md, section 2). */

const KIND_NAMES: Record<string, string> = {
  grammar: 'Grammar',
  stock_phrase: 'Stock phrase',
  filler: 'Filler',
  restated: 'Repeats something',
  rhythm: 'Rhythm',
  voice: 'Voice',
  image: 'Image',
  dialogue: 'Dialogue',
  fact: 'Fact',
  motive: 'Motive',
  structure: 'Structure',
}

/** The kind of fix, or the finding's category when the suggestion names none. */
export function fixKind(issue: Pick<ReviewIssue, 'change' | 'category'>): string {
  const category = issue.category.replace(/_/g, ' ')
  return KIND_NAMES[issue.change ?? ''] ?? category.charAt(0).toUpperCase() + category.slice(1)
}

export interface FixesBeingMade {
  revisionStatus: Record<string, RevisionStatus>
  /** Issues whose thread is answering now */
  runningThreads: ReadonlySet<string>
}

/** Open Low and Medium fixes whose wording is not being written right now. */
export function readyFixes(issues: ReviewIssue[], { revisionStatus, runningThreads }: FixesBeingMade): ReviewIssue[] {
  return issues.filter(issue => {
    const level = riskOf(issue)
    if (level !== 'low' && level !== 'medium') return false
    if (isClosedIssue(issue) || issue.status === 'stale' || !canAcceptIssue(issue)) return false
    const revision = revisionStatus[issue.id]
    return (!revision || revision === 'ready') && !runningThreads.has(issue.id)
  })
}

/** The chapter whose fixes the window shows: the open one when it has any, else the first that does. */
export function chapterToFix(ready: ReviewIssue[], currentPath: string | null): string | null {
  const here = currentPath && ready.some(i => pathsMatch(i.chapter, currentPath))
  return here ? currentPath : ready[0]?.chapter ?? null
}

/** High-risk suggestions of a chapter, which stay in the queue. */
export function countHighRisk(issues: ReviewIssue[], chapter: string): number {
  return issues.filter(i => riskOf(i) === 'high' && !isClosedIssue(i) && canAcceptIssue(i) && pathsMatch(i.chapter, chapter)).length
}

/** A Low fix starts ticked, unless the author is still talking about it or has `refused` it. */
export function startsTicked(issue: ReviewIssue, refused: ReadonlySet<string>): boolean {
  return riskOf(issue) === 'low' && issue.status !== 'in_discussion' && !refused.has(issue.id)
}
