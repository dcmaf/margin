import type { Editor } from '@tiptap/react'
import { useEditorStore } from '../stores/editorStore'
import { useReviewIssueStore, type LocationSuggestion, type ReviewIssue } from '../stores/reviewIssueStore'
import { useSettingsStore } from '../stores/settingsStore'
import { resolveAnchorInContext } from './anchorResolver'
import { API_BASE } from './api'
import { replaceWithMarkdown } from './insertMarkdown'
import { resolveLocationRange } from './issueNavigation'
import { issueAnchors } from './reviewIssueMigration'
import { flushActiveFile } from './saveFile'

/**
 * A suggestion for one location of a multi-location issue (one use of a repeated word, the wrong
 * side of a continuity clash). It is written by the same call as Regenerate, scoped to that
 * passage, stored on the anchor, and accepting it changes only that passage: the issue stays open.
 */

/** Same limit as the popover's Regenerate: a thinking model may take minutes. */
export const LOCATION_SUGGEST_TIMEOUT_MS = 330000
/** Characters of the manuscript either side of the passage sent as context. */
const CONTEXT_CHARS = 800

type Range = { from: number; to: number }

/** What the fix for this one location should do, added to the issue's diagnosis. */
export function locationDiagnosis(issue: ReviewIssue, index: number): string {
  const anchors = issueAnchors(issue)
  const anchor = anchors[index]
  const base = (issue.diagnosis || '').trim()
  if (!anchor) return base
  const right = anchors.find((a, i) => i !== index && a.right)
  if (right) return `${base} The author says this passage is right: “${right.exactQuote}”. Change only the passage under review so it agrees with it.`.trim()
  if (anchor.role === 'evidence' || anchor.role === 'primary') return `${base} Change only the passage under review.`.trim()
  return `${base} Change only this use of “${anchor.exactQuote}”: vary it or cut it, and leave the other uses alone.`.trim()
}

function surrounding(editor: Editor, range: Range): { preceding: string; following: string } {
  const doc = editor.state.doc
  try {
    return {
      preceding: doc.textBetween(Math.max(0, range.from - CONTEXT_CHARS), range.from, '\n\n'),
      following: doc.textBetween(range.to, Math.min(doc.content.size, range.to + CONTEXT_CHARS), '\n\n'),
    }
  } catch (e) {
    console.warn('Could not read the text around the location:', e)
    return { preceding: '', following: '' }
  }
}

/** The regenerate request for one location. */
export function locationRequestBody(issue: ReviewIssue, index: number, context: { preceding: string; following: string }) {
  const anchor = issueAnchors(issue)[index]
  const review = useReviewIssueStore.getState()
  return {
    active_file: anchor?.file || issue.chapter,
    quote: anchor?.exactQuote ?? '',
    diagnosis: locationDiagnosis(issue, index),
    prefix: anchor?.prefix ?? '',
    suffix: anchor?.suffix ?? '',
    previous_replacement: anchor?.suggestion?.replacement ?? '',
    preceding_context: context.preceding,
    following_context: context.following,
    author_goal: review.reviewAuthorGoal || undefined,
    context_files: review.reviewContextFiles || [],
    reference_chapters: review.reviewReferenceChapters || [],
    category: issue.category,
    session_id: review.reviewSessionId || undefined,
    harness: useSettingsStore.getState().settings?.default_harness || undefined,
  }
}

function readSuggestion(data: unknown, fallback: { prefix: string; exactQuote: string; suffix: string }): LocationSuggestion | null {
  if (!data || typeof data !== 'object') return null
  const raw = data as Record<string, unknown>
  const replacement = typeof raw.suggested_replacement === 'string' ? raw.suggested_replacement : ''
  if (!replacement.trim()) return null
  // The revision may take in neighbouring words: then it carries its own span
  const hasSpan = typeof raw.exact_quote === 'string' && raw.exact_quote !== ''
  return {
    replacement,
    prefix: hasSpan && typeof raw.prefix === 'string' ? raw.prefix : hasSpan ? '' : fallback.prefix,
    exactQuote: hasSpan ? String(raw.exact_quote) : fallback.exactQuote,
    suffix: hasSpan && typeof raw.suffix === 'string' ? raw.suffix : hasSpan ? '' : fallback.suffix,
  }
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const data: unknown = await res.json()
    if (data && typeof data === 'object' && typeof (data as { detail?: unknown }).detail === 'string') {
      return (data as { detail: string }).detail
    }
  } catch (e) {
    console.warn('Suggestion error had no JSON body:', e)
  }
  return `Request failed (${res.status})`
}

/** Writes a suggestion for one location in the open file and stores it on that anchor. */
export async function suggestForLocation(editor: Editor, issue: ReviewIssue, index: number): Promise<LocationSuggestion> {
  const path = useEditorStore.getState().currentFilePath
  const range = resolveLocationRange(editor, issue, index, path)
  const anchor = issueAnchors(issue)[index]
  if (!range || !anchor) throw new Error('This passage is not in the open file.')
  // The endpoint reads the saved chapter around the passage
  await flushActiveFile(path ?? undefined)
  const res = await fetch(`${API_BASE}/api/assist/review/regenerate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(LOCATION_SUGGEST_TIMEOUT_MS),
    body: JSON.stringify(locationRequestBody(issue, index, surrounding(editor, range))),
  })
  if (!res.ok) throw new Error(await errorDetail(res))
  const suggestion = readSuggestion(await res.json(), anchor)
  if (!suggestion) throw new Error('No suggestion came back.')
  useReviewIssueStore.getState().setLocationSuggestion(issue.id, index, suggestion)
  return suggestion
}

/** Where a location's suggestion applies: its own span beside its words, else the location's range. */
function suggestionRange(editor: Editor, issue: ReviewIssue, index: number, suggestion: LocationSuggestion): Range | null {
  const anchor = issueAnchors(issue)[index]
  const path = useEditorStore.getState().currentFilePath
  if (anchor && suggestion.exactQuote === anchor.exactQuote) return resolveLocationRange(editor, issue, index, path)
  return resolveAnchorInContext(editor, suggestion.prefix, suggestion.exactQuote, suggestion.suffix)
}

/** Replaces the location's passage with its suggestion (one undo step). False when the text moved. */
export function acceptLocationSuggestion(editor: Editor, issue: ReviewIssue, index: number): boolean {
  const suggestion = issueAnchors(issue)[index]?.suggestion
  if (!suggestion || editor.isDestroyed) return false
  const range = suggestionRange(editor, issue, index, suggestion)
  if (!range || range.from > range.to || range.to > editor.state.doc.content.size) return false
  useReviewIssueStore.getState().setLocationSuggestion(issue.id, index, null)
  const { tr } = editor.state
  replaceWithMarkdown(editor, tr, range, suggestion.replacement)
  editor.view.dispatch(tr)
  return true
}
