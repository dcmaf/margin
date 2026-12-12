import { useEffect, useRef, useState } from 'react'
import { History, Loader2, Trash2 } from 'lucide-react'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { toast } from '../../stores/toastStore'
import { isAbortError, listRuns, type RunListItem } from '../../lib/reviewApi'
import { formatLocalTimestamp } from '../../lib/telemetry'

interface RunRowProps {
  run: RunListItem
  active: boolean
  confirming: boolean
  onOpen: (runId: string) => void
  onAskDelete: (runId: string | null) => void
  onDelete: (runId: string) => void
}

function RunRow({ run, active, confirming, onOpen, onAskDelete, onDelete }: RunRowProps) {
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
        className="flex-1 min-w-0 flex flex-col items-start px-2 py-1 text-left cursor-pointer"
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
        className="p-1 mr-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] cursor-pointer opacity-60 group-hover:opacity-100"
        title="Delete run"
        aria-label="Delete run"
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </li>
  )
}

function useRunList(open: boolean) {
  const [runs, setRuns] = useState<RunListItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    listRuns(controller.signal)
      .then(list => {
        setRuns(list)
        setError(null)
      })
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        setError(err instanceof Error ? err.message : 'Could not load runs.')
      })
    return () => controller.abort()
  }, [open])
  return { runs, setRuns, error }
}

/** Older runs (design 12): open one into the panel, or delete it (with its telemetry) after a confirm. */
export function ReviewRunPicker({ disabled = false }: { disabled?: boolean }) {
  const activeRunId = useReviewIssueStore(s => s.activeRunId)
  const [open, setOpen] = useState(false)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const { runs, setRuns, error } = useRunList(open)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const openRun = async (runId: string) => {
    setOpen(false)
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
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="review-run-picker-button"
        onClick={() => setOpen(v => !v)}
        disabled={disabled}
        aria-expanded={open}
        className="flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        title="Open or delete earlier review runs"
      >
        <History className="w-3 h-3" />
        <span>Runs</span>
      </button>
      {open && (
        <div
          data-testid="review-run-picker-menu"
          className="absolute right-0 top-full mt-1 z-50 w-[280px] max-h-[320px] overflow-y-auto bg-[var(--bg-elevated)] border border-[var(--border)] rounded-[10px] shadow-lg p-1 animate-scale-in"
        >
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
                  onOpen={id => void openRun(id)}
                  onAskDelete={setConfirmingId}
                  onDelete={id => void deleteRun(id)}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
