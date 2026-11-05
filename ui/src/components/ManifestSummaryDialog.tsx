import React, { useState, useEffect, useCallback, useRef } from 'react'
import { X, FileText, Sparkles, Loader2, Save, Activity } from 'lucide-react'
import { API_BASE } from '../lib/api'
import { TelemetryViewerModal, type TelemetryData } from './TelemetryViewerModal'
import { useEditorStore } from '../stores/editorStore'
import { refreshWorkspaceStatus, syncManifestFile } from '../lib/workspaceStatus'
import { buildFormattedSummary, detectTitle, parseManifestEntry } from '../lib/manifestSummary'

interface ManifestSummaryDialogProps {
  isOpen: boolean
  onClose: () => void
  filePath: string
  manifestPath: string
  currentSummary: string
  initialTitle?: string
  initialSummary?: string
  documentContent: string
  onSummaryUpdated?: (newSummary: string) => void
}

const MAX_WORD_OPTIONS = [
  { value: 50, label: '50 words (default)' },
  { value: 100, label: '100 words' },
  { value: 250, label: '250 words' },
  { value: 500, label: '500 words' },
]

export const ManifestSummaryDialog: React.FC<ManifestSummaryDialogProps> = ({
  isOpen,
  onClose,
  filePath,
  manifestPath,
  currentSummary,
  initialTitle,
  initialSummary,
  documentContent,
  onSummaryUpdated,
}) => {
  const isGitWorkspace = useEditorStore((s) => s.isGitWorkspace)
  const [maxWords, setMaxWords] = useState<number>(50)

  const parsedEntry = parseManifestEntry(currentSummary)
  const defaultTitle = initialTitle || parsedEntry.title || detectTitle(documentContent, filePath)
  const defaultSummary = initialSummary || parsedEntry.summary || ''

  const [title, setTitle] = useState(defaultTitle)
  const [summary, setSummary] = useState(defaultSummary)
  const [autoStageManifest, setAutoStageManifest] = useState(true)
  const [isGenerating, setIsGenerating] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null)
  const [showTelemetry, setShowTelemetry] = useState(false)
  const hasUserEditedRef = useRef(false)
  const prevIsOpenRef = useRef(false)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const fileName = filePath.split('/').pop() || filePath
  const manifestFileName = manifestPath.split('/').pop() || manifestPath

  const generateSummary = useCallback(
    async (force: boolean, targetWords: number) => {
      if (!filePath) return
      setIsGenerating(true)
      setError(null)

      try {
        const res = await fetch(`${API_BASE}/api/workspace/generate-manifest-summary`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: filePath,
            content: documentContent,
            max_words: targetWords,
            current_title: title || defaultTitle,
            current_summary: summary || defaultSummary,
          }),
          signal: AbortSignal.timeout(180000),
        })

        if (res.ok) {
          const data = await res.json()
          if (data.telemetry) {
            setTelemetry(data.telemetry)
          }
          if (!hasUserEditedRef.current || force) {
            if (data.title !== undefined && data.title !== '') {
              setTitle(data.title)
            }
            if (data.summary_text !== undefined) {
              setSummary(data.summary_text || '')
            } else if (data.summary !== undefined) {
              setSummary(data.summary || '')
            }
          }
        } else {
          const errData = await res.json().catch(() => null)
          setError(errData?.detail || 'Failed to generate summary')
        }
      } catch (err: unknown) {
        if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
          setError('Summary generation timed out. Please try again.')
        } else {
          console.error('Failed to generate manifest summary:', err)
          setError('Network error while generating summary')
        }
      } finally {
        setIsGenerating(false)
      }
    },
    [filePath, documentContent, title, defaultTitle, summary, defaultSummary]
  )

  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current) {
      hasUserEditedRef.current = false
      setTitle(defaultTitle)
      setSummary(defaultSummary)
      setTelemetry(null)
      setShowTelemetry(false)
      setMaxWords(50)
      setError(null)
      generateSummary(false, 50)
      prevIsOpenRef.current = true
      const timer = setTimeout(() => {
        titleInputRef.current?.focus()
      }, 100)
      return () => clearTimeout(timer)
    } else if (!isOpen) {
      prevIsOpenRef.current = false
    }
  }, [isOpen, defaultTitle, defaultSummary, generateSummary])

  const handleMaxWordsChange = (val: number) => {
    setMaxWords(val)
    hasUserEditedRef.current = false
    generateSummary(true, val)
  }

  const formattedSummary = buildFormattedSummary(title, summary)
  const summaryWordCount = summary.trim() ? summary.trim().split(/\s+/).length : 0

  const handleSave = useCallback(async () => {
    const finalSummary = formattedSummary.trim()
    if (!finalSummary || isSaving) return
    setIsSaving(true)
    setError(null)

    try {
      const res = await fetch(`${API_BASE}/api/workspace/update-manifest-summary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: filePath,
          summary: finalSummary,
          stage: Boolean(autoStageManifest && isGitWorkspace),
        }),
        signal: AbortSignal.timeout(10000),
      })

      if (res.ok) {
        onSummaryUpdated?.(finalSummary)
        await refreshWorkspaceStatus(true)
        const folder = manifestPath.split('/')[0]
        if (folder) {
          await syncManifestFile(folder)
        }
        onClose()
      } else {
        const errData = await res.json().catch(() => null)
        setError(errData?.detail || 'Failed to update manifest')
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        console.error('Failed to update manifest summary:', err)
      }
      setError('Network error while updating manifest')
    } finally {
      setIsSaving(false)
    }
  }, [autoStageManifest, filePath, formattedSummary, isGitWorkspace, isSaving, manifestPath, onClose, onSummaryUpdated])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving) {
        onClose()
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        if (formattedSummary.trim() && !isSaving) {
          handleSave()
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose, formattedSummary, isSaving, handleSave])

  if (!isOpen) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-[2px] animate-fade-in select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSaving) onClose()
      }}
    >
      <div className="bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[12px] shadow-2xl w-full max-w-xl overflow-hidden text-[var(--text)] animate-scale-in">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-hover)]/30">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-full bg-[var(--accent-brown)]/15 text-[var(--accent-brown)] flex items-center justify-center">
              <FileText className="w-3.5 h-3.5" />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-[var(--text-heading)]">Update Manifest Summary</h3>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] text-[var(--text-secondary)] font-medium bg-[var(--bg-hover)] px-2 py-0.5 rounded-[4px] border border-[var(--border-subtle)]">
              {manifestFileName}
            </span>
            <span className="text-[10px] text-[var(--text-muted)] bg-[var(--bg-hover)] px-2 py-0.5 rounded-[4px] border border-[var(--border-subtle)]">
              {fileName}
            </span>
            <button
              onClick={onClose}
              disabled={isSaving}
              className="text-[var(--text-muted)] hover:text-[var(--text-heading)] p-1 rounded-[4px] hover:bg-[var(--bg-hover)] transition-all cursor-pointer ml-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Body */}
        <div className="p-4 space-y-3.5 max-h-[75vh] overflow-y-auto">
          {/* Current Manifest Summary (Read-Only) */}
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--text-secondary)]">
              Current Entry in <span className="font-semibold text-[var(--text-heading)]">{manifestFileName}</span>
            </label>
            <div className="p-2 bg-[var(--bg-hover)]/40 border border-[var(--border-subtle)] rounded-[6px] text-xs text-[var(--text-secondary)] leading-relaxed max-h-20 overflow-y-auto select-text font-mono">
              {currentSummary ? (
                <span>
                  - {fileName} — <span className="font-sans">{currentSummary}</span>
                </span>
              ) : (
                <span className="italic text-[var(--text-muted)] text-[11px] font-sans">
                  No existing summary recorded for this document in {manifestFileName}.
                </span>
              )}
            </div>
          </div>

          {/* Controls Bar: Max Length & Regenerate */}
          <div className="flex items-center justify-between pt-1 border-t border-[var(--border-subtle)]/60">
            <div className="flex items-center gap-2">
              <label htmlFor="manifest-max-words" className="text-[11px] font-medium text-[var(--text-secondary)]">
                Max Length:
              </label>
              <select
                id="manifest-max-words"
                value={maxWords}
                onChange={(e) => handleMaxWordsChange(Number(e.target.value))}
                disabled={isGenerating || isSaving}
                className="px-2 py-1 rounded-[4px] bg-[var(--bg-editor)] border border-[var(--border-subtle)] text-[11px] text-[var(--text)] focus:outline-none focus:border-[var(--accent-brown)] cursor-pointer"
              >
                {MAX_WORD_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-2">
              {telemetry && (
                <button
                  type="button"
                  onClick={() => setShowTelemetry(true)}
                  className="text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] bg-[var(--bg-hover)] hover:bg-[var(--border-subtle)]/40 px-2 py-0.5 rounded-[4px] border border-[var(--border-subtle)] flex items-center gap-1 transition-all cursor-pointer"
                  title="View LLM prompts, raw output & token telemetry"
                >
                  <Activity className="w-3 h-3 text-[var(--accent-brown)]" />
                  <span>Telemetry</span>
                  {telemetry.usage?.total_tokens ? (
                    <span className="text-[9px] text-[var(--text-muted)] font-mono">
                      ({telemetry.usage.total_tokens}t)
                    </span>
                  ) : null}
                </button>
              )}

              {isGenerating ? (
                <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-secondary)]">
                  <Loader2 className="w-3 h-3 text-[var(--accent-brown)] animate-spin" />
                  <span>AI drafting summary...</span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    hasUserEditedRef.current = false
                    generateSummary(true, maxWords)
                  }}
                  disabled={isGenerating || isSaving}
                  className="text-[10px] text-[var(--accent-brown)] hover:text-[var(--accent-brown-hover)] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed hover:underline"
                >
                  <Sparkles className="w-2.5 h-2.5" />
                  <span>Regenerate</span>
                </button>
              )}
            </div>
          </div>

          {/* Title Input */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label htmlFor="manifest-title-input" className="block text-[11px] font-medium text-[var(--text-heading)]">
                Title
              </label>
              <span className="text-[10px] text-[var(--text-muted)]">Detected or inferred</span>
            </div>
            <input
              ref={titleInputRef}
              id="manifest-title-input"
              type="text"
              value={title}
              onChange={(e) => {
                hasUserEditedRef.current = true
                setTitle(e.target.value)
              }}
              placeholder={isGenerating ? 'Detecting title...' : 'Enter title...'}
              disabled={isSaving}
              className="w-full px-3 py-1.5 bg-[var(--bg-editor)] border border-[var(--border-subtle)] focus:border-[var(--accent-brown)] rounded-[6px] text-xs text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none transition-all shadow-inner select-text"
            />
          </div>

          {/* Summary Paragraph Input */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label htmlFor="manifest-summary-input" className="block text-[11px] font-medium text-[var(--text-heading)]">
                Summary Paragraph <span className="text-[var(--danger)]">*</span>
              </label>
              <span className="text-[10px] text-[var(--text-muted)]">
                {summaryWordCount} / {maxWords} words
              </span>
            </div>
            <textarea
              ref={textareaRef}
              id="manifest-summary-input"
              value={summary}
              onChange={(e) => {
                hasUserEditedRef.current = true
                setSummary(e.target.value)
              }}
              placeholder={isGenerating ? 'Generating summary paragraph...' : 'Enter summary paragraph...'}
              disabled={isSaving}
              rows={3}
              className="w-full px-3 py-2 bg-[var(--bg-editor)] border border-[var(--border-subtle)] focus:border-[var(--accent-brown)] rounded-[6px] text-xs text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none transition-all resize-none shadow-inner leading-relaxed select-text"
            />
          </div>

          {/* Live Manifest Entry Preview */}
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--text-secondary)]">
              Manifest Preview <span className="font-normal text-[10px] text-[var(--text-muted)]">(- {fileName} — &lt;Title&gt;. &lt;Summary&gt;)</span>
            </label>
            <div className="p-2.5 bg-[var(--bg-hover)]/30 border border-[var(--border-subtle)] rounded-[6px] text-xs font-mono text-[var(--text)] select-text break-words leading-relaxed">
              <span className="text-[var(--accent-brown)] font-semibold select-all">- {fileName} — </span>
              {formattedSummary ? (
                <span className="font-sans text-[var(--text)]">{formattedSummary}</span>
              ) : (
                <span className="font-sans italic text-[var(--text-muted)] text-[11px]">
                  Title and summary will be formatted here...
                </span>
              )}
            </div>
          </div>

          {/* Auto-stage Manifest Checkbox (hidden if git not available) */}
          {isGitWorkspace && (
            <label className="flex items-center gap-2 text-xs text-[var(--text)] cursor-pointer select-none pt-0.5">
              <input
                type="checkbox"
                checked={autoStageManifest}
                onChange={(e) => setAutoStageManifest(e.target.checked)}
                className="w-3.5 h-3.5 rounded border-[var(--border-subtle)] text-[var(--accent-brown)] focus:ring-[var(--accent-brown)] cursor-pointer accent-[var(--accent-brown)]"
              />
              <span className="text-[11px] text-[var(--text-secondary)]">Stage manifest change immediately</span>
            </label>
          )}

          {error && <p className="text-[10px] text-[var(--danger)]">{error}</p>}
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-between px-4 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-hover)]/20">
          <span className="text-[10px] text-[var(--text-muted)]">
            Press <kbd className="px-1 py-0.5 rounded bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[9px]">⌘+Enter</kbd> to save
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] border border-transparent hover:border-[var(--border-subtle)] transition-all cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={!formattedSummary.trim() || isSaving}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium bg-[var(--accent-brown)] text-white hover:bg-[var(--accent-brown-hover)] transition-all flex items-center gap-1.5 shadow-sm cursor-pointer active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSaving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Save className="w-3.5 h-3.5" />
              )}
              <span>{isSaving ? 'Updating...' : 'Update Manifest'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Telemetry Viewer Modal */}
      <TelemetryViewerModal
        isOpen={showTelemetry}
        onClose={() => setShowTelemetry(false)}
        title={`Manifest Summary (${manifestFileName})`}
        telemetry={telemetry}
      />
    </div>
  )
}
