import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { overLimitMessage, promptStats } from '../../lib/promptBudget'
import type { PromptBudget } from '../../lib/promptBudget'

/** "12 words · 340/900 chars", red once over the budget. */
export function PromptCount({ prompt, budget, className = '' }: {
  prompt: string
  budget: PromptBudget
  className?: string
}) {
  const stats = promptStats(prompt, budget)
  const over = stats.over > 0
  const title = budget.max == null
    ? 'No prompt limit is known for this model'
    : budget.lookChars
      ? `Room for the prompt: ${budget.max} of the model's ${budget.limit} characters (the look takes ${budget.lookChars})`
      : `The model accepts ${budget.limit} characters`
  return (
    <span
      className={`tabular-nums ${over ? 'text-[var(--danger)]' : 'text-[var(--text-muted)]'} ${className}`}
      title={title}
      data-testid="prompt-count"
      aria-live="polite"
    >
      {stats.words} {stats.words === 1 ? 'word' : 'words'} · {stats.chars}
      {budget.max != null && `/${budget.max}`} {stats.chars === 1 && budget.max == null ? 'char' : 'chars'}
    </span>
  )
}

/** Inline warning when the prompt is over budget; nothing otherwise. */
export function PromptLimitWarning({ prompt, budget, className = '' }: {
  prompt: string
  budget: PromptBudget
  className?: string
}) {
  const msg = overLimitMessage(promptStats(prompt, budget), budget)
  if (!msg) return null
  return <p role="alert" className={`text-[11px] leading-snug text-[var(--danger)] ${className}`}>{msg}</p>
}

interface PromptEditorModalProps {
  title: string
  /** One line under the title (which model, what the prompt is for). */
  subtitle?: string
  initialValue: string
  placeholder?: string
  budget: PromptBudget
  onApply: (value: string) => void
  onClose: () => void
}

/**
 * A larger editor for long prompts. Edits a copy: "Use prompt" (or
 * Ctrl/Cmd+Enter) hands it back, Cancel or Escape drops it. Portalled to
 * the body so it escapes the dialog and editor node views.
 */
export function PromptEditorModal({
  title, subtitle, initialValue, placeholder, budget, onApply, onClose,
}: PromptEditorModalProps) {
  const [value, setValue] = useState(initialValue)
  const areaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Capture: only this modal closes, not the dialog underneath.
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  return createPortal(
    <div
      className="fixed inset-0 z-[10004] flex items-center justify-center bg-black/40 p-4"
      onMouseDown={(e) => {
        // Keep the editor selection (an image's Imagine-again bar) intact.
        e.stopPropagation()
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex h-[min(80vh,720px)] w-full max-w-3xl flex-col rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 shadow-xl"
        onMouseDown={(e) => {
          const t = e.target as HTMLElement
          if (!t.closest('input, button, textarea')) e.preventDefault()
          e.stopPropagation()
        }}
      >
        <h3 className="text-[14px] font-medium text-[var(--text-heading)]">{title}</h3>
        {subtitle && <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]" title={subtitle}>{subtitle}</p>}
        <textarea
          ref={areaRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              onApply(value)
            }
            e.stopPropagation()
          }}
          placeholder={placeholder}
          aria-label={`${title} text`}
          className="mt-3 min-h-0 w-full flex-1 resize-none rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2.5 text-[13.5px] leading-relaxed text-[var(--text)] outline-none focus:border-[var(--text-secondary)]"
        />
        <PromptLimitWarning prompt={value} budget={budget} className="mt-2" />
        <div className="mt-3 flex items-center justify-between gap-3">
          <PromptCount prompt={value} budget={budget} className="text-[11.5px]" />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-[6px] border border-[var(--border-subtle)] px-3.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--text-secondary)] transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => onApply(value)}
              title="Use this prompt (Ctrl/Cmd+Enter)"
              className="rounded-[6px] bg-[var(--accent-brown)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--text-inverse)] hover:bg-[var(--accent-brown-hover)] transition-colors cursor-pointer"
            >
              Use prompt
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
