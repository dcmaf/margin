import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, Check, Crosshair, FileDiff, FilePlus2, GitFork, Lightbulb, Loader2, RotateCcw, Search, Send, Sparkles, Square, Wrench, X } from 'lucide-react'
import { useReviewIssueStore, type ReviewIssue } from '../../stores/reviewIssueStore'
import { GENERAL_THREAD, emptyThread, useThreadStore, type PendingTurn, type ThreadState } from '../../stores/threadStore'
import { reassembleLoggedPrompts, splitThread, type ThreadMode, type ThreadTurn } from '../../lib/reviewThreadApi'
import {
  acceptAllCopy,
  applyFollowup,
  changesetDecisions,
  locateFollowup,
  SUPERSEDED_NOTE,
  type ChangesetManifest,
  type FollowupCandidate,
} from '../../lib/reviewChangesetApi'
import { applyChangesetToOpenFile } from '../../lib/applyHarnessResult'
import { beginWritingTurn } from '../../lib/aiRunGuard'
import { saveCurrentFile } from '../../lib/saveFile'
import { API_BASE } from '../../lib/api'
import { toast } from '../../stores/toastStore'
import type { AssistLogEntry } from '../AssistTelemetryModal'
import { renderMarkdown } from '../markdownNodes'
import { suggestFixPrompt } from '../../lib/threadSuggestPrompt'
import { useEditorStore } from '../../stores/editorStore'
import { ThinkingDropdown } from '../ThinkingDropdown'
import { useInputHeight } from '../../hooks/useInputHeight'
import { InputResizeHandle } from '../InputResizeHandle'
import { ClampedText } from './ClampedText'

const THREAD_INPUT_HEIGHT_KEY = 'margin-thread-input-height'

const TURN_STATUS_LABEL: Record<ThreadTurn['status'], string | null> = {
  ok: null,
  stopped: 'Stopped',
  cut_short: 'Cut short',
  watchdog: 'Stopped by a watchdog',
  failed: 'Failed',
}

export interface ReviewThreadViewProps {
  issueId: string
  /** Selects the issue and scrolls the editor to its primary anchor. */
  onJump: (issue: ReviewIssue) => void
  /** Opens the telemetry inspector on a turn's log, with its stored prompt parts put back. */
  onOpenTelemetry?: (log: AssistLogEntry) => void
}

const LOG_FETCH_TIMEOUT_MS = 10000

function isLogEntry(value: unknown): value is AssistLogEntry {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string'
}

/** Reads a turn's log and reassembles the prompt parts stored once per thread (design 11.3). */
async function loadTurnLog(logId: string): Promise<AssistLogEntry | null> {
  const res = await fetch(`${API_BASE}/api/assist/simple/logs?include_computed=false`, { signal: AbortSignal.timeout(LOG_FETCH_TIMEOUT_MS) })
  if (!res.ok) return null
  const logs: unknown = await res.json()
  const log = Array.isArray(logs) ? logs.find((l): l is AssistLogEntry => isLogEntry(l) && l.id === logId) : undefined
  const runId = useThreadStore.getState().runId
  if (!log || !runId) return log ?? null
  const [system, user] = await reassembleLoggedPrompts(runId, [log.system_prompt || '', log.user_prompt || ''])
  return { ...log, system_prompt: system, user_prompt: user }
}

function SelectionQuote({ text }: { text: string }) {
  return (
    <div className="border-l-2 border-[var(--accent-brown)] pl-1.5 text-[10.5px] italic text-[var(--text-secondary)] line-clamp-3 whitespace-pre-wrap">
      {text}
    </div>
  )
}

function AuthorBubble({ message, selectedText }: PendingTurn) {
  return (
    <div className="self-end max-w-[90%] flex flex-col gap-1 px-2 py-1.5 rounded-[8px] bg-[var(--bg-bubble)] text-[11.5px] text-[var(--text-heading)]">
      {selectedText && <SelectionQuote text={selectedText} />}
      <div className="whitespace-pre-wrap select-text">{message}</div>
    </div>
  )
}

