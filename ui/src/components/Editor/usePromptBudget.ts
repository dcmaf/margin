import { useMemo } from 'react'
import { useSettingsStore } from '../../stores/settingsStore'
import { useKnownLimits } from '../../lib/promptLimits'
import { lookText, promptBudget, promptCharLimit } from '../../lib/promptBudget'
import type { LimitEntry, PromptBudget } from '../../lib/promptBudget'

/**
 * The prompt budget for a provider entry and look: the model's limit
 * (generation or edit), less what the chosen look appends. `max` is null
 * when the model has no known limit.
 */
export function usePromptBudget(entry: LimitEntry | undefined, forEdit: boolean, styleName: string | null): PromptBudget {
  const table = useKnownLimits()
  const settings = useSettingsStore((s) => s.settings)
  return useMemo(
    () => promptBudget(
      promptCharLimit(entry, forEdit, table),
      lookText(styleName, settings, table),
      table.look_separator,
    ),
    [entry, forEdit, table, styleName, settings],
  )
}
