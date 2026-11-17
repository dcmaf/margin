import { knownPromptLimit } from './promptLimits'
import type { KnownLimits } from './promptLimits'

// How much of an image provider's prompt limit a typed prompt may use.
// Mirrors the backend check in api/routers/images.py (`_check_prompt_limit`):
// the final prompt is `prompt.trim()` plus, when a look is chosen,
// "\nStyle: " and the look's text, and its length in characters (Python
// code points) must not exceed the model's limit.

/** Separator the backend uses when the table has not loaded yet. */
export const DEFAULT_LOOK_SEPARATOR = '\nStyle: '

/** The provider-entry fields that decide a prompt limit. */
export interface LimitEntry {
  provider?: string
  model?: string
  max_prompt_chars?: number | null
  edit_model?: string
  edit_max_prompt_chars?: number | null
}

/** The settings fields that decide a look's text. */
export interface LookSettings {
  image_custom_styles?: { name: string; prompt: string }[]
  image_style_overrides?: Record<string, string>
}

/** Length in characters as the backend counts them (code points, so an
 *  emoji is one character, not two UTF-16 units). */
export function charCount(text: string): number {
  return Array.from(text).length
}

/** Whitespace-separated words. */
export function wordCount(text: string): number {
  const t = text.trim()
  return t ? t.split(/\s+/).length : 0
}

/** Hard prompt limit for an entry, or null when there is none. Same
 *  precedence as `prompt_char_limit`: an explicit positive limit, else a
 *  known provider/model limit. An edit reads the edit model's fields only
 *  when a separate edit model is set. */
export function promptCharLimit(
  entry: LimitEntry | undefined,
  forEdit: boolean,
  table: KnownLimits,
): number | null {
  if (!entry) return null
  const edit = forEdit && Boolean(entry.edit_model?.trim())
  const explicit = Number(edit ? entry.edit_max_prompt_chars : entry.max_prompt_chars)
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit)
  return knownPromptLimit(table, entry.provider ?? '', (edit ? entry.edit_model : entry.model) ?? '')
}

/** The text a look appends, or null for none. Same precedence as the
 *  backend's `resolve_style_prompt`: custom looks, then built-in overrides,
 *  then the built-in default. */
export function lookText(
  styleName: string | null | undefined,
  settings: LookSettings | null | undefined,
  table: KnownLimits,
): string | null {
  const key = (styleName ?? '').trim()
  if (!key || key.toLowerCase() === 'none') return null
  const lower = key.toLowerCase()
  const custom = settings?.image_custom_styles?.find((c) => (c?.name ?? '').trim().toLowerCase() === lower)
  if (custom) return custom.prompt?.trim() || null
  const builtins = table.builtin_styles ?? {}
  const builtin = Object.keys(builtins).find((n) => n.toLowerCase() === lower)
  if (!builtin) return null
  const text = settings?.image_style_overrides?.[builtin] ?? builtins[builtin]
  return text?.trim() || null
}

export interface PromptBudget {
  /** The model's whole limit, or null when it has none. */
  limit: number | null
  /** Characters the look takes (separator included). */
  lookChars: number
  /** Characters left for the prompt itself, or null when unlimited. */
  max: number | null
}

export function promptBudget(limit: number | null, look: string | null, separator = DEFAULT_LOOK_SEPARATOR): PromptBudget {
  const lookChars = look ? charCount(separator) + charCount(look) : 0
  return { limit, lookChars, max: limit == null ? null : Math.max(0, limit - lookChars) }
}

export interface PromptStats {
  words: number
  /** Characters that count against the limit (the prompt is trimmed). */
  chars: number
  /** Characters over the budget (0 when within it or unlimited). */
  over: number
}

export function promptStats(prompt: string, budget: PromptBudget): PromptStats {
  const chars = charCount(prompt.trim())
  return {
    words: wordCount(prompt),
    chars,
    over: budget.max == null ? 0 : Math.max(0, chars - budget.max),
  }
}

/** Why a prompt can't be sent as is, or null when it fits. */
export function overLimitMessage(stats: PromptStats, budget: PromptBudget): string | null {
  if (stats.over <= 0 || budget.limit == null) return null
  const look = budget.lookChars ? ` (the look takes ${budget.lookChars} of the model's ${budget.limit})` : ''
  return `${stats.over} ${stats.over === 1 ? 'character' : 'characters'} over this model's limit${look} — shorten the prompt.`
}
