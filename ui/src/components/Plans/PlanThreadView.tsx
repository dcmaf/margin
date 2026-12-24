import { useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, ArrowLeft, FileText, Loader2, MessageSquarePlus, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { openWorkspaceFile } from '../../lib/openFile'
import type { PlanInfo, PlanThreadInfo } from '../../lib/planThreadApi'
import type { ChangesetManifest } from '../../lib/reviewChangesetApi'
import type { ThreadTurn } from '../../lib/reviewThreadApi'
import { emptyThread, TURN_STATUS_LABEL } from '../../lib/threadState'
import { hideInterviewBlock, openInterview, parseInterview } from '../../lib/planInterview'
import { openTurnLog } from '../../lib/turnLog'
import { planHarness, usePlanThreadStore } from '../../stores/planThreadStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { AssistLogEntry } from '../AssistTelemetryModal'
import { ConfirmModal } from '../ConfirmModal'
import { renderMarkdown } from '../markdownNodes'
import { ChangesetCard } from '../threads/ChangesetCard'
import { AuthorBubble, LiveTurn, ThreadNotices } from '../threads/ThreadParts'
import { PlanComposer } from './PlanComposer'
import { PlanInterviewForm } from './PlanInterviewForm'

const ICON_BUTTON = 'p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed'

function fallbackTitle(path: string): string {
  return path.split('/').pop()?.replace(/\.md$/, '') ?? path
}

/** The plans a conversation is about: click to open one, × to leave it out, + to add another. */
function PlanChips({ info, plans, busy }: { info: PlanThreadInfo; plans: PlanInfo[]; busy: boolean }) {
  const updateThread = usePlanThreadStore(s => s.updateThread)
  const others = plans.filter(p => !info.docs.includes(p.path))
  const [adding, setAdding] = useState(false)
  return (
    <div data-testid="plan-docs" className="flex items-center gap-1 flex-wrap">
      {info.docs.map(path => (
        <span key={path} className="max-w-full flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] text-[var(--text)]">
          <button type="button" onClick={() => void openWorkspaceFile(path)} title={`Open ${path}`} className="min-w-0 flex items-center gap-1 hover:underline cursor-pointer">
            <FileText className="w-2.5 h-2.5 shrink-0 text-[var(--text-muted)]" />
            <span className="truncate">{plans.find(p => p.path === path)?.title ?? fallbackTitle(path)}</span>
          </button>
          {info.docs.length > 1 && (
            <button type="button" disabled={busy} aria-label={`Leave ${path} out of this conversation`} onClick={() => void updateThread(info.id, { docs: info.docs.filter(d => d !== path) })} className={ICON_BUTTON}>
              <X className="w-2.5 h-2.5" />
            </button>
          )}
        </span>
      ))}
      {others.length > 0 && !adding && (
        <button type="button" disabled={busy} data-testid="plan-add-doc" aria-label="Add another plan" title="Add another plan to this conversation" onClick={() => setAdding(true)} className={ICON_BUTTON}>
          <Plus className="w-3 h-3" />
        </button>
      )}
      {adding && (
        <select
          autoFocus
          aria-label="Plan to add"
          data-testid="plan-add-select"
          defaultValue=""
          onBlur={() => setAdding(false)}
          onChange={e => {
            setAdding(false)
            void updateThread(info.id, { docs: [...info.docs, e.target.value] })
          }}
          className="max-w-full px-1 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] text-[var(--text)] outline-none"
        >
          <option value="" disabled>Add a plan…</option>
          {others.map(p => <option key={p.path} value={p.path}>{p.title}</option>)}
        </select>
      )}
    </div>
  )
}

function PlanTurn({ turn, onInspect }: { turn: ThreadTurn; onInspect: (turn: ThreadTurn) => void }) {
  const changesets = usePlanThreadStore(s => s.changesets)
  const resolveChangeset = usePlanThreadStore(s => s.resolveChangeset)
  const showProposedChange = usePlanThreadStore(s => s.showProposedChange)
  const setOpenChangesetId = usePlanThreadStore(s => s.setOpenChangesetId)
  const label = TURN_STATUS_LABEL[turn.status]
  const reply = parseInterview(turn.reply).text
  const cards = (turn.changesetIds ?? []).map(id => changesets[id]).filter((c): c is ChangesetManifest => Boolean(c))
  return (
    <div data-testid={`plan-turn-${turn.turn}`} className="group/turn flex flex-col gap-1.5">
      <AuthorBubble message={turn.message} selectedText={turn.selectedText} />
      {turn.logId && (
        <button
          type="button"
          onClick={() => onInspect(turn)}
          title="Inspect this turn's prompt and output"
          className="self-start flex items-center gap-1 text-[9.5px] text-[var(--text-muted)] hover:text-[var(--text-heading)] opacity-0 group-hover/turn:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
        >
          <Activity className="w-2.5 h-2.5" />
          Telemetry
        </button>
      )}
      {reply && (
        <div data-testid="plan-reply" className="text-[11.5px] leading-relaxed text-[var(--text-heading)] select-text markdown-body">{renderMarkdown(reply)}</div>
      )}
      <ThreadNotices warning={turn.warning ?? null} error={null} />
      {cards.map(cs => (
        <ChangesetCard key={cs.id} changeset={cs} onOpenDiff={setOpenChangesetId} onResolve={resolveChangeset} onShow={path => void showProposedChange(path)} />
      ))}
      {label && (
        <div className="flex items-start gap-1 text-[10px] text-[var(--text-muted)]">
          <AlertTriangle className="w-3 h-3 shrink-0 mt-px" />
          <span>{label}{turn.note ? `: ${turn.note}` : ''}</span>
        </div>
      )}
    </div>
  )
}

function ThreadHeader({ info, plans, busy }: { info: PlanThreadInfo; plans: PlanInfo[]; busy: boolean }) {
  const closeThread = usePlanThreadStore(s => s.closeThread)
  const startThread = usePlanThreadStore(s => s.startThread)
  const deleteThread = usePlanThreadStore(s => s.deleteThread)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const handleDelete = async () => {
    setDeleting(true)
    await deleteThread(info.id)
    setDeleting(false)
    setConfirmDelete(false)
  }

  return (
    <div className="shrink-0 flex flex-col gap-1.5 pb-1.5 border-b border-[var(--border-subtle)]">
      <div className="flex items-center gap-1">
        <button type="button" data-testid="plan-back" aria-label="All plans" title="All plans" onClick={closeThread} className={ICON_BUTTON}>
          <ArrowLeft className="w-3.5 h-3.5" />
        </button>
        <h3 className="flex-1 min-w-0 truncate text-[12px] font-medium text-[var(--text-heading)]">{info.title}</h3>
        <button type="button" data-testid="plan-new-thread" aria-label="New conversation" title="Start a new conversation about this plan" disabled={info.docs.length === 0} onClick={() => void startThread(info.docs[0])} className={ICON_BUTTON}>
          <MessageSquarePlus className="w-3.5 h-3.5" />
        </button>
        <button type="button" data-testid="plan-delete-thread" aria-label="Delete conversation" title={busy ? 'Stop the reply before deleting' : 'Delete this conversation'} disabled={busy} onClick={() => setConfirmDelete(true)} className={ICON_BUTTON}>
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
      <PlanChips info={info} plans={plans} busy={busy} />
      {confirmDelete && (
        <ConfirmModal
          title="Delete this conversation?"
          message="The messages are deleted for good. Your plans stay as they are now, and changes you haven't accepted or rejected yet stay in them."
          confirmLabel="Delete"
          danger
          busy={deleting}
          onConfirm={() => void handleDelete()}
          onClose={() => setConfirmDelete(false)}
        />
      )}
    </div>
  )
}

/** One planning conversation: its plans, turns with their changes, and the message box. */
export function PlanThreadView({ info, plans, onOpenTelemetry }: {
  info: PlanThreadInfo
  plans: PlanInfo[]
  onOpenTelemetry: (log: AssistLogEntry) => void
}) {
  const thread = usePlanThreadStore(s => s.live[info.id]) ?? emptyThread()
  const loadThread = usePlanThreadStore(s => s.loadThread)
  const scrollRef = useRef<HTMLDivElement>(null)
  const formRef = useRef<HTMLDivElement>(null)
  const busy = thread.running || info.running
  const interview = openInterview(thread.turns)
  const hasHelper = useSettingsStore(s => planHarness(s.settings?.default_harness) !== null)
  // Running on the server but not streaming here: the page was reloaded during the turn
  const detached = info.running && !thread.running

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [info.id, thread.turns.length, thread.streamText, thread.pending])

  // New questions start at the first one, however long the form is
  const formTurn = busy ? null : interview?.turn ?? null
  useEffect(() => {
    if (formTurn !== null) formRef.current?.scrollIntoView({ block: 'start' })
  }, [info.id, formTurn])

  return (
    <div data-testid="plan-thread" className="flex-1 min-h-0 flex flex-col gap-2">
      <ThreadHeader info={info} plans={plans} busy={busy} />
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-3 px-1 pr-2 select-text">
        {thread.loading && thread.turns.length === 0 && !thread.pending && (
          <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
            <Loader2 className="w-3 h-3 animate-spin" />
            Loading conversation…
          </div>
        )}
        {thread.loaded && !thread.error && thread.turns.length === 0 && !thread.running && !detached && hasHelper && (
          <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
            Say what you want to work out, or choose Interview me to be asked about what the plan leaves open. The agent reads the plan, the story arc and the chapters it needs. What you settle goes into the plan, where you can accept or reject each change.
          </p>
        )}
        {thread.turns.map(turn => (
          <PlanTurn key={turn.id} turn={turn} onInspect={t => void openTurnLog(t, info.id, onOpenTelemetry)} />
        ))}
        {thread.running && <LiveTurn thread={{ ...thread, streamText: hideInterviewBlock(thread.streamText) }} />}
        {detached && (
          <div data-testid="plan-detached" className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
            <span>A reply is still being written.</span>
            <button type="button" onClick={() => void loadThread(info.id, { refresh: true })} className="flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-heading)] cursor-pointer">
              <RefreshCw className="w-2.5 h-2.5" />
              Check again
            </button>
          </div>
        )}
        {interview && !busy && (
          <div ref={formRef}>
            <PlanInterviewForm key={interview.turn} info={info} turn={interview.turn} questions={interview.questions} />
          </div>
        )}
        <ThreadNotices warning={thread.warning} error={thread.error} />
      </div>
      <PlanComposer info={info} thread={thread} />
    </div>
  )
}
