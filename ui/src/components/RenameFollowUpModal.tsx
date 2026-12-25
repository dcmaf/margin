import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { changedPart, type PlanMention, type RenameFollowUp } from '../lib/planRename'

const BUTTON = 'px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
const fileName = (path: string) => path.split('/').pop() ?? path

function Mention({ mention, checked, onToggle }: { mention: PlanMention; checked: boolean; onToggle: () => void }) {
  const { before, from, to, rest } = changedPart(mention.text, mention.after)
  return (
    <label className="flex items-start gap-2 py-1.5 text-xs leading-relaxed text-[var(--text)] cursor-pointer">
      <input type="checkbox" checked={checked} onChange={onToggle} className="mt-[3px] accent-[var(--accent-brown)]" />
      <span className="min-w-0 break-words">
        {before}
        <del className="text-[var(--text-muted)]">{from}</del>{' '}
        <strong className="font-semibold text-[var(--text-heading)]">{to}</strong>
        {rest}
        {!mention.suggested && <span className="block text-[11px] text-[var(--text-muted)]">Dated, so it may describe how things were then.</span>}
      </span>
    </label>
  )
}

/** After a rename: the lines in plans that still name the old chapter number, for the author to choose from. */
export function RenameFollowUpModal({ followUp, onClose, onUpdate }: {
  followUp: RenameFollowUp
  onClose: () => void
  /** Resolves to false when it failed, which leaves the dialog open */
  onUpdate: (mentions: PlanMention[]) => Promise<boolean>
}) {
  const { mentions } = followUp
  const [chosen, setChosen] = useState(() => new Set(mentions.flatMap((m, i) => (m.suggested ? [i] : []))))
  const [busy, setBusy] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  useEffect(() => dialogRef.current?.focus(), [])

  const toggle = (i: number) => setChosen(prev => {
    const next = new Set(prev)
    if (!next.delete(i)) next.add(i)
    return next
  })
  const update = async () => {
    setBusy(true)
    const ok = await onUpdate(mentions.filter((_, i) => chosen.has(i)))
    if (ok) onClose()
    else setBusy(false)
  }
  const plans = [...new Set(mentions.map(m => m.path))]

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-[10002] flex items-center justify-center p-4 bg-black/50 backdrop-blur-[2px] outline-none animate-fade-in"
      onKeyDown={e => { if (e.key === 'Escape' && !busy) onClose() }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="rename-follow-up-title"
      data-testid="rename-follow-up"
    >
      <div className="flex flex-col gap-3 bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-lg shadow-xl max-w-xl w-full max-h-[80vh] p-5 text-[var(--text)] animate-scale-in">
        <div className="space-y-1">
          <h3 id="rename-follow-up-title" className="text-sm font-semibold text-[var(--text-heading)]">Update these mentions too?</h3>
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
            {fileName(followUp.oldPath)} is now {fileName(followUp.newPath)}. These lines in your plans still use the old number. Leave out any that mean something else.
          </p>
        </div>
        <div className="flex flex-col gap-2 overflow-y-auto">
          {plans.map(plan => (
            <section key={plan}>
              <h4 className="text-[11px] font-medium text-[var(--text-secondary)]">{fileName(plan)}</h4>
              {mentions.map((m, i) => m.path === plan && <Mention key={i} mention={m} checked={chosen.has(i)} onToggle={() => toggle(i)} />)}
            </section>
          ))}
        </div>
        <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--border-subtle)]">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className={`${BUTTON} border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]`}
          >
            Leave as they are
          </button>
          <button
            type="button"
            disabled={busy || chosen.size === 0}
            onClick={() => void update()}
            data-testid="rename-follow-up-update"
            className={`${BUTTON} bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90`}
          >
            {busy ? 'Updating…' : `Update ${chosen.size} ${chosen.size === 1 ? 'line' : 'lines'}`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
