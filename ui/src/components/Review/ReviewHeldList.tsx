import { ArrowUpCircle, ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { useReviewIssueStore, type PromoteOutcome, type ReviewIssue } from '../../stores/reviewIssueStore'
import { toast } from '../../stores/toastStore'
import { heldLine, heldTooltip, nextHeldToPromote, PROMOTE_UNAVAILABLE_MESSAGE, rankHeld, setAsideLabel, PROMOTE_TOP_COUNT } from '../../lib/reviewQueue'

/** Tells the author what happened to a Promote; a 501 leaves the item held with a gentle note. */
function reportPromoteOutcome(outcome: PromoteOutcome) {
  if (outcome.status === 'not_available') toast.info(PROMOTE_UNAVAILABLE_MESSAGE)
  else if (outcome.status === 'promoted' && outcome.message) toast.info(`Moved to the queue. ${outcome.message}`)
  else if (outcome.status === 'failed') toast.error(outcome.message ?? 'Could not promote this finding.')
}

interface HeldItemProps {
  issue: ReviewIssue
  promoting: boolean
  onPromote: (id: string) => void
}

function HeldItem({ issue, sourceLabel, promoting, onPromote }: HeldItemProps & { sourceLabel: string | null }) {
  const setAside = setAsideLabel(issue)
  return (
    <li
      data-testid={`held-item-${issue.id}`}
      className="flex items-center gap-1.5 px-2 py-1 text-[10.5px] text-[var(--text-secondary)] border-t border-[var(--border-subtle)] first:border-t-0"
      title={heldTooltip(issue)}
    >
      <span className="flex-1 min-w-0 truncate font-mono text-[var(--text)]">{heldLine(issue)}</span>
      {issue.newFromThread && (
        <span
          data-testid={`held-new-badge-${issue.id}`}
          className="shrink-0 text-[9px] px-1 rounded bg-[var(--bg-hover)] text-[var(--accent-brown)] max-w-[140px] truncate"
          title={`New, from ${sourceLabel || issue.newFromThread}`}
        >
          New, from {sourceLabel || 'thread'}
        </span>
      )}
      {setAside && (
        <span
          data-testid={`held-set-aside-${issue.id}`}
          className="shrink-0 text-[9px] px-1 rounded bg-[var(--bg-hover)] text-[var(--text-muted)]"
        >
          {setAside}
        </span>
      )}
      <span className="shrink-0 capitalize">{issue.category}</span>
      {issue.severity && <span className="shrink-0 text-[var(--text-muted)]">· {issue.severity}</span>}
      <button
        type="button"
        data-testid={`promote-held-${issue.id}`}
        onClick={() => onPromote(issue.id)}
        disabled={promoting}
        className="shrink-0 flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50 disabled:cursor-wait"
        title="Move into the queue"
      >
        {promoting ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <ArrowUpCircle className="w-2.5 h-2.5" />}
        <span>Promote</span>
      </button>
    </li>
  )
}

/**
 * Held findings (design 9.3): collapsed under the queue, one line each, no editor highlights.
 * Promote moves one into the queue; the button below moves the top five, or all that are left.
 */
export function ReviewHeldList() {
  const held = useReviewIssueStore(s => s.held)
  const issues = useReviewIssueStore(s => s.issues)
  const promotingIds = useReviewIssueStore(s => s.promotingIds)
  const collapsed = useReviewIssueStore(s => s.panelCollapse.held)
  if (held.length === 0) return null

  const ranked = rankHeld(held)
  const nextCount = nextHeldToPromote(held).length
  const promotesAll = nextCount === held.length
  const newFromThreadCount = held.filter(i => Boolean(i.newFromThread)).length
  const labelForThread = (tid: string | null | undefined): string | null => {
    if (!tid) return null
    if (tid === 'general') return 'General'
    const match = issues.find(i => i.id === tid) ?? held.find(i => i.id === tid)
    return match?.title || match?.category || tid
  }
  const busy = Object.keys(promotingIds).length > 0
  const promote = async (id: string) => reportPromoteOutcome(await useReviewIssueStore.getState().promoteHeld(id))
  const promoteTop = async () => reportPromoteOutcome(await useReviewIssueStore.getState().promoteNextHeld(PROMOTE_TOP_COUNT))

  return (
    <div data-testid="review-held-section" className="shrink-0 flex flex-col border border-dashed border-[var(--border)] rounded-[8px] bg-[var(--bg)]">
      <button
        type="button"
        data-testid="review-held-toggle"
        aria-expanded={!collapsed}
        onClick={() => useReviewIssueStore.getState().setPanelCollapsed('held', !collapsed)}
        className="flex items-center gap-1.5 px-2 py-1.5 text-left text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] cursor-pointer select-none"
      >
        {collapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        <span>
          {held.length} more lower-priority finding{held.length === 1 ? '' : 's'}
        </span>
        {newFromThreadCount > 0 && (
          <span
            data-testid="held-new-count-badge"
            className="ml-auto px-1.5 py-0.2 rounded-full bg-[var(--bg-hover)] text-[9.5px] font-medium text-[var(--accent-brown)]"
          >
            {newFromThreadCount} new
          </span>
        )}
      </button>
      {!collapsed && (
        <>
          <ul className="flex flex-col">
            {ranked.map(issue => (
              <HeldItem
                key={issue.id}
                issue={issue}
                sourceLabel={labelForThread(issue.newFromThread)}
                promoting={Boolean(promotingIds[issue.id])}
                onPromote={id => void promote(id)}
              />
            ))}
          </ul>
          {held.length > 1 && <button
            type="button"
            data-testid="review-promote-top-held"
            onClick={() => void promoteTop()}
            disabled={busy}
            title={promotesAll ? 'Move every finding left here into the queue, including any with a label' : `Move the ${nextCount === 1 ? 'highest-ranked finding' : `${nextCount} highest-ranked findings`} into the queue. Findings with a label, such as Settled earlier, stay here.`}
            className="self-start flex items-center gap-1 m-1.5 px-2 py-0.5 rounded text-[10.5px] text-[var(--accent-brown)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50 disabled:cursor-wait"
          >
            <ArrowUpCircle className="w-2.5 h-2.5" />
            <span>{promotesAll ? `Promote all ${nextCount}` : nextCount === 1 ? 'Promote the top one' : `Promote top ${nextCount}`}</span>
          </button>}
        </>
      )}
    </div>
  )
}
