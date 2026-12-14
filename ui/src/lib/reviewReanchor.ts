/**
 * Phase 3d re-anchoring status transitions & scene fallback (design 5.1, 7.3, 15).
 *
 * After an accepted changeset (or external edit):
 *   1. Anchor still resolves -> unchanged.
 *   2. Rewritten by this issue's own thread -> `applied` (prompts "Mark resolved?"). Accepting the
 *      thread's change does this even when the quote survives: see `ownIssueTransition`.
 *   3. Rewritten by another thread -> `affected` (links to that thread).
 *   4. Gone without an explaining thread -> `stale`, falling back to `scene.heading` lookup.
 */
import type { ReviewIssue } from '../stores/reviewIssueStore'
import { pathsMatch } from './reviewIssueMigration'
import type { ChangesetFile, ChangesetManifest } from './reviewChangesetApi'

export interface ReanchorTransition {
  issueId: string
  status: ReviewIssue['status']
  affectedByIssueId?: string | null
  sceneFallbackLine?: number | null
}

const REANCHORABLE = new Set<ReviewIssue['status']>(['pending', 'in_discussion', 'affected'])

function findFileText(fileTexts: Record<string, string>, file: string): string | null {
  for (const [k, v] of Object.entries(fileTexts)) {
    if (pathsMatch(k, file)) return v
  }
  return null
}

function findSceneHeadingLine(text: string, heading: string): number | null {
  if (!heading.trim()) return null
  const needle = heading.trim().toLowerCase()
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].replace(/^#+\s*/, '').trim().toLowerCase()
    if (clean === needle || clean.includes(needle)) {
      return i + 1
    }
  }
  return null
}

export function reanchorIssuesAfterChangeset(
  issues: ReadonlyArray<ReviewIssue>,
  touchedFiles: ReadonlyArray<string>,
  sourceIssueId: string | null,
  fileTexts: Record<string, string>
): ReanchorTransition[] {
  const transitions: ReanchorTransition[] = []

  for (const issue of issues) {
    if (!REANCHORABLE.has(issue.status)) continue
    const primaryFile = issue.anchors?.[0]?.file || issue.chapter
    if (!primaryFile || !touchedFiles.some(f => pathsMatch(f, primaryFile))) continue
    const text = findFileText(fileTexts, primaryFile)
    if (text === null) continue

    const quote = (issue.exact_quote || issue.anchors?.[0]?.exactQuote || '').trim()
    if (!quote) continue
    if (text.includes(quote)) continue // Anchor still resolves -> no status change

    if (sourceIssueId && issue.id === sourceIssueId) {
      transitions.push({ issueId: issue.id, status: 'applied' })
    } else if (sourceIssueId && issue.id !== sourceIssueId) {
      transitions.push({ issueId: issue.id, status: 'affected', affectedByIssueId: sourceIssueId })
    } else {
      const heading = issue.anchors?.[0]?.scene?.heading ?? ''
      const sceneFallbackLine = findSceneHeadingLine(text, heading)
      transitions.push({ issueId: issue.id, status: 'stale', sceneFallbackLine })
    }
  }

  return transitions
}

const OPEN = new Set<ReviewIssue['status']>(['pending', 'in_discussion', 'affected', 'stale'])

/** Every change's status: each hunk's, or the file's own when it has no hunks. */
function changeStatuses(files: ReadonlyArray<ChangesetFile>): string[] {
  return files.flatMap(f => (f.hunks.length > 0 ? f.hunks.map(h => h.status) : [f.status]))
}

const hasAccepted = (cs: ChangesetManifest) => changeStatuses(cs.files).includes('accepted')

/**
 * What deciding a changeset does to the issue whose thread proposed it. Once nothing in it is
 * undecided and something was accepted, the issue is `applied`, whether or not its quote survived
 * (a fix often changes the words around it). Reverting the only accepted changeset reopens it.
 *
 * `before` is the changeset as it was; `all` is the run's changesets, `after` included or not.
 */
export function ownIssueTransition(
  issues: ReadonlyArray<ReviewIssue>,
  before: ChangesetManifest | undefined,
  after: ChangesetManifest,
  all: ReadonlyArray<ChangesetManifest>
): ReanchorTransition | null {
  const issue = issues.find(i => i.id === after.issueId)
  if (!issue) return null
  if (hasAccepted(after)) {
    const undecided = changeStatuses(after.files).includes('pending')
    return !undecided && OPEN.has(issue.status) ? { issueId: issue.id, status: 'applied' } : null
  }
  if (issue.status !== 'applied' || !before || !hasAccepted(before)) return null
  const stillApplied = all.some(cs => cs.id !== after.id && cs.issueId === issue.id && hasAccepted(cs))
  return stillApplied ? null : { issueId: issue.id, status: 'in_discussion' }
}
