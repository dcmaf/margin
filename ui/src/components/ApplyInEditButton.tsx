import { PenLine } from 'lucide-react'

/** Under the latest harness chat reply: hands the change it proposes to Edit mode, which writes the files. */
export function ApplyInEditButton({ onApply }: { onApply: () => void }) {
  return (
    <button
      type="button"
      data-testid="chat-apply-in-edit"
      onClick={onApply}
      title="Switch to Edit mode and make the change this reply proposes. Anything in the message box is sent with it."
      className="self-start flex items-center gap-1 px-2 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] cursor-pointer select-none"
    >
      <PenLine className="w-2.5 h-2.5 text-[var(--accent-brown)]" />
      Apply in Edit mode
    </button>
  )
}
