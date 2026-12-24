import type { Editor } from '@tiptap/core'
import type {
  RenderedStage,
  CapabilityProfile,
  ReviewDepth,
  ReviewScope,
  ReviewSeverity,
  ReviewTemplateInfo,
  ReviewTier,
  ScopeKind,
  TemplateSection,
} from './reviewApi'
import { ENDPOINT_TIERS, scopeToApi } from './reviewApi'
import { isRecord, readEnum, readNumber, type JsonRecord } from './reviewJson'

/**
 * Pure logic behind the Review scope row (design 9.1): per-template preferences, scene
 * detection for the Scenes scope, the call estimate, and the extra request fields.
 */

export interface ScopePrefs {
  scope: ScopeKind
  /** Checked Focus sections; `null` means "the template's defaults" (every focusable section). */
  focusSections: string[] | null
  show: number
  minSeverity: ReviewSeverity
  depth: ReviewDepth
}

export const SHOW_OPTIONS: readonly number[] = [5, 10, 12, 15, 20, 30]
export const SEVERITY_OPTIONS: readonly ReviewSeverity[] = ['minor', 'major', 'critical']
export const SCOPE_OPTIONS: readonly ScopeKind[] = ['chapter', 'selection', 'scenes']
const DEPTHS: readonly ReviewDepth[] = ['quick', 'full']
/** Show default for a scene or selection review (design 9.1). */
export const NARROW_SCOPE_SHOW = 5
export const DEFAULT_CHAPTER_SHOW = 12
const MIN_SHOW = 1
const MAX_SHOW = 50

/** Shown when the template list can't be loaded (older backend, offline): today's freeform review. */
export const LOCAL_FREEFORM_TEMPLATE: ReviewTemplateInfo = {
  id: '__freeform_local',
  name: 'Freeform',
  description: 'Your focus text is the whole request.',
  source: 'app',
  appliesTo: 'any',
  output: 'issues',
  defaults: { show: 10, minSeverity: 'minor', depth: 'full' },
  sections: [],
  availability: { status: 'full', reason: '', notes: [] },
  warnings: [],
}

export function isLocalFallbackTemplate(template: ReviewTemplateInfo | null): boolean {
  return !template || template.id === LOCAL_FREEFORM_TEMPLATE.id
}

export function clampShow(n: number, fallback = DEFAULT_CHAPTER_SHOW): number {
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(MIN_SHOW, Math.min(MAX_SHOW, Math.round(n)))
}

export function defaultScopePrefs(template: ReviewTemplateInfo | null): ScopePrefs {
  const defaults = template?.defaults
  return {
    scope: 'chapter',
    focusSections: null,
    show: clampShow(defaults?.show ?? DEFAULT_CHAPTER_SHOW),
    minSeverity: defaults?.minSeverity ?? 'minor',
    depth: defaults?.depth ?? 'full',
  }
}

/** Reads stored prefs (localStorage); anything malformed falls back to the template defaults. */
export function sanitizeScopePrefs(value: unknown, template: ReviewTemplateInfo | null = null): ScopePrefs {
  const base = defaultScopePrefs(template)
  if (!isRecord(value)) return base
  const focus = value.focusSections
  return {
    scope: readEnum(value.scope, SCOPE_OPTIONS, base.scope),
    focusSections: Array.isArray(focus) ? focus.filter((k): k is string => typeof k === 'string') : null,
    show: clampShow(readNumber(value.show, base.show), base.show),
    minSeverity: readEnum(value.minSeverity, SEVERITY_OPTIONS, base.minSeverity),
    depth: readEnum(value.depth, DEPTHS, base.depth),
  }
}

export function sanitizeScopePrefsMap(value: unknown): Record<string, ScopePrefs> {
  if (!isRecord(value)) return {}
  const out: Record<string, ScopePrefs> = {}
  for (const [templateId, prefs] of Object.entries(value)) {
    if (isRecord(prefs)) out[templateId] = sanitizeScopePrefs(prefs)
  }
  return out
}

