import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, FileText, Loader2, Pencil, RotateCcw, X } from 'lucide-react'
import {
  acceptAllCopy,
  changesetTitle,
  changesetDecisions,
  getChangeset,
  SUPERSEDED_NOTE,
  type ChangesetDetail,
  type ChangesetFileDetail,
  type ChangesetHunk,
  type ChangesetStatus,
  type EditHunkRequest,
  type ResolveChangesetRequest,
} from '../../lib/reviewChangesetApi'
import { hunkContext, wordDiff, type DiffSegment, type HunkContext } from '../../lib/changesetDiff'
import { useThreadStore, type ChangesetHunkRef } from '../../stores/threadStore'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { threadTabLabel } from '../../lib/threadRouting'
import { toast } from '../../stores/toastStore'

export interface ChangesetActions {
  resolveChangeset: (csId: string, req: ResolveChangesetRequest) => Promise<unknown>
  editChangesetHunk: (csId: string, req: EditHunkRequest) => Promise<unknown>
}

interface ChangesetDiffModalProps {
  changesetId: string
  runId?: string | null
  /** The change to open at; the first file's top otherwise */
  initialHunk?: ChangesetHunkRef | null
  /** Where the changes came from, when that is not a review issue */
  sourceLabel?: string
  /** Accepting, rejecting and editing; the open review run's by default */
  actions?: ChangesetActions
  onClose: () => void
}

function statusBadge(status: ChangesetStatus) {
  switch (status) {
    case 'accepted':
      return 'bg-[color-mix(in_srgb,var(--accent-green)_15%,transparent)] text-[var(--accent-green)] border-[color-mix(in_srgb,var(--accent-green)_30%,transparent)]'
    case 'rejected':
      return 'bg-[color-mix(in_srgb,var(--danger)_15%,transparent)] text-[var(--danger)] border-[color-mix(in_srgb,var(--danger)_30%,transparent)]'
    case 'partial':
      return 'bg-[color-mix(in_srgb,var(--accent-brown)_15%,transparent)] text-[var(--accent-brown)] border-[color-mix(in_srgb,var(--accent-brown)_30%,transparent)]'
    default:
      return 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]'
  }
}

/** The hunk's "after" side as a text box: Save (Ctrl/Cmd+Enter) or Cancel (Esc). */
function HunkEditor({
  hunk,
  busy,
  onSave,
  onCancel,
}: {
  hunk: ChangesetHunk
  busy: boolean
  onSave: (text: string) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(hunk.afterText)
  const changed = draft.trim() !== hunk.afterText.trim()
  return (
    <div className="flex flex-col gap-1.5">
      <textarea
        data-testid={`hunk-edit-input-${hunk.id}`}
        value={draft}
        autoFocus
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            // Cancels the edit without closing the whole review window
            e.preventDefault()
            e.stopPropagation()
            onCancel()
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && changed && !busy) {
            e.preventDefault()
            onSave(draft)
          }
        }}
        rows={Math.min(14, Math.max(3, Math.ceil(draft.length / 70) + draft.split('\n').length))}
        className="w-full resize-y rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg)] p-2 font-serif text-[11.5px] leading-relaxed text-[var(--text-heading)] outline-none focus:border-[var(--accent-brown)] select-text"
      />
      <div className="flex items-center gap-1 font-sans">
        <button
          type="button"
          data-testid={`hunk-edit-save-${hunk.id}`}
          disabled={busy || !changed}
          onClick={() => onSave(draft)}
          title="Use this wording (Ctrl+Enter)"
          className="flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 disabled:opacity-40 cursor-pointer"
        >
          <Check className="w-3 h-3" />
          <span>Save</span>
        </button>
        <button
          type="button"
          data-testid={`hunk-edit-cancel-${hunk.id}`}
          disabled={busy}
          onClick={onCancel}
          className="px-2 py-0.5 rounded text-[10.5px] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] cursor-pointer"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

/** Text with the changed words marked: struck-through red before, green after. */
function Highlighted({ segments, side }: { segments: DiffSegment[]; side: 'before' | 'after' }) {
  const mark = side === 'before'
    ? 'rounded-[2px] bg-[color-mix(in_srgb,var(--danger)_20%,transparent)] line-through decoration-[color-mix(in_srgb,var(--danger)_60%,transparent)]'
    : 'rounded-[2px] bg-[color-mix(in_srgb,var(--accent-green)_26%,transparent)]'
  return (
    <>
      {segments.map((seg, k) =>
        seg.changed ? (
          <span key={k} data-testid={side === 'before' ? 'hunk-del' : 'hunk-ins'} className={mark}>{seg.text}</span>
        ) : (
          <span key={k}>{seg.text}</span>
        ),
      )}
    </>
  )
}

