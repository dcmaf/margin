import { ChevronDown, ChevronRight, FileText } from 'lucide-react'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { renderMarkdown } from '../markdownNodes'
import { RevisePlanButton } from './RevisePlanButton'

/**
 * The run's letter (design 4.3), collapsible, above the queue. The run notes come first so an old
 * review still says how it was produced (8.6). Markdown is rendered to React nodes, never as HTML.
 */
export function ReviewLetter() {
  const summary = useReviewIssueStore(s => s.summaryMarkdown)
  const notes = useReviewIssueStore(s => s.runNotes)
  const collapsed = useReviewIssueStore(s => s.panelCollapse.letter)
  if (!summary) return null

  return (
    <div data-testid="review-letter-section" className="shrink-0 mx-1 border border-[var(--border-subtle)] rounded-[8px] bg-[var(--bg)] overflow-hidden">
      <button
        type="button"
        data-testid="review-letter-toggle"
        aria-expanded={!collapsed}
        onClick={() => useReviewIssueStore.getState().setPanelCollapsed('letter', !collapsed)}
        className="w-full flex items-center gap-1.5 px-2 py-1.5 bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] text-left cursor-pointer select-none"
      >
        {collapsed ? <ChevronRight className="w-3.5 h-3.5 text-[var(--text-secondary)]" /> : <ChevronDown className="w-3.5 h-3.5 text-[var(--text-secondary)]" />}
        <FileText className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
        <span className="text-[11.5px] font-medium text-[var(--text-heading)]">Letter</span>
      </button>
      {!collapsed && (
        <div className="px-2.5 py-2 max-h-[320px] overflow-y-auto overflow-x-auto break-words text-[11.5px] text-[var(--text)] leading-relaxed select-text">
          {notes.length > 0 && (
            <p data-testid="review-letter-notes" className="mb-1.5 text-[10.5px] italic text-[var(--text-muted)]">
              {notes.join(' ')}
            </p>
          )}
          {renderMarkdown(summary)}
          <RevisePlanButton />
        </div>
      )}
    </div>
  )
}