function ChangesetCard({
  changeset,
  onOpenDiff,
}: {
  changeset: ChangesetManifest
  onOpenDiff: (id: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const resolveChangeset = useThreadStore(s => s.resolveChangeset)
  const showProposedChange = useThreadStore(s => s.showProposedChange)
  const isPending = changeset.status === 'pending' || changeset.status === 'partial'
  const decisions = changesetDecisions(changeset.files)
  const acceptCopy = acceptAllCopy(decisions)

  const handleResolve = async (accept: boolean) => {
    setBusy(true)
    try {
      // Accepting never re-accepts what the author rejected hunk by hunk in the diff
      await resolveChangeset(changeset.id, { accept, keepRejected: accept })
      toast.success(accept ? (decisions.rejected > 0 ? 'Remaining changes accepted.' : 'Changeset accepted.') : 'Changeset reverted.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update changeset.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      data-testid={`changeset-card-${changeset.id}`}
      className="flex flex-col gap-1.5 p-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium text-[var(--text-heading)]">
          <FileDiff className="w-3.5 h-3.5 text-[var(--accent-brown)] shrink-0" />
          <span>
            Changes{changeset.turn > 0 ? ` from turn ${changeset.turn}` : ''} · {changeset.files.length} {changeset.files.length === 1 ? 'file' : 'files'}
          </span>
        </span>
        <span
          className="px-1.5 py-0.2 rounded border border-[var(--border-subtle)] text-[9.5px] uppercase text-[var(--text-muted)]"
          title={changeset.status === 'superseded' ? SUPERSEDED_NOTE : undefined}
        >
          {changeset.status}
        </span>
      </div>
      {changeset.status === 'superseded' && (
        <div data-testid={`changeset-superseded-${changeset.id}`} className="pl-1 text-[10.5px] text-[var(--text-muted)]">
          A later turn or edit rewrote these passages, so there is nothing to accept or reject.
        </div>
      )}
      <div className="flex flex-col gap-0.5 pl-1">
        {changeset.files.map(f => (
          <div key={f.path} className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-secondary)]">
            <button
              type="button"
              data-testid={`changeset-show-${f.path}`}
              onClick={() => void showProposedChange(f.path)}
              title={isPending ? 'Show the proposed change in the document' : 'Open this file'}
              className="truncate font-mono text-[10px] hover:text-[var(--text-heading)] hover:underline cursor-pointer"
            >
              {f.path}
            </button>
            <span className="shrink-0 text-[10px] text-[var(--text-muted)]">{f.summary}</span>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-1.5 pt-0.5">
        {/* Reviewing comes first: accepting everything unseen is the exception, not the default */}
        <button
          type="button"
          data-testid={`changeset-open-diff-${changeset.id}`}
          onClick={() => onOpenDiff(changeset.id)}
          title="See each change before and after, and accept or reject them one by one"
          className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] cursor-pointer ${
            isPending
              ? 'font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90'
              : 'bg-[var(--bg-hover)] text-[var(--text-heading)] hover:bg-[var(--border)]'
          }`}
        >
          <FileDiff className="w-3 h-3" />
          <span>{isPending ? 'Review changes' : 'Diff'}</span>
        </button>
        {isPending && (
          <>
            <button
              type="button"
              data-testid={`changeset-card-accept-${changeset.id}`}
              disabled={busy || (decisions.rejected > 0 && decisions.pending === 0)}
              onClick={() => void handleResolve(true)}
              title={acceptCopy.title}
              className="flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer"
            >
              <Check className="w-3 h-3" />
              <span>{acceptCopy.label}</span>
            </button>
            <button
              type="button"
              data-testid={`changeset-card-reject-${changeset.id}`}
              disabled={busy}
              onClick={() => void handleResolve(false)}
              className="flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] disabled:opacity-40 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reject all</span>
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function TurnView({
  issueId,
  issueClosed,
  hasLaterChangeset,
  turn,
  running,
  onInspect,
  onApplyThis,
  onRunStep,
  onOpenDiff,
  onSplitFromHere,
}: {
  issueId: string
  issueClosed: boolean
  hasLaterChangeset: boolean
  turn: ThreadTurn
  running: boolean
  onInspect?: (turn: ThreadTurn) => void
  onApplyThis: () => void
  onRunStep: (step: string) => void
  onOpenDiff: (csId: string) => void
  onSplitFromHere: (message: string) => void
}) {
  const label = TURN_STATUS_LABEL[turn.status]
  const changesets = useThreadStore(s => s.changesets)
  const turnChangesets = (turn.changesetIds ?? [])
    .map(id => changesets[id])
    .filter((c): c is ChangesetManifest => Boolean(c))
  const showApplyChip =
    turn.mode === 'discuss' &&
    turn.status === 'ok' &&
    !issueClosed &&
    !hasLaterChangeset &&
    turn.reply.trim().length > 0 &&
    turnChangesets.length === 0 &&
    issueId !== GENERAL_THREAD

  return (
    <div data-testid={`thread-turn-${turn.turn}`} className="group/turn relative flex flex-col gap-1.5">
      <AuthorBubble message={turn.message} selectedText={turn.selectedText} />
      {onInspect && turn.logId && (
        <button
          type="button"
          data-testid={`thread-turn-telemetry-${turn.turn}`}
          onClick={() => onInspect(turn)}
          className="self-start flex items-center gap-1 text-[9.5px] text-[var(--text-muted)] hover:text-[var(--text-heading)] opacity-0 group-hover/turn:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
          title="Inspect this turn's prompt and output"
        >
          <Activity className="w-2.5 h-2.5" />
          <span>Telemetry</span>
        </button>
      )}
      {turn.reply && (
        <div data-testid="thread-reply" className="text-[11.5px] leading-relaxed text-[var(--text-heading)] select-text markdown-body">
          {renderMarkdown(turn.reply)}
        </div>
      )}
      {(showApplyChip || Boolean(turn.reply || turn.message)) && (
        <div className="flex items-center gap-1.5 flex-wrap">
          {showApplyChip && (
            <button
              type="button"
              data-testid={`thread-apply-this-${turn.turn}`}
              disabled={running}
              onClick={onApplyThis}
              className="self-start flex items-center gap-1 px-2 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] disabled:opacity-40 cursor-pointer"
              title="Apply the version proposed above"
            >
              <Sparkles className="w-2.5 h-2.5 text-[var(--accent-brown)]" />
              <span>Apply this</span>
            </button>
          )}
          <button
            type="button"
            data-testid={`thread-split-${turn.turn}`}
            disabled={running}
            onClick={() => onSplitFromHere(turn.reply || turn.message)}
            className="self-start flex items-center gap-1 px-2 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10px] text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] disabled:opacity-40 cursor-pointer"
            title="Split this message into a separate child issue and thread"
          >
            <GitFork className="w-2.5 h-2.5" />
            <span>Split from here</span>
          </button>
        </div>
      )}
      {turnChangesets.map(cs => (
        <ChangesetCard key={cs.id} changeset={cs} onOpenDiff={onOpenDiff} />
      ))}
      {turn.splitSteps && turn.splitSteps.length > 0 && (
        <div className="flex items-center gap-1 flex-wrap">
          {turn.splitSteps.map(step => (
            <button
              key={step}
              type="button"
              disabled={running}
              onClick={() => onRunStep(step)}
              className="px-2 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] disabled:opacity-40 cursor-pointer"
            >
              {step}
            </button>
          ))}
        </div>
      )}
      {(label || turn.writtenPaths.length > 0) && (
        <div className="flex items-start gap-1 text-[10px] text-[var(--text-muted)]">
          <AlertTriangle className="w-3 h-3 shrink-0 mt-px" />
          <span>
            {label}
            {label && turn.note ? `: ${turn.note}` : ''}
            {turn.writtenPaths.length > 0 ? ` Wrote ${turn.writtenPaths.join(', ')}.` : ''}
          </span>
        </div>
      )}
    </div>
  )
}

function LiveTurn({ thread }: { thread: ThreadState }) {
  if (!thread.pending) return null
  return (
    <div data-testid="thread-live-turn" className="flex flex-col gap-1.5">
      <AuthorBubble {...thread.pending} />
      {thread.streamThinking && <ThinkingDropdown text={thread.streamThinking} title="Thinking" defaultOpen={false} isStreaming />}
      {thread.tools.length > 0 && (
        <div className="flex flex-col gap-0.5">
          {thread.tools.slice(-4).map((tool, i) => (
            <div key={`${tool.name}-${i}`} className="flex items-center gap-1 text-[10px] text-[var(--text-muted)] truncate">
              <Wrench className="w-2.5 h-2.5 shrink-0" />
              <span className="truncate">{tool.name}{tool.detail ? ` · ${tool.detail}` : ''}</span>
            </div>
          ))}
        </div>
      )}
      {thread.streamText && (
        <div className="text-[11.5px] leading-relaxed text-[var(--text-heading)] markdown-body">{renderMarkdown(thread.streamText)}</div>
      )}
      {thread.status && (
        <div data-testid="thread-status" className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
          <Loader2 className="w-3 h-3 animate-spin" />
          <span>{thread.status}</span>
        </div>
      )}
    </div>
  )
}

function ResolveControl({ issue }: { issue: ReviewIssue }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const resolveIssueWithNote = useReviewIssueStore(s => s.resolveIssueWithNote)
  if (!open) {
    return (
      <>
        <button
          type="button"
          data-testid="thread-resolve"
          onClick={() => resolveIssueWithNote(issue.id, '')}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer"
          title="Mark this issue resolved"
        >
          <Check className="w-3 h-3" />
          <span>Mark resolved</span>
        </button>
        <button
          type="button"
          data-testid="thread-resolve-with-note"
          onClick={() => setOpen(true)}
          className="px-1.5 py-0.5 rounded text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer"
          title="Write how it was resolved, then mark it resolved"
        >
          Resolve with note…
        </button>
      </>
    )
  }
  const confirm = () => {
    resolveIssueWithNote(issue.id, note)
    setOpen(false)
    setNote('')
  }
  return (
    <div className="flex items-center gap-1 w-full">
      <input
        data-testid="thread-resolve-note"
        autoFocus
        value={note}
        onChange={e => setNote(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') confirm()
          if (e.key === 'Escape') setOpen(false)
        }}
        placeholder="How was it resolved?"
        maxLength={500}
        className="flex-1 min-w-0 px-1.5 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg)] text-[11px] text-[var(--text-heading)]"
      />
      <button type="button" data-testid="thread-resolve-confirm" onClick={confirm} className="px-1.5 py-0.5 rounded bg-[var(--text-accent)] text-[var(--text-inverse)] text-[10.5px] cursor-pointer">
        Resolve
      </button>
      <button type="button" aria-label="Cancel" onClick={() => setOpen(false)} className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
        <X className="w-3 h-3" />
      </button>
    </div>
  )
}

function ThreadHeader({ issueId, issue, onJump }: { issueId: string; issue: ReviewIssue | undefined; onJump: (issue: ReviewIssue) => void }) {
  const resolveIssue = useReviewIssueStore(s => s.resolveIssue)
  if (issueId === GENERAL_THREAD) {
    return (
      <div className="flex flex-col gap-0.5 px-1">
        <span className="text-[12px] font-medium text-[var(--text-heading)]">General</span>
        <span className="text-[10.5px] text-[var(--text-muted)]">The whole review: priorities, patterns, questions that are not one issue.</span>
      </div>
    )
  }
  if (!issue) {
    return <div className="px-1 text-[11px] text-[var(--text-muted)]">This issue is no longer in the queue.</div>
  }
  const closed = issue.status === 'resolved' || issue.status === 'dismissed'
  return (
    <div data-testid="thread-header" className="flex flex-col gap-1 px-1">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-[var(--text-secondary)]">
        {issue.priority !== undefined && <span className="normal-case font-mono text-[var(--accent-brown)]">#{issue.priority}</span>}
        <span className="truncate">{issue.category || 'Issue'}</span>
        {issue.severity && <span className="normal-case">· {issue.severity}</span>}
        <span data-testid="thread-issue-status" className="ml-auto normal-case text-[var(--text-muted)]">{issue.status.replace('_', ' ')}</span>
      </div>
      {issue.title && <div className="text-[11.5px] font-medium text-[var(--text-heading)]">{issue.title}</div>}
      <ClampedText
        text={issue.diagnosis}
        testId="thread-diagnosis"
        label="Issue Description"
        className="text-[11px] text-[var(--text-secondary)] line-clamp-3 cursor-default"
      />
      {issue.resolution?.note && <div className="text-[10.5px] italic text-[var(--text-muted)]">Resolved: {issue.resolution.note}</div>}
      <div className="flex items-center gap-1 flex-wrap">
        {!closed && <ResolveControl issue={issue} />}
        {!closed && (
          <button
            type="button"
            data-testid="thread-dismiss"
            onClick={() => resolveIssue(issue.id, 'dismissed')}
            className="px-1.5 py-0.5 rounded text-[10.5px] text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] cursor-pointer"
          >
            Dismiss
          </button>
        )}
        <button
          type="button"
          data-testid="thread-jump"
          onClick={() => onJump(issue)}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer"
          title="Show this issue's passage in the editor"
        >
          <Crosshair className="w-3 h-3" />
          <span>Jump to anchor</span>
        </button>
      </div>
    </div>
  )
}

const MODE_OPTIONS: Array<{ id: ThreadMode; label: string; title: string }> = [
  { id: 'discuss', label: 'Discuss', title: 'Read-only discussion; no file edits' },
  { id: 'propose', label: 'Propose', title: 'Write proposed edits as a pending changeset for review' },
  { id: 'apply', label: 'Apply', title: 'Apply the edit directly (auto-accepts if enabled in Settings)' },
]

function ModeSwitch({
  mode,
  onChange,
  disabled,
  writeDisabledReason,
}: {
  mode: ThreadMode
  onChange: (m: ThreadMode) => void
  disabled: boolean
  writeDisabledReason?: string | null
}) {
  return (
    <div className="flex items-center gap-0.5" role="group" aria-label="Thread mode">
      {MODE_OPTIONS.map(opt => {
        const active = mode === opt.id
        const writeBlocked = opt.id !== 'discuss' && Boolean(writeDisabledReason)
        return (
          <button
            key={opt.id}
            type="button"
            disabled={disabled || writeBlocked}
            data-testid={`thread-mode-${opt.id}`}
            aria-pressed={active}
            title={writeBlocked ? writeDisabledReason! : opt.title}
            onClick={() => onChange(opt.id)}
            className={`px-1.5 py-0.5 rounded text-[10px] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
              active
                ? 'bg-[var(--bg-hover)] font-medium text-[var(--text-heading)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/60'
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

function FollowupDrawer({ issueId, threadId, disabledReason }: { issueId: string; threadId: string; disabledReason: string | null }) {
  const [open, setOpen] = useState(false)
  const [file, setFile] = useState('')
  const [query, setQuery] = useState('')
  const [instruction, setInstruction] = useState('')
  const [candidates, setCandidates] = useState<FollowupCandidate[]>([])
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [locating, setLocating] = useState(false)
  const [applying, setApplying] = useState(false)
  const [appliedCount, setAppliedCount] = useState(0)
  const runId = useThreadStore(s => s.runId)
  const recordChangeset = useThreadStore(s => s.recordChangeset)
  const loadThread = useThreadStore(s => s.loadThread)

  if (!open) {
    return (
      <button
        type="button"
        data-testid="thread-followup-toggle"
        disabled={Boolean(disabledReason)}
        title={disabledReason || 'Locate and apply a follow-up edit in another file'}
        onClick={() => setOpen(true)}
        className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
      >
        <FilePlus2 className="w-2.5 h-2.5" />
        <span>Follow-up</span>
      </button>
    )
  }

  const handleLocate = async () => {
    if (!query.trim() || locating) return
    setLocating(true)
    try {
      const hits = await locateFollowup(threadId, appliedCount, file.trim(), query.trim())
      setCandidates(hits)
      setSelectedIdx(0)
      if (hits.length === 0) toast.info(file.trim() ? 'No matching passages found in that file.' : 'No matching passages found in the workspace.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not locate passage.')
    } finally {
      setLocating(false)
    }
  }

  const handleApply = async () => {
    const picked = candidates[selectedIdx]
    if (!runId || !picked || !instruction.trim() || applying) return
    setApplying(true)
    const releaseSaves = beginWritingTurn()
    try {
      const res = await applyFollowup(threadId, appliedCount, {
        runId,
        issueId,
        file: picked.file,
        exactQuote: picked.exactQuote,
        instruction: instruction.trim(),
        mode: 'apply',
      })
      recordChangeset(res.changeset)
      applyChangesetToOpenFile([res.updatedFile])
      setAppliedCount(c => c + 1)
      setCandidates([])
      setInstruction('')
      void loadThread(issueId, { refresh: true })
      toast.success(`Follow-up applied to ${picked.file}.`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not apply follow-up.')
    } finally {
      releaseSaves()
      void saveCurrentFile()
      setApplying(false)
    }
  }

  return (
    <div data-testid="thread-followup-panel" className="flex flex-col gap-1.5 p-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg)] text-[10.5px]">
      <div className="flex items-center justify-between">
        <span className="font-medium text-[var(--text-heading)]">Cross-file follow-up</span>
        <button type="button" aria-label="Close follow-up panel" onClick={() => setOpen(false)} className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
          <X className="w-3 h-3" />
        </button>
      </div>
      <div className="flex items-center gap-1">
        <input
          data-testid="followup-file-input"
          value={file}
          onChange={e => setFile(e.target.value)}
          placeholder="File (blank: search everywhere)"
          title="Leave blank to search every chapter and reference file with Margin's scene search"
          className="flex-1 min-w-0 px-1.5 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] outline-none"
        />
        <input
          data-testid="followup-query-input"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search words…"
          className="flex-1 min-w-0 px-1.5 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] outline-none"
        />
        <button
          type="button"
          data-testid="followup-locate-button"
          disabled={locating || !query.trim()}
          onClick={() => void handleLocate()}
          className="flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--bg-hover)] text-[var(--text-heading)] disabled:opacity-40 cursor-pointer"
        >
          <Search className="w-2.5 h-2.5" />
          <span>{locating ? '…' : 'Locate'}</span>
        </button>
      </div>
      {candidates.length > 0 && (
        <div className="flex flex-col gap-1">
          {candidates.map((c, idx) => (
            <button
              key={`${c.file}-${c.paragraphIndex}`}
              type="button"
              data-testid={`followup-candidate-${idx}`}
              onClick={() => setSelectedIdx(idx)}
              className={`text-left px-2 py-1 rounded border text-[10px] cursor-pointer ${
                idx === selectedIdx
                  ? 'border-[var(--accent-brown)] bg-[var(--bg-selected)]/40 text-[var(--text-heading)]'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <span className="font-mono text-[9.5px] text-[var(--text-muted)] mr-1">
                {file.trim() ? '' : `${c.file} `}¶{c.paragraphIndex + 1}
              </span>
              {c.snippet}
            </button>
          ))}
          <div className="flex items-center gap-1">
            <input
              data-testid="followup-instruction-input"
              value={instruction}
              onChange={e => setInstruction(e.target.value)}
              placeholder="Instruction for this passage…"
              className="flex-1 min-w-0 px-1.5 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] outline-none"
            />
            <button
              type="button"
              data-testid="followup-apply-button"
              disabled={applying || !instruction.trim()}
              onClick={() => void handleApply()}
              className="px-2 py-0.5 rounded bg-[var(--text-accent)] text-[var(--text-inverse)] font-medium disabled:opacity-40 cursor-pointer"
            >
              {applying ? 'Applying…' : 'Apply'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function Composer({ issueId, thread }: { issueId: string; thread: ThreadState }) {
  // The unsent message lives in the store, per thread, so switching threads or restarting keeps it
  const draft = useThreadStore(s => s.drafts[issueId] ?? '')
  const setThreadDraft = useThreadStore(s => s.setDraft)
  const setDraft = (text: string) => setThreadDraft(issueId, text)
  const [mode, setMode] = useState<ThreadMode>('discuss')
  const selection = useThreadStore(s => s.selections[issueId] ?? null)
  const setSelection = useThreadStore(s => s.setSelection)
  const sendTurn = useThreadStore(s => s.sendTurn)
  const stopTurn = useThreadStore(s => s.stopTurn)
  const runId = useThreadStore(s => s.runId)
  const tier = useReviewIssueStore(s => s.capabilities?.tier ?? s.runTier)
  const minimalNoSelection = tier === 'minimal' && !selection
  const writeDisabledReason = minimalNoSelection
    ? 'Minimal tier requires selecting a specific passage before proposing or applying edits.'
    : null
  const effectiveMode: ThreadMode = writeDisabledReason && mode !== 'discuss' ? 'discuss' : mode
  const threadId = thread.threadId ?? (runId ? `thr_${runId}__${issueId}` : '')

  const send = () => {
    if (!draft.trim() || thread.running) return
    const text = draft
    setDraft('')
    void sendTurn(issueId, text, effectiveMode)
  }

  // A ready-made Discuss message asking how to resolve this issue (which uses to keep, which side is right)
  const issue = useReviewIssueStore(s => s.issues.find(i => i.id === issueId))
  // Height the author dragged the input to (null: two rows); shared by every thread
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const measureInput = useCallback(() => textareaRef.current?.offsetHeight ?? 40, [])
  const inputSize = useInputHeight(THREAD_INPUT_HEIGHT_KEY, measureInput)
  const canSuggestFix = issueId !== GENERAL_THREAD && Boolean(issue) && issue?.status !== 'resolved' && issue?.status !== 'dismissed'
  const suggestFix = () => {
    if (!issue || thread.running) return
    void sendTurn(issueId, suggestFixPrompt(issue, useEditorStore.getState().currentFilePath), 'discuss')
  }

  return (
    <div data-testid="thread-input-card" className="relative shrink-0 flex flex-col gap-1 p-1.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
      <InputResizeHandle testId="thread-input-resize" onPointerDown={inputSize.startDrag} onReset={inputSize.reset} />
      {selection && (
        <div data-testid="thread-selection-chip" className="flex items-start gap-1">
          <div className="flex-1 min-w-0"><SelectionQuote text={selection} /></div>
          <button type="button" aria-label="Remove selection" onClick={() => setSelection(issueId, null)} className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
            <X className="w-3 h-3" />
          </button>
        </div>
      )}
      <textarea
        ref={textareaRef}
        data-testid="thread-input"
        style={inputSize.height !== null ? { height: inputSize.height } : undefined}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send()
          }
        }}
        rows={2}
        placeholder={
          effectiveMode === 'discuss'
            ? (issueId === GENERAL_THREAD ? 'Ask about the whole review…' : 'Discuss this issue…')
            : effectiveMode === 'propose'
              ? 'Describe the change to propose…'
              : 'Describe the change to apply…'
        }
        className="w-full resize-none bg-transparent text-[11.5px] text-[var(--text-heading)] placeholder:text-[var(--text-muted)] outline-none select-text overflow-y-auto"
      />
      <div className="flex items-center justify-between gap-1 flex-wrap">
        <div className="flex items-center gap-1">
          <ModeSwitch mode={effectiveMode} onChange={setMode} disabled={thread.running} writeDisabledReason={writeDisabledReason} />
          {issueId !== GENERAL_THREAD && threadId && (
            <FollowupDrawer
              issueId={issueId}
              threadId={threadId}
              disabledReason={tier === 'minimal' ? 'Cross-file follow-ups are unavailable on Minimal tier.' : null}
            />
          )}
        </div>
        <span className="flex items-center gap-1">
        {canSuggestFix && !thread.running && (
          <button
            type="button"
            data-testid="thread-suggest-fix"
            onClick={suggestFix}
            title="Ask how to resolve this issue: which uses to keep and what to put instead, or which side is right"
            className="flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] cursor-pointer"
          >
            <Lightbulb className="w-2.5 h-2.5 text-[var(--accent-brown)]" />
            <span>Suggest a fix</span>
          </button>
        )}
        {thread.running ? (
          <button type="button" data-testid="thread-stop" onClick={() => void stopTurn(issueId)} className="flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--bg-hover)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--danger)] cursor-pointer">
            <Square className="w-2.5 h-2.5" />
            <span>Stop</span>
          </button>
        ) : (
          <button
            type="button"
            data-testid="thread-send"
            disabled={!draft.trim()}
            onClick={send}
            title={draft.trim() ? 'Send (Enter)' : 'Write a message first'}
            className="flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--text-accent)] text-[var(--text-inverse)] text-[10.5px] font-medium disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            <Send className="w-2.5 h-2.5" />
            <span>Send</span>
          </button>
        )}
        </span>
      </div>
    </div>
  )
}

/** One issue thread (or the General thread): header, turns, live reply and the Discuss composer. */
export function ReviewThreadView({ issueId, onJump, onOpenTelemetry }: ReviewThreadViewProps) {
  const thread = useThreadStore(s => s.threads[issueId]) ?? emptyThread()
  const issue = useReviewIssueStore(s => s.issues.find(i => i.id === issueId))
  const scrollRef = useRef<HTMLDivElement>(null)
  const turnCount = thread.turns.length

  const inspect = onOpenTelemetry
    ? async (turn: ThreadTurn) => {
        if (!turn.logId) return
        try {
          const log = await loadTurnLog(turn.logId)
          if (log) onOpenTelemetry(log)
          else toast.error("This turn's log is no longer stored.")
        } catch (err) {
          toast.error(err instanceof Error ? `Could not open telemetry: ${err.message}` : 'Could not open telemetry.')
        }
      }
    : undefined

  const runId = useThreadStore(s => s.runId)
  const changesets = useThreadStore(s => s.changesets)
  const sendTurn = useThreadStore(s => s.sendTurn)
  const openThread = useThreadStore(s => s.openThread)
  const setOpenChangesetId = useThreadStore(s => s.setOpenChangesetId)
  const issueClosed = issue?.status === 'resolved' || issue?.status === 'dismissed'

  const handleSplit = async (msg: string) => {
    if (!runId || !msg.trim()) return
    try {
      const { issue: child } = await splitThread(runId, issueId, msg)
      useReviewIssueStore.getState().applyServerIssue(child)
      openThread(child.id)
      toast.success(`Split into new issue "${child.title || child.category}".`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not split thread.')
    }
  }

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [issueId, turnCount, thread.streamText, thread.pending, changesets])

  return (
    <div data-testid={`review-thread-${issueId}`} className="flex-1 min-h-0 flex flex-col gap-2">
      <ThreadHeader issueId={issueId} issue={issue} onJump={onJump} />
      <div ref={scrollRef} className="flex-1 min-h-[10rem] overflow-y-auto flex flex-col gap-3 px-1 pr-2">
        {thread.loading && turnCount === 0 && (
          <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
            <Loader2 className="w-3 h-3 animate-spin" />
            <span>Loading thread…</span>
          </div>
        )}
        {thread.loaded && turnCount === 0 && !thread.pending && (
          <p className="text-[10.5px] text-[var(--text-muted)]">
            Nothing said yet. Suggest a fix asks how to resolve the issue; Discuss talks it through; Propose writes a changeset for review; Apply writes directly.
          </p>
        )}
        {thread.turns.map((turn, idx) => {
          const hasLaterChangeset = thread.turns.slice(idx + 1).some(t => (t.changesetIds?.length ?? 0) > 0)
          return (
            <TurnView
              key={turn.id}
              issueId={issueId}
              issueClosed={issueClosed}
              hasLaterChangeset={hasLaterChangeset}
              turn={turn}
              running={thread.running}
              onInspect={inspect ? t => void inspect(t) : undefined}
              onApplyThis={() => void sendTurn(issueId, 'Apply the version you proposed above.', 'apply')}
              onRunStep={step => void sendTurn(issueId, step, 'propose')}
              onOpenDiff={csId => setOpenChangesetId(csId)}
              onSplitFromHere={msg => void handleSplit(msg)}
            />
          )
        })}
        <LiveTurn thread={thread} />
        {thread.warning && (
          <div data-testid="thread-warning" className="flex items-start gap-1 px-2 py-1 rounded-[6px] bg-[var(--bg-hover)] text-[10.5px] text-[var(--text-secondary)]">
            <AlertTriangle className="w-3 h-3 shrink-0 mt-px text-[var(--accent-brown)]" />
            <span>{thread.warning}</span>
          </div>
        )}
        {thread.error && (
          <div data-testid="thread-error" role="alert" className="px-2 py-1 rounded-[6px] bg-[var(--danger-bg)] text-[10.5px] text-[var(--danger)]">
            {thread.error}
          </div>
        )}
      </div>
      <Composer issueId={issueId} thread={thread} />
    </div>
  )
}
