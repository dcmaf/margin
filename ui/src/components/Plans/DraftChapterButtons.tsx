import { PenLine } from 'lucide-react'
import { usePlanThreadStore } from '../../stores/planThreadStore'

/** One button per chapter these plans are for that has no text yet. What is in the message box goes along as a note. */
export function DraftChapterButtons({ docs, disabled, onDraft }: {
  docs: string[]
  disabled: boolean
  onDraft: (chapter: string) => void
}) {
  const plans = usePlanThreadStore(s => s.plans)
  const chapters = [...new Set(plans.filter(p => docs.includes(p.path)).flatMap(p => p.toDraft))]
  return (
    <>
      {chapters.map(chapter => (
        <button
          key={chapter}
          type="button"
          data-testid={`plan-draft-${chapter}`}
          disabled={disabled}
          onClick={() => onDraft(chapter)}
          title={`Write ${chapter} from its plan. You can review and reject the result. Anything in the message box is sent as a note.`}
          className="max-w-full flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
        >
          <PenLine className="w-2.5 h-2.5 shrink-0 text-[var(--accent-brown)]" />
          <span className="truncate">Draft {chapter.split('/').pop()?.replace(/\.md$/i, '')}</span>
        </button>
      ))}
    </>
  )
}
