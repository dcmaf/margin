import { API_BASE } from './api'
import { openWorkspaceFile } from './openFile'
import { scheduleFileRefresh } from './refreshFiles'
import { useEditorStore } from '../stores/editorStore'

/** Workspace folder for planning documents; its index is plans/PLANS.md. */
export const PLANS_FOLDER = 'plans'

export type PlanType = 'chapter' | 'arc' | 'topic'

export interface NewPlan {
  title: string
  type: PlanType
  /** Chapter plans only: the chapter's file name, which need not exist yet. */
  chapter: string
}

interface CreatedPlan {
  name: string
  path: string
  content: string
}

async function errorDetail(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null)
  const detail = body && typeof body === 'object' && 'detail' in body ? body.detail : null
  return typeof detail === 'string' ? detail : 'The plan could not be created.'
}

/** Create a plan from its template, list it in the sidebar and open it. Throws with a readable message. */
export async function createPlan(plan: NewPlan): Promise<string> {
  const res = await fetch(`${API_BASE}/api/plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(plan),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(await errorDetail(res))
  const created: CreatedPlan = await res.json()
  useEditorStore.getState().addFile({
    name: created.name,
    path: created.path,
    content: created.content,
    originalContent: created.content,
    tracked: false,
  })
  // Brings in plans/PLANS.md, which the backend creates or updates.
  scheduleFileRefresh(0)
  await openWorkspaceFile(created.path)
  return created.path
}
