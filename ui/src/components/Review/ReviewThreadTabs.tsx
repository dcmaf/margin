import { ChevronLeft, MessagesSquare, X } from 'lucide-react'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { threadTabLabel } from '../../lib/threadRouting'
import { GENERAL_THREAD, QUEUE_VIEW, useThreadStore } from '../../stores/threadStore'

function ThreadTab({ issueId }: { issueId: string }) {
  const active = useThreadStore(s => s.activeView === issueId)
  const running = useThreadStore(s => Boolean(s.threads[issueId]?.running))
  const unseen = useThreadStore(s => s.threads[issueId]?.unseen ?? 0)
  const setView = useThreadStore(s => s.setView)
  const closeTab = useThreadStore(s => s.closeTab)
  const issue = useReviewIssueStore(s => s.issues.find(i => i.id === issueId))
  const label = threadTabLabel(issueId, issue)

  return (
    <div
      data-testid={`thread-tab-${issueId}`}
      className={`group flex items-center gap-1 max-w-[150px] min-w-0 pl-2 pr-1 py-0.5 rounded-[5px] border text-[10.5px] transition-colors ${
        active
          ? 'border-[var(--accent-brown)] bg-[var(--bg-selected)]/50 text-[var(--text-heading)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
      }`}
    >
      <button type="button" onClick={() => setView(issueId)} className="flex items-center gap-1 min-w-0 cursor-pointer" title={label}>
        {running && <span data-testid={`thread-tab-running-${issueId}`} className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brown)] animate-pulse shrink-0" />}
        <span className="truncate">{label}</span>
        {unseen > 0 && (
          <span data-testid={`thread-tab-unseen-${issueId}`} className="px-1 rounded-full bg-[var(--accent-brown)] text-[var(--text-inverse)] text-[9px] leading-[14px]">
            {unseen}
          </span>
        )}
      </button>
      <button
        type="button"
        aria-label={`Close ${label}`}
        onClick={() => closeTab(issueId)}
        className="p-0.5 rounded opacity-50 group-hover:opacity-100 hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <X className="w-2.5 h-2.5" />
      </button>
    </div>
  )
}

/** Queue / thread tab strip shown above the queue once a run is open (design 6.1). */
export function ReviewThreadTabs() {
  const openTabs = useThreadStore(s => s.openTabs)
  const onQueue = useThreadStore(s => s.activeView === QUEUE_VIEW)
  const setView = useThreadStore(s => s.setView)
  const openThread = useThreadStore(s => s.openThread)
  const tabs = openTabs.filter(id => id !== GENERAL_THREAD)

  return (
    <div data-testid="review-thread-tabs" className="flex flex-wrap items-center gap-1 px-1 shrink-0">
      <button
        type="button"
        data-testid="thread-tab-queue"
        onClick={() => setView(QUEUE_VIEW)}
        className={`flex items-center gap-0.5 shrink-0 px-1.5 py-0.5 rounded-[5px] text-[10.5px] cursor-pointer transition-colors ${
          onQueue ? 'text-[var(--text-heading)] font-medium' : 'text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
        }`}
      >
        {!onQueue && <ChevronLeft className="w-3 h-3" />}
        <span>Queue</span>
      </button>
      {tabs.map(id => (
        <ThreadTab key={id} issueId={id} />
      ))}
      {openTabs.includes(GENERAL_THREAD) ? (
        <ThreadTab issueId={GENERAL_THREAD} />
      ) : (
        <button
          type="button"
          data-testid="thread-tab-general-open"
          onClick={() => openThread(GENERAL_THREAD)}
          className="flex items-center gap-1 shrink-0 ml-auto px-1.5 py-0.5 rounded-[5px] text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer"
          title="Talk about the whole review rather than one issue"
        >
          <MessagesSquare className="w-3 h-3" />
          <span>General</span>
        </button>
      )}
    </div>
  )
}
