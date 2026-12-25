import { describe, expect, it } from 'vitest'
import type { ReviewIssue } from '../../stores/reviewIssueStore'
import { chapterToFix, countHighRisk, fixKind, readyFixes, startsTicked } from '../reviewFixes'
import { placeBeside } from '../popupPlace'

const CH = 'chapters/a.md'
const issue = (id: string, extra: Partial<ReviewIssue> = {}): ReviewIssue => ({
  id, chapter: CH, category: 'ai_patterns', diagnosis: 'Flat.', prefix: '', exact_quote: 'old', suffix: '',
  suggested_replacement: 'new', status: 'pending', risk: 'low', ...extra,
} as ReviewIssue)
const idle = { revisionStatus: {}, runningThreads: new Set<string>() }

describe('the fixes the window offers', () => {
  it('are open Low and Medium suggestions, by the level the author set if any', () => {
    const issues = [
      issue('low'), issue('medium', { risk: 'medium', status: 'in_discussion' }), issue('high', { risk: 'high' }),
      issue('lowered', { risk: 'high', riskOverride: 'medium' }), issue('raised', { riskOverride: 'high' }),
      issue('done', { status: 'applied' }), issue('stale', { status: 'stale' }), issue('older', { risk: undefined }),
      issue('unwritten', { suggested_replacement: '' }), issue('cut', { suggested_replacement: '', suggestionAction: 'cut' }),
    ]
    expect(readyFixes(issues, idle).map(i => i.id)).toEqual(['low', 'medium', 'lowered', 'cut'])
    expect(countHighRisk(issues, CH)).toBe(2)
  })

  it('leave out wording that is being written or talked about right now', () => {
    const issues = ['write', 'refine', 'ready', 'thread'].map(id => issue(id))
    const now = { revisionStatus: { write: 'write', refine: 'refine', ready: 'ready' } as const, runningThreads: new Set(['thread']) }
    expect(readyFixes(issues, now).map(i => i.id)).toEqual(['ready'])
  })

  it('come from the open chapter, or the first chapter that has any', () => {
    const issues = [issue('a'), issue('b', { chapter: 'chapters/b.md' })]
    expect(chapterToFix(issues, 'chapters/b.md')).toBe('chapters/b.md')
    expect(chapterToFix(issues, 'notes/c.md')).toBe(CH)
    expect(chapterToFix([], CH)).toBeNull()
  })

  it('start ticked only when they are Low and not under discussion', () => {
    const none = new Set<string>()
    expect([issue('a'), issue('b', { risk: 'medium' }), issue('c', { status: 'in_discussion' })].map(i => startsTicked(i, none))).toEqual([true, false, false])
    expect(startsTicked(issue('a'), new Set(['a']))).toBe(false)
  })

  it('name their kind, or the category when there is none', () => {
    expect(fixKind({ change: 'restated', category: 'craft' })).toBe('Repeats something')
    expect(fixKind({ change: '', category: 'ai_patterns' })).toBe('Ai patterns')
  })
})

describe('where the pop-up goes', () => {
  const row = (top: number) => ({ top, bottom: top + 80, left: 40, right: 800 }) as DOMRect

  it('is beside the window when there is room, and always on screen', () => {
    expect(placeBeside(row(200), 800, { width: 1400, height: 900 })).toMatchObject({ left: 810, top: 200, width: 440 })
    const low = placeBeside(row(820), 800, { width: 1400, height: 900 })
    expect(low.top! + Math.min(low.maxHeight, 420)).toBeLessThanOrEqual(900)
  })

  it('is under or over the row when there is none', () => {
    expect(placeBeside(row(100), 990, { width: 1000, height: 700 })).toMatchObject({ top: 180, maxHeight: 510 })
    expect(placeBeside(row(560), 990, { width: 1000, height: 700 })).toMatchObject({ bottom: 140, maxHeight: 550 })
  })
})
