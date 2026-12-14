import { useState } from 'react'
import { Check, FileDiff, RotateCcw } from 'lucide-react'
import {
  acceptAllCopy,
  changesetDecisions,
  SUPERSEDED_NOTE,
  type ChangesetManifest,
  type ResolveChangesetRequest,
} from '../../lib/reviewChangesetApi'
import { toast } from '../../stores/toastStore'

/** One turn's file changes, to review, accept or reject. Used by review and planning threads. */
export function ChangesetCard({
  changeset,
  onOpenDiff,
  onResolve,
  onShow,
}: {
  changeset: ChangesetManifest
  onOpenDiff: (id: string) => void
  onResolve: (id: string, req: ResolveChangesetRequest) => Promise<unknown>
  /** Opens a changed file at its proposed change */
  onShow: (path: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const isPending = changeset.status === 'pending' || changeset.status === 'partial'
  const decisions = changesetDecisions(changeset.files)
  const acceptCopy = acceptAllCopy(decisions)

  const handleResolve = async (accept: boolean) => {
    setBusy(true)
    try {
      // Accepting never re-accepts what the author rejected hunk by hunk in the diff
      await onResolve(changeset.id, { accept, keepRejected: accept })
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
              onClick={() => onShow(f.path)}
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
