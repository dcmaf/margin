import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { X, GitCommit, Sparkles, Loader2, Activity, AlertTriangle, FileText, Image as ImageIcon } from 'lucide-react'
import { listPendingChangesets, type PendingChangesetRef } from '../lib/reviewChangesetApi'
import { API_BASE } from '../lib/api'
import { TelemetryViewerModal, type TelemetryData } from './TelemetryViewerModal'
import { useEditorStore } from '../stores/editorStore'
import {
  buildCommitFiles,
  cleanGeneratedMessage,
  COMMIT_GROUPS,
  groupSelection,
  isSelected,
  manifestPathFor,
  selectCommitFiles,
  setGroupSelected,
  thumbnailSourcesFor,
  type AssetCandidate,
  type CommitFile,
  type CommitFileKind,
  type CommitGroup,
  type GroupSelection,
  type SelectionOverrides,
  type ThumbnailSources,
  type UnstagedCandidate,
} from '../lib/commitFiles'
import { CommitThumbnailPopover } from './CommitThumbnailPopover'
import { useThumbnailPreview } from './useThumbnailPreview'

/** Per page load; combined with an open counter to version preview URLs. */
const PREVIEW_SESSION = Date.now().toString(36)

interface CommitDialogProps {
  isOpen: boolean
  onClose: () => void
  /** `paths` is exactly what gets committed; `autoStagePaths` (assets) are staged by the backend first. */
  onCommit: (title: string, comment: string, paths: string[], autoStagePaths: string[]) => Promise<void>
  filePath: string
  baseContent: string | null
  currentContent: string
  isCommitting?: boolean
}

interface CommitCandidates {
  /** Pending image assets and the image-group JSON, with referencing documents. */
  assets: AssetCandidate[]
  /** New and modified files that aren't staged. */
  changes: UnstagedCandidate[]
}

const NO_CANDIDATES: CommitCandidates = { assets: [], changes: [] }

/** Fetch what the dialog offers beyond staged files while it is open. */
function useCommitCandidates(isOpen: boolean): CommitCandidates {
  const [candidates, setCandidates] = useState<CommitCandidates>(NO_CANDIDATES)
  const [wasOpen, setWasOpen] = useState(isOpen)
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen)
    setCandidates(NO_CANDIDATES) // never show a previous open's list while refetching
  }
  useEffect(() => {
    if (!isOpen) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10000)
    fetch(`${API_BASE}/api/workspace/commit-candidates`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : NO_CANDIDATES))
      .then((data: Partial<CommitCandidates>) => setCandidates({
        assets: Array.isArray(data.assets) ? data.assets : [],
        changes: Array.isArray(data.changes) ? data.changes : [],
      }))
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === 'AbortError') return
        console.warn('Could not load changes for commit:', err)
        setCandidates(NO_CANDIDATES)
      })
      .finally(() => clearTimeout(timer))
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [isOpen])
  return isOpen ? candidates : NO_CANDIDATES
}

const BADGE_BASE = 'text-[9px] font-mono px-1.5 py-0.5 rounded leading-none border select-none'
const BADGE_GREEN = `${BADGE_BASE} bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/25`
const BADGE_AMBER = `${BADGE_BASE} bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/25`

const KIND_BADGE: Record<CommitFileKind, { label: string; title: string; className: string }> = {
  staged: { label: 'S', title: 'Staged', className: `${BADGE_GREEN} font-bold` },
  staged_modified: { label: 'S/M', title: 'Staged & Modified (unstaged changes present)', className: `${BADGE_AMBER} font-bold` },
  auto_stage: { label: 'Auto-Stage & Commit', title: 'Will be staged and committed', className: `${BADGE_GREEN} font-medium` },
  asset_new: { label: 'New asset', title: 'Untracked asset — will be staged and committed', className: `${BADGE_GREEN} font-medium` },
  asset_modified: { label: 'Auto-Stage & Commit', title: 'Changed — will be staged and committed', className: `${BADGE_GREEN} font-medium` },
  asset_deleted: { label: 'Deleted', title: 'Deleted asset — deletion will be committed', className: `${BADGE_AMBER} font-medium` },
  unstaged_new: { label: 'New', title: 'New file, not staged — staged and committed if selected', className: `${BADGE_GREEN} font-medium` },
  unstaged_modified: { label: 'Modified', title: 'Changed but not staged — the saved version is staged and committed if selected', className: `${BADGE_AMBER} font-medium` },
}

const isAssetKind = (kind: CommitFileKind) => kind.startsWith('asset_')

