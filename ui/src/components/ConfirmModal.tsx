import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Loader2 } from 'lucide-react'

interface ConfirmModalProps {
  title: string
  message: ReactNode
  confirmLabel: string
  onConfirm: () => void
  onClose: () => void
  /** Red confirm button and warning icon (destructive actions). */
  danger?: boolean
  busy?: boolean
  /** Extra controls between the message and the buttons (e.g. an option). */
  children?: ReactNode
}

/**
 * The app's confirmation dialog (same look as DeleteConfirmModal), for
 * places that would otherwise reach for window.confirm. Portalled to the
 * body so it escapes editor node views and their stacking contexts.
 */
export function ConfirmModal({
  title, message, confirmLabel, onConfirm, onClose, danger = false, busy = false, children,
}: ConfirmModalProps) {
  const confirmRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const timer = setTimeout(() => confirmRef.current?.focus(), 50)
    return () => clearTimeout(timer)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    // Capture: the editor must not see Escape (or anything else) while open.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, onClose])

  return createPortal(
    <div
      className="fixed inset-0 z-[10006] flex items-center justify-center p-4 bg-black/50 backdrop-blur-[2px] animate-fade-in"
      onMouseDown={(e) => {
        // Keep the editor selection (and the image's controls) intact.
        e.preventDefault()
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-lg shadow-xl max-w-md w-full p-5 space-y-4 text-[var(--text)]"
        onMouseDown={(e) => {
          // Let form controls take focus; block focus theft elsewhere.
          const t = e.target as HTMLElement
          if (!t.closest('input, button, label, textarea, select')) e.preventDefault()
          e.stopPropagation()
        }}
      >
        <div className="flex items-start gap-3">
          {danger && (
            <div className="p-2 rounded-full bg-[var(--danger-bg)] text-[var(--danger)] shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
          )}
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-[var(--text-heading)]">{title}</h3>
            <div className="text-xs text-[var(--text-secondary)] leading-relaxed">{message}</div>
          </div>
        </div>
        {children}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!busy) onConfirm()
          }}
        >
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] transition-colors cursor-pointer disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              ref={confirmRef}
              type="submit"
              disabled={busy}
              className={danger
                ? 'px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--danger-bg)] text-[var(--danger)] border border-[var(--danger-muted)] hover:opacity-90 transition-all cursor-pointer flex items-center gap-1.5 disabled:opacity-50'
                : 'px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--accent-brown)] text-[var(--text-inverse)] hover:bg-[var(--accent-brown-hover)] transition-colors cursor-pointer flex items-center gap-1.5 disabled:opacity-50'}
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{confirmLabel}</span>
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}
