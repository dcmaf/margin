import { describe, it, expect } from 'vitest'
import {
  buildReviewRequestFields,
  capabilityChipLabel,
  defaultScopePrefs,
  deriveScenes,
  effectiveFocusSections,
  findEditableStage,
  estimateCalls,
  estimateLabel,
  LOCAL_FREEFORM_TEMPLATE,
  NARROW_SCOPE_SHOW,
  prefsForTemplate,
  resolveSelectedTemplate,
  sanitizeScopePrefs,
  sanitizeScopePrefsMap,
  scenesFromBackend,
  scopeProblem,
  templateOptions,
  toggleFocusSection,
  withScopeKind,
} from '../reviewScope'
import type { CapabilityProfile, ReviewTemplateInfo } from '../reviewApi'

const template: ReviewTemplateInfo = {
  id: 'line-edit',
  name: 'Line edit',
  description: '',
  source: 'app',
  appliesTo: 'chapters',
  output: 'letter+issues',
  defaults: { show: 12, minSeverity: 'minor', depth: 'full' },
  sections: [
    { key: 'verdict', label: 'Verdict', to: 'summary', mechanical: false, weight: 1 },
    { key: 'ai_patterns', label: 'AI patterns', to: 'issues', kind: 'span', mechanical: false, weight: 2 },
    { key: 'repetition', label: 'Repetition', to: 'issues', kind: 'chapter', mechanical: true, weight: 1 },
    { key: 'top', label: 'Top revisions', to: 'priority', mechanical: false, weight: 1 },
  ],
  availability: { status: 'full', reason: '', notes: [] },
  warnings: [],
}

const unavailable: ReviewTemplateInfo = {
  ...template,
  id: 'continuity',
  availability: { status: 'unavailable', reason: 'Needs 8K context', notes: [] },
}

const endpoint: CapabilityProfile = {
  mode: 'endpoint',
  endpoint: 'LM Studio',
  contextWindow: 16384,
  thinking: false,
  budgetTokens: 4000,
  chapterTokens: 10000,
  tier: 'windowed',
  features: {},
  notes: [],
}

describe('scope prefs', () => {
  it('defaults from the template', () => {
    expect(defaultScopePrefs(template)).toEqual({ scope: 'chapter', focusSections: null, show: 12, minSeverity: 'minor', depth: 'full' })
  })

  it('round-trips through JSON (localStorage) per template', () => {
    const stored = { 'line-edit': { ...defaultScopePrefs(template), scope: 'scenes', show: 5, focusSections: ['craft'] } }
    const restored = sanitizeScopePrefsMap(JSON.parse(JSON.stringify(stored)))
    expect(restored['line-edit']).toEqual({ scope: 'scenes', focusSections: ['craft'], show: 5, minSeverity: 'minor', depth: 'full' })
    expect(prefsForTemplate(restored, template).scope).toBe('scenes')
    expect(prefsForTemplate({}, template)).toEqual(defaultScopePrefs(template))
  })

  it('repairs malformed stored prefs', () => {
    expect(sanitizeScopePrefs({ scope: 'galaxy', show: -3, minSeverity: 'huge', depth: 7 }, template)).toEqual(defaultScopePrefs(template))
    expect(sanitizeScopePrefs({ show: 400 }, template).show).toBe(50)
    expect(sanitizeScopePrefsMap('nope')).toEqual({})
  })

  it('offers every non-priority section by default and toggles them', () => {
    const prefs = defaultScopePrefs(template)
    expect(effectiveFocusSections(prefs, template)).toEqual(['verdict', 'ai_patterns', 'repetition'])
    const off = toggleFocusSection(prefs, 'repetition', template)
    expect(effectiveFocusSections(off, template)).toEqual(['verdict', 'ai_patterns'])
    const on = toggleFocusSection(off, 'repetition', template)
    expect(effectiveFocusSections(on, template)).toEqual(['verdict', 'ai_patterns', 'repetition'])
  })

  it('moves Show between the chapter and narrow-scope defaults, but keeps a chosen count', () => {
    const narrowed = withScopeKind(defaultScopePrefs(template), 'selection', template)
    expect(narrowed.show).toBe(NARROW_SCOPE_SHOW)
    expect(withScopeKind(narrowed, 'chapter', template).show).toBe(12)
    const custom = { ...defaultScopePrefs(template), show: 20 }
    expect(withScopeKind(custom, 'scenes', template).show).toBe(20)
  })
})

describe('template choice', () => {
  it('falls back to local Freeform when no templates loaded', () => {
    expect(templateOptions([])).toEqual([LOCAL_FREEFORM_TEMPLATE])
  })

  it('never selects an unavailable template', () => {
    expect(resolveSelectedTemplate([unavailable, template], 'continuity')?.id).toBe('line-edit')
    expect(resolveSelectedTemplate([template, { ...template, id: 'freeform' }], null)?.id).toBe('freeform')
    expect(resolveSelectedTemplate([unavailable], null)).toBeNull()
  })
})

