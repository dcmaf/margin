import { describe, it, expect } from 'vitest'
import { runSummary } from '../reviewRunSummary'
import type { ReviewTemplateInfo, RunMeta } from '../reviewApi'

const meta = (over: Partial<RunMeta> = {}): RunMeta => ({
  runId: 'rev_1', templateId: 'line-edit', templateSource: 'builtin', templateHash: '',
  target: 'chapters/0205-Plain_Speaking.md', scope: { kind: 'chapter', selectionText: null, sceneIndexes: [] },
  authorFocus: '', focusSections: [], promptOverridden: false, show: 12, minSeverity: 'minor', depth: 'full',
  tier: null, notes: [], harness: 'claude', harnessSessionId: '', createdAt: '', status: 'complete', ...over,
})

const section = (key: string, label: string) => ({ key, label, to: 'issues' as const, mechanical: false, weight: 1 })
const TEMPLATES = [{
  id: 'line-edit', name: 'Line & AI-pattern edit',
  sections: [section('verdict', 'Verdict'), section('ai', 'AI & formula patterns'), section('rep', 'Repetition'), { ...section('top', 'Top revisions'), to: 'priority' as const }],
}] as unknown as ReviewTemplateInfo[]

describe('runSummary', () => {
  it('names the review type and lists file, scope, show, minimum and depth on one line', () => {
    const s = runSummary(meta(), TEMPLATES)
    expect(s.title).toBe('Line & AI-pattern edit')
    expect(s.details).toBe('Whole chapter · show 12 · min minor · Full')
    expect(s.focus).toBeNull()
    expect(s.note).toBeNull()
    expect(s.freeform).toBe(false)
  })

  it('mentions focus only when the author narrowed the sections', () => {
    expect(runSummary(meta({ focusSections: ['verdict', 'ai', 'rep'] }), TEMPLATES).focus).toBeNull()
    expect(runSummary(meta({ focusSections: ['verdict', 'rep'] }), TEMPLATES).focus).toBe('Focus: Verdict, Repetition')
  })

  it('keeps the typed note, and treats freeform runs as freeform', () => {
    const s = runSummary(meta({ templateId: 'freeform', authorFocus: '  Check the timeline.  ' }), TEMPLATES)
    expect(s.title).toBe('Freeform')
    expect(s.freeform).toBe(true)
    expect(s.note).toBe('Check the timeline.')
  })

  it('reads scenes, missing settings and uninstalled templates sensibly', () => {
    const s = runSummary(meta({
      templateId: 'pacing_audit', scope: { kind: 'scenes', selectionText: null, sceneIndexes: [0, 2] },
      show: null, minSeverity: '', depth: '',
    }), TEMPLATES)
    expect(s.title).toBe('Pacing audit')
    expect(s.details).toBe('Scenes 1, 3')
  })
})
