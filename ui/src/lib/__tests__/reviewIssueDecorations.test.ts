import { describe, it, expect } from 'vitest'
import {
  anchorStyleFor,
  collectTrackedAnchors,
  computeDecorationSpecs,
  displayStatus,
  type InlineDecorationSpec,
  type TrackedAnchor,
} from '../reviewIssueDecorations'
import type { ReviewIssue } from '../../stores/reviewIssueStore'

const FILE = 'chapters/02-call.md'
const DOC_SIZE = 500

function issue(partial: Partial<ReviewIssue> & { id: string }): ReviewIssue {
  return {
    chapter: FILE,
    category: 'style',
    diagnosis: '',
    prefix: '',
    exact_quote: 'q',
    suffix: '',
    suggested_replacement: 'r',
    status: 'pending',
    ...partial,
  }
}

const span = issue({ id: 'span', range: { from: 10, to: 20 } })

const repetition = issue({
  id: 'rep',
  kind: 'chapter',
  category: 'repetition',
  range: { from: 30, to: 35 },
  anchors: [
    { file: FILE, prefix: '', exactQuote: 'phone', suffix: '', role: 'occurrence' },
    { file: FILE, prefix: '', exactQuote: 'phone', suffix: '', role: 'occurrence', range: { from: 60, to: 65 } },
    { file: FILE, prefix: '', exactQuote: 'phone', suffix: '', role: 'occurrence', range: null },
    { file: 'chapters/09-other.md', prefix: '', exactQuote: 'phone', suffix: '', role: 'occurrence', range: { from: 1, to: 6 } },
  ],
})

const passage = issue({
  id: 'pas',
  kind: 'passage',
  category: 'craft',
  range: { from: 100, to: 120 },
  anchors: [
    { file: FILE, prefix: '', exactQuote: 'First sentence.', suffix: '', role: 'primary' },
    { file: FILE, prefix: '', exactQuote: 'Last sentence.', suffix: '', role: 'primary', range: { from: 180, to: 200 } },
  ],
})

const inline = (specs: ReturnType<typeof computeDecorationSpecs>) =>
  specs.filter((s): s is InlineDecorationSpec => s.type === 'inline')

describe('collectTrackedAnchors', () => {
  it('tracks every resolved anchor in the open file, and only those', () => {
    const anchors = collectTrackedAnchors([span, repetition], FILE, DOC_SIZE)
    expect(anchors.map(a => `${a.id}:${a.index}`)).toEqual(['span:0', 'rep:0', 'rep:1'])
    expect(anchors.find(a => a.id === 'rep')?.style).toBe('occurrence')
  })

  it('skips held and stale issues, and anchors past the end of the document', () => {
    const held = { ...span, id: 'held', placement: 'held' as const }
    const stale = { ...span, id: 'stale', status: 'stale' as const }
    const beyond = { ...span, id: 'beyond', range: { from: 490, to: 510 } }
    expect(collectTrackedAnchors([held, stale, beyond], FILE, DOC_SIZE)).toEqual([])
  })

  it('returns nothing without an open file', () => {
    expect(collectTrackedAnchors([span], null, DOC_SIZE)).toEqual([])
  })
})

describe('computeDecorationSpecs', () => {
  const anchors = collectTrackedAnchors([span, repetition, passage], FILE, DOC_SIZE)

  it('keeps the Phase 1 span highlight unchanged', () => {
    const spec = inline(computeDecorationSpecs(anchors, null, {}, DOC_SIZE)).find(s => s.attrs['data-review-id'] === 'span')!
    expect(spec).toMatchObject({ from: 10, to: 20 })
    expect(spec.attrs.class).toBe('margin-review-highlight pending')
    expect(spec.attrs.title).toBe('Review feedback (style) — click to view')
  })

  it('underlines occurrences and washes a passage between its first and last anchor', () => {
    const specs = inline(computeDecorationSpecs(anchors, null, {}, DOC_SIZE))
    const rep = specs.filter(s => s.attrs['data-review-id'] === 'rep')
    expect(rep.map(s => [s.from, s.to])).toEqual([[30, 35], [60, 65]])
    expect(rep.every(s => s.attrs.class.startsWith('margin-review-occurrence'))).toBe(true)
    const pas = specs.filter(s => s.attrs['data-review-id'] === 'pas')
    expect(pas).toHaveLength(1)
    expect(pas[0]).toMatchObject({ from: 100, to: 200 })
    expect(pas[0].attrs.class).toBe('margin-review-passage pending')
  })

  it('marks every anchor of the selected issue active', () => {
    const specs = inline(computeDecorationSpecs(anchors, 'rep', {}, DOC_SIZE))
    const classes = specs.filter(s => s.attrs['data-review-id'] === 'rep').map(s => s.attrs.class)
    expect(classes).toEqual(['margin-review-occurrence pending active current', 'margin-review-occurrence pending active'])
    expect(specs.find(s => s.attrs['data-review-id'] === 'span')?.attrs.class).not.toContain('active')
  })

  it('marks only the location the navigator is on as current', () => {
    const specs = inline(computeDecorationSpecs(anchors, 'rep', {}, DOC_SIZE, 1))
    const current = specs.filter(s => s.attrs.class.includes('current'))
    expect(current.map(s => [s.attrs['data-review-id'], s.attrs['data-anchor-index']])).toEqual([['rep', '1']])
  })

  it('adds one revision badge per issue, hidden while the issue is open', () => {
    const badges = computeDecorationSpecs(anchors, null, { rep: 'regenerate' }, DOC_SIZE).filter(s => s.type === 'badge')
    expect(badges).toEqual([
      expect.objectContaining({ issueId: 'rep', pos: 35, key: 'review-badge-rep-regenerate' }),
    ])
    expect(computeDecorationSpecs(anchors, 'rep', { rep: 'regenerate' }, DOC_SIZE).some(s => s.type === 'badge')).toBe(false)
  })

  it('drops anchors that no longer fit the document', () => {
    const shrunk: TrackedAnchor[] = anchors.map(a => ({ ...a }))
    expect(computeDecorationSpecs(shrunk, null, {}, 40).map(s => (s.type === 'inline' ? s.attrs['data-review-id'] : s.issueId))).toEqual([
      'span',
      'rep',
    ])
  })
})