describe('scenes', () => {
  it('splits at ## headings and * * * breaks and skips empty stretches', () => {
    const md = 'Opening line.\n\n## The rally\nCrowd noise.\n\n* * *\n\n* * *\nLater, at home.\r\n## Night\n'
    const scenes = deriveScenes(md)
    expect(scenes.map(s => s.label)).toEqual(['Scene 1: Opening line.', 'The rally', 'Scene 3: Later, at home.', 'Night'])
    expect(scenes.map(s => s.index)).toEqual([0, 1, 2, 3])
  })

  it('splits at any heading level and --- / *** breaks, with 1-based start lines', () => {
    const md = '# Title\nOpening.\n\n---\nMiddle.\n***\n### Deep\nEnd.'
    const scenes = deriveScenes(md)
    expect(scenes.map(s => s.label)).toEqual(['Title', 'Scene 2: Middle.', 'Deep'])
    expect(scenes[0]).toMatchObject({ label: 'Title', startLine: 1 })
    expect(scenes[1].startLine).toBe(5)
    expect(scenes.at(-1)).toMatchObject({ label: 'Deep', startLine: 7 })
    expect(scenes.map(s => s.index)).toEqual([0, 1, 2])
  })

  it('returns nothing for an empty chapter', () => {
    expect(deriveScenes('')).toEqual([])
  })

  it('keeps backend scene indexes and labels unnamed scenes by position', () => {
    const scenes = scenesFromBackend([
      { index: 0, heading: '', startLine: 1 },
      { index: 1, heading: 'The rally', startLine: 4 },
      { index: 2, heading: '  ', startLine: 9 },
    ])
    expect(scenes.map(s => s.index)).toEqual([0, 1, 2])
    expect(scenes.map(s => s.label)).toEqual(['Scene 1', 'The rally', 'Scene 3'])
    expect(scenes[1].startLine).toBe(4)
  })
})

describe('estimate', () => {
  it('counts triage, the suggestions written by themselves and the letter on an endpoint', () => {
    expect(estimateCalls(template, endpoint, defaultScopePrefs(template))).toBe(1 + 5 + 1)
    expect(estimateCalls(template, endpoint, { ...defaultScopePrefs(template), show: 2 })).toBe(1 + 2 + 1)
    expect(estimateCalls({ ...template, output: 'letter' }, endpoint, defaultScopePrefs(template))).toBe(1 + 1)
    expect(estimateCalls(template, endpoint, { ...defaultScopePrefs(template), depth: 'quick' })).toBe(2)
  })

  it('adds chunks and a final pass on the chunked tier', () => {
    const chunked = { ...endpoint, tier: 'chunked' as const }
    expect(estimateCalls(template, chunked, defaultScopePrefs(template))).toBe(3 + 1 + 5 + 1)
  })

  it('has no estimate for a harness', () => {
    expect(estimateCalls(template, { ...endpoint, mode: 'harness', tier: 'agent' }, defaultScopePrefs(template))).toBeNull()
    expect(estimateLabel(null)).toBe('')
    expect(estimateLabel(1)).toBe('~1 call')
    expect(estimateLabel(5)).toBe('~5 calls')
  })
})

describe('request fields', () => {
  it('sends the template, scope row and author focus, and keeps max_issues', () => {
    const fields = buildReviewRequestFields({
      template,
      prefs: { ...defaultScopePrefs(template), scope: 'scenes', show: 5, depth: 'quick', minSeverity: 'major' },
      authorFocus: 'Watch the timeline.',
      selectionText: 'ignored outside selection scope',
      sceneIndexes: [3, 1],
      promptOverride: null,
    })
    expect(fields).toEqual({
      template_id: 'line-edit',
      author_focus: 'Watch the timeline.',
      scope: { kind: 'scenes', selection_text: null, scene_indexes: [1, 3] },
      focus_sections: ['verdict', 'ai_patterns', 'repetition'],
      show: 5,
      min_severity: 'major',
      depth: 'quick',
      max_issues: 5,
    })
  })

  it('omits the template id for the local fallback and sends a prompt override when set', () => {
    const fields = buildReviewRequestFields({
      template: LOCAL_FREEFORM_TEMPLATE,
      prefs: { ...defaultScopePrefs(LOCAL_FREEFORM_TEMPLATE), scope: 'selection' },
      authorFocus: '',
      selectionText: 'She ran.',
      sceneIndexes: [],
      promptOverride: 'Custom harness prompt',
    })
    expect(fields.template_id).toBeUndefined()
    expect(fields.prompt_override).toBe('Custom harness prompt')
    expect(fields.scope).toEqual({ kind: 'selection', selection_text: 'She ran.', scene_indexes: [] })
  })

  it('explains an incomplete scope', () => {
    const prefs = defaultScopePrefs(template)
    expect(scopeProblem(prefs, null, [])).toBeNull()
    expect(scopeProblem({ ...prefs, scope: 'selection' }, '  ', [])).toMatch(/Select some text/)
    expect(scopeProblem({ ...prefs, scope: 'scenes' }, null, [])).toMatch(/scene/)
  })
})

describe('capability chip', () => {
  it('describes an endpoint by name, window and tier', () => {
    expect(capabilityChipLabel(endpoint, null)).toBe('LM Studio · 16K · Windowed')
  })

  it("prefers the run's tier and names a harness run by its harness", () => {
    expect(capabilityChipLabel(endpoint, { tier: 'chunked', harness: '' })).toBe('LM Studio · 16K · Chunked')
    expect(capabilityChipLabel(null, { tier: 'agent', harness: 'claude-code' })).toBe('Claude Code')
    expect(capabilityChipLabel(null, null)).toBeNull()
  })
})

describe('findEditableStage', () => {
  const stage = (name: string, systemPrompt: string) => ({ stage: name, systemPrompt, userPrompt: 'header', estTokens: 0 })

  it('edits the harness stage template (systemPrompt), not the run header', () => {
    const harness = stage('harness', 'Rendered template body')
    expect(findEditableStage([stage('triage', 'x'), harness])).toBe(harness)
  })

  it('has no editable stage on an endpoint tier or when the template is empty', () => {
    expect(findEditableStage([stage('triage', 'x'), stage('compose', 'y')])).toBeNull()
    expect(findEditableStage([stage('harness', '  ')])).toBeNull()
  })
})
