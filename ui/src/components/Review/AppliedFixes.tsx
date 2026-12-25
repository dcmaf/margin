import { useState } from 'react'
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react'
import type { Segment } from '../../lib/fixContext'
import type { ChangesetManifest } from '../../lib/reviewChangesetApi'
import { isCut } from '../../lib/reviewIssueMigration'
import { undoAppliedFix } from '../../lib/undoAppliedFix'
import { appliedFixes, EDITED_SINCE, useReviewFixesStore } from '../../stores/reviewFixesStore'
import { useReviewIssueStore, type ReviewIssue } from '../../stores/reviewIssueStore'
import { useThreadStore } from '../../stores/threadStore'
import { FixText } from './FixText'

function wording(changeset: ChangesetManifest, issue: ReviewIssue | undefined): Segment[] {
  const hunk = changeset.files[0]?.hunks[0]
  const parts: Segment[] = issue
    ? [{ text: issue.exact_quote, mark: 'cut' }, { text: isCut(issue) ? '' : issue.suggested_replacement, mark: 'new' }]
    : [{ text: hunk?.beforeText ?? '', mark: 'cut' }, { text: hunk?.afterText ?? '', mark: 'new' }]
  return parts.filter(p => p.text).flatMap((p, i): Segment[] => (i > 0 ? [{ text: ' ', mark: 'same' }, p] : [p]))
}

function Version({ label, text }: { label: string; text: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[10px] text-[var(--text-muted)]">{label}</span>
      <p className="font-serif text-[11.5px] leading-relaxed text-[var(--text)] whitespace-pre-wrap break-words select-text">
        {text || 'Nothing: these words were cut.'}
      </p>
    </div>
  )
}

/** One applied fix with its Undo, or both versions when undoing it would lose later edits. */
export function AppliedFixRow({ changeset }: { changeset: ChangesetManifest }) {
  const issue = useReviewIssueStore(s => s.issues.find(i => i.id === changeset.issueId))
  const conflict = useReviewFixesStore(s => s.conflicts[changeset.id])
  const busy = useReviewFixesStore(s => s.busy)
  const undone = changeset.status === 'rejected'
  return (
    <div data-testid={`applied-fix-${changeset.issueId}`} className="shrink-0 flex flex-col gap-1.5 py-2 border-t border-[var(--border-subtle)] first:border-t-0">
      <div className="flex items-start justify-between gap-3">
        <p className={`min-w-0 font-serif text-[12px] leading-relaxed text-[var(--text)] break-words line-clamp-3 select-text ${undone ? 'opacity-60' : ''}`}>
          <FixText segments={wording(changeset, issue)} />
        </p>
        {undone ? (
          <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">Undone, back in the queue</span>
        ) : (
          <button
            type="button"
            data-testid={`undo-fix-${changeset.issueId}`}
            disabled={busy}
            onClick={() => void undoAppliedFix(changeset)}
            className="shrink-0 flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer"
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>Undo</span>
          </button>
        )}
      </div>
      {conflict && !undone && (
        <div data-testid={`undo-conflict-${changeset.issueId}`} className="flex flex-col gap-2 p-2 rounded-[6px] bg-[var(--bg-hover)] text-[11px] text-[var(--text)]">
          <span>{EDITED_SINCE}</span>
          <Version label="Now" text={conflict.now} />
          <Version label="Before the fix" text={conflict.before} />
        </div>
      )}
    </div>
  )
}

/** The queue's card for the fixes applied together in this review. */
export function AppliedFixesCard() {
  const changesets = useThreadStore(s => s.changesets)
  const conflicts = useReviewFixesStore(s => s.conflicts)
  const [open, setOpen] = useState(false)
  const applied = appliedFixes(changesets)
  if (applied.length === 0) return null
  // Both versions of a paragraph have to be seen, also after Revert on the finding itself
  const shown = open || applied.some(c => conflicts[c.id])
  const Icon = shown ? ChevronDown : ChevronRight
  return (
    <div data-testid="applied-fixes-card" className="shrink-0 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg)] overflow-hidden">
      <button
        type="button"
        data-testid="applied-fixes-toggle"
        aria-expanded={shown}
        onClick={() => setOpen(!shown)}
        className="w-full flex items-center gap-1.5 p-2 bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] text-left text-[11.5px] font-medium text-[var(--text-heading)] cursor-pointer"
      >
        <Icon className="w-3.5 h-3.5 shrink-0 text-[var(--text-secondary)]" />
        <span>Applied together ({applied.length})</span>
      </button>
      {shown && <div className="px-2.5">{applied.map(c => <AppliedFixRow key={c.id} changeset={c} />)}</div>}
    </div>
  )
}
