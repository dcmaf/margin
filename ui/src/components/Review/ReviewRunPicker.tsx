import { useEffect, useRef, useState } from 'react'
import { History } from 'lucide-react'
import { ReviewRunList } from './ReviewRunList'

/** Older runs (design 12): open one into the panel, or delete it (with its telemetry) after a confirm. */
export function ReviewRunPicker({ disabled = false }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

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

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="review-run-picker-button"
        onClick={() => setOpen(v => !v)}
        disabled={disabled}
        aria-expanded={open}
        className="flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        title="Open or delete earlier review runs"
      >
        <History className="w-3 h-3" />
        <span>Runs</span>
      </button>
      {open && (
        <div
          data-testid="review-run-picker-menu"
          className="absolute right-0 top-full mt-1 z-50 w-[280px] max-h-[320px] overflow-y-auto bg-[var(--bg-elevated)] border border-[var(--border)] rounded-[10px] shadow-lg p-1 animate-scale-in"
        >
          <ReviewRunList onOpen={() => setOpen(false)} />
        </div>
      )}
    </div>
  )
}
