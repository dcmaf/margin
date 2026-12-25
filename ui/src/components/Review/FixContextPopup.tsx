import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { FixContext } from '../../lib/fixContext'
import { placeBeside } from '../../lib/popupPlace'
import { FixText } from './FixText'

interface FixContextPopupProps {
  context: FixContext
  row: DOMRect
  windowRight: number
  onMouseEnter: () => void
  onMouseLeave: () => void
}

/** The passage as it will read: whole paragraphs around one fix, with the other ticked fixes in place. */
export function FixContextPopup({ context, row, windowRight, onMouseEnter, onMouseLeave }: FixContextPopupProps) {
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // A long paragraph above would otherwise push the fix out of sight
    const box = scroller.current
    const mark = box?.querySelector<HTMLElement>('[data-mark="cut"], [data-mark="new"]')
    if (!box || !mark) return
    const below = mark.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom
    if (below > -24) box.scrollTop += below + box.clientHeight / 2
  }, [context])

  return createPortal(
    <div
      data-testid="fix-context-popup"
      role="tooltip"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onMouseDown={e => e.stopPropagation()}
      style={{ position: 'fixed', zIndex: 10010, ...placeBeside(row, windowRight, { width: window.innerWidth, height: window.innerHeight }) }}
      className="flex flex-col rounded-[8px] border border-[var(--border)] bg-[var(--bg-elevated)] shadow-[0_8px_24px_rgba(0,0,0,0.16)] animate-scale-in"
    >
      <div ref={scroller} className="min-h-0 overflow-y-auto overscroll-contain p-3 flex flex-col gap-2.5 select-text">
        {context.paragraphs.map(p => (
          <div key={p.block} className="flex gap-2">
            <span className="w-7 shrink-0 pt-0.5 text-right font-sans text-[9.5px] tabular-nums text-[var(--text-muted)] select-none">{p.line ?? ''}</span>
            <p className="min-w-0 font-serif text-[13px] leading-relaxed text-[var(--text)] whitespace-pre-wrap break-words">
              <FixText segments={p.segments} />
            </p>
          </div>
        ))}
        {context.saidElsewhere && (
          <div data-testid="fix-said-elsewhere" className="ml-9 pt-2 border-t border-[var(--border-subtle)] flex flex-col gap-1">
            <span className="font-sans text-[10px] text-[var(--text-muted)]">
              Already said{context.saidElsewhere.line ? ` in paragraph ${context.saidElsewhere.line}` : ''}
            </span>
            <p className="font-serif text-[12.5px] leading-relaxed text-[var(--text)] whitespace-pre-wrap break-words">
              <FixText segments={[{ text: context.saidElsewhere.text, mark: 'said' }]} />
            </p>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
