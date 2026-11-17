import React, { useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { Trash2, AlertTriangle } from 'lucide-react'

export interface ClearQueueModalProps {
  isOpen: boolean
  onClose: () => void
  onConfirm: () => void
  totalCount: number
  pendingCount?: number
}

export const ClearQueueModal: React.FC<ClearQueueModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  totalCount,
  pendingCount = 0,
}) => {
  const cancelRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (isOpen) {
      const timer = setTimeout(() => cancelRef.current?.focus(), 50)
      return () => clearTimeout(timer)
    }
  }, [isOpen])

  if (!isOpen) return null

  const modalContent = (
    <div
      className="fixed inset-0 z-[10002] flex items-center justify-center p-4 bg-black/50 backdrop-blur-[2px] animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="clear-queue-title"
    >
      <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-lg shadow-xl max-w-md w-full p-5 space-y-4 text-[var(--text)] select-none animate-scale-in">
        <div className="flex items-start gap-3">
          <div className="p-2 rounded-full bg-amber-500/10 text-amber-500 shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div className="space-y-1.5 flex-1 min-w-0">
            <h3 id="clear-queue-title" className="text-sm font-semibold text-[var(--text-heading)]">
              Clear Triage Queue?
            </h3>
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              Are you sure you want to clear the queue? This will remove all{' '}
              <strong className="text-[var(--text-heading)] font-medium">
                {totalCount} issue{totalCount === 1 ? '' : 's'}
              </strong>
              {pendingCount > 0 ? ` (${pendingCount} pending)` : ''} and remove review highlights from the document. This action cannot be undone.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--border-subtle)]">
          <button
            ref={cancelRef}
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            data-testid="confirm-clear-queue-btn"
            type="button"
            onClick={() => {
              onConfirm()
              onClose()
            }}
            className="px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--danger)] hover:opacity-90 text-[var(--text-inverse)] transition-colors cursor-pointer flex items-center gap-1.5 active:scale-[0.98]"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Clear Queue</span>
          </button>
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : null
}
