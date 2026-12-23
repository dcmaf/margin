import { useEffect, useState } from 'react'
import { Loader2, Trash2 } from 'lucide-react'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { toast } from '../../stores/toastStore'
import { isAbortError, listRuns, type RunListItem } from '../../lib/reviewApi'
import { formatLocalTimestamp } from '../../lib/telemetry'

interface RunRowProps {
  run: RunListItem
  active: boolean
  confirming: boolean
  disabled: boolean
  onOpen: (runId: string) => void
  onAskDelete: (runId: string | null) => void
  onDelete: (runId: string) => void
}

function RunRow({ run, active, confirming, disabled, onOpen, onAskDelete, onDelete }: RunRowProps) {
  const fileName = run.target.split('/').pop() || run.target
  if (confirming) {
    return (
      <li className="flex items-center gap-1.5 px-2 py-1.5 rounded-[6px] bg-[var(--danger-bg)] text-[10.5px]">
        <span className="flex-1 text-[var(--danger)]">Delete this run and its telemetry?</span>
        <button
          type="button"
          data-testid={`review-run-delete-confirm-${run.runId}`}
          onClick={() => onDelete(run.runId)}
          className="px-1.5 py-0.5 rounded bg-[var(--danger)] text-[var(--text-inverse)] cursor-pointer"
        >
          Delete
        </button>
        <button type="button" onClick={() => onAskDelete(null)} className="px-1.5 py-0.5 rounded text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer">
          Cancel
        </button>
      </li>
    )
  }
  return (
    <li className={`group flex items-center gap-1.5 rounded-[6px] ${active ? 'bg-[var(--bg-hover)]' : 'hover:bg-[var(--bg-hover)]'}`}>
      <button
        type="button"
        data-testid={`review-run-open-${run.runId}`}
        onClick={() => onOpen(run.runId)}
        disabled={disabled}
        className="flex-1 min-w-0 flex flex-col items-start px-2 py-1 text-left cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <span className="w-full truncate text-[11px] text-[var(--text-heading)]">
          {run.templateName} · {fileName}
        </span>
        <span className="text-[9.5px] text-[var(--text-muted)]">
          {formatLocalTimestamp(run.createdAt)} · {run.counts.open} open / {run.counts.presented}
          {run.counts.held > 0 ? ` · ${run.counts.held} held` : ''}
        </span>
      </button>
      <button
        type="button"
        data-testid={`review-run-delete-${run.runId}`}
        onClick={() => onAskDelete(run.runId)}
        disabled={disabled}
        className="disabled:cursor-not-allowed p-1 mr-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] cursor-pointer opacity-60 group-hover:opacity-100"
        title="Delete run"
        aria-label="Delete run"
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </li>
  )
}

/** The saved runs, read each time the list is shown. */
function useRunList() {
  const [runs, setRuns] = useState<RunListItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    listRuns(controller.signal)
      .then(setRuns)
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        setError(err instanceof Error ? err.message : 'Could not load runs.')
      })
    return () => controller.abort()
  }, [])
  return { runs, setRuns, error }
}

interface ReviewRunListProps {
  /** Called when the author picks a run, before it loads: close the menu around the list */
  onOpen: () => void
  /** A review or reply is under way, so runs can be read but not opened or deleted */
  disabled?: boolean
}

/** Saved reviews: open one into the panel, or delete it (with its telemetry) after a confirm. */
export function ReviewRunList({ onOpen, disabled = false }: ReviewRunListProps) {
  const activeRunId = useReviewIssueStore(s => s.activeRunId)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const { runs, setRuns, error } = useRunList()

  const openRun = async (runId: string) => {
    onOpen()
    const ok = await useReviewIssueStore.getState().openRun(runId)
    if (!ok) toast.error('Could not open that review run.')
  }

  const deleteRun = async (runId: string) => {
    setConfirmingId(null)
    try {
      await useReviewIssueStore.getState().deleteRunById(runId)
      setRuns(prev => (prev ? prev.filter(r => r.runId !== runId) : prev))
      toast.success('Review run deleted.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the run.')
    }
  }

  return (
    <>
      {error && <p className="px-2 py-1.5 text-[10.5px] text-[var(--danger)]">{error}</p>}
      {!error && runs === null && (
        <p className="flex items-center gap-1.5 px-2 py-1.5 text-[10.5px] text-[var(--text-muted)]">
          <Loader2 className="w-3 h-3 animate-spin" /> Loading runs…
        </p>
      )}
      {runs && runs.length === 0 && <p className="px-2 py-1.5 text-[10.5px] text-[var(--text-muted)]">No saved runs yet.</p>}
      {runs && runs.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {runs.map(run => (
            <RunRow
              key={run.runId}
              run={run}
              active={run.runId === activeRunId}
              confirming={run.runId === confirmingId}
              disabled={disabled}
              onOpen={id => void openRun(id)}
              onAskDelete={setConfirmingId}
              onDelete={id => void deleteRun(id)}
            />
          ))}
        </ul>
      )}
    </>
  )
}
