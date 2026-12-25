import { AlertTriangle, Loader2, Wrench } from 'lucide-react'
import type { PendingTurn, ThreadState } from '../../lib/threadState'
import { renderMarkdown } from '../markdownNodes'
import { ThinkingDropdown } from '../ThinkingDropdown'

export function SelectionQuote({ text }: { text: string }) {
  return (
    <div className="border-l-2 border-[var(--accent-brown)] pl-1.5 text-[10.5px] italic text-[var(--text-secondary)] line-clamp-3 whitespace-pre-wrap">
      {text}
    </div>
  )
}

export function AuthorBubble({ message, selectedText }: PendingTurn) {
  return (
    <div data-author-message className="self-end max-w-[90%] flex flex-col gap-1 px-2 py-1.5 rounded-[8px] bg-[var(--bg-bubble)] text-[11.5px] text-[var(--text-heading)]">
      {selectedText && <SelectionQuote text={selectedText} />}
      <div className="whitespace-pre-wrap select-text">{message}</div>
    </div>
  )
}

export function LiveTurn({ thread }: { thread: ThreadState }) {
  if (!thread.pending) return null
  // The server's own progress line, or a plain one, so the turn never looks idle while it runs
  const status = thread.status ?? (thread.error ? null : thread.streamText ? 'Writing…' : 'Working…')
  return (
    <div data-testid="thread-live-turn" className="flex flex-col gap-1.5">
      <AuthorBubble {...thread.pending} />
      {thread.streamThinking && <ThinkingDropdown text={thread.streamThinking} title="Thinking" defaultOpen={false} isStreaming />}
      {thread.tools.length > 0 && (
        <div className="flex flex-col gap-0.5">
          {thread.tools.slice(-4).map((tool, i) => (
            <div key={`${tool.name}-${i}`} className="flex items-center gap-1 text-[10px] text-[var(--text-muted)] truncate">
              <Wrench className="w-2.5 h-2.5 shrink-0" />
              <span className="truncate">{tool.name}{tool.detail ? ` · ${tool.detail}` : ''}</span>
            </div>
          ))}
        </div>
      )}
      {thread.streamText && (
        <div className="text-[11.5px] leading-relaxed text-[var(--text-heading)] markdown-body">{renderMarkdown(thread.streamText)}</div>
      )}
      {status && (
        <div data-testid="thread-status" role="status" className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
          <Loader2 className="w-3 h-3 animate-spin" />
          <span>{status}</span>
        </div>
      )}
    </div>
  )
}

/** What went wrong with, or needs saying about, the latest turn. */
export function ThreadNotices({ warning, error }: Pick<ThreadState, 'warning' | 'error'>) {
  return (
    <>
      {warning && (
        <div data-testid="thread-warning" className="flex items-start gap-1 px-2 py-1 rounded-[6px] bg-[var(--bg-hover)] text-[10.5px] text-[var(--text-secondary)]">
          <AlertTriangle className="w-3 h-3 shrink-0 mt-px text-[var(--accent-brown)]" />
          <span>{warning}</span>
        </div>
      )}
      {error && (
        <div data-testid="thread-error" role="alert" className="px-2 py-1 rounded-[6px] bg-[var(--danger-bg)] text-[10.5px] text-[var(--danger)]">
          {error}
        </div>
      )}
    </>
  )
}