/** Sections offered as Focus checkboxes; `priority` sections are filled by ranking, not chosen. */
export function focusableSections(template: ReviewTemplateInfo | null): TemplateSection[] {
  return (template?.sections ?? []).filter(s => s.to !== 'priority')
}

export function effectiveFocusSections(prefs: ScopePrefs, template: ReviewTemplateInfo | null): string[] {
  const keys = focusableSections(template).map(s => s.key)
  if (prefs.focusSections === null) return keys
  const chosen = new Set(prefs.focusSections)
  return keys.filter(k => chosen.has(k))
}

export function toggleFocusSection(prefs: ScopePrefs, key: string, template: ReviewTemplateInfo | null): ScopePrefs {
  const current = effectiveFocusSections(prefs, template)
  const next = current.includes(key) ? current.filter(k => k !== key) : [...current, key]
  return { ...prefs, focusSections: next }
}

/**
 * Changes the scope. A narrow scope (scene, selection) defaults to 5 issues and a chapter to the
 * template's Show; the count only follows the scope while it still holds the other scope's default,
 * so a count the author picked is kept.
 */
export function withScopeKind(prefs: ScopePrefs, scope: ScopeKind, template: ReviewTemplateInfo | null): ScopePrefs {
  const chapterShow = defaultScopePrefs(template).show
  const wasNarrow = prefs.scope !== 'chapter'
  const isNarrow = scope !== 'chapter'
  let show = prefs.show
  if (!wasNarrow && isNarrow && prefs.show === chapterShow) show = NARROW_SCOPE_SHOW
  if (wasNarrow && !isNarrow && prefs.show === NARROW_SCOPE_SHOW) show = chapterShow
  return { ...prefs, scope, show }
}

// ── Scenes ───────────────────────────────────────────────────────

export interface SceneInfo {
  index: number
  label: string
  /** 1-based line where the scene starts. */
  startLine: number
}

// Matches the backend split: any Markdown heading, and scene-break lines (`***`, `* * *`, `---`)
const SCENE_BREAK = /^\s*(?:\*(?:\s*\*){2,}|-(?:\s*-){2,}|_(?:\s*_){2,})\s*$/
const SCENE_HEADING = /^#{1,6}\s+(.+)$/

interface SceneDraft {
  heading: string
  startLine: number
  firstText: string
}

