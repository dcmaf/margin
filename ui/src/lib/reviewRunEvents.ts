import { useReviewIssueStore, type ReviewIssue } from '../stores/reviewIssueStore'
import { toast } from '../stores/toastStore'
import { funnelFromApi, templateRefFromApi, REVIEW_TIERS, type ReviewTemplateInfo } from './reviewApi'
import { issueFromApi } from './reviewIssueMigration'
import { readArray, readNumber, readOptionalEnum, readString, readStringArray } from './reviewJson'
import { prefsForTemplate, resolveSelectedTemplate, templateOptions, type ScopePrefs } from './reviewScope'

/**
 * Phase 3a events on the `POST /api/assist/review` stream (contract: run, issues, held, letter,
 * funnel, watchdog; the final event adds `run_id`). Events this module doesn't know are ignored.
 */

type EventData = Record<string, unknown>

/** Issues from an `issues` or `held` event, mapped to `ReviewIssue` (placement kept). */
export function reviewIssuesFromEvent(list: unknown, fallbackFile: string): ReviewIssue[] {
  const fallbackRunId = useReviewIssueStore.getState().activeRunId
  return readArray(list)
    .map(raw => issueFromApi(raw, { fallbackFile, fallbackRunId, fallbackId: `issue-${crypto.randomUUID()}` }))
    .filter((issue): issue is ReviewIssue => issue !== null)
}

function handleRunEvent(data: EventData) {
  const runId = readString(data.run_id)
  if (!runId) return
  useReviewIssueStore.getState().beginRun({
    runId,
    tier: readOptionalEnum(data.tier, REVIEW_TIERS) ?? null,
    notes: readStringArray(data.notes),
    template: templateRefFromApi(data.template),
  })
}

function handleWatchdogEvent(data: EventData) {
  const reason = readString(data.reason) || 'the run took too long'
  const recorded = readNumber(data.recorded, -1)
  const kept = recorded >= 0 ? ` ${recorded} finding${recorded === 1 ? ' was' : 's were'} recorded.` : ''
  const note = `The review was stopped by a watchdog: ${reason}.${kept}`
  useReviewIssueStore.getState().addRunNote(note)
  toast.info(note)
}

/**
 * Applies a run-level event to the review store. Returns true when the event was one of the
 * Phase 3a run events (so the caller can skip its own handling).
 */
export function applyReviewRunEvent(status: string, data: EventData, fallbackFile: string): boolean {
  const store = useReviewIssueStore.getState()
  switch (status) {
    case 'run':
      handleRunEvent(data)
      return true
    case 'held':
      store.addHeld(reviewIssuesFromEvent(data.held, fallbackFile))
      return true
    case 'suggestions':
      store.startWriting(readStringArray(data.issue_ids))
      store.setReviewProgress('Writing suggestions…')
      return true
    case 'suggestion':
      store.finishWriting(readString(data.issue_id), issueFromApi(data.issue, { fallbackFile, fallbackRunId: store.activeRunId }))
      return true
    case 'letter':
      store.setSummaryMarkdown(readString(data.markdown) || null)
      return true
    case 'funnel':
      store.setFunnel(funnelFromApi(data.funnel))
      return true
    case 'watchdog':
      handleWatchdogEvent(data)
      return true
    default:
      return false
  }
}

/** The final (`complete` / `error`) event names the run; adopt it when no `run` event did. */
export function adoptFinalRunId(data: EventData) {
  const runId = readString(data.run_id)
  if (runId) useReviewIssueStore.getState().attachRunId(runId)
}

/**
 * After a run stream ends (finished, failed or cut off), confirms the backend holds the run. If it
 * never saved it (it failed to start), the issues stay in localStorage instead of being dropped.
 */
export function confirmRunSaved() {
  useReviewIssueStore.getState().stopWriting()
  const runId = useReviewIssueStore.getState().activeRunId
  if (runId) void useReviewIssueStore.getState().verifyRunSaved(runId)
}

export interface ReviewSetupSnapshot {
  template: ReviewTemplateInfo | null
  prefs: ScopePrefs
  sceneIndexes: number[]
  promptOverride: string | null
}

/** What the Review setup bar currently says, read at the moment a run starts. */
export function currentReviewSetup(): ReviewSetupSnapshot {
  const state = useReviewIssueStore.getState()
  const template = resolveSelectedTemplate(templateOptions(state.templates), state.selectedTemplateId)
  return {
    template,
    prefs: prefsForTemplate(state.scopePrefs, template),
    sceneIndexes: state.selectedScenes,
    promptOverride: state.promptOverride,
  }
}
