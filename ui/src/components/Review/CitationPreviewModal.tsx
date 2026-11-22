import React, { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { X, Copy, Check, FileText, AlertCircle, Loader2 } from 'lucide-react'
import { API_BASE } from '../../lib/api'
import { toast } from '../../stores/toastStore'
import type { ReviewSourceRef } from '../../stores/reviewIssueStore'

interface CitationPreviewModalProps {
  isOpen: boolean
  onClose: () => void
  sourceRef: ReviewSourceRef | string | null
}

export function parseSourceRef(sourceRef: ReviewSourceRef | string | null): {
  filePath: string
  excerpt?: string
  lineHint?: number
} {
  if (!sourceRef) return { filePath: '' }
  if (typeof sourceRef === 'string') {
    const trimmed = sourceRef.trim()
    const lastColon = trimmed.lastIndexOf(':')
    if (lastColon !== -1 && /^\d+$/.test(trimmed.slice(lastColon + 1))) {
      return {
        filePath: trimmed.slice(0, lastColon).trim(),
        lineHint: parseInt(trimmed.slice(lastColon + 1), 10),
      }
    }
    return { filePath: trimmed }
  }
  return {
    filePath: sourceRef.file || '',
    excerpt: sourceRef.excerpt,
    lineHint: sourceRef.line_hint,
  }
}

export const CitationPreviewModal: React.FC<CitationPreviewModalProps> = ({
  isOpen,
  onClose,
  sourceRef,
}) => {
  const [content, setContent] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const highlightedLineRef = useRef<HTMLDivElement>(null)

  const { filePath, excerpt, lineHint } = parseSourceRef(sourceRef)

  useEffect(() => {
    if (!isOpen || !filePath) return

    let cancelled = false
    setIsLoading(true)
    setError(null)
    setContent(null)

    // Normalize forward slashes
    const cleanPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '')

    fetch(`${API_BASE}/api/workspace/files/${encodeURIComponent(cleanPath)}`, {
      signal: AbortSignal.timeout(10000),
    })
      .then(async res => {
        if (!res.ok) {
          throw new Error(`Failed to load ${cleanPath} (${res.status})`)
        }
        return res.json()
      })
      .then(data => {
        if (cancelled) return
        setContent(data.content ?? '')
      })
      .catch(err => {
        if (cancelled) return
        setError((err as Error).message || 'Failed to load source file')
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [isOpen, filePath])

  // Handle ESC key
  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  // Auto-scroll to highlighted line
  useEffect(() => {
    if (highlightedLineRef.current && typeof highlightedLineRef.current.scrollIntoView === 'function') {
      highlightedLineRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [content])

  if (!isOpen) return null

  // Calculate matching target line
  let targetLine = lineHint || null
  if (content && excerpt) {
    const lines = content.split('\n')
    const cleanExcerpt = excerpt.trim().toLowerCase()
    const foundIdx = lines.findIndex(l => l.toLowerCase().includes(cleanExcerpt))
    if (foundIdx !== -1) {
      targetLine = foundIdx + 1
    }
  }

  const lines = (content || '').split('\n')

  const handleCopyPath = () => {
    navigator.clipboard.writeText(filePath)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
    toast.success('File path copied to clipboard')
  }

  const modalContent = (
    <div
      data-testid="citation-preview-overlay"
      className="fixed inset-0 z-[9999] flex justify-end bg-black/40 backdrop-blur-[2px] transition-opacity animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div
        data-testid="citation-preview-sheet"
        className="w-full max-w-[620px] h-full bg-[var(--bg)] border-l border-[var(--border)] shadow-2xl flex flex-col overflow-hidden text-[var(--text)] transition-transform animate-in slide-in-from-right duration-200"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)] bg-[var(--bg-subtle)]">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="w-4 h-4 text-[var(--accent-brown)] shrink-0" />
            <div className="min-w-0 flex flex-col">
              <span className="text-[13px] font-semibold text-[var(--text-heading)] truncate">
                {filePath.split('/').pop()}
              </span>
              <span className="text-[11px] text-[var(--text-muted)] truncate font-mono">
                {filePath} {targetLine ? `(line ${targetLine})` : ''}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleCopyPath}
              className="p-1.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer"
              title="Copy file path"
            >
              {copied ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer"
              title="Close preview"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Excerpt Callout if present */}
        {excerpt && (
          <div className="px-4 py-2.5 bg-amber-500/10 border-b border-amber-500/20 text-[12px] flex items-start gap-2">
            <AlertCircle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <span className="font-semibold text-amber-700 dark:text-amber-400 mr-1.5">Cited Excerpt:</span>
              <span className="italic text-[var(--text)]">"{excerpt}"</span>
            </div>
          </div>
        )}

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto font-mono text-[11.5px] leading-relaxed p-4 select-text">
          {isLoading ? (
            <div className="flex flex-col items-center justify-center h-48 gap-2 text-[var(--text-muted)]">
              <Loader2 className="w-6 h-6 animate-spin text-[var(--accent-brown)]" />
              <span className="text-[12px] font-sans">Loading reference file...</span>
            </div>
          ) : error ? (
            <div className="p-4 rounded border border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400 text-[12px] font-sans flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)]">
              {lines.map((lineText, idx) => {
                const lineNum = idx + 1
                const isTarget = targetLine === lineNum
                return (
                  <div
                    key={lineNum}
                    ref={isTarget ? highlightedLineRef : undefined}
                    className={`flex items-start py-0.5 px-2 rounded transition-colors ${
                      isTarget
                        ? 'bg-amber-500/20 dark:bg-amber-500/25 border-l-2 border-amber-500 font-medium'
                        : 'hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <span
                      className={`w-9 shrink-0 select-none text-[10.5px] text-right pr-3 font-sans ${
                        isTarget ? 'text-amber-600 dark:text-amber-400 font-bold' : 'text-[var(--text-muted)] opacity-50'
                      }`}
                    >
                      {lineNum}
                    </span>
                    <span className="flex-1 whitespace-pre-wrap break-words">{lineText || ' '}</span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )

  return createPortal(modalContent, document.body)
}
