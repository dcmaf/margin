import { useMemo, useState } from 'react'
import { useSettingsStore } from '../stores/settingsStore'

// A provider pick is a per-browser convenience: it overrides the default
// for image requests made here and never touches the saved
// `active_image_endpoint`. Generation (Imagine / Re-imagine) and editing
// (Imagine again) keep separate picks, so edits can run on a provider
// with a dedicated edit model while new images use another.
export type ProviderPickKind = 'generate' | 'edit'

const PICK_KEYS: Record<ProviderPickKind, string> = {
  generate: 'margin.imagine.provider',
  edit: 'margin.imagine.editProvider',
}

interface ImageEntry {
  provider?: string
  model?: string
  edit_model?: string
}

function readPick(kind: ProviderPickKind): string | null {
  try { return localStorage.getItem(PICK_KEYS[kind]) } catch { return null }
}

function writePick(kind: ProviderPickKind, id: string | null) {
  try {
    if (id) localStorage.setItem(PICK_KEYS[kind], id)
    else localStorage.removeItem(PICK_KEYS[kind])
  } catch { /* storage unavailable — the pick lasts until reload */ }
}

const isComfy = (entry: ImageEntry) => (entry.provider || '').toLowerCase() === 'comfyui'

/** What a text-to-image request runs on for an entry. */
export function generationModelLabel(entry: ImageEntry | undefined): string {
  if (!entry) return 'No provider configured'
  if (isComfy(entry)) return 'Model set by the ComfyUI text-to-image workflow'
  return entry.model?.trim() ? entry.model.trim() : 'No generation model set'
}

/** What an edit (reference image) request runs on for an entry. Mirrors
 * the backend: the edit model when set, else the generation model. */
export function editModelLabel(entry: ImageEntry | undefined): string {
  if (!entry) return 'No provider configured'
  if (isComfy(entry)) return 'Model set by the ComfyUI edit workflow'
  if (entry.edit_model?.trim()) return entry.edit_model.trim()
  return entry.model?.trim() ? `${entry.model.trim()} (generation model)` : 'No model set'
}

export function useImageProviderPick(kind: ProviderPickKind) {
  const settings = useSettingsStore((s) => s.settings)
  const entries = useMemo(
    () => (settings?.image_endpoints ?? {}) as Record<string, ImageEntry>,
    [settings?.image_endpoints],
  )
  const defaultProvider = settings?.active_image_endpoint ?? null
  const [picked, setPicked] = useState<string | null>(() => readPick(kind))
  // A pick whose entry was deleted (or renamed) falls back to the default.
  const effectiveProvider = picked && entries[picked] ? picked : defaultProvider
  const options = Object.keys(entries).map((id) => ({
    value: id,
    label: id === defaultProvider ? `${id} (default)` : id,
  }))
  const choose = (id: string) => {
    setPicked(id)
    writePick(kind, id === defaultProvider ? null : id)
  }
  return {
    entries,
    effectiveProvider,
    entry: effectiveProvider ? entries[effectiveProvider] : undefined,
    options,
    choose,
    // Only send an override when it differs from the default.
    endpointId: effectiveProvider && effectiveProvider !== defaultProvider ? effectiveProvider : null,
  }
}
