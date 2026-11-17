/** Token usage as reported by the text model (any field may be missing). */
export interface TelemetryUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

/** An extra viewer tab, e.g. a recorded HTTP request or a context-selection call. */
export interface TelemetrySection {
  id: string
  label: string
  content: string
}

/**
 * Telemetry for one AI operation. LLM calls fill the prompt/output fields;
 * other operations (image generation) can use `details` and `sections` only.
 */
export interface TelemetryData {
  kind?: string
  model?: string | null
  usage?: TelemetryUsage | null
  duration_s?: number
  system_prompt?: string
  user_prompt?: string
  raw_output?: string
  /** Short facts shown as chips, e.g. Provider, Mode, Seed. */
  details?: Record<string, string | number | boolean | null>
  sections?: TelemetrySection[]
  /**
   * Pipeline steps in order (Imagine: building the context → building the
   * prompt → creating the image). When present, the viewer shows a Summary
   * tab plus one tab per stage, and the top-level fields are the run totals.
   */
  stages?: TelemetryStage[]
}

/** One step of a multi-step operation; its own fields drive its tabs and metrics. */
export interface TelemetryStage extends Omit<TelemetryData, 'stages'> {
  id: string
  label: string
  status?: string
  error?: string
}

export interface TelemetryTab {
  id: string
  label: string
  content: string
}

const hasKey = (t: TelemetryData, key: keyof TelemetryData) => Object.prototype.hasOwnProperty.call(t, key)

/** Standard LLM tabs (when the prompt fields are present), then any extra sections. */
export function telemetryTabs(t: TelemetryData): TelemetryTab[] {
  const tabs: TelemetryTab[] = []
  if (hasKey(t, 'system_prompt') || hasKey(t, 'user_prompt') || hasKey(t, 'raw_output')) {
    tabs.push(
      { id: 'system', label: 'System Prompt', content: t.system_prompt || '(No system prompt)' },
      { id: 'user', label: 'User Prompt', content: t.user_prompt || '(No user prompt)' },
      { id: 'output', label: 'Raw AI Output', content: t.raw_output || '(No raw output)' },
    )
  }
  for (const s of t.sections ?? []) {
    if (s && typeof s.label === 'string') tabs.push({ id: `section:${s.id}`, label: s.label, content: s.content ?? '' })
  }
  return tabs
}

/** Token counts to show, or null when the operation reports none (e.g. image generation). */
export function tokenCounts(t: TelemetryData): { prompt: number; completion: number; total: number } | null {
  if (!t.usage || typeof t.usage !== 'object') return null
  const prompt = t.usage.prompt_tokens ?? 0
  const completion = t.usage.completion_tokens ?? 0
  return { prompt, completion, total: t.usage.total_tokens ?? prompt + completion }
}

export function formatDuration(seconds: number): string {
  return seconds < 1 ? `${(seconds * 1000).toFixed(0)}ms` : `${seconds.toFixed(2)}s`
}

/** The stages to show, skipping malformed entries; empty for single-step telemetry. */
export function telemetryStages(t: TelemetryData): TelemetryStage[] {
  if (!Array.isArray(t.stages)) return []
  return t.stages.filter((s): s is TelemetryStage => Boolean(s) && typeof s.id === 'string' && typeof s.label === 'string')
}

/** Compact "1.20s · 320 toks" badge for a stage ('' when it reports neither). */
export function stageBadge(s: TelemetryData): string {
  const parts: string[] = []
  if (typeof s.duration_s === 'number') parts.push(formatDuration(s.duration_s))
  const tokens = tokenCounts(s)
  if (tokens) parts.push(`${tokens.total} toks`)
  return parts.join(' · ')
}

/** Detail chips in display order, skipping empty values. */
export function detailEntries(t: TelemetryData): Array<[string, string]> {
  return Object.entries(t.details ?? {})
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => [k, typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v)])
}

/** A log's UTC timestamp in the reader's local time. */
export function formatLocalTimestamp(isoString?: string): string {
  if (!isoString) return ''
  let normalized = isoString
  if (!normalized.endsWith('Z') && !/[+-]\d{2}(:\d{2})?$/.test(normalized)) {
    normalized += 'Z'
  }
  const date = new Date(normalized)
  return isNaN(date.getTime()) ? isoString : date.toLocaleString()
}

/** Why a failed run failed, as a short badge. */
export function getFailureBadgeInfo(log: { output?: string; response?: string }): { label: string; tooltip: string } {
  const text = `${log.output || ''} ${log.response || ''}`.toLowerCase()
  if (
    text.includes('exhausted token limits') ||
    text.includes('thinking character limit') ||
    text.includes('thinking duration exceeded') ||
    text.includes('thinking budget')
  ) {
    return {
      label: 'Thinking Limit Exceeded',
      tooltip: 'Model exhausted its internal thinking/reasoning token budget before generating structured output',
    }
  }
  if (text.includes('timed out') || text.includes('timeout')) {
    return {
      label: 'Timed Out',
      tooltip: 'Request to AI endpoint timed out',
    }
  }
  return {
    label: 'Failed',
    tooltip: 'This interaction encountered an error',
  }
}
