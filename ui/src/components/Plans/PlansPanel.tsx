import { useEffect, useState } from 'react'
import { FileText, Loader2, MessageSquare, Plus } from 'lucide-react'
import { PLANS_FOLDER } from '../../lib/plans'
import type { PlanInfo, PlanThreadInfo } from '../../lib/planThreadApi'
import { useEditorStore } from '../../stores/editorStore'
import { planHarness, usePlanThreadStore } from '../../stores/planThreadStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { AssistLogEntry } from '../AssistTelemetryModal'
import { CreatePlanModal } from '../CreatePlanModal'
import { ChangesetDiffModal } from '../Review/ChangesetDiffModal'
import { PlanThreadView } from './PlanThreadView'

const ROW = 'w-full flex items-center gap-2 px-2.5 py-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--accent-brown)] text-left cursor-pointer transition-colors'
const HEADING = 'text-[10.5px] font-medium text-[var(--text-muted)]'

function PlanRow({ plan, hasThread, onOpen }: { plan: PlanInfo; hasThread: boolean; onOpen: () => void }) {
  // Only an endpoint's context window makes a long plan a problem
  const usesEndpoint = useSettingsStore(s => planHarness(s.settings?.default_harness) === null && Boolean(s.settings?.active_endpoint))
  return (
    <button type="button" data-testid={`plan-row-${plan.path}`} onClick={onOpen} title={hasThread ? 'Continue the latest conversation about this plan' : 'Talk this plan through'} className={ROW}>
      <FileText className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
      <span className="flex-1 min-w-0 truncate text-[11.5px] text-[var(--text-heading)]">{plan.title}</span>
      {usesEndpoint && plan.wordLimit > 0 && plan.words > plan.wordLimit && (
        <span title={`A plan this long may not fit a small endpoint's context window. Aim for ${plan.wordLimit} words.`} className="shrink-0 text-[10px] text-[var(--accent-brown)]">{plan.words} words</span>
      )}
      {plan.status && <span className="shrink-0 max-w-[40%] truncate px-1.5 rounded border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)]">{plan.status}</span>}
    </button>
  )
}

function ThreadRow({ thread, unseen, onOpen }: { thread: PlanThreadInfo; unseen: boolean; onOpen: () => void }) {
  const date = new Date(thread.updatedAt)
  return (
    <button type="button" data-testid={`plan-thread-row-${thread.id}`} onClick={onOpen} className={ROW}>
      {thread.running ? <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-[var(--text-muted)]" /> : <MessageSquare className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />}
      <span className="flex-1 min-w-0 truncate text-[11.5px] text-[var(--text)]">{thread.title}</span>
      {unseen && <span title="New reply" className="w-1.5 h-1.5 rounded-full shrink-0 bg-[var(--accent-brown)]" />}
      <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
        {thread.turns} {thread.turns === 1 ? 'reply' : 'replies'}{Number.isNaN(date.getTime()) ? '' : ` · ${date.toLocaleDateString()}`}
      </span>
    </button>
  )
}

function PlanList({ onNewPlan }: { onNewPlan: () => void }) {
  const plans = usePlanThreadStore(s => s.plans)
  const threads = usePlanThreadStore(s => s.threads)
  const live = usePlanThreadStore(s => s.live)
  const listLoaded = usePlanThreadStore(s => s.listLoaded)
  const listError = usePlanThreadStore(s => s.listError)
  const loadList = usePlanThreadStore(s => s.loadList)
  const openPlan = usePlanThreadStore(s => s.openPlan)
  const openThread = usePlanThreadStore(s => s.openThread)
  return (
    <div data-testid="plan-list" className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-3 pt-1 pr-1">
      <div className="flex items-center justify-between gap-2">
        <h3 className={HEADING}>Plans</h3>
        <button type="button" data-testid="plan-new" onClick={onNewPlan} className="flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] cursor-pointer">
          <Plus className="w-3 h-3" />
          New plan
        </button>
      </div>
      {listError && (
        <div role="alert" className="flex items-center justify-between gap-2 px-2 py-1 rounded-[6px] bg-[var(--danger-bg)] text-[10.5px] text-[var(--danger)]">
          <span>{listError}</span>
          <button type="button" onClick={() => void loadList()} className="underline cursor-pointer">Try again</button>
        </div>
      )}
      {!listLoaded && <p className="text-[11px] text-[var(--text-muted)]">Loading plans…</p>}
      {listLoaded && !listError && plans.length === 0 && (
        <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
          No plans yet. A plan is a short document about what comes next: one for the whole story, and one for each chapter you are preparing.
        </p>
      )}
      <div className="flex flex-col gap-1.5">
        {plans.map(p => <PlanRow key={p.path} plan={p} hasThread={threads.some(t => t.docs.includes(p.path))} onOpen={() => void openPlan(p.path)} />)}
      </div>
      {threads.length > 0 && (
        <>
          <h3 className={HEADING}>Conversations</h3>
          <div className="flex flex-col gap-1.5">
            {threads.map(t => <ThreadRow key={t.id} thread={t} unseen={(live[t.id]?.unseen ?? 0) > 0} onOpen={() => openThread(t.id)} />)}
          </div>
        </>
      )}
    </div>
  )
}

/** The Plans tab of Chat mode: every plan and conversation, or the open conversation. */
export function PlansPanel({ onOpenTelemetry }: { onOpenTelemetry: (log: AssistLogEntry) => void }) {
  const runId = usePlanThreadStore(s => s.runId)
  const info = usePlanThreadStore(s => s.threads.find(t => t.id === s.runId))
  const plans = usePlanThreadStore(s => s.plans)
  const openChangesetId = usePlanThreadStore(s => s.openChangesetId)
  const openChangesetHunk = usePlanThreadStore(s => s.openChangesetHunk)
  const setOpenChangesetId = usePlanThreadStore(s => s.setOpenChangesetId)
  const resolveChangeset = usePlanThreadStore(s => s.resolveChangeset)
  const editChangesetHunk = usePlanThreadStore(s => s.editChangesetHunk)
  const startThread = usePlanThreadStore(s => s.startThread)
  const planFiles = useEditorStore(s => s.openedFiles.filter(f => f.path.startsWith(`${PLANS_FOLDER}/`)).map(f => f.path).join('\n'))
  const workspaceKey = usePlanThreadStore(s => s.workspaceKey)
  const [creating, setCreating] = useState(false)

  // On opening the tab, after a workspace switch, and whenever a plan is added, renamed or deleted
  useEffect(() => {
    if (workspaceKey === null) return
    const { runId: openId, loadList, loadThread } = usePlanThreadStore.getState()
    void loadList()
    if (openId) void loadThread(openId, { refresh: true })
  }, [planFiles, workspaceKey])

  return (
    <div data-testid="plans-panel" className="flex-1 min-h-0 flex flex-col">
      {info
        ? <PlanThreadView key={info.id} info={info} plans={plans} onOpenTelemetry={onOpenTelemetry} />
        : <PlanList onNewPlan={() => setCreating(true)} />}
      {creating && (
        <CreatePlanModal
          onClose={() => setCreating(false)}
          onCreated={path => {
            setCreating(false)
            void startThread(path)
          }}
        />
      )}
      {openChangesetId && runId && (
        <ChangesetDiffModal
          changesetId={openChangesetId}
          runId={runId}
          initialHunk={openChangesetHunk}
          sourceLabel={info?.title}
          actions={{ resolveChangeset, editChangesetHunk }}
          onClose={() => setOpenChangesetId(null)}
        />
      )}
    </div>
  )
}
