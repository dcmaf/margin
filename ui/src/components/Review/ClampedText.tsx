import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

interface ClampedTextProps {
  text: string
  testId: string
  /** Label at the top of the popup, as on the queue's hover previews. */
  label: string
  className: string
}

const POPUP_WIDTH = 340
const LEAVE_DELAY_MS = 250

interface PopupPlace {
  left: number
  top?: number
  bottom?: number
}

/** Below the text when there's room, otherwise above it; always inside the window. */
function placePopup(rect: DOMRect): PopupPlace {
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - POPUP_WIDTH - 8))
  const below = window.innerHeight - rect.bottom
  return below >= 200 || below >= rect.top ? { left, top: rect.bottom + 4 } : { left, bottom: window.innerHeight - rect.top + 4 }
}

/**
 * Text clamped to a few lines. When the clamp cuts it short, hovering shows the whole text in a
 * popup that can be scrolled and selected (moving into the popup keeps it open).
 */
export function ClampedText({ text, testId, label, className }: ClampedTextProps) {
  const ref = useRef<HTMLDivElement>(null)
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [place, setPlace] = useState<PopupPlace | null>(null)

  const cancelLeave = () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    leaveTimer.current = null
  }
  const scheduleLeave = () => {
    cancelLeave()
    leaveTimer.current = setTimeout(() => setPlace(null), LEAVE_DELAY_MS)
  }

  useEffect(() => cancelLeave, [])
  // A popup left open would point at the wrong place once the panel scrolls
  useEffect(() => {
    if (!place) return
    const close = () => setPlace(null)
    window.addEventListener('scroll', close, { capture: true, passive: true })
    return () => window.removeEventListener('scroll', close, { capture: true })
  }, [place])

  const onEnter = () => {
    cancelLeave()
    const el = ref.current
    if (!el || el.scrollHeight <= el.clientHeight + 1) return
    setPlace(placePopup(el.getBoundingClientRect()))
  }

  return (
    <>
      <div ref={ref} data-testid={testId} onMouseEnter={onEnter} onMouseLeave={scheduleLeave} className={className}>
        {text}
      </div>
      {place && createPortal(
        <div
          data-testid={`${testId}-popup`}
          onMouseEnter={cancelLeave}
          onMouseLeave={scheduleLeave}
          style={{ position: 'fixed', left: place.left, top: place.top, bottom: place.bottom, width: POPUP_WIDTH, zIndex: 10000 }}
          className="bg-[var(--bg-elevated)] border border-[var(--border)] rounded-[8px] shadow-[0_8px_24px_rgba(0,0,0,0.16)] p-2.5 flex flex-col gap-1.5 text-xs font-sans animate-scale-in"
        >
          <span className="text-[9.5px] uppercase tracking-wide font-semibold text-[var(--text-heading)] pb-1 border-b border-[var(--border-subtle)]">
            {label}
          </span>
          <div className="leading-relaxed p-2 bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[5px] max-h-[240px] overflow-y-auto select-text break-words whitespace-pre-wrap overscroll-contain text-[11.5px] text-[var(--text)]">
            {text}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
