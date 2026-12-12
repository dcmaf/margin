/**
 * A terse description of how a review run was set up, for the line above its results:
 * "Line & AI-pattern edit · Whole chapter · show 12 · min minor · Full" (the queue already names the file).
 * Pure: no store or React state.
 */
import type { ReviewTemplateInfo, RunMeta } from './reviewApi'
import { focusableSections } from './reviewScope'

export interface RunSummary {
  /** The review type's name */
  title: string
  /** Scope, show, minimum severity and depth, joined with " · " */
  details: string
  /** "Focus: Verdict, Repetition" when the author narrowed the template's sections; else null */
  focus: string | null
  /** The author's own words from the focus box, if any */
  note: string | null
  /** A freeform review: the note is the whole request, so it is worth showing */
  freeform: boolean
  /** The run used an edited prompt */
  promptOverridden: boolean
}

const SCOPE_LABEL = { chapter: 'Whole chapter', selection: 'Selection', scenes: 'Scenes' } as const

export function isFreeformTemplate(templateId: string): boolean {
  return !templateId || templateId === 'freeform' || templateId.startsWith('__freeform')
}

function templateName(templateId: string, templates: ReadonlyArray<ReviewTemplateInfo>): string {
  const found = templates.find(t => t.id === templateId)
  if (found?.name) return found.name
  if (isFreeformTemplate(templateId)) return 'Freeform'
  // A template that is no longer installed: its id, made readable
  const words = templateId.replace(/[-_]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function scopeLabel(meta: RunMeta): string | null {
  const scope = meta.scope
  if (!scope) return null
  if (scope.kind === 'scenes' && scope.sceneIndexes.length > 0) {
    const list = scope.sceneIndexes.map(i => i + 1).join(', ')
    return `${scope.sceneIndexes.length === 1 ? 'Scene' : 'Scenes'} ${list}`
  }
  return SCOPE_LABEL[scope.kind]
}

function focusLine(meta: RunMeta, template: ReviewTemplateInfo | undefined): string | null {
  if (!template || meta.focusSections.length === 0) return null
  const offered = focusableSections(template)
  const chosen = offered.filter(s => meta.focusSections.includes(s.key))
  // Every Focus box ticked is the template's ordinary review: nothing to say
  if (chosen.length === 0 || chosen.length === offered.length) return null
  return `Focus: ${chosen.map(s => s.label).join(', ')}`
}

export function runSummary(meta: RunMeta, templates: ReadonlyArray<ReviewTemplateInfo>): RunSummary {
  const template = templates.find(t => t.id === meta.templateId)
  const depth = meta.depth ? meta.depth.charAt(0).toUpperCase() + meta.depth.slice(1) : null
  const details = [
    scopeLabel(meta),
    meta.show ? `show ${meta.show}` : null,
    meta.minSeverity ? `min ${meta.minSeverity}` : null,
    depth,
  ].filter((part): part is string => Boolean(part))
  const note = meta.authorFocus.trim()
  return {
    title: templateName(meta.templateId, templates),
    details: details.join(' · '),
    focus: focusLine(meta, template),
    note: note || null,
    freeform: isFreeformTemplate(meta.templateId),
    promptOverridden: meta.promptOverridden,
  }
}
