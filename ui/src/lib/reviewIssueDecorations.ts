import type { IssueKind, IssueStatus, AnchorRole, ReviewIssue, RevisionStatus } from '../stores/reviewIssueStore'
import { anchorRange, isCut, issueAnchors, pathsMatch } from './reviewIssueMigration'
import type { CutContext } from './reviewCut'

/**
 * Pure part of the review highlights (design 5.2): which anchors of which issues are drawn in the
 * open file, and with which classes. `ReviewExtension` turns the specs into ProseMirror decorations.
 *
 * - span anchors: the Phase 1 highlight (`margin-review-highlight`)
 * - passage anchors: a lighter wash over the whole passage (`margin-review-passage`)
 * - occurrence / evidence anchors: a dotted underline (`margin-review-occurrence`)
 * Selecting an issue marks every one of its anchors `active`. Held and stale issues draw nothing.
 * Applied, resolved and dismissed issues are tracked but drawn only while open, so finished
 * work does not stay marked in the text. An applied cut has no text to mark: it is a point, drawn
 * as a small marker.
 */

export type AnchorDisplayStatus = 'pending' | 'applied' | 'dismissed'
export type AnchorStyle = 'span' | 'passage' | 'occurrence'

/** One anchor the plugin tracks through edits. `index` is the anchor's position in `issue.anchors`. */
export interface TrackedAnchor {
  id: string
  index: number
  from: number
  to: number
  category: string
  status: AnchorDisplayStatus
  style: AnchorStyle
  /** One of several locations (repetition, continuity): editing it drops only this anchor. */
  multi?: boolean
  /** The author kept this location as it is: drawn fainter */
  kept?: boolean
  /** Resolved or dismissed: an edit to it just drops the anchor instead of making the issue stale */
  closed?: boolean
  /** The issue has a location navigator (several places to step through), so the current one is drawn stronger */
  navigable?: boolean
  /** The suggestion is to cut these words. Once cut, the anchor is a point (`from === to`). */
  cut?: { quote: string; context: CutContext | null }
}

export interface InlineDecorationSpec {
  type: 'inline'
  from: number
  to: number
  attrs: Record<string, string>
}

export interface BadgeDecorationSpec {
  type: 'badge'
  pos: number
  issueId: string
  revision: RevisionStatus
  title: string
  key: string
}

/** Where words were cut, shown while the issue is open. */
export interface CutPointDecorationSpec {
  type: 'cut-point'
  pos: number
  issueId: string
  title: string
  key: string
}

export type ReviewDecorationSpec = InlineDecorationSpec | BadgeDecorationSpec | CutPointDecorationSpec

export const STYLE_CLASS: Record<AnchorStyle, string> = {
  span: 'margin-review-highlight',
  passage: 'margin-review-passage',
  occurrence: 'margin-review-occurrence',
}

/** Every class that marks a clickable review anchor in the editor. */
export const REVIEW_ANCHOR_SELECTOR =
  '.margin-review-highlight, .margin-review-passage, .margin-review-occurrence, .margin-review-badge, .margin-review-cut-point'

export function anchorStyleFor(kind: IssueKind | undefined, role: AnchorRole | undefined): AnchorStyle {
  if (role === 'occurrence' || role === 'evidence') return 'occurrence'
  if (kind === 'passage') return 'passage'
  return 'span'
}

export function displayStatus(status: IssueStatus): AnchorDisplayStatus {
  if (status === 'applied' || status === 'resolved') return 'applied'
  if (status === 'dismissed') return 'dismissed'
  return 'pending'
}

function validRange(range: { from: number; to: number } | null, docSize: number): range is { from: number; to: number } {
  return range !== null && range.from < range.to && range.to <= docSize
}

/** An applied cut's place: nothing is left there to span. */
function isCutPoint(range: { from: number; to: number } | null, docSize: number): range is { from: number; to: number } {
  return range !== null && range.from === range.to && range.to <= docSize
}

/** Occurrence or evidence anchors make an issue multi-location; a passage's end anchor does not. */
export function hasSeveralLocations(issue: ReviewIssue): boolean {
  if (issue.kind === 'passage') return false
  return issueAnchors(issue).some(a => a.role === 'occurrence' || a.role === 'evidence')
}

/**
 * Places the author can step through: every multi-location issue, and a passage that cites
 * evidence elsewhere (the passage, then each evidence passage; its end anchor is not a place).
 * A passage stays single-location for re-anchoring and staleness (`hasSeveralLocations`).
 */
export function hasNavigableLocations(issue: ReviewIssue): boolean {
  if (issue.kind !== 'passage') return hasSeveralLocations(issue)
  return issueAnchors(issue).some((a, i) => i > 0 && a.role === 'evidence' && a.exactQuote)
}

/** Whether an anchor (after the first) is a place of its own rather than a passage's end. */
export function isLocationAnchor(issue: ReviewIssue, role: AnchorRole | undefined, index: number): boolean {
  return index === 0 || issue.kind !== 'passage' || role === 'evidence'
}

function trackedAnchorsOf(issue: ReviewIssue, currentPath: string, docSize: number): TrackedAnchor[] {
  const out: TrackedAnchor[] = []
  const multi = hasSeveralLocations(issue)
  const navigable = hasNavigableLocations(issue)
  const closed = issue.status === 'resolved' || issue.status === 'dismissed'
  issueAnchors(issue).forEach((anchor, index) => {
    if (!pathsMatch(anchor.file || issue.chapter, currentPath)) return
    const range = anchorRange(issue, index)
    const cut = index === 0 && isCut(issue)
    const isPoint = cut && displayStatus(issue.status) === 'applied' && isCutPoint(range, docSize)
    if (!range || (!isPoint && !validRange(range, docSize))) return
    out.push({
      id: issue.id,
      index,
      from: range.from,
      to: range.to,
      category: issue.category,
      status: displayStatus(issue.status),
      style: anchorStyleFor(issue.kind, anchor.role),
      ...(multi ? { multi: true } : {}),
      ...(navigable ? { navigable: true } : {}),
      ...(anchor.kept ? { kept: true } : {}),
      ...(closed ? { closed: true } : {}),
      ...(cut ? { cut: { quote: issue.exact_quote, context: issue.cutContext ?? null } } : {}),
    })
  })
  return out
}

