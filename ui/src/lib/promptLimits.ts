import { useEffect, useState } from 'react'
import { API_BASE } from './api'

/** One row of the backend's known prompt-limit table
 *  (api/services/image_prompt.py `_KNOWN_LIMITS`, the only copy). */
export interface KnownLimit {
  provider: string
  /** Substring of the lower-cased model name; empty matches any model. */
  model_contains: string
  limit: number
}

export interface GenerationTimeouts {
  /** Seconds, by canonical provider id, when an entry sets none. */
  defaults: Record<string, number>
  min: number
  max: number
}

/** GET /api/images/provider-defaults. */
export interface KnownLimits {
  limits: KnownLimit[]
  /** Provider names that share another provider's limits. */
  aliases: Record<string, string>
  timeouts: GenerationTimeouts
}

const EMPTY: KnownLimits = { limits: [], aliases: {}, timeouts: { defaults: {}, min: 30, max: 3600 } }

/** Default generation timeout (seconds) for a provider, or null when the
 *  provider has no configurable timeout (hosted APIs). */
export function defaultGenerationTimeout(table: KnownLimits, provider: string): number | null {
  const p = (provider || 'openai-compatible').trim().toLowerCase()
  return table.timeouts.defaults[table.aliases[p] ?? p] ?? null
}

/** Known prompt limit for a provider/model, mirroring the backend's
 *  `known_limit` matching (first matching row wins). */
export function knownPromptLimit(table: KnownLimits, provider: string, model: string): number | null {
  const p = (provider || 'openai-compatible').trim().toLowerCase()
  const canonical = table.aliases[p] ?? p
  const m = model.trim().toLowerCase()
  const row = table.limits.find((r) => r.provider === canonical && m.includes(r.model_contains))
  return row ? row.limit : null
}

let cached: Promise<KnownLimits> | null = null

/** Fetch the table once per page load. A failure only loses the
 *  placeholder hints, so it resolves to an empty table (and retries next time). */
export function fetchKnownLimits(): Promise<KnownLimits> {
  if (!cached) {
    cached = fetch(`${API_BASE}/api/images/provider-defaults`, { signal: AbortSignal.timeout(10000) })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await res.json()
        return {
          limits: data?.limits ?? [],
          aliases: data?.aliases ?? {},
          timeouts: data?.timeouts ?? EMPTY.timeouts,
        } as KnownLimits
      })
      .catch((err) => {
        console.warn('Margin: known prompt limits unavailable', err)
        cached = null
        return EMPTY
      })
  }
  return cached
}

/** The known-limit table, empty until loaded. */
export function useKnownLimits(): KnownLimits {
  const [table, setTable] = useState<KnownLimits>(EMPTY)
  useEffect(() => {
    let alive = true
    void fetchKnownLimits().then((t) => { if (alive) setTable(t) })
    return () => { alive = false }
  }, [])
  return table
}
