import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Gauge } from 'lucide-react'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { capabilityChipLabel } from '../../lib/reviewScope'
import { popoverPlacement, type PopoverPlacement } from '../../lib/popoverPlacement'

const POPOVER_WIDTH = 260

/**
 * Review panel header chip (design 8.6): how this review runs on the current configuration.
 * Its popover lists the adaptations in plain words: the open run's notes, or the profile's.
 */
export function CapabilityChip() {
  const capabilities = useReviewIssueStore(s => s.capabilities)
  const activeRunId = useReviewIssueStore(s => s.activeRunId)
  const runTier = useReviewIssueStore(s => s.runTier)
  const runNotes = useReviewIssueStore(s => s.runNotes)
  const runHarness = useReviewIssueStore(s => s.runMeta?.harness ?? '')
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const [placement, setPlacement] = useState<PopoverPlacement>({ align: 'end', maxWidth: POPOVER_WIDTH })

  // Open towards whichever side of the chip stays inside the review panel
  useLayoutEffect(() => {
    if (!open || !rootRef.current) return
    const anchor = rootRef.current.getBoundingClientRect()
    const panel = rootRef.current.closest('[data-testid="review-panel"]')?.getBoundingClientRect()
    const bounds = panel ?? { left: 0, right: document.documentElement.clientWidth }
    setPlacement(popoverPlacement(anchor, bounds, POPOVER_WIDTH))
  }, [open])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const label = capabilityChipLabel(capabilities, activeRunId ? { tier: runTier, harness: runHarness } : null)
  if (!label) return null
  const notes = activeRunId && runNotes.length > 0 ? runNotes : capabilities?.notes ?? []

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="review-capability-chip"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        title="How this review runs on the current configuration"
        className="flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] text-[10px] text-[var(--text-secondary)] cursor-pointer max-w-[180px]"
      >
        <Gauge className="w-3 h-3 text-[var(--accent-brown)] shrink-0" />
        <span className="truncate">{label}</span>
      </button>
      {open && (
        <div
          data-testid="review-capability-popover"
          style={{ width: placement.maxWidth }}
          className={`absolute ${placement.align === 'end' ? 'right-0' : 'left-0'} top-full mt-1 z-50 bg-[var(--bg-elevated)] border border-[var(--border)] rounded-[8px] shadow-lg p-2.5 text-[11px] text-[var(--text)] animate-scale-in select-text`}
        >
          <p className="font-medium text-[var(--text-heading)] mb-1">{label}</p>
          {notes.length > 0 ? (
            <ul className="list-disc pl-4 space-y-0.5 text-[var(--text-secondary)]">
              {notes.map(note => <li key={note}>{note}</li>)}
            </ul>
          ) : (
            <p className="text-[var(--text-muted)]">No adaptations: the review runs as designed.</p>
          )}
        </div>
      )}
    </div>
  )
}
