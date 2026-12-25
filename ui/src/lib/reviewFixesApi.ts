import type { CutContext } from './reviewCut'
import { changesetManifestFromApi, type ChangesetManifest, type UpdatedDiskFile } from './reviewChangesetApi'
import { issuesFromApi } from './reviewIssueMigration'
import { asRecord, isRecord, readArray, readString, type JsonRecord } from './reviewJson'
import { postJson } from './reviewThreadApi'
import type { ReviewIssue, RiskLevel } from '../stores/reviewIssueStore'

/** The Review fixes window's calls (docs/design/review-automation.md, section 2). */

/** A ticked fix as the window showed it: the server skips one that differs by now. */
export interface TickedFix {
  issueId: string
  /** Margin's level, not the author's own */
  risk: RiskLevel
  action: 'replace' | 'cut'
  exactQuote: string
  replacement: string
  cutContext: CutContext | null
  /** The text around the passage as the editor shows it, so that the server changes that one */
  beside: { before: string; after: string } | null
}

export interface SkippedFix {
  issueId: string
  reason: string
}

export interface AppliedFixes {
  applied: ChangesetManifest[]
  skipped: SkippedFix[]
  issues: ReviewIssue[]
  updatedFiles: UpdatedDiskFile[]
}

/** The paragraph as it is now and as it was before the fix, when it was edited since. */
export interface UndoConflict {
  now: string
  before: string
}

export interface UndoneFix {
  changeset: ChangesetManifest
  conflict: UndoConflict | null
  issues: ReviewIssue[]
  updatedFiles: UpdatedDiskFile[]
}

const fixesPath = (runId: string) => `/runs/${encodeURIComponent(runId)}/fixes`

function filesFromApi(data: JsonRecord): UpdatedDiskFile[] {
  return readArray(data.updated_files).filter(isRecord).map(f => ({
    path: readString(f.path), before: readString(f.before), after: readString(f.after),
  }))
}

export async function applyFixes(runId: string, fixes: TickedFix[]): Promise<AppliedFixes> {
  const data = asRecord(await postJson(`${fixesPath(runId)}/apply`, {
    fixes: fixes.map(f => ({
      issue_id: f.issueId, risk: f.risk, action: f.action, exact_quote: f.exactQuote, replacement: f.replacement, cut_context: f.cutContext, beside: f.beside,
    })),
  }))
  return {
    applied: readArray(data.applied).filter(isRecord).map(changesetManifestFromApi),
    skipped: readArray(data.skipped).filter(isRecord).map(s => ({ issueId: readString(s.issue_id), reason: readString(s.reason) })),
    issues: issuesFromApi(data.issues, { fallbackRunId: runId }),
    updatedFiles: filesFromApi(data),
  }
}

export async function undoFix(runId: string, changesetId: string): Promise<UndoneFix> {
  const data = asRecord(await postJson(`${fixesPath(runId)}/${encodeURIComponent(changesetId)}/undo`, {}))
  return {
    changeset: changesetManifestFromApi(data.changeset),
    conflict: isRecord(data.conflict) ? { now: readString(data.conflict.now), before: readString(data.conflict.before) } : null,
    issues: issuesFromApi(data.issues, { fallbackRunId: runId }),
    updatedFiles: filesFromApi(data),
  }
}
