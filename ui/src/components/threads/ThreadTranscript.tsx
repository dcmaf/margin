import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { ThreadState } from '../../lib/threadState'
import type { ThreadTurn } from '../../lib/reviewThreadApi'
import { LiveTurn, ThreadNotices } from './ThreadParts'

/** How much of the view a long message may take, so its reply starts in sight */
const MESSAGE_SHARE = 0.4

interface ThreadTranscriptProps {
  conversationId: string
  /** The thread as it should be shown (blocks the reader must not see already hidden from its live text) */
  thread: ThreadState
  renderTurn: (turn: ThreadTurn, index: number) => ReactNode
  /** Above the turns: loading and empty states */
  header?: ReactNode
  /** Below the latest turn */
  footer?: ReactNode
  /** Room kept under a short reply, so that its message can stay at the top. Off when something follows the reply. */
  keepRoom?: boolean
  className?: string
}

/**
 * The turns of a conversation. Sending a message brings it to the top, and the reply grows below it. The
 * view then stays where it is, so a reply reads from its start and scrolling away is never undone.
 * Opening a conversation shows its latest message and reply the same way.
 */
export function ThreadTranscript({ conversationId, thread, renderTurn, header, footer, keepRoom = true, className = '' }: ThreadTranscriptProps) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const latestRef = useRef<HTMLDivElement>(null)
  const roomRef = useRef<HTMLDivElement | null>(null)
  const seen = useRef({ id: '', count: 0, sentHere: false })
  const pending = thread.pending !== null
  // A finished turn takes the place of the live one, so the count only grows when a message is sent or loaded
  const count = thread.turns.length + (pending ? 1 : 0)

  useLayoutEffect(() => {
    const opened = seen.current.id !== conversationId
    const isNew = opened || count > seen.current.count
    const sentHere = pending || (!opened && seen.current.sentHere)
    seen.current = { id: conversationId, count, sentHere }

    const scroller = scrollerRef.current
    const latest = latestRef.current
    if (roomRef.current && (isNew || !keepRoom)) {
      roomRef.current.style.minHeight = ''
      roomRef.current = null
    }
    if (!isNew || !scroller || !latest) return
    const top = latest.getBoundingClientRect().top
    const message = latest.querySelector('[data-author-message]')?.getBoundingClientRect()
    const hidden = message ? Math.max(0, Math.round(message.bottom - top - scroller.clientHeight * MESSAGE_SHARE)) : 0
    if (sentHere && keepRoom) {
      latest.style.minHeight = `calc(100% + ${hidden}px)`
      roomRef.current = latest
    }
    scroller.scrollTop += top + hidden - scroller.getBoundingClientRect().top
  }, [conversationId, count, pending, keepRoom])

  const notices = <ThreadNotices warning={thread.warning} error={thread.error} />
  const exchange = (index: number, content: ReactNode) => (
    <div key={index} ref={index === count - 1 ? latestRef : undefined} className="shrink-0 flex flex-col gap-3">
      {content}
      {index === count - 1 && notices}
    </div>
  )

  // One list, so that a finished turn keeps the live one's element, and with it the room below
  const exchanges = thread.turns.map((turn, i) => exchange(i, renderTurn(turn, i)))
  if (pending) exchanges.push(exchange(count - 1, <LiveTurn thread={thread} />))

  return (
    <div ref={scrollerRef} data-testid="thread-transcript" className={`flex-1 overflow-y-auto flex flex-col gap-3 px-1 pr-2 ${className}`}>
      {header}
      {exchanges}
      {count === 0 && notices}
      {footer}
    </div>
  )
}