/** Anchors to draw for the open file, from the queue's issues and their resolved ranges. */
export function collectTrackedAnchors(issues: ReviewIssue[], currentPath: string | null, docSize: number): TrackedAnchor[] {
  if (!currentPath) return []
  return issues
    .filter(issue => issue.status !== 'stale' && issue.placement !== 'held')
    .flatMap(issue => trackedAnchorsOf(issue, currentPath, docSize))
}

export function anchorTitle(category: string, status: AnchorDisplayStatus, revision: RevisionStatus | undefined): string {
  if (revision === 'ready') return 'New suggestion ready — click to view'
  if (revision === 'write') return 'Writing suggestion…'
  if (revision) return `${revision === 'refine' ? 'Refining' : 'Regenerating'} suggestion…`
  if (status === 'applied') return 'Applied review suggestion — click to view or revert'
  if (status === 'dismissed') return 'Dismissed review issue — click to reopen'
  return `Review feedback (${category}) — click to view`
}

function inlineSpec(
  a: TrackedAnchor,
  from: number,
  to: number,
  selectedId: string | null,
  revision: RevisionStatus | undefined,
  selectedIndex: number,
): InlineDecorationSpec {
  const isSelected = a.id === selectedId
  // The location the navigator is on is drawn stronger than the issue's other locations
  const isCurrent = isSelected && Boolean(a.multi || a.navigable) && a.index === selectedIndex
  const statusClass = ` ${a.status}`
  const revisionClass = revision ? (revision === 'ready' ? ' revised' : ' revising') : ''
  return {
    type: 'inline',
    from,
    to,
    attrs: {
      class: `${STYLE_CLASS[a.style]}${statusClass}${revisionClass}${isSelected ? ' active' : ''}${isCurrent ? ' current' : ''}${a.kept ? ' kept' : ''}`,
      'data-review-id': a.id,
      'data-category': a.category,
      'data-status': a.status,
      'data-anchor-index': String(a.index),
      title: anchorTitle(a.category, a.status, revision),
    },
  }
}

/** A passage with a first and a last anchor is washed as one range between them. */
function passageSpans(anchors: TrackedAnchor[]): Array<{ anchor: TrackedAnchor; from: number; to: number }> {
  const byIssue = new Map<string, TrackedAnchor[]>()
  for (const a of anchors) {
    if (a.style !== 'passage') continue
    byIssue.set(a.id, [...(byIssue.get(a.id) ?? []), a])
  }
  return [...byIssue.values()].flatMap(list => {
    if (list.length < 2) return list.map(a => ({ anchor: a, from: a.from, to: a.to }))
    const first = list.reduce((m, a) => (a.from < m.from ? a : m), list[0])
    const to = Math.max(...list.map(a => a.to))
    return [{ anchor: first, from: first.from, to }]
  })
}

function badgeSpecs(anchors: TrackedAnchor[], selectedId: string | null, revisions: Record<string, RevisionStatus>): BadgeDecorationSpec[] {
  const seen = new Set<string>()
  const badges: BadgeDecorationSpec[] = []
  const ordered = [...anchors].sort((a, b) => a.index - b.index)
  for (const a of ordered) {
    const revision = a.id === selectedId ? undefined : revisions[a.id]
    if (!revision || seen.has(a.id)) continue
    seen.add(a.id)
    badges.push({
      type: 'badge',
      pos: a.to,
      issueId: a.id,
      revision,
      title: anchorTitle(a.category, a.status, revision),
      key: `review-badge-${a.id}-${revision}`,
    })
  }
  return badges
}

function cutPointSpecs(anchors: TrackedAnchor[], selectedId: string | null, docSize: number): CutPointDecorationSpec[] {
  return anchors
    .filter(a => a.cut && a.id === selectedId && isCutPoint(a, docSize))
    .map(a => ({
      type: 'cut-point',
      pos: a.from,
      issueId: a.id,
      title: 'Words were cut here. Revert puts them back.',
      key: `review-cut-${a.id}`,
    }))
}

/**
 * Decoration specs for the tracked anchors. The open issue's revision badge is hidden (its
 * dialog shows its own progress), as before Phase 3.
 */
export function computeDecorationSpecs(
  anchors: TrackedAnchor[],
  selectedId: string | null,
  revisions: Record<string, RevisionStatus>,
  docSize: number,
  selectedIndex = 0,
): ReviewDecorationSpec[] {
  // Finished issues (applied, resolved, dismissed) show only while the author has them open
  const valid = anchors.filter(a => a.from < a.to && a.to <= docSize && (a.status === 'pending' || a.id === selectedId))
  const revisionOf = (a: TrackedAnchor) => (a.id === selectedId ? undefined : revisions[a.id])
  const specs: ReviewDecorationSpec[] = valid
    .filter(a => a.style !== 'passage')
    .map(a => inlineSpec(a, a.from, a.to, selectedId, revisionOf(a), selectedIndex))
  for (const p of passageSpans(valid)) {
    specs.push(inlineSpec(p.anchor, p.from, p.to, selectedId, revisionOf(p.anchor), selectedIndex))
  }
  return [...specs, ...badgeSpecs(valid, selectedId, revisions), ...cutPointSpecs(anchors, selectedId, docSize)]
}
