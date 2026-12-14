import { create } from 'zustand'
import { API_BASE } from '../lib/api'
import { retryDelay } from '../lib/backendRetry'
import { toast } from './toastStore'

// Bumped on every write so reads issued before it can tell they are stale.
let settingsWriteSeq = 0

export interface AppSettings {
  default_mode: string
  default_verbosity: string
  show_thinking_by_default: boolean
  pinned_ref_files: string[]
  ignored_ref_files?: string[]
  endpoints: Record<string, {
    url: string
    api_key: string
    model: string
    context_window?: number
    is_thinking?: boolean
    supports_vision?: boolean
    custom_thinking_tags?: Array<{ open: string; close: string }>
  }>
  default_context_window?: number
  active_endpoint: string | null
  default_harness?: string
  harnesses?: Record<string, { executable?: string; model?: string; context_window?: number }>
  nsfw_mcp_enabled?: boolean
  is_thinking?: boolean
  theme?: 'light' | 'dark' | 'system'
  theme_family?: 'sand' | 'notion' | 'sage' | 'blue' | 'rose'
  text_style?: 'system' | 'editorial' | 'manuscript' | 'technical' | 'warm'
  paragraph_spacing?: 'compact' | 'normal' | 'relaxed'
  editor_stats?: 'words' | 'characters' | 'both' | 'none'
  planner_include_outline?: boolean
  linked_workspace_dir?: string | null
  workspace_profiles?: { id: string; name: string; path: string }[]
  history_turns?: number
  image_endpoints: Record<string, {
    provider: string
    base_url: string
    api_key: string
    model: string
    /** Hard prompt length (characters) for this provider; empty = known default or none. */
    max_prompt_chars?: number | null
    /** Separate model for edits (Imagine again); empty = edits use `model`. */
    edit_model?: string
    /** Prompt limit for `edit_model`; ignored when no edit model is set. */
    edit_max_prompt_chars?: number | null
    /** Seconds one generation may take (ComfyUI and OpenAI-compatible
     *  only); empty = the provider default. */
    timeout_seconds?: number | null
  }>
  active_image_endpoint: string | null
  image_default_style?: string | null
  image_custom_styles?: { name: string; prompt: string }[]
  /** Built-in style names the user hid (None can never be hidden). */
  image_deleted_styles?: string[]
  image_style_overrides?: Record<string, string>
  image_comfy_text_workflow?: Record<string, { class_type: string; inputs: Record<string, unknown> }> | null
  image_comfy_text_prompt_map?: { nodeId: string; input: string } | null
  image_comfy_text_seed_map?: { nodeId: string; input: string } | null
  image_comfy_edit_workflow?: Record<string, { class_type: string; inputs: Record<string, unknown> }> | null
  image_comfy_edit_prompt_map?: { nodeId: string; input: string } | null
  image_comfy_edit_image_map?: { nodeId: string; input: string } | null
  image_comfy_edit_seed_map?: { nodeId: string; input: string } | null
  /** Reserved for a future reference-image mapping; v1 ignores it. */
  image_comfy_negative_map?: { nodeId: string; input: string } | null
  show_file_action_labels?: boolean
  review_auto_accept?: boolean
}

export type ParagraphSpacing = NonNullable<AppSettings['paragraph_spacing']>

/** Missing or unknown persisted values keep today's look ('normal'). */
export function resolveParagraphSpacing(value: unknown): ParagraphSpacing {
  return value === 'compact' || value === 'normal' || value === 'relaxed' ? value : 'normal'
}

interface SettingsState {
  settings: AppSettings | null
  isLoading: boolean
  fetchSettings: () => Promise<void>
  updateSettings: (updates: Partial<AppSettings>) => Promise<void>
  showSettings: boolean
  setShowSettings: (show: boolean) => void
  /** Deep-link target for the Settings modal (e.g. 'endpoints'). Consumed as
      the initial tab on open, then cleared — null means 'general'. */
  settingsTab: SettingsTabId | null
  setSettingsTab: (tab: SettingsTabId | null) => void
}

// A failed load (backend not up yet) retries with backoff; see lib/backendRetry.
let failedSettingsLoads = 0
let settingsRetryTimer: ReturnType<typeof setTimeout> | null = null

function scheduleSettingsRetry(): void {
  if (settingsRetryTimer) return
  settingsRetryTimer = setTimeout(() => {
    settingsRetryTimer = null
    void useSettingsStore.getState().fetchSettings()
  }, retryDelay(failedSettingsLoads++))
}

/** Stop a pending retry and reset the backoff (after a successful load, and in tests). */
export function cancelSettingsRetry(): void {
  if (settingsRetryTimer) clearTimeout(settingsRetryTimer)
  settingsRetryTimer = null
  failedSettingsLoads = 0
}

export type SettingsTabId ='general' | 'workspaces' | 'appearance' | 'context' | 'endpoints' | 'harnesses' | 'images'

export const useSettingsStore = create<SettingsState>((set) => ({
  settings: null,
  isLoading: true,
  showSettings: false,
  setShowSettings: (showSettings) => set({ showSettings }),
  settingsTab: null,
  setSettingsTab: (settingsTab) => set({ settingsTab }),
  fetchSettings: async () => {
    const issuedAt = settingsWriteSeq
    try {
      const res = await fetch(`${API_BASE}/api/settings/`, { signal: AbortSignal.timeout(10000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      cancelSettingsRetry()
      // A write made while this read was in flight is newer than its
      // snapshot (e.g. a workspace switch clicked right after opening the
      // switcher): keep the optimistic state rather than reverting it.
      if (issuedAt !== settingsWriteSeq) {
        set({ isLoading: false })
        return
      }
      set({ settings: data, isLoading: false })
    } catch (e) {
      console.error('Failed to load settings', e)
      // Warn once per outage; keep retrying until the backend answers.
      if (failedSettingsLoads === 0) toast.error('Could not load settings — defaults are in effect.')
      set({ isLoading: false })
      scheduleSettingsRetry()
    }
  },
  updateSettings: async (updates) => {
    settingsWriteSeq += 1
    const apply = (changes: Partial<AppSettings>) =>
      set((state) => ({ settings: state.settings ? { ...state.settings, ...changes } : null }))
    // A new folder shows only once the backend uses it: everything that follows the folder reads
    // from the backend at once, and would otherwise get the previous folder's files and reviews.
    const { linked_workspace_dir: folder, ...immediate } = updates
    const switchesFolder = 'linked_workspace_dir' in updates
    try {
      apply(immediate)
      const res = await fetch(`${API_BASE}/api/settings/`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates }),
        signal: AbortSignal.timeout(10000),
      })
      if (!switchesFolder) return
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      apply({ linked_workspace_dir: folder })
    } catch (e) {
      console.error('Failed to update settings', e)
      toast.error('Could not save that setting — it may revert on reload.')
    }
  }
}))
