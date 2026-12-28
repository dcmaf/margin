import type { ReviewIssue } from '../stores/reviewIssueStore'
import { isConflictIssue, isMultiLocation, issueLocations, rightAnchorIndex, type IssueLocation } from './issueLocations'

/**
 * The message "Suggest a fix" sends in an issue's thread: what a useful answer looks like for
 * this kind of issue, plus its locations with the author's decisions so far, so the reply can
 * say which uses to keep and give replacements for the rest. Pure: no store or editor access.
 */

/** Locations listed in the message; a long repetition is cut here, with a note. */
const MAX_LISTED = 30

function locationLine(loc: IssueLocation, n: number): string {
  const where = loc.prefix || loc.suffix ? `…${loc.prefix}[${loc.quote}]${loc.suffix}…` : `[${loc.quote}]`
  const file = loc.state === 'elsewhere' ? ` (in ${loc.file})` : ''
  const decided =
    loc.state === 'right' ? ' (I say this one is right)'
    : loc.state === 'kept' ? ' (I am keeping this one)'
    : loc.state === 'edited' ? ' (not found as quoted, so I may have edited it: check the file)'
    : ''
  return `${n}. ${loc.label}${file}: ${where.replace(/\s+/g, ' ').trim()}${decided}`
}

function locationList(locations: IssueLocation[]): string {
  const lines = locations.slice(0, MAX_LISTED).map((loc, i) => locationLine(loc, i + 1))
  if (locations.length > MAX_LISTED) lines.push(`(${locations.length - MAX_LISTED} more not listed)`)
  return lines.join('\n')
}

function repetitionAsk(issue: ReviewIssue, locations: IssueLocation[]): string {
  const metric = issue.metricInfo
  const limit = typeof metric?.threshold === 'number' && metric.threshold > 0
    ? ` It is flagged at ${metric.threshold} uses, so leave fewer than that.`
    : ''
  return [
    `Suggest how to resolve this repetition.${limit}`,
    'Say which uses to keep (the ones that carry the most weight) and which to change. For each one to change, quote it with a few words around it and give the replacement text, or say to cut it. Leave the uses I am keeping or have edited alone. Keep the list short and in order.',
    '',
    'The uses:',
    locationList(locations),
  ].join('\n')
}

function conflictAsk(issue: ReviewIssue, locations: IssueLocation[]): string {
  const right = rightAnchorIndex(issue)
  const ask = right === null
    ? 'Suggest how to resolve this. Say which passage is right, given the chapter and my notes, and why in a sentence. Then give the replacement text for the passage that should change, quoting it with a few words around it.'
    : 'Suggest how to resolve this. I have said which passage is right. Give the replacement text for each other passage so it agrees with that one, quoting each with a few words around it.'
  return [ask, '', 'The passages:', locationList(locations)].join('\n')
}

function evidenceAsk(locations: IssueLocation[]): string {
  return [
    'Suggest how to resolve this. The first passage is the one the issue is about; the others are what the review cites in support. Say what to change and where, quoting each passage to change with a few words around it and giving its replacement text. Leave passages that need no change alone.',
    '',
    'The passages:',
    locationList(locations),
  ].join('\n')
}

function singleAsk(issue: ReviewIssue): string {
  const quote = (issue.exact_quote || '').replace(/\s+/g, ' ').trim()
  const target = quote ? ` for “${quote}”` : ''
  return `Suggest how to resolve this issue. Give the replacement text${target}, with a sentence on why it works. If there is a genuinely different way to fix it, give that as one alternative.`
}

/** The message for an issue's "Suggest a fix" button. */
export function suggestFixPrompt(issue: ReviewIssue, currentPath: string | null): string {
  if (!isMultiLocation(issue)) return singleAsk(issue)
  const locations = issueLocations(issue, currentPath)
  if (isConflictIssue(issue)) return conflictAsk(issue, locations)
  if (locations.some(l => l.role === 'evidence')) return evidenceAsk(locations)
  return repetitionAsk(issue, locations)
}
