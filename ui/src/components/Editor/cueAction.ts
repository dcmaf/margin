import type { AssistMode } from '../../stores/editorStore'

/**
 * What the selection menu's first AI button does.
 * - `margin`: "+ Margin" hands the selection to the assistant (Edit and Chat).
 * - `note`: "+ Note" puts the cursor in the review's note box for the selection.
 * - `null`: no button; in review mode with no review open there is nothing to send to.
 */
export type CueAction = 'margin' | 'note' | null

export function cueAction(mode: AssistMode, reviewOpen: boolean): CueAction {
  if (mode !== 'review') return 'margin'
  return reviewOpen ? 'note' : null
}