const GROUP_LABEL: Record<CommitGroup, { title: string; toggle: string; hint?: string }> = {
  // The open document (and its manifest) are staged on commit, so they sit here too.
  staged: { title: 'Staged and this document', toggle: 'Select all staged files' },
  changes: {
    title: 'New and modified — not staged',
    toggle: 'Select all new and modified files',
    hint: 'Selected files are staged as saved on disk, then committed.',
  },
  images_used: { title: 'Images used in documents', toggle: 'Select all images used in documents' },
  images_unused: {
    title: 'Images not used in any document',
    toggle: 'Select all unused images',
    hint: 'Not linked from any document — likely discarded variants.',
  },
}

/** "used in chapter-1" / "used in chapter-1 +2" / "not used"; full list in the title. */
function referenceTag(file: CommitFile): { label: string; title: string; used: boolean } | null {
  if (!file.referencedBy) return null
  const refs = file.referencedBy
  if (refs.length === 0) return { label: 'not used', title: 'No document links to this image', used: false }
  const first = (refs[0].split('/').pop() || refs[0]).replace(/\.md$/, '')
  return {
    label: refs.length > 1 ? `used in ${first} +${refs.length - 1}` : `used in ${first}`,
    title: `Used in:\n${refs.join('\n')}`,
    used: true,
  }
}

/** Section header with a tri-state checkbox that selects or clears the whole section. */
const GroupHeader: React.FC<{
  group: CommitGroup
  state: GroupSelection
  count: number
  selected: number
  disabled: boolean
  onSet: (group: CommitGroup, value: boolean) => void
}> = ({ group, state, count, selected, disabled, onSet }) => {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some'
  }, [state])
  const label = GROUP_LABEL[group]
  return (
    <div className="px-1 pt-1.5 first:pt-0.5" data-commit-group={group}>
      <label className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)] cursor-pointer">
        <input
          ref={ref}
          type="checkbox"
          checked={state === 'all'}
          disabled={disabled}
          onChange={() => onSet(group, state !== 'all')}
          aria-label={label.toggle}
          title={label.toggle}
          className="w-3 h-3 shrink-0 cursor-pointer accent-[var(--accent-brown)]"
        />
        <span>{label.title}</span>
        <span className="font-normal normal-case tracking-normal text-[var(--text-muted)]">({selected} of {count})</span>
      </label>
      {label.hint && <p className="pl-[18px] text-[10px] text-[var(--text-muted)] leading-snug">{label.hint}</p>}
    </div>
  )
}

interface FileRowProps {
  file: CommitFile
  checked: boolean
  disabled: boolean
  onToggle: (path: string) => void
  /** Image rows only: preview sources plus show/hide handlers. */
  thumbnail?: {
    sources: ThumbnailSources
    show: (path: string, el: HTMLElement, sources: ThumbnailSources, immediate?: boolean) => void
    hide: () => void
  }
}

const CommitFileRow: React.FC<FileRowProps> = ({ file, checked, disabled, onToggle, thumbnail }) => {
  const badge = KIND_BADGE[file.kind]
  const tag = referenceTag(file)
  const Icon = isAssetKind(file.kind) || thumbnail ? ImageIcon : FileText
  const previewHandlers = thumbnail
    ? {
        onMouseEnter: (e: React.MouseEvent<HTMLElement>) => thumbnail.show(file.path, e.currentTarget, thumbnail.sources),
        onMouseLeave: thumbnail.hide,
        onFocus: (e: React.FocusEvent<HTMLElement>) => thumbnail.show(file.path, e.currentTarget, thumbnail.sources, true),
        onBlur: thumbnail.hide,
      }
    : {}
  return (
    <label
      data-commit-file={file.path}
      {...previewHandlers}
      className={`flex items-center justify-between gap-2 px-2 py-1 rounded bg-[var(--bg)] border border-[var(--border-subtle)]/60 text-xs cursor-pointer ${checked ? '' : 'opacity-60'}`}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={() => onToggle(file.path)}
          aria-label={`Include ${file.path} in commit`}
          className="w-3 h-3 shrink-0 cursor-pointer accent-[var(--accent-brown)]"
        />
        <Icon className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
        <span className="truncate font-mono text-[11px] text-[var(--text)]" title={file.path}>
          {file.path}
        </span>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {tag && (
          <span
            data-testid="commit-file-reference"
            title={tag.title}
            className={`text-[9.5px] whitespace-nowrap ${tag.used ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)] italic'}`}
          >
            {tag.label}
          </span>
        )}
        <span className={badge.className} title={badge.title}>
          {badge.label}
        </span>
      </div>
    </label>
  )
}

