import type { AnchorRole, LocationSuggestion, ReviewIssue } from '../stores/reviewIssueStore'
import { anchorRange, issueAnchors, pathsMatch } from './reviewIssueMigration'
import { hasNavigableLocations, isLocationAnchor } from './reviewIssueDecorations'

/**
 * The places a multi-location issue points at (a repeated word's occurrences, the two sides of a
 * continuity clash), for the queue card's and popover's location navigator.
 *
 * A passage issue's extra anchor marks where the passage ends, so it is one location, not two.
 */

export type LocationState =
  /** In the open file and still found there */
  | 'open'
  /** In the open file, but its text was edited or is gone */
  | 'edited'
  /** In another file: opening it finds the text */
  | 'elsewhere'
  /** The author kept it as it is */
  | 'kept'
  /** The author said this side of a conflict is right */
  | 'right'

export interface IssueLocation {
  index: number
  file: string
  role: AnchorRole
  label: string
  prefix: string
  quote: string
  suffix: string
  range: { from: number; to: number } | null
  state: LocationState
  /** A fix written for this location alone, waiting for Accept */
  suggestion: LocationSuggestion | null
}

/** Characters of context shown either side of a location's quote. */
export const LOCATION_CONTEXT_CHARS = 40

export function isMultiLocation(issue: ReviewIssue): boolean {
  return hasNavigableLocations(issue) && issueAnchors(issue).filter(a => a.exactQuote).length > 1
}

// Categories whose evidence is the other side of a clash, so the author picks which side is right
const CONFLICT_CATEGORY = /contin|consisten|contradict|timeline|fact|lore|world|character|point.?of.?view|^pov$/i

/** A finding about two passages that disagree (a continuity slip, a character acting against their sheet). */
export function isConflictIssue(issue: ReviewIssue): boolean {
  return CONFLICT_CATEGORY.test(issue.category || '') && issueAnchors(issue).some(a => a.role === 'evidence' && a.exactQuote)
}

/** The anchor the author said is right, or null before they choose. */
export function rightAnchorIndex(issue: ReviewIssue): number | null {
  const at = issueAnchors(issue).findIndex(a => a.right)
  return at < 0 ? null : at
}

export function fileLabel(file: string): string {
  const name = file.split('/').pop() || file
  return name.replace(/\.md$/i, '')
}

function roleLabel(role: AnchorRole, file: string, primaryFile: string, ordinal: number, hasEvidence: boolean): string {
  if (hasEvidence) {
    const where = pathsMatch(file, primaryFile) ? 'Here' : fileLabel(file)
    return role === 'evidence' ? `Evidence · ${where}` : where
  }
  return `Occurrence ${ordinal}`
}

function locationState(range: { from: number; to: number } | null, file: string, currentPath: string | null, kept: boolean, right: boolean): LocationState {
  if (right) return 'right'
  if (kept) return 'kept'
  if (!currentPath || !pathsMatch(file, currentPath)) return 'elsewhere'
  return range ? 'open' : 'edited'
}

/** Every location of the issue, in anchor order, labelled and with its state in the open file. */
export function issueLocations(issue: ReviewIssue, currentPath: string | null): IssueLocation[] {
  const anchors = issueAnchors(issue)
  const primaryFile = anchors[0]?.file || issue.chapter
  const hasEvidence = anchors.some(a => a.role === 'evidence')
  const out: IssueLocation[] = []
  anchors.forEach((anchor, index) => {
    if (!anchor.exactQuote || !isLocationAnchor(issue, anchor.role, index)) return
    const file = anchor.file || issue.chapter
    const role: AnchorRole = anchor.role ?? (index === 0 ? 'primary' : 'occurrence')
    const range = anchorRange(issue, index)
    out.push({
      index,
      file,
      role,
      label: roleLabel(role, file, primaryFile, out.length + 1, hasEvidence),
      prefix: anchor.prefix.slice(-LOCATION_CONTEXT_CHARS),
      quote: anchor.exactQuote,
      suffix: anchor.suffix.slice(0, LOCATION_CONTEXT_CHARS),
      range,
      state: locationState(range, file, currentPath, Boolean(anchor.kept), Boolean(anchor.right)),
      suggestion: anchor.suggestion ?? null,
    })
  })
  return out
}

/** Position of `anchorIndex` within the locations list (0 when it is not one of them). */
export function locationPosition(locations: IssueLocation[], anchorIndex: number): number {
  const at = locations.findIndex(l => l.index === anchorIndex)
  return at < 0 ? 0 : at
}

/** The location `delta` steps from the current one, wrapping round at either end. */
export function stepLocation(locations: IssueLocation[], anchorIndex: number, delta: number): IssueLocation | null {
  if (locations.length === 0) return null
  const n = locations.length
  const next = (((locationPosition(locations, anchorIndex) + delta) % n) + n) % n
  return locations[next]
}

export interface LocationProgress {
  total: number
  /** Still to decide: neither edited nor kept */
  left: number
  kept: number
  edited: number
  /** Mechanical findings: uses still in the text (the count less edited ones), and its flag level */
  uses?: number
  threshold?: number
  /** Every location decided, or the count is below the level it was flagged at */
  done: boolean
}

/**
 * How far the author is through a multi-location issue. Edited locations count as fixed and kept
 * ones as decided; for a counted finding the uses left are compared with its threshold. The edit
 * may not have removed the word, so this is a guide: a recount is the exact check.
 */
export function locationProgress(issue: ReviewIssue, locations: IssueLocation[]): LocationProgress {
  const kept = locations.filter(l => l.state === 'kept' || l.state === 'right').length
  const edited = locations.filter(l => l.state === 'edited').length
  const left = locations.length - kept - edited
  const out: LocationProgress = { total: locations.length, left, kept, edited, done: left === 0 }
  const count = issue.metricInfo?.count
  const threshold = issue.metricInfo?.threshold
  if (typeof count === 'number' && typeof threshold === 'number' && threshold > 0) {
    out.uses = Math.max(0, count - edited)
    out.threshold = threshold
    out.done = out.done || out.uses < threshold
  }
  return out
}

/** One line for the popover and queue card, such as "4 of 9 left · 7 uses, flagged at 5". */
export function progressText(p: LocationProgress): string {
  const decided = p.left === 0 ? 'All decided' : `${p.left} of ${p.total} left`
  if (p.uses === undefined || p.threshold === undefined) return decided
  const level = p.uses < p.threshold ? `${p.uses} uses, under the limit of ${p.threshold}` : `${p.uses} uses, flagged at ${p.threshold}`
  return `${decided} · ${level}`
}