/** An unchanged neighbouring paragraph, dimmed, across both columns. */
function ContextLine({ text, where, testId }: { text: string; where: 'above' | 'below'; testId: string }) {
  return (
    <div
      data-testid={testId}
      className={`px-2.5 py-1.5 font-serif text-[11px] leading-relaxed text-[var(--text-muted)] whitespace-pre-wrap break-words select-text bg-[var(--bg)] ${
        where === 'above' ? 'border-b' : 'border-t'
      } border-dashed border-[var(--border-subtle)]`}
    >
      {text}
    </div>
  )
}

function HunkRow({
  hunk,
  busy,
  context,
  editable,
  onResolve,
  onEdit,
}: {
  hunk: ChangesetHunk
  busy: boolean
  /** The unchanged paragraphs around the change */
  context: HunkContext
  /** The file's text can be edited here (not a created, deleted or renamed file) */
  editable: boolean
  onResolve: (accept: boolean) => void
  onEdit: (text: string) => Promise<boolean>
}) {
  const [editing, setEditing] = useState(false)
  const diff = useMemo(() => wordDiff(hunk.beforeText, hunk.afterText), [hunk.beforeText, hunk.afterText])
  const save = async (text: string) => {
    if (await onEdit(text)) setEditing(false)
  }
  return (
    <div
      data-testid={`changeset-hunk-${hunk.id}`}
      // shrink-0: a flex column would otherwise squeeze each hunk to fit and clip its text,
      // and the list would never grow tall enough to scroll
      className="shrink-0 rounded-[8px] border border-[var(--border-subtle)] overflow-hidden bg-[var(--bg)]"
    >
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-[var(--bg-elevated)] border-b border-[var(--border-subtle)] text-[11px]">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
            {hunk.id} · {hunk.op} (¶{hunk.beforeStart + 1}–¶{Math.max(hunk.beforeEnd, hunk.beforeStart + 1)})
          </span>
          <span
            className={`px-1.5 py-0.5 rounded border text-[9.5px] uppercase tracking-wide font-medium ${statusBadge(hunk.status)}`}
            title={hunk.status === 'superseded' ? SUPERSEDED_NOTE : undefined}
          >
            {hunk.status}
          </span>
        </div>
        {hunk.status === 'superseded' ? (
          <span data-testid={`hunk-superseded-${hunk.id}`} className="text-[10.5px] text-[var(--text-muted)]">
            Rewritten later · the newer text stays
          </span>
        ) : (
        <div className="flex items-center gap-1">
          {editable && !editing && (
            <button
              type="button"
              data-testid={`hunk-edit-${hunk.id}`}
              disabled={busy}
              onClick={() => setEditing(true)}
              title="Change the proposed wording before deciding"
              className="flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] disabled:opacity-40 cursor-pointer"
            >
              <Pencil className="w-3 h-3" />
              <span>Edit</span>
            </button>
          )}
          <button
            type="button"
            data-testid={`hunk-accept-${hunk.id}`}
            disabled={busy || hunk.status === 'accepted'}
            onClick={() => onResolve(true)}
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 disabled:opacity-40 cursor-pointer"
          >
            <Check className="w-3 h-3" />
            <span>Accept</span>
          </button>
          <button
            type="button"
            data-testid={`hunk-reject-${hunk.id}`}
            disabled={busy || hunk.status === 'rejected'}
            onClick={() => onResolve(false)}
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] disabled:opacity-40 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reject</span>
          </button>
        </div>
        )}
      </div>

      {context.above !== null && <ContextLine text={context.above} where="above" testId={`hunk-context-above-${hunk.id}`} />}
      <div className="grid grid-cols-2 divide-x divide-[var(--border-subtle)] text-[11.5px] leading-relaxed font-serif">
        <div className="p-2.5 bg-[color-mix(in_srgb,var(--danger)_3%,transparent)] whitespace-pre-wrap break-words select-text">
          <div className="text-[9.5px] font-sans uppercase tracking-wide text-[var(--text-muted)] mb-1">Before</div>
          {hunk.beforeText ? <Highlighted segments={diff.before} side="before" /> : <span className="italic text-[var(--text-muted)]">(empty)</span>}
        </div>
        <div className="p-2.5 bg-[color-mix(in_srgb,var(--accent-green)_4%,transparent)] whitespace-pre-wrap break-words select-text">
          <div className="text-[9.5px] font-sans uppercase tracking-wide text-[var(--text-muted)] mb-1">After</div>
          {editing ? (
            <HunkEditor hunk={hunk} busy={busy} onSave={text => void save(text)} onCancel={() => setEditing(false)} />
          ) : (
            hunk.afterText ? <Highlighted segments={diff.after} side="after" /> : <span className="italic text-[var(--text-muted)]">(deleted)</span>
          )}
        </div>
      </div>
      {context.below !== null && <ContextLine text={context.below} where="below" testId={`hunk-context-below-${hunk.id}`} />}
    </div>
  )
}

