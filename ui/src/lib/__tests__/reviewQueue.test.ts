import { describe, it, expect } from 'vitest'
import { canContinueRun, groupQueueIssues, heldLine, nextHeldToPromote, rankHeld, setAsideLabel, sortQueueIssues } from '../reviewQueue'
import type { ReviewIssue } from '../../stores/reviewIssueStore'

function issue(id: string, extra: Partial<ReviewIssue> = {}): ReviewIssue {
  return {
    id,
    chapter: 'chapters/01.md',
    category: 'style',
    diagnosis: '',
    prefix: '',
    exact_quote: `quote ${id}`,
    suffix: '',
    suggested_replacement: '',
    status: 'pending',
    ...extra,
  }
}

describe('sortQueueIssues', () => {
  const offsets: Record<string, number> = { a: 50, b: 10, c: 30, d: Infinity }
  const offsetOf = (i: ReviewIssue) => offsets[i.id] ?? Infinity

  it('sorts by priority, then severity, then document position', () => {
    const sorted = sortQueueIssues(
      [
        issue('a', { severity: 'minor' }),
        issue('b', { severity: 'critical' }),
        issue('c', { priority: 1 }),
        issue('d', { severity: 'critical' }),
      ],
      offsetOf
    )
    expect(sorted.map(i => i.id)).toEqual(['c', 'b', 'd', 'a'])
  })

  it('keeps document order for legacy issues without rank', () => {
    expect(sortQueueIssues([issue('a'), issue('d'), issue('b'), issue('c')], offsetOf).map(i => i.id)).toEqual(['b', 'c', 'a', 'd'])
  })
})

describe('groupQueueIssues', () => {
  it('groups in sort order, a group placed where its first issue is', () => {
    const groups = groupQueueIssues([
      issue('1', { group: 'The rally' }),
      issue('2'),
      issue('3', { group: 'Brooding' }),
      issue('4', { group: 'The rally' }),
    ])
    expect(groups.map(g => [g.group, g.issues.map(i => i.id)])).toEqual([
      ['The rally', ['1', '4']],
      ['', ['2']],
      ['Brooding', ['3']],
    ])
  })
})

describe('held ranking', () => {
  it('keeps the backend order unless a priority says otherwise', () => {
    const held = [issue('x'), issue('y', { priority: 2 }), issue('z')]
    expect(rankHeld(held).map(i => i.id)).toEqual(['y', 'x', 'z'])
  })

  it('takes the next five for Show more', () => {
    const held = Array.from({ length: 7 }, (_, i) => issue(`h${i}`))
    expect(nextHeldToPromote(held).map(i => i.id)).toEqual(['h0', 'h1', 'h2', 'h3', 'h4'])
  })

  it('leaves set-aside findings out of Show more', () => {
    const held = [issue('settled', { heldReason: 'settled' }), issue('ranked', { heldReason: 'rank' }), issue('off', { heldReason: 'out_of_scope' })]
    expect(nextHeldToPromote(held).map(i => i.id)).toEqual(['ranked'])
    expect(held.map(setAsideLabel)).toEqual(['Settled earlier', null, 'Outside this review'])
  })

  it('shortens the one-line label', () => {
    expect(heldLine(issue('long', { exact_quote: 'word '.repeat(40) }), 20)).toHaveLength(20)
    expect(heldLine(issue('t', { exact_quote: '', title: 'Title only' }))).toBe('Title only')
  })
})

describe('canContinueRun', () => {
  it('needs a stopped run with a harness session', () => {
    expect(canContinueRun({ status: 'stopped', harnessSessionId: 'sess-1' })).toBe(true)
    expect(canContinueRun({ status: 'stopped', harnessSessionId: '' })).toBe(false)
    expect(canContinueRun({ status: 'complete', harnessSessionId: 'sess-1' })).toBe(false)
    expect(canContinueRun(null)).toBe(false)
  })
})