export const CommitDialog: React.FC<CommitDialogProps> = ({
  isOpen,
  onClose,
  onCommit,
  filePath,
  baseContent,
  currentContent,
  isCommitting = false,
}) => {
  const [title, setTitle] = useState('')
  const [comment, setComment] = useState('')
  // The user's checks/unchecks; every other file shows its default.
  const [overrides, setOverrides] = useState<SelectionOverrides>(new Map())
  const [isAiGenerating, setIsAiGenerating] = useState(false)
  const [hasGenerated, setHasGenerated] = useState(false)
  const [aiError, setAiError] = useState<string | null>(null)
  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null)
  const [showTelemetry, setShowTelemetry] = useState(false)
  const [openCount, setOpenCount] = useState(0)
  const [pendingChangesets, setPendingChangesets] = useState<PendingChangesetRef[]>([])
  const titleInputRef = useRef<HTMLInputElement>(null)
  const { preview, show: showPreview, hide: hidePreview } = useThumbnailPreview()
  const previewVersion = `${PREVIEW_SESSION}-${openCount}`

  const fileStatusMap = useEditorStore((s) => s.fileStatusMap)
  const openedFiles = useEditorStore((s) => s.openedFiles)
  const candidates = useCommitCandidates(isOpen)
  const manifestPath = useMemo(() => manifestPathFor(filePath), [filePath])

  const files = useMemo(
    () => buildCommitFiles({
      fileStatusMap, openedFiles, filePath, manifestPath, currentContent,
      assetCandidates: candidates.assets,
      unstagedCandidates: candidates.changes,
    }),
    [fileStatusMap, openedFiles, filePath, manifestPath, currentContent, candidates]
  )
  const selection = useMemo(() => selectCommitFiles(files, overrides), [files, overrides])
  const selectedSet = useMemo(() => new Set(selection.paths), [selection])
  const modifiedSelected = files.filter((f) => f.kind === 'staged_modified' && selectedSet.has(f.path))
  const allSelected = selection.paths.length === files.length
  const pendingSelected = useMemo(() => {
    if (pendingChangesets.length === 0) return []
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')
    const pendingSet = new Set(pendingChangesets.map((p) => norm(p.path)))
    return selection.paths.filter((p) => pendingSet.has(norm(p)))
  }, [pendingChangesets, selection.paths])

  useEffect(() => {
    if (!isOpen) return
    const controller = new AbortController()
    listPendingChangesets(controller.signal)
      .then((list) => setPendingChangesets(list))
      .catch(() => setPendingChangesets([]))
    return () => controller.abort()
  }, [isOpen])
  const canSubmit = Boolean(title.trim()) && selection.paths.length > 0 && !isCommitting

  const toggleFile = useCallback((path: string) => {
    setOverrides((prev) => {
      const file = files.find((f) => f.path === path)
      if (!file) return prev
      return new Map(prev).set(path, !isSelected(file, prev))
    })
  }, [files])

  const setGroup = useCallback((group: CommitGroup | null, value: boolean) => {
    setOverrides((prev) => setGroupSelected(prev, files, group, value))
  }, [files])

  const toggleAll = () => setGroup(null, !allSelected)

  const generateCommitMessage = useCallback(async () => {
    if (!filePath || selection.paths.length === 0) return
    setIsAiGenerating(true)
    setAiError(null)
    try {
      const res = await fetch(`${API_BASE}/api/workspace/generate-commit-message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: filePath,
          base_content: baseContent,
          current_content: currentContent,
          paths: selection.paths,
        }),
        signal: AbortSignal.timeout(180000),
      })
      if (!res.ok) {
        const errData = await res.json().catch(() => null)
        setAiError(errData?.detail || 'Failed to generate commit message')
        return
      }
      const data = await res.json()
      if (data.telemetry) setTelemetry(data.telemetry)
      const cleaned = cleanGeneratedMessage(data.title || '', data.comment || '')
      if (cleaned.title) {
        setTitle(cleaned.title)
        setComment(cleaned.comment)
        setHasGenerated(true)
      }
    } catch (err: unknown) {
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        setAiError('Commit message generation timed out')
      } else {
        console.error('Failed to generate commit message:', err)
        setAiError('Network error while generating commit message')
      }
    } finally {
      setIsAiGenerating(false)
    }
  }, [filePath, baseContent, currentContent, selection])

  // Fresh, empty form each time the dialog opens; generation is user-initiated only.
  const [wasOpen, setWasOpen] = useState(isOpen)
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen)
    if (isOpen) {
      setTitle('')
      setComment('')
      setOverrides(new Map())
      setHasGenerated(false)
      setAiError(null)
      setTelemetry(null)
      setShowTelemetry(false)
      setOpenCount((n) => n + 1)
    }
  }

  useEffect(() => {
    if (!isOpen) return
    const timer = setTimeout(() => titleInputRef.current?.focus(), 100)
    return () => clearTimeout(timer)
  }, [isOpen])

  const submit = useCallback(() => {
    if (!canSubmit) return
    onCommit(title.trim(), comment.trim(), selection.paths, selection.autoStagePaths)
  }, [canSubmit, onCommit, title, comment, selection])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      // While the telemetry viewer is open, Escape belongs to it (one level back per press).
      if (showTelemetry) return
      if (e.key === 'Escape' && !isCommitting) onClose()
      else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submit()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose, isCommitting, submit, showTelemetry])

  if (!isOpen) return null

  const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform)
  const fileName = filePath.split('/').pop() || filePath
  const noneSelected = selection.paths.length === 0

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    submit()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-[2px] animate-fade-in select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isCommitting) onClose()
      }}
    >
      <div className="bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[12px] shadow-2xl w-full max-w-lg overflow-hidden text-[var(--text)] animate-scale-in">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-hover)]/30">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-full bg-[var(--accent-green-bg)] text-[var(--accent-green)] flex items-center justify-center">
              <GitCommit className="w-3.5 h-3.5" />
            </div>
            <h3 className="text-xs font-semibold text-[var(--text-heading)]">Commit Changes</h3>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-[var(--text-muted)] bg-[var(--bg-hover)] px-2 py-0.5 rounded-[4px] border border-[var(--border-subtle)]">
              {fileName}
            </span>
            <button
              onClick={onClose}
              disabled={isCommitting}
              aria-label="Close commit dialog"
              className="text-[var(--text-muted)] hover:text-[var(--text-heading)] p-1 rounded-[4px] hover:bg-[var(--bg-hover)] transition-all cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="p-4 space-y-3.5">
            {/* AI generation: only on request, from the selected files */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]" data-testid="commit-ai-status">
                {isAiGenerating ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 text-[var(--accent-brown)] animate-spin" />
                    <span>AI is drafting commit message...</span>
                  </>
                ) : aiError ? (
                  <span className="text-[var(--danger)] text-[10px]">{aiError}</span>
                ) : (
                  <span className="text-[10px] text-[var(--text-muted)]">
                    {hasGenerated ? 'Drafted by AI from the selected files' : 'Write a message, or generate one from the selected files'}
                  </span>
                )}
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
                      <span className="text-[9px] text-[var(--text-muted)] font-mono">({telemetry.usage.total_tokens}t)</span>
                    ) : null}
                  </button>
                )}
                <button
                  type="button"
                  onClick={generateCommitMessage}
                  disabled={isAiGenerating || isCommitting || noneSelected}
                  title={noneSelected ? 'Select at least one file' : 'Generate a commit message from the selected files'}
                  className="text-[10px] text-[var(--accent-brown)] hover:text-[var(--accent-brown-hover)] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed hover:underline"
                >
                  <Sparkles className="w-2.5 h-2.5" />
                  <span>{hasGenerated ? 'Regenerate' : 'Generate'}</span>
                </button>
              </div>
            </div>

            {/* Commit Title Input */}
            <div className="space-y-1">
              <label htmlFor="commit-title" className="block text-[11px] font-medium text-[var(--text-heading)]">
                Commit Title <span className="text-[var(--danger)]">*</span>
              </label>
              <input
                ref={titleInputRef}
                id="commit-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={isAiGenerating ? 'Drafting title...' : 'e.g. feat(ch01): introduce backstory...'}
                disabled={isCommitting}
                maxLength={120}
                className="w-full px-3 py-1.5 bg-[var(--bg-editor)] border border-[var(--border-subtle)] focus:border-[var(--assist-focus-ring)] rounded-[6px] text-xs text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none transition-all shadow-inner"
              />
            </div>

            {/* Commit Description / Comment Textarea */}
            <div className="space-y-1">
              <label htmlFor="commit-comment" className="block text-[11px] font-medium text-[var(--text-heading)]">
                Commit Description <span className="text-[10px] text-[var(--text-muted)] font-normal">(Optional)</span>
              </label>
              <textarea
                id="commit-comment"
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder={isAiGenerating ? 'Drafting description...' : 'Add additional notes, chapter context, or details...'}
                disabled={isCommitting}
                rows={3}
                className="w-full px-3 py-2 bg-[var(--bg-editor)] border border-[var(--border-subtle)] focus:border-[var(--assist-focus-ring)] rounded-[6px] text-xs text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none transition-all resize-none shadow-inner leading-relaxed"
              />
            </div>

            {/* File selection */}
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-heading)]">
                <span data-testid="commit-file-count">
                  Files to Commit ({selection.paths.length} of {files.length})
                </span>
                <div className="flex items-center gap-2">
                  {modifiedSelected.length > 0 && (
                    <span className="text-[10px] text-amber-700 dark:text-amber-400 font-normal flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>{modifiedSelected.length} file{modifiedSelected.length > 1 ? 's have' : ' has'} unstaged edits</span>
                    </span>
                  )}
                  {files.length > 1 && (
                    <button
                      type="button"
                      onClick={toggleAll}
                      disabled={isCommitting}
                      className="text-[10px] font-normal text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:underline cursor-pointer"
                    >
                      {allSelected ? 'Select none' : 'Select all'}
                    </button>
                  )}
                </div>
              </div>

              {pendingSelected.length > 0 && (
                <div
                  data-testid="commit-pending-changesets-warning"
                  className="flex items-start gap-2 px-2.5 py-2 rounded-[6px] border border-[color-mix(in_srgb,var(--accent-brown)_30%,transparent)] bg-[color-mix(in_srgb,var(--accent-brown)_10%,transparent)] text-[11px] text-[var(--accent-brown)] "
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--accent-brown)] " />
                  <span>
                    {pendingSelected.length} selected {pendingSelected.length === 1 ? 'file has' : 'files have'} unreviewed
                    review-thread changesets. Accept or reject them in Review mode before committing if you don&apos;t want to commit pending proposals.
                  </span>
                </div>
              )}

              <div
                onScroll={hidePreview}
                className="max-h-64 overflow-y-auto rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-editor)] p-1.5 space-y-1"
              >
                {COMMIT_GROUPS.map((group) => {
                  const members = files.filter((f) => f.group === group)
                  if (members.length === 0) return null
                  return (
                    <div key={group} className="space-y-1" role="group" aria-label={GROUP_LABEL[group].title}>
                      <GroupHeader
                        group={group}
                        state={groupSelection(files, overrides, group)}
                        count={members.length}
                        selected={members.filter((f) => selectedSet.has(f.path)).length}
                        disabled={isCommitting}
                        onSet={setGroup}
                      />
                      {members.map((file) => {
                        const sources = thumbnailSourcesFor(file, previewVersion)
                        return (
                          <CommitFileRow
                            key={file.path}
                            file={file}
                            checked={selectedSet.has(file.path)}
                            disabled={isCommitting}
                            onToggle={toggleFile}
                            thumbnail={sources ? { sources, show: showPreview, hide: hidePreview } : undefined}
                          />
                        )
                      })}
                    </div>
                  )
                })}
              </div>
              {preview && (
                <CommitThumbnailPopover sources={preview.sources} anchor={preview.anchor} path={preview.path} />
              )}

              {noneSelected && (
                <p className="text-[10px] text-[var(--danger)]">Select at least one file to commit.</p>
              )}

              {modifiedSelected.length > 0 && (
                <div className="p-2 rounded-[6px] bg-amber-500/10 border border-amber-500/20 text-amber-800 dark:text-amber-300 text-[11px] flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="leading-tight">
                    <span className="font-semibold">Notice:</span> Unstaged modifications in{' '}
                    <span className="font-mono text-[10px] underline">{modifiedSelected.map((f) => f.name).join(', ')}</span>{' '}
                    will <span className="font-semibold">not</span> be included in this commit. Click <span className="font-medium">Stage</span> on the document if you want to include latest changes.
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Footer Actions */}
          <div className="flex items-center justify-between px-4 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-hover)]/20">
            <span className="text-[10px] text-[var(--text-muted)]">
              Press <kbd className="px-1 py-0.5 rounded bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[9px]">{isMac ? '⌘+Enter' : 'Ctrl+Enter'}</kbd> to commit
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={isCommitting}
                className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] border border-transparent hover:border-[var(--border-subtle)] transition-all cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!canSubmit}
                className="px-3 py-1.5 rounded-[6px] text-xs font-medium bg-[var(--accent-brown)] text-white hover:bg-[var(--accent-brown-hover)] transition-all flex items-center gap-1.5 shadow-sm cursor-pointer active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <GitCommit className={`w-3.5 h-3.5 ${isCommitting ? 'animate-spin' : ''}`} />
                <span>{isCommitting ? 'Committing...' : 'Commit Changes'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>

      <TelemetryViewerModal
        isOpen={showTelemetry}
        onClose={() => setShowTelemetry(false)}
        title={`Git Commit (${fileName})`}
        telemetry={telemetry}
      />
    </div>
  )
}