describe('closed issues', () => {
  const applied = { ...span, id: 'applied', status: 'applied' as const }
  const resolvedRep = { ...repetition, id: 'rep-done', status: 'resolved' as const }
  const dismissed = { ...span, id: 'dismissed', status: 'dismissed' as const, range: { from: 70, to: 80 } }
  const anchors = collectTrackedAnchors([applied, resolvedRep, dismissed, passage], FILE, DOC_SIZE)
  const drawn = (selected: string | null) =>
    [...new Set(computeDecorationSpecs(anchors, selected, { applied: 'regenerate' }, DOC_SIZE).map(s =>
      s.type === 'inline' ? s.attrs['data-review-id'] : s.issueId,
    ))]

  it('are still tracked, so Revert and Reopen find their text', () => {
    expect(new Set(anchors.map(a => a.id))).toEqual(new Set(['applied', 'rep-done', 'dismissed', 'pas']))
  })

  it('draw nothing (no highlight, underline or badge) unless open', () => {
    expect(drawn(null)).toEqual(['pas'])
  })

  it('draw only the open one, with every location of a repetition', () => {
    expect(drawn('rep-done')).toEqual(['rep-done', 'pas'])
    const rep = inline(computeDecorationSpecs(anchors, 'rep-done', {}, DOC_SIZE)).filter(s => s.attrs['data-review-id'] === 'rep-done')
    expect(rep.map(s => [s.from, s.to])).toEqual([[30, 35], [60, 65]])
    expect(drawn('applied')).toEqual(['applied', 'pas'])
  })

  it('mark resolved and dismissed anchors closed; applied ones stay revertible', () => {
    const closed = anchors.filter(a => a.closed).map(a => a.id)
    expect(new Set(closed)).toEqual(new Set(['rep-done', 'dismissed']))
  })
})

describe('style and status mapping', () => {
  it('chooses the anchor style from role and kind', () => {
    expect(anchorStyleFor(undefined, undefined)).toBe('span')
    expect(anchorStyleFor('passage', 'primary')).toBe('passage')
    expect(anchorStyleFor('chapter', 'occurrence')).toBe('occurrence')
    expect(anchorStyleFor('span', 'evidence')).toBe('occurrence')
  })

  it('maps issue statuses to the three highlight states', () => {
    expect(displayStatus('resolved')).toBe('applied')
    expect(displayStatus('dismissed')).toBe('dismissed')
    expect(displayStatus('in_discussion')).toBe('pending')
    expect(displayStatus('affected')).toBe('pending')
  })
})

describe('a passage that cites evidence', () => {
  const passage: ReviewIssue = {
    id: 'p1', chapter: 'chapters/c.md', category: 'structure', diagnosis: '', prefix: '', exact_quote: 'Start.',
    suffix: '', suggested_replacement: '', status: 'pending', kind: 'passage', range: { from: 1, to: 7 },
    anchors: [
      { file: 'chapters/c.md', prefix: '', exactQuote: 'Start.', suffix: '', role: 'primary' },
      { file: 'chapters/c.md', prefix: '', exactQuote: 'End.', suffix: '', range: { from: 20, to: 24 } },
      { file: 'chapters/c.md', prefix: '', exactQuote: 'Cited.', suffix: '', role: 'evidence', range: { from: 40, to: 46 } },
    ],
  }

  it('draws the evidence location the navigator is on stronger, and keeps the passage single for staleness', () => {
    const anchors = collectTrackedAnchors([passage], 'chapters/c.md', 100)
    expect(anchors.every(a => a.navigable && !a.multi)).toBe(true)
    const specs = computeDecorationSpecs(anchors, 'p1', {}, 100, 2)
    const current = specs.filter(s => s.type === 'inline' && s.attrs.class.includes(' current'))
    expect(current.map(s => (s.type === 'inline' ? s.from : -1))).toEqual([40])
  })
})

