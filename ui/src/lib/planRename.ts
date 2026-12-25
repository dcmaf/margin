import { API_BASE } from './api'
import { isRecord, readArray, readString, readStringArray } from './reviewJson'

/** After a plan or chapter is renamed: lines in plans that name its old chapter number (api/services/plan_rename.py). */

export interface PlanMention {
  path: string
  line: number
  text: string
  after: string
  /** False for a dated line, which records what was true then */
  suggested: boolean
}

export interface RenameFollowUp {
  oldPath: string
  newPath: string
  mentions: PlanMention[]
}

function mentionFrom(raw: unknown): PlanMention | null {
  if (!isRecord(raw) || typeof raw.line !== 'number') return null
  const path = readString(raw.path)
  const after = readString(raw.after)
  return path && after ? { path, line: raw.line, text: readString(raw.text), after, suggested: raw.suggested === true } : null
}

export function followUpFrom(raw: unknown): { note: string; mentions: PlanMention[] } {
  if (!isRecord(raw)) return { note: '', mentions: [] }
  return { note: readString(raw.note), mentions: readArray(raw.mentions).map(mentionFrom).filter((m): m is PlanMention => m !== null) }
}

export async function updateMentions({ oldPath, newPath, mentions }: RenameFollowUp): Promise<{ updatedPlans: string[]; skipped: number }> {
  const res = await fetch(`${API_BASE}/api/plans/mentions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ old_path: oldPath, new_path: newPath, mentions: mentions.map(({ path, line, text }) => ({ path, line, text })) }),
    signal: AbortSignal.timeout(10000),
  })
  const data: unknown = await res.json().catch(() => null)
  if (!res.ok) throw new Error(isRecord(data) && typeof data.detail === 'string' ? data.detail : 'The plans could not be updated.')
  return { updatedPlans: isRecord(data) ? readStringArray(data.updated_plans) : [], skipped: isRecord(data) && typeof data.skipped === 'number' ? data.skipped : 0 }
}

/** The part of a line around what changes, so a long line still shows it. */
export function changedPart(text: string, after: string, context = 60): { before: string; from: string; to: string; rest: string } {
  let start = 0
  while (start < Math.min(text.length, after.length) && text[start] === after[start]) start++
  let end = 0
  while (end < Math.min(text.length, after.length) - start && text.at(-1 - end) === after.at(-1 - end)) end++
  // Whole numbers read better than the digits that differ
  while (start > 0 && /\w/.test(text[start - 1])) start--
  while (end > 0 && /\w/.test(text[text.length - end])) end--
  const lead = text.slice(0, start)
  const tail = text.slice(text.length - end)
  return {
    before: lead.length > context ? `…${lead.slice(-context)}` : lead,
    from: text.slice(start, text.length - end),
    to: after.slice(start, after.length - end),
    rest: tail.length > context ? `${tail.slice(0, context)}…` : tail,
  }
}
