import type { AssistLogEntry } from '../components/AssistTelemetryModal'
import { toast } from '../stores/toastStore'
import { API_BASE } from './api'
import { reassembleLoggedPrompts, type ThreadTurn } from './reviewThreadApi'

const LOG_FETCH_TIMEOUT_MS = 10000

function isLogEntry(value: unknown): value is AssistLogEntry {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string'
}

/**
 * Reads a turn's log and reassembles the prompt parts stored once per thread (design 11.3).
 * `ownerId` is the review run or planning thread that stores them.
 */
async function loadTurnLog(logId: string, ownerId: string | null): Promise<AssistLogEntry | null> {
  const res = await fetch(`${API_BASE}/api/assist/simple/logs?include_computed=false`, { signal: AbortSignal.timeout(LOG_FETCH_TIMEOUT_MS) })
  if (!res.ok) return null
  const logs: unknown = await res.json()
  const log = Array.isArray(logs) ? logs.find((l): l is AssistLogEntry => isLogEntry(l) && l.id === logId) : undefined
  if (!log || !ownerId) return log ?? null
  const [system, user] = await reassembleLoggedPrompts(ownerId, [log.system_prompt || '', log.user_prompt || ''])
  return { ...log, system_prompt: system, user_prompt: user }
}

/** Opens a turn's log in the telemetry inspector, or says why it can't. */
export async function openTurnLog(turn: ThreadTurn, ownerId: string | null, onOpen: (log: AssistLogEntry) => void): Promise<void> {
  if (!turn.logId) return
  try {
    const log = await loadTurnLog(turn.logId, ownerId)
    if (log) onOpen(log)
    else toast.error("This turn's log is no longer stored.")
  } catch (err) {
    toast.error(err instanceof Error ? `Could not open telemetry: ${err.message}` : 'Could not open telemetry.')
  }
}
