import { useState } from 'react'
import { Loader2, NotebookPen } from 'lucide-react'
import { createPlan } from '../../lib/plans'
import type { PlanLetter } from '../../lib/planThreadApi'
import { useEditorStore } from '../../stores/editorStore'
import { planHarness, usePlanThreadStore } from '../../stores/planThreadStore'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { toast } from '../../stores/toastStore'

/** Opens the chapter's plan with the letter attached, making a plan when the chapter has none. */
async function takeToPlan(letter: PlanLetter): Promise<void> {
  const { openPlanWithLetter, setPlansOpen } = usePlanThreadStore.getState()
  if (!(await openPlanWithLetter(letter))) {
    const title = letter.chapter.split('/').pop()?.replace(/\.md$/i, '') ?? letter.chapter
    await createPlan({ title, type: 'chapter', chapter: letter.chapter })
    if (!(await openPlanWithLetter(letter))) throw new Error('The new plan could not be opened.')
  }
  setPlansOpen(true)
  useEditorStore.getState().setMode('chat')
}

/** Takes the review's letter into the plan, so the chapter can be drafted again instead of repaired. */
export function RevisePlanButton() {
  const reviewRun = useReviewIssueStore(s => s.activeRunId)
  const chapter = useReviewIssueStore(s => s.runMeta?.target ?? '')
  const isReviewing = useReviewIssueStore(s => s.isReviewing)
  const hasHelper = useSettingsStore(s => planHarness(s.settings?.default_harness) !== null)
  const [opening, setOpening] = useState(false)
  if (!reviewRun || !chapter || isReviewing) return null

  const open = async () => {
    setOpening(true)
    try {
      await takeToPlan({ reviewRun, chapter })
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : 'The plan could not be opened.')
    } finally {
      setOpening(false)
    }
  }

  return (
    <div className="mt-2 flex items-center gap-2 flex-wrap">
      <button
        type="button"
        data-testid="review-letter-to-plan"
        disabled={!hasHelper || opening}
        onClick={() => void open()}
        title="Take this letter into the chapter's plan, then draft a new version from it"
        className="flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
      >
        {opening ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <NotebookPen className="w-2.5 h-2.5 text-[var(--accent-brown)]" />}
        Revise the plan
      </button>
      {!hasHelper && <span className="text-[10px] text-[var(--text-muted)]">Needs an agent helper, such as Claude Code.</span>}
    </div>
  )
}