function sceneLabel(draft: SceneDraft, n: number): string {
  if (draft.heading) return draft.heading
  const words = draft.firstText.replace(/[#*_>`]/g, '').trim()
  const snippet = words.length > 40 ? `${words.slice(0, 40).trimEnd()}…` : words
  return snippet ? `Scene ${n}: ${snippet}` : `Scene ${n}`
}

/**
 * Splits a chapter into scenes at Markdown headings (`#` to `######`) and scene breaks
 * (`***`, `* * *`, `---`), client side. `startLine` is 1-based, like the backend's.
 * Empty stretches (e.g. two breaks in a row) are not scenes.
 */
export function deriveScenes(markdown: string): SceneInfo[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const drafts: SceneDraft[] = []
  let current: SceneDraft = { heading: '', startLine: 1, firstText: '' }
  const close = () => {
    if (current.heading || current.firstText) drafts.push(current)
  }
  lines.forEach((line, i) => {
    const heading = SCENE_HEADING.exec(line)
    if (heading || SCENE_BREAK.test(line)) {
      close()
      current = { heading: heading ? heading[1].trim() : '', startLine: heading ? i + 1 : i + 2, firstText: '' }
      return
    }
    if (!current.firstText && line.trim()) current.firstText = line.trim()
  })
  close()
  return drafts.map((d, index) => ({ index, label: sceneLabel(d, index + 1), startLine: d.startLine }))
}

/**
 * Labels the backend's scene list (`GET /scenes`) for the chooser. Indexes are kept as the
 * backend gives them, since the review request refers to scenes by those indexes.
 */
export function scenesFromBackend(scenes: readonly { index: number; heading: string; startLine: number }[]): SceneInfo[] {
  return scenes.map((s, i) => ({
    index: s.index,
    label: s.heading.trim() || `Scene ${i + 1}`,
    startLine: s.startLine,
  }))
}

// ── Estimate ─────────────────────────────────────────────────────

// CONTRACT: the contract gives no per-stage call counts before a run; the estimate assumes one call for
// each suggestion an endpoint writes by itself (matching api/services/suggestion_endpoint.py AUTO_SUGGESTIONS)
// and one extra final pass for chunked triage (design 8.2).
export const AUTO_SUGGESTIONS = 5

/** Planned model calls for an endpoint review, or null for a harness (or unknown tier). */
export function estimateCalls(
  template: ReviewTemplateInfo | null,
  profile: CapabilityProfile | null,
  prefs: ScopePrefs
): number | null {
  if (!profile || profile.mode !== 'endpoint' || !profile.tier) return null
  if (!ENDPOINT_TIERS.includes(profile.tier)) return null
  const chunked = profile.tier === 'chunked' && profile.budgetTokens && profile.chapterTokens && prefs.scope === 'chapter'
  const triage = chunked ? Math.ceil((profile.chapterTokens ?? 0) / (profile.budgetTokens ?? 1)) + 1 : 1
  const writes = prefs.depth === 'full' && template?.output !== 'letter'
  const suggestions = writes ? Math.min(prefs.show, AUTO_SUGGESTIONS) : 0
  const letter = template && template.output !== 'issues' ? 1 : 0
  return triage + suggestions + letter
}

export function estimateLabel(calls: number | null): string {
  if (calls === null) return ''
  return `~${calls} call${calls === 1 ? '' : 's'}`
}

// ── Request ──────────────────────────────────────────────────────

export interface ReviewRequestInput {
  template: ReviewTemplateInfo | null
  prefs: ScopePrefs
  authorFocus: string
  selectionText: string | null
  sceneIndexes: number[]
  promptOverride: string | null
}

export function buildScope(input: Pick<ReviewRequestInput, 'prefs' | 'selectionText' | 'sceneIndexes'>): ReviewScope {
  return {
    kind: input.prefs.scope,
    selectionText: input.prefs.scope === 'selection' ? input.selectionText : null,
    sceneIndexes: input.prefs.scope === 'scenes' ? [...input.sceneIndexes].sort((a, b) => a - b) : [],
  }
}

/** The Phase 3a fields added to `POST /api/assist/review`; `max_issues` stays for older backends. */
export function buildReviewRequestFields(input: ReviewRequestInput): JsonRecord {
  const { template, prefs } = input
  const fields: JsonRecord = {
    author_focus: input.authorFocus,
    scope: scopeToApi(buildScope(input)),
    focus_sections: effectiveFocusSections(prefs, template),
    show: prefs.show,
    min_severity: prefs.minSeverity,
    depth: prefs.depth,
    max_issues: prefs.show,
  }
  // CONTRACT: when the template list could not be loaded, no template id is sent and the backend
  // runs today's freeform review.
  if (!isLocalFallbackTemplate(template) && template) fields.template_id = template.id
  if (input.promptOverride !== null && input.promptOverride.trim()) fields.prompt_override = input.promptOverride
  return fields
}

/** Reason the Run button can't start, or null when the scope is complete. */
export function scopeProblem(prefs: ScopePrefs, selectionText: string | null, sceneIndexes: number[]): string | null {
  if (prefs.scope === 'selection' && !selectionText?.trim()) return 'Select some text in the chapter to review a selection.'
  if (prefs.scope === 'scenes' && sceneIndexes.length === 0) return 'Choose at least one scene to review.'
  return null
}

// ── Template choice ──────────────────────────────────────────────

/** The picker's options: the loaded templates, or the local Freeform fallback when none loaded. */
export function templateOptions(templates: ReviewTemplateInfo[]): ReviewTemplateInfo[] {
  return templates.length > 0 ? templates : [LOCAL_FREEFORM_TEMPLATE]
}

/**
 * The template a run will use: the stored choice while it is still offered and available,
 * otherwise Freeform, otherwise the first available template.
 */
export function resolveSelectedTemplate(options: ReviewTemplateInfo[], selectedId: string | null): ReviewTemplateInfo | null {
  const usable = options.filter(t => t.availability.status !== 'unavailable')
  return (
    usable.find(t => t.id === selectedId) ??
    usable.find(t => t.id === 'freeform') ??
    usable[0] ??
    null
  )
}

/** Stored prefs for a template, or its defaults. */
export function prefsForTemplate(stored: Record<string, ScopePrefs>, template: ReviewTemplateInfo | null): ScopePrefs {
  const id = template?.id
  return id && stored[id] ? sanitizeScopePrefs(stored[id], template) : defaultScopePrefs(template)
}

/** Tooltip explaining a template's availability on the current configuration. */
export function availabilityTooltip(template: ReviewTemplateInfo): string {
  const { status, reason, notes } = template.availability
  const lines = [template.description]
  if (status === 'unavailable') lines.push(`Unavailable: ${reason || 'not supported on this configuration.'}`)
  else if (status === 'adapted') lines.push(reason ? `Adapted: ${reason}` : 'Adapted for this configuration.')
  lines.push(...notes, ...template.warnings)
  return lines.filter(Boolean).join('\n')
}

/** The editor's selected text (for the Selection scope), or null when nothing is selected. */
export function editorSelectionText(editor: Editor | null | undefined): string | null {
  if (!editor || editor.isDestroyed) return null
  const { from, to } = editor.state.selection
  if (from === to) return null
  const text = editor.state.doc.textBetween(from, to, '\n')
  return text.trim() ? text : null
}

// ── Capability chip ──────────────────────────────────────────────

export const TIER_LABEL: Record<ReviewTier, string> = {
  agent: 'Agent',
  whole: 'Whole',
  windowed: 'Windowed',
  chunked: 'Chunked',
  minimal: 'Minimal',
}

function contextLabel(tokens: number | null): string | null {
  if (!tokens || tokens <= 0) return null
  return `${Math.round(tokens / 1000)}K`
}

function titleCase(id: string): string {
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join(' ')
}

/**
 * Header chip text (design 8.6): "LM Studio · 16K · Windowed" for an endpoint, the harness name
 * for a harness. A run's own tier wins over the current profile, so an old run says how it ran.
 */
export function capabilityChipLabel(
  profile: CapabilityProfile | null,
  run: { tier: ReviewTier | null; harness: string } | null
): string | null {
  if (run?.harness && run.harness !== 'none') return titleCase(run.harness)
  const tier = run?.tier ?? profile?.tier ?? null
  if (!profile) return tier ? TIER_LABEL[tier] : null
  if (profile.mode !== 'endpoint') return profile.endpoint || 'Harness'
  const parts = [profile.endpoint || 'Endpoint', contextLabel(profile.contextWindow), tier ? TIER_LABEL[tier] : null]
  return parts.filter((p): p is string => Boolean(p)).join(' · ')
}

// ── Prompt override ──────────────────────────────────────────────

/**
 * The stage "Edit for this run" applies to: the harness stage's rendered template (`systemPrompt`),
 * which is what `prompt_override` replaces. Endpoint tiers have no harness stage, so there is none.
 */
export function findEditableStage(stages: readonly RenderedStage[]): RenderedStage | null {
  return stages.find(s => s.stage === 'harness' && s.systemPrompt.trim() !== '') ?? null
}
