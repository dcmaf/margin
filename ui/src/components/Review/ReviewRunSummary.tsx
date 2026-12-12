import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { runSummary } from '../../lib/reviewRunSummary'
import type { RunMeta } from '../../lib/reviewApi'

const HIDDEN_KEY = 'margin-review-run-summary-hidden'

function readHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) === '1'
  } catch {
    return false // storage unavailable: show it
  }
}

/**
 * One or two quiet lines above a review's results saying how it was set up, in place of the
 * prompt bubble. The author's typed note opens on demand (always shown for a freeform review,
 * where it is the whole request). The whole line can be hidden; the choice is remembered.
 */
export function ReviewRunSummary({ meta }: { meta: RunMeta }) {
  const templates = useReviewIssueStore(s => s.templates)
  const summary = useMemo(() => runSummary(meta, templates), [meta, templates])
  const [hidden, setHidden] = useState(readHidden)
  const [noteOpen, setNoteOpen] = useState(false)

  useEffect(() => {
    try {
      if (hidden) localStorage.setItem(HIDDEN_KEY, '1')
      else localStorage.removeItem(HIDDEN_KEY)
    } catch (e) {
      console.warn('Could not remember the review summary state:', e)
    }
  }, [hidden])

  if (hidden) {
    return (
      <div className="flex justify-end shrink-0 -mb-1">
        <button
          type="button"
          data-testid="review-run-summary-show"
          onClick={() => setHidden(false)}
          className="text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-heading)] cursor-pointer"
        >
          Review settings
        </button>
      </div>
    )
  }

  const noteShown = summary.note !== null && (summary.freeform || noteOpen)
  return (
    <div data-testid="review-run-summary" className="shrink-0 flex flex-col gap-0.5 px-1 font-sans text-[11px] leading-snug text-[var(--text-muted)]">
      <div className="flex items-start gap-1.5 min-w-0">
        <div
          className="flex-1 min-w-0 truncate"
          title={[summary.title, summary.details, summary.promptOverridden ? 'edited prompt' : ''].filter(Boolean).join(' · ')}
        >
          <span data-testid="review-run-summary-title" className="font-medium text-[var(--text-secondary)]">{summary.title}</span>
          {summary.details && <span data-testid="review-run-summary-details"> · {summary.details}</span>}
          {summary.promptOverridden && <span> · edited prompt</span>}
        </div>
        <button
          type="button"
          data-testid="review-run-summary-hide"
          onClick={() => setHidden(true)}
          title="Hide the review settings"
          aria-label="Hide the review settings"
          className="shrink-0 p-0.5 rounded hover:bg-[var(--bg-hover)] hover:text-[var(--text-heading)] cursor-pointer"
        >
          <X size={11} />
        </button>
      </div>
      {(summary.focus || (summary.note && !summary.freeform)) && (
        <div className="flex flex-wrap items-center gap-x-2 min-w-0">
          {summary.focus && <span data-testid="review-run-summary-focus" className="break-words">{summary.focus}</span>}
          {summary.note && !summary.freeform && (
            <button
              type="button"
              data-testid="review-run-summary-note-toggle"
              onClick={() => setNoteOpen(open => !open)}
              aria-expanded={noteOpen}
              className="flex items-center gap-0.5 hover:text-[var(--text-heading)] cursor-pointer"
            >
              {noteOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              <span>Your note</span>
            </button>
          )}
        </div>
      )}
      {noteShown && (
        <div
          data-testid="review-run-summary-note"
          className="mt-0.5 pl-2 border-l-2 border-[var(--border-subtle)] text-[var(--text-secondary)] whitespace-pre-wrap break-words max-h-24 overflow-y-auto"
        >
          {summary.note}
        </div>
      )}
    </div>
  )
}
