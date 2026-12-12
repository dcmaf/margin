/**
 * Phase 3d re-anchoring status transitions & scene fallback (design 5.1, 7.3, 15).
 *
 * After an accepted changeset (or external edit):
 *   1. Anchor still resolves -> unchanged.
 *   2. Rewritten by this issue's own thread -> `applied` (prompts "Mark resolved?").
 *   3. Rewritten by another thread -> `affected` (links to that thread).
 *   4. Gone without an explaining thread -> `stale`, falling back to `scene.heading` lookup.
 */
import type { ReviewIssue } from '../stores/reviewIssueStore'
import { pathsMatch } from './reviewIssueMigration'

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
