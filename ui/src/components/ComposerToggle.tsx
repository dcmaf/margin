import { ChevronDown, ChevronUp } from 'lucide-react'

/** The thin handle above the input box, or the one-line bar that stands in for it. */
export function ComposerToggle({
  collapsed,
  onToggle,
  hasDraft,
}: {
  collapsed: boolean
  onToggle: () => void
  /** Text is waiting in the hidden box */
  hasDraft: boolean
}) {
  if (collapsed) {
    return (
      <button
        type="button"
        data-testid="composer-expand"
        onClick={onToggle}
        title="Show the input box"
        className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <ChevronUp size={13} />
        <span>Show input</span>
        {hasDraft && <span className="text-[var(--text-muted)]">· draft kept</span>}
      </button>
    )
  }
  return (
    <div className="flex justify-center -mb-0.5">
      <button
        type="button"
        data-testid="composer-collapse"
        onClick={onToggle}
        title="Hide the input box to make room for the queue and threads"
        aria-label="Hide input"
        className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <ChevronDown size={12} />
        <span>Hide input</span>
      </button>
    </div>
  )
}
