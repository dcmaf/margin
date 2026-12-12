import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Eye, EyeOff } from 'lucide-react'

/** Controls for how the review queue is shown: folding issue cards and hiding closed ones. */

const quiet =
  'flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0'

interface FoldButtonProps {
  issueId: string
  folded: boolean
  onToggle: () => void
}

/** The chevron on an issue card that folds it to its header and title. */
export function IssueFoldButton({ issueId, folded, onToggle }: FoldButtonProps) {
  const Icon = folded ? ChevronRight : ChevronDown
  return (
    <button
      type="button"
      data-testid={`issue-fold-${issueId}`}
      aria-expanded={!folded}
      aria-label={folded ? 'Expand issue' : 'Collapse issue'}
      title={folded ? 'Expand issue' : 'Collapse issue'}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => {
        e.stopPropagation()
        onToggle()
      }}
      className="-ml-0.5 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
    >
      <Icon className="w-3 h-3" />
    </button>
  )
}

interface QueueViewControlsProps {
  closedCount: number
  hideClosed: boolean
  onHideClosed: (next: boolean) => void
  /** Every listed card is folded, so the button expands them all */
  allFolded: boolean
  onFoldAll: (fold: boolean) => void
  canFold: boolean
}

/** Sits at the end of the category filter row. */
export function QueueViewControls({ closedCount, hideClosed, onHideClosed, allFolded, onFoldAll, canFold }: QueueViewControlsProps) {
  const FoldIcon = allFolded ? ChevronsUpDown : ChevronsDownUp
  const EyeIcon = hideClosed ? Eye : EyeOff
  return (
    <div className="ml-auto flex items-center gap-0.5">
      {(closedCount > 0 || hideClosed) && (
        <button
          type="button"
          data-testid="review-hide-closed"
          aria-pressed={hideClosed}
          onClick={() => onHideClosed(!hideClosed)}
          className={quiet}
          title={hideClosed ? 'Show resolved and dismissed issues' : 'Hide resolved and dismissed issues'}
        >
          <EyeIcon className="w-3 h-3" />
          <span>{hideClosed ? `Show closed (${closedCount})` : `Hide closed (${closedCount})`}</span>
        </button>
      )}
      {canFold && (
        <button
          type="button"
          data-testid="review-fold-all"
          onClick={() => onFoldAll(!allFolded)}
          className={quiet}
          aria-label={allFolded ? 'Expand all issues' : 'Collapse all issues'}
          title={allFolded ? 'Expand all issues' : 'Collapse all issues'}
        >
          <FoldIcon className="w-3 h-3" />
        </button>
      )}
    </div>
  )
}
