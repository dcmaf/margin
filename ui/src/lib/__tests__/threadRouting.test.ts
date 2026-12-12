import { describe, expect, it } from 'vitest'
import type { ReviewIssue } from '../../stores/reviewIssueStore'
import { adhocIssueTitle, findOverlappingIssue, issueRanges, selectionAnchor, threadTabLabel } from '../threadRouting'

function issue(id: string, overrides: Partial<ReviewIssue> = {}): ReviewIssue {
  return {
    id,
    chapter: 'chapters/01.md',
    category: 'continuity',
    diagnosis: '',
    prefix: '',
    exact_quote: 'quote',
    suffix: '',
    suggested_replacement: '',
    status: 'pending',
    ...overrides,
  }
}

describe('findOverlappingIssue', () => {
  it('returns the open issue whose range overlaps the selection most', () => {
    const issues = [
      issue('a', { range: { from: 10, to: 20 } }),
      issue('b', { range: { from: 15, to: 40 } }),
    ]
    expect(findOverlappingIssue(issues, 'chapters/01.md', { from: 18, to: 35 })?.id).toBe('b')
  })

  it('ignores closed issues and other files', () => {
    const issues = [
      issue('closed', { status: 'resolved', range: { from: 0, to: 50 } }),
      issue('other', { chapter: 'chapters/02.md', range: { from: 0, to: 50 } }),
    ]
    expect(findOverlappingIssue(issues, 'chapters/01.md', { from: 5, to: 10 })).toBeNull()
  })

  it('counts anchor ranges, and an issue in discussion still captures a selection', () => {
    const issues = [
      issue('evidence', {
        status: 'in_discussion',
        anchors: [
          { file: 'chapters/02.md', role: 'primary', prefix: '', exactQuote: 'x', suffix: '' },
          { file: 'chapters/01.md', role: 'evidence', prefix: '', exactQuote: 'y', suffix: '', range: { from: 100, to: 120 } },
        ],
      }),
    ]
    expect(findOverlappingIssue(issues, 'chapters\\01.md', { from: 110, to: 130 })?.id).toBe('evidence')
  })

  it('does not treat touching ranges or an empty selection as overlap', () => {
    const issues = [issue('a', { range: { from: 10, to: 20 } })]
    expect(findOverlappingIssue(issues, 'chapters/01.md', { from: 20, to: 30 })).toBeNull()
    expect(findOverlappingIssue(issues, 'chapters/01.md', { from: 15, to: 15 })).toBeNull()
  })
})

describe('issueRanges', () => {
  it('returns nothing for an issue that is not decorated in this file', () => {
    expect(issueRanges(issue('a'), 'chapters/01.md')).toEqual([])
  })
})

describe('selectionAnchor', () => {
  it('keeps prefix and suffix inside the paragraph', () => {
    const anchor = selectionAnchor('Earlier paragraph.\nShe turned and', ' swung ', 'across the asphalt.\nNext paragraph.')
    expect(anchor).toEqual({ prefix: 'She turned and', exactQuote: ' swung ', suffix: 'across the asphalt.' })
  })

  it('caps the context length', () => {
    const anchor = selectionAnchor('x'.repeat(200), 'q', 'y'.repeat(200), 10)
    expect(anchor.prefix).toHaveLength(10)
    expect(anchor.suffix).toHaveLength(10)
  })
})

describe('labels', () => {
  it('titles an ad-hoc issue from the note, else from the quote', () => {
    expect(adhocIssueTitle('Too many heckles\nmore detail', 'quote')).toBe('Too many heckles')
    expect(adhocIssueTitle('  ', '  The   runner  knelt ')).toBe('The runner knelt')
    expect(adhocIssueTitle('a'.repeat(80), '', 20)).toHaveLength(20)
  })

  it('labels thread tabs', () => {
    expect(threadTabLabel('general', undefined)).toBe('General')
    expect(threadTabLabel('x', issue('x', { title: 'Generic heckles', priority: 2 }))).toBe('#2 Generic heckles')
    expect(threadTabLabel('x', undefined)).toBe('Issue')
  })

  it('matches issues across differing path prefixes via pathsMatch', () => {
    const iss = issue('i1', { chapter: 'chapters/01.md', range: { from: 10, to: 30 } })
    expect(findOverlappingIssue([iss], '/workspace/chapters/01.md', { from: 15, to: 20 })?.id).toBe('i1')
  })
})
