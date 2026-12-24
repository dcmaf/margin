import { RefreshCw } from 'lucide-react'
import type { ReviewIssue } from '../../stores/reviewIssueStore'
import { hasSuggestion } from '../../lib/reviewIssueMigration'

/**
 * Where an issue stands when it has no suggestion to accept: one is being written, something has
 * to be decided first, or none could be written. Draws nothing otherwise. Shared by the queue card
 * and the popover.
 */
export function SuggestionStatus({ issue, writing }: { issue: ReviewIssue; writing: boolean }) {
  if (writing) {
    return (
      <div
        data-testid={`suggestion-writing-${issue.id}`}
        className="flex items-center gap-1.5 text-[10.5px] italic text-[var(--text-muted)]"
      >
        <RefreshCw className="w-3 h-3 animate-spin text-[var(--accent-brown)] shrink-0" />
        <span>Writing suggestion…</span>
      </div>
    )
  }
  if (issue.suggestionAction === 'discuss' && issue.suggestionReason) {
    return (
      <div
        data-testid={`suggestion-discuss-${issue.id}`}
        className="border-l-2 border-[var(--accent-brown)] pl-2 text-[11px] leading-relaxed text-[var(--text)]"
      >
        <span className="font-medium text-[var(--text-heading)]">To decide first: </span>
        {issue.suggestionReason}
      </div>
    )
  }
  if (issue.suggestionError && !hasSuggestion(issue)) {
    return (
      <div data-testid={`suggestion-error-${issue.id}`} className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
        {issue.suggestionError}
      </div>
    )
  }
  return null
}

/** Why the suggestion works, kept quieter than the suggestion itself. */
export function SuggestionReason({ issue }: { issue: ReviewIssue }) {
  if (!issue.suggestionReason || !hasSuggestion(issue)) return null
  return (
    <p data-testid={`suggestion-reason-${issue.id}`} className="font-sans text-[10.5px] leading-relaxed text-[var(--text-muted)] select-text">
      {issue.suggestionReason}
    </p>
  )
}