export const ChangesetDiffModal: React.FC<ChangesetDiffModalProps> = ({ changesetId, runId, initialHunk, sourceLabel, actions, onClose }) => {
  const [detail, setDetail] = useState<ChangesetDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(initialHunk?.path ?? null)
  const [busy, setBusy] = useState(false)
  const reviewResolve = useThreadStore(s => s.resolveChangeset)
  const reviewEdit = useThreadStore(s => s.editChangesetHunk)
  const resolveChangesetAction = actions?.resolveChangeset ?? reviewResolve
  const editHunkAction = actions?.editChangesetHunk ?? reviewEdit

  const showDetail = useCallback((data: ChangesetDetail) => {
    setDetail(data)
    setError(null)
    setSelectedPath(prev => (prev && data.files.some(f => f.path === prev) ? prev : data.files[0]?.path ?? null))
  }, [])

  const showLoadError = useCallback((err: unknown) => {
    if ((err as { name?: string })?.name === 'AbortError') return
    setError(err instanceof Error ? err.message : 'Could not load changeset.')
  }, [])

  // Reload after accept/reject; the initial load happens in the effect below
  const refresh = async () => {
    try {
      showDetail(await getChangeset(changesetId, runId))
    } catch (err) {
      showLoadError(err)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    getChangeset(changesetId, runId, controller.signal)
      .then(showDetail, showLoadError)
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [changesetId, runId, showDetail, showLoadError])

  const loaded = detail !== null
  const initialHunkId = initialHunk?.hunkId
  useEffect(() => {
    if (!loaded || !initialHunkId) return
    document.querySelector(`[data-testid="changeset-hunk-${CSS.escape(initialHunkId)}"]`)?.scrollIntoView({ block: 'center' })
  }, [loaded, initialHunkId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  /** Saves the author's wording for one hunk; true when it was stored. */
  const handleEdit = async (path: string, hunkId: string, text: string): Promise<boolean> => {
    setBusy(true)
    try {
      await editHunkAction(changesetId, { path, hunkId, text })
      toast.success('Change updated with your wording.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update the change.')
      setBusy(false)
      return false
    }
    try {
      await refresh()
    } finally {
      setBusy(false)
    }
    return true
  }

  const handleResolve = async (accept: boolean, files?: string[], hunks?: string[], keepRejected = false) => {
    setBusy(true)
    try {
      await resolveChangesetAction(changesetId, { accept, files, hunks, keepRejected })
      toast.success(accept ? 'Changes accepted.' : 'Changes reverted.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update changeset.')
      setBusy(false)
      return
    }
    try {
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const decisions = changesetDecisions(detail?.files ?? [])
  const acceptCopy = acceptAllCopy(decisions)
  const issueId = detail?.manifest.issueId ?? ''
  const issue = useReviewIssueStore(s => (issueId ? s.issues.find(i => i.id === issueId) : undefined))
  const issueLabel = sourceLabel ?? (issue ? threadTabLabel(issue.id, issue) : null)
  const activeFile: ChangesetFileDetail | undefined = detail?.files.find(f => f.path === selectedPath) ?? detail?.files[0]

  return createPortal(
    <div
      data-testid="changeset-diff-modal"
      className="fixed inset-0 z-[10005] flex items-center justify-center p-4 bg-black/45 backdrop-blur-[2px]"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="w-full max-w-5xl max-h-[88vh] flex flex-col bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[12px] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
          <div className="flex items-center gap-2 min-w-0">
            <h2 data-testid="changeset-title" className="text-[13px] font-semibold text-[var(--text-heading)] truncate" title={changesetId}>
              {detail ? changesetTitle(detail.manifest, issueLabel) : 'Changes'}
            </h2>
            {detail && (
              <span className={`px-1.5 py-0.5 rounded border text-[10px] uppercase font-medium ${statusBadge(detail.manifest.status)}`}>
                {detail.manifest.status}
              </span>
            )}
            {detail && (
              <span className="text-[11px] text-[var(--text-muted)]">
                {detail.files.length} {detail.files.length === 1 ? 'file' : 'files'}
              </span>
            )}
            <span data-testid="changeset-id" className="font-mono text-[10px] text-[var(--text-muted)] truncate">{changesetId}</span>
          </div>
          <div className="flex items-center gap-1.5">
            {detail && (
              <>
                <button
                  type="button"
                  data-testid="changeset-accept-all"
                  disabled={busy || detail.manifest.status === 'accepted' || detail.manifest.status === 'superseded' || (decisions.rejected > 0 && decisions.pending === 0)}
                  onClick={() => void handleResolve(true, undefined, undefined, true)}
                  title={acceptCopy.title}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-[6px] text-[11px] font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 disabled:opacity-40 cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{acceptCopy.label}</span>
                </button>
                <button
                  type="button"
                  data-testid="changeset-reject-all"
                  disabled={busy || detail.manifest.status === 'rejected' || detail.manifest.status === 'superseded'}
                  onClick={() => void handleResolve(false)}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-[6px] text-[11px] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] disabled:opacity-40 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Reject all</span>
                </button>
              </>
            )}
            <button
              type="button"
              aria-label="Close diff modal"
              onClick={onClose}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        {loading && !detail ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Loading changeset…</span>
          </div>
        ) : error ? (
          <div className="p-6 text-[12px] text-[var(--danger)]">{error}</div>
        ) : detail ? (
          <div className="flex-1 min-h-0 flex">
            {/* File list sidebar */}
            <div className="w-56 shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 overflow-y-auto p-2 flex flex-col gap-1">
              {detail.files.map(f => {
                const active = activeFile?.path === f.path
                return (
                  <button
                    key={f.path}
                    type="button"
                    data-testid={`changeset-file-tab-${f.path}`}
                    onClick={() => setSelectedPath(f.path)}
                    className={`w-full text-left px-2 py-1.5 rounded-[6px] flex flex-col gap-0.5 cursor-pointer transition-colors ${
                      active
                        ? 'bg-[var(--bg-selected)] text-[var(--text-heading)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="flex items-center gap-1 text-[11px] font-medium truncate">
                        <FileText className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                        <span className="truncate">{f.path.split('/').pop()}</span>
                      </span>
                      <span className={`px-1 py-0.2 rounded border text-[9px] uppercase ${statusBadge(f.status)}`}>
                        {f.status}
                      </span>
                    </div>
                    <span className="text-[10px] text-[var(--text-muted)] truncate">{f.summary}</span>
                  </button>
                )
              })}
            </div>

            {/* Active file hunks */}
            <div data-testid="changeset-hunks" className="flex-1 min-w-0 overflow-y-auto p-4 flex flex-col gap-3">
              {activeFile ? (
                <>
                  <div className="shrink-0 flex items-center justify-between gap-2 pb-2 border-b border-[var(--border-subtle)]">
                    <div className="min-w-0">
                      <div className="text-[12px] font-medium text-[var(--text-heading)] truncate">{activeFile.path}</div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">{activeFile.summary}</div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid="changeset-file-accept"
                        disabled={busy || activeFile.status === 'accepted' || activeFile.status === 'superseded'}
                        onClick={() => void handleResolve(true, [activeFile.path])}
                        className="flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 disabled:opacity-40 cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                        <span>Accept file</span>
                      </button>
                      <button
                        type="button"
                        data-testid="changeset-file-reject"
                        disabled={busy || activeFile.status === 'rejected' || activeFile.status === 'superseded'}
                        onClick={() => void handleResolve(false, [activeFile.path])}
                        className="flex items-center gap-1 px-2 py-1 rounded text-[11px] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] disabled:opacity-40 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Reject file</span>
                      </button>
                    </div>
                  </div>

                  {activeFile.hunks.length > 0 ? (
                    activeFile.hunks.map(h => (
                      <HunkRow
                        key={h.id}
                        hunk={h}
                        busy={busy}
                        context={hunkContext(activeFile.before, h)}
                        editable={(activeFile.kind ?? 'modified') === 'modified'}
                        onResolve={accept => void handleResolve(accept, [activeFile.path], [h.id])}
                        onEdit={text => handleEdit(activeFile.path, h.id, text)}
                      />
                    ))
                  ) : (
                    <div className="text-[11.5px] text-[var(--text-muted)] italic py-4">
                      {activeFile.kind === 'renamed'
                        ? `Renamed from ${activeFile.fromPath ?? ''}`
                        : 'No paragraph diff hunks for this file.'}
                    </div>
                  )}
                </>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>,
    document.body
  )
}
