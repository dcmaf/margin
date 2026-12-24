import type { AssistLogEntry } from '../components/AssistTelemetryModal'
import type { ReviewIssue } from '../stores/reviewIssueStore'

/**
 * Which telemetry log belongs to one review issue, for the popover's telemetry button.
 *
 * A log is only ever shown for the issue it ran for: the issue's own Regenerate / Refine call,
 * or the review run that found it. Margin's own counts (repetition, rhythm and other mechanical
 * findings) made no model call, so they get a short computed entry describing the count instead.
 */

const REVISION_MODES = new Set(['review_refine', 'review_regenerate', 'review_suggest'])
const RUN_MODES = new Set(['review', 'review_harness'])

type IssueLike = Pick<ReviewIssue, 'id' | 'exact_quote' | 'chapter' | 'diagnosis' | 'origin' | 'runId' | 'anchors' | 'title' | 'category'>

/** The run a log entry belongs to: review logs carry `run_id`, and use the run id as session id. */
export function logRunId(log: AssistLogEntry | null | undefined): string | null {
  if (!log) return null
  const runId = (log as AssistLogEntry & { run_id?: unknown }).run_id
  if (typeof runId === 'string' && runId) return runId
  return log.session_id || null
}

function issueQuotes(issue: IssueLike): Set<string> {
  const quotes = new Set<string>()
  if (issue.exact_quote) quotes.add(issue.exact_quote)
  for (const a of issue.anchors ?? []) if (a.exactQuote) quotes.add(a.exactQuote)
  return quotes
}

function sameRun(issue: IssueLike, log: AssistLogEntry): boolean {
  const logRun = logRunId(log)
  return !issue.runId || !logRun || logRun === issue.runId
}

/** Whether the log's call was about this issue: by its id when it has one, else by its passage. */
function logIsAbout(issue: IssueLike, quotes: Set<string>, log: AssistLogEntry): boolean {
  const issueId = (log as AssistLogEntry & { issue_id?: unknown }).issue_id
  if (typeof issueId === 'string' && issueId) return issueId === issue.id
  return Boolean(log.selected_text && quotes.has(log.selected_text))
}

/** The latest log of a call that wrote this issue's suggestion (first or revised), in this issue's run. */
export function findRevisionLog(issue: IssueLike, logs: AssistLogEntry[]): AssistLogEntry | null {
  const quotes = issueQuotes(issue)
  for (let i = logs.length - 1; i >= 0; i--) {
    const l = logs[i]
    if (REVISION_MODES.has(l.mode) && logIsAbout(issue, quotes, l) && sameRun(issue, l)) return l
  }
  return null
}

/** The run-level review log that found this issue, by id or by the issue's run. */
export function findRunLog(issue: IssueLike, logs: AssistLogEntry[], reviewLogId: string | null): AssistLogEntry | null {
  if (reviewLogId) {
    const byId = logs.find(l => l.id === reviewLogId)
    if (byId && runLogFits(issue, byId)) return byId
  }
  if (!issue.runId) return null
  for (let i = logs.length - 1; i >= 0; i--) {
    const l = logs[i]
    if (RUN_MODES.has(l.mode) && logRunId(l) === issue.runId) return l
  }
  return null
}

/** A run log is only this issue's when it is a review run log from the issue's own run. */
export function runLogFits(issue: IssueLike, log: AssistLogEntry | null | undefined): log is AssistLogEntry {
  if (!log || !RUN_MODES.has(log.mode)) return false
  const logRun = logRunId(log)
  return Boolean(issue.runId && logRun && logRun === issue.runId)
}

export function isComputedIssue(issue: Pick<ReviewIssue, 'origin'>): boolean {
  return issue.origin === 'mechanical'
}

/** A telemetry entry for a finding Margin counted itself: what was counted and where, no model call. */
export function computedIssueLog(issue: IssueLike): AssistLogEntry {
  const occurrences = (issue.anchors ?? []).filter(a => a.exactQuote)
  const lines = occurrences.length
    ? occurrences.map((a, i) => `${i + 1}. ${a.file || issue.chapter}: “${a.exactQuote}”`)
    : [`1. ${issue.chapter}: “${issue.exact_quote}”`]
  const label = issue.title || issue.category
  return {
    id: `computed_${issue.id}`,
    timestamp: '',
    mode: 'review_computed',
    session_id: issue.runId ?? undefined,
    system_prompt: '',
    user_prompt: `Margin counted this finding in ${issue.chapter} without calling a model.`,
    instruction: `[Computed] ${label}`,
    output: `${issue.diagnosis}\n\nOccurrences:\n${lines.join('\n')}`,
    selected_text: issue.exact_quote,
    active_filename: issue.chapter,
    success: true,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  }
}

/**
 * The log to show without a fetch: the issue's own revision log, else (for a computed finding) the
 * computed entry, else the loaded run log when it is from this issue's run.
 */
export function immediateIssueLog(
  issue: IssueLike,
  ownLog: AssistLogEntry | null | undefined,
  runLog: AssistLogEntry | null | undefined,
): AssistLogEntry | null {
  if (ownLog) return ownLog
  if (isComputedIssue(issue)) return computedIssueLog(issue)
  return runLogFits(issue, runLog) ? runLog : null
}

/** After fetching every log: this issue's revision log, else the run that found it. */
export function pickIssueLog(issue: IssueLike, logs: AssistLogEntry[], reviewLogId: string | null): AssistLogEntry | null {
  return findRevisionLog(issue, logs) ?? (isComputedIssue(issue) ? computedIssueLog(issue) : findRunLog(issue, logs, reviewLogId))
}
