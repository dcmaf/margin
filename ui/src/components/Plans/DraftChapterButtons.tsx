import { PenLine, RefreshCw } from 'lucide-react'
import { usePlanThreadStore } from '../../stores/planThreadStore'

type DraftMode = 'draft' | 'redraft'

const LABEL: Record<DraftMode, string> = { draft: 'Draft', redraft: 'New version of' }
const NOTE = 'Anything in the message box is sent as a note.'
const TITLE: Record<DraftMode, (chapter: string) => string> = {
  draft: chapter => `Write ${chapter} from its plan. You can review and reject the result. ${NOTE}`,
  redraft: chapter => `Write ${chapter} again from its plan, keeping what works in the present text. Rejecting the result brings the present text back. ${NOTE}`,
}

/**
 * One button per chapter these plans are for: Draft while it has no text, and with `again` New version once it
 * has. What is in the message box goes along as a note.
 */
export function DraftChapterButtons({ docs, disabled, again = false, onDraft }: {
  docs: string[]
  disabled: boolean
  again?: boolean
  onDraft: (chapter: string, mode: DraftMode) => void
}) {
  const plans = usePlanThreadStore(s => s.plans)
  const mine = plans.filter(p => docs.includes(p.path))
  const chapters = (mode: DraftMode) => [...new Set(mine.flatMap(p => (mode === 'draft' ? p.toDraft : p.toRedraft)))].map(chapter => ({ chapter, mode }))
  return (
    <>
      {[...chapters('draft'), ...(again ? chapters('redraft') : [])].map(({ chapter, mode }) => {
        const Icon = mode === 'draft' ? PenLine : RefreshCw
        return (
          <button
            key={chapter}
            type="button"
            data-testid={`plan-${mode}-${chapter}`}
            disabled={disabled}
            onClick={() => onDraft(chapter, mode)}
            title={TITLE[mode](chapter)}
            className="max-w-full flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            <Icon className="w-2.5 h-2.5 shrink-0 text-[var(--accent-brown)]" />
            <span className="truncate">{LABEL[mode]} {chapter.split('/').pop()?.replace(/\.md$/i, '')}</span>
          </button>
        )
      })}
    </>
  )
}
