import { describe, expect, it } from 'vitest'
import type { ReviewIssue } from '../../stores/reviewIssueStore'
import { isConflictIssue, isMultiLocation, issueLocations, rightAnchorIndex, locationPosition, locationProgress, progressText, stepLocation } from '../issueLocations'
import { issueFromApi } from '../reviewIssueMigration'

const CH = 'chapters/chapter-1.md'

function issue(partial: Partial<ReviewIssue>): ReviewIssue {
  return {
    id: 'i', chapter: CH, category: 'repetition', diagnosis: '', prefix: '', exact_quote: 'lamp', suffix: '',
    suggested_replacement: '', status: 'pending', kind: 'chapter', ...partial,
  }
}

const repetition = issue({
  range: { from: 3, to: 7 },
  anchors: [
    { file: CH, prefix: 'The ', exactQuote: 'lamp', suffix: ' turned', role: 'primary' },
    { file: CH, prefix: 'a ', exactQuote: 'lamp', suffix: ' again', role: 'occurrence', range: null },
    { file: CH, prefix: 'one ', exactQuote: 'lamp', suffix: ' more', role: 'occurrence', range: { from: 40, to: 44 } },
  ],
})

describe('issue locations', () => {
  it('treats occurrences and evidence as locations, but not a passage end or a single span', () => {
    expect(isMultiLocation(repetition)).toBe(true)
    expect(isMultiLocation(issue({ kind: 'span' }))).toBe(false)
    const passage = issue({
      kind: 'passage',
      anchors: [
        { file: CH, prefix: '', exactQuote: 'Start', suffix: '', role: 'primary' },
        { file: CH, prefix: '', exactQuote: 'end.', suffix: '' },
      ],
    })
    expect(isMultiLocation(passage)).toBe(false)
  })

  it('a passage that cites evidence lists the passage and each evidence passage, but not the passage end', () => {
    const passage = issue({
      kind: 'passage', category: 'structure', exact_quote: 'Lena didn\'t look away.',
      range: { from: 10, to: 30 },
      anchors: [
        { file: CH, prefix: '', exactQuote: 'Lena didn\'t look away.', suffix: '', role: 'primary' },
        { file: CH, prefix: '', exactQuote: 'and so it ended.', suffix: '' },
        { file: CH, prefix: '', exactQuote: 'Lena\'s face held.', suffix: '', role: 'evidence', range: { from: 200, to: 217 } },
        { file: 'chapters/chapter-0.md', prefix: '', exactQuote: 'Past the bar.', suffix: '', role: 'evidence' },
      ],
    })
    expect(isMultiLocation(passage)).toBe(true)
    const locs = issueLocations(passage, CH)
    expect(locs.map(l => l.index)).toEqual([0, 2, 3])
    expect(locs.map(l => l.label)).toEqual(['Here', 'Evidence · Here', 'Evidence · chapter-0'])
    expect(locs.map(l => l.state)).toEqual(['open', 'open', 'elsewhere'])
    // Stepping goes passage → evidence → evidence → back to the passage
    expect(stepLocation(locs, 0, 1)?.index).toBe(2)
    expect(stepLocation(locs, 3, 1)?.index).toBe(0)
  })

  it('labels occurrences in order and says which were edited', () => {
    const locs = issueLocations(repetition, CH)
    expect(locs.map(l => l.label)).toEqual(['Occurrence 1', 'Occurrence 2', 'Occurrence 3'])
    expect(locs.map(l => l.state)).toEqual(['open', 'edited', 'open'])
    expect(locs[0]).toMatchObject({ prefix: 'The ', quote: 'lamp', suffix: ' turned' })
  })

  it('marks locations in another file as elsewhere, and labels continuity sides by file', () => {
    const continuity = issue({
      category: 'continuity', kind: 'span', exact_quote: 'twelve moorings', range: { from: 1, to: 16 },
      anchors: [
        { file: CH, prefix: '', exactQuote: 'twelve moorings', suffix: '', role: 'primary' },
        { file: 'lore/harbour.md', prefix: '', exactQuote: 'ten moorings', suffix: '', role: 'evidence' },
      ],
    })
    const locs = issueLocations(continuity, CH)
    expect(locs.map(l => l.label)).toEqual(['Here', 'Evidence · harbour'])
    expect(locs.map(l => l.state)).toEqual(['open', 'elsewhere'])
  })

  it('steps forward and back, wrapping at either end', () => {
    const locs = issueLocations(repetition, CH)
    expect(stepLocation(locs, 0, 1)?.index).toBe(1)
    expect(stepLocation(locs, 2, 1)?.index).toBe(0)
    expect(stepLocation(locs, 0, -1)?.index).toBe(2)
    expect(locationPosition(locs, 9)).toBe(0)
    expect(stepLocation([], 0, 1)).toBeNull()
  })

  it('counts progress: edited and kept are decided, and a count under its threshold is done', () => {
    const kept = issue({
      ...repetition,
      metricInfo: { kind: 'word', count: 6, threshold: 5 },
      anchors: repetition.anchors!.map((a, i) => (i === 2 ? { ...a, kept: true } : a)),
    })
    const locs = issueLocations(kept, CH)
    expect(locs.map(l => l.state)).toEqual(['open', 'edited', 'kept'])
    const p = locationProgress(kept, locs)
    expect(p).toMatchObject({ total: 3, left: 1, kept: 1, edited: 1, uses: 5, threshold: 5, done: false })
    expect(progressText(p)).toBe('1 of 3 left · 5 uses, flagged at 5')

    const fewer = { ...kept, metricInfo: { count: 5, threshold: 5 } }
    const q = locationProgress(fewer, issueLocations(fewer, CH))
    expect(q.done).toBe(true)
    expect(progressText(q)).toBe('1 of 3 left · 4 uses, under the limit of 5')
  })

  it('is done once every location is decided, without a metric', () => {
    const all = issue({ ...repetition, range: null, anchors: repetition.anchors!.map(a => ({ ...a, kept: true })) })
    const p = locationProgress(all, issueLocations(all, CH))
    expect(p).toMatchObject({ left: 0, kept: 3, done: true })
    expect(progressText(p)).toBe('All decided')
  })

  it('reads kept locations and the metric from the backend', () => {
    const loaded = issueFromApi({
      id: 'm', chapter: CH, category: 'repetition', diagnosis: '', exact_quote: 'lamp', status: 'pending', kind: 'chapter',
      metric: { kind: 'word', text: 'lamp', count: 9, threshold: 5 },
      anchors: [
        { file: CH, prefix: '', exact_quote: 'lamp', suffix: '', role: 'primary' },
        { file: CH, prefix: '', exact_quote: 'lamp', suffix: '', role: 'occurrence', kept: true },
      ],
    }, { fallbackFile: CH })
    expect(loaded?.metricInfo).toEqual({ kind: 'word', count: 9, threshold: 5 })
    expect(loaded?.anchors?.map(a => a.kept ?? false)).toEqual([false, true])
  })

  it('asks which side is right only for conflicts with evidence, and counts the right side as decided', () => {
    const anchors = [
      { file: CH, prefix: '', exactQuote: 'She slept until four', suffix: '', role: 'primary' as const, range: { from: 1, to: 21 } },
      { file: CH, prefix: '', exactQuote: "I didn't sleep", suffix: '', role: 'evidence' as const, range: { from: 60, to: 74 } },
      { file: 'characters/ada.md', prefix: '', exactQuote: 'She never sleeps past dawn.', suffix: '', role: 'evidence' as const },
    ]
    const conflict = issue({ kind: 'span', category: 'continuity', anchors, range: { from: 1, to: 21 } })
    expect(isConflictIssue(conflict)).toBe(true)
    expect(isConflictIssue({ ...conflict, category: 'telling' })).toBe(false)
    expect(isConflictIssue(issue({ kind: 'span', category: 'continuity' }))).toBe(false)
    expect(isConflictIssue({ ...conflict, category: 'point-of-view' })).toBe(true)
    expect(rightAnchorIndex(conflict)).toBeNull()

    const chosen = { ...conflict, anchors: anchors.map((a, i) => (i === 1 ? { ...a, right: true, kept: true } : a)) }
    expect(rightAnchorIndex(chosen)).toBe(1)
    const locs = issueLocations(chosen, CH)
    expect(locs.map(l => l.state)).toEqual(['open', 'right', 'elsewhere'])
    expect(locationProgress(chosen, locs)).toMatchObject({ left: 2, kept: 1, done: false })
  })

  it('reads and writes the right flag with the run', () => {
    const parsed = issueFromApi({
      id: 'c', chapter: CH, category: 'continuity', diagnosis: '', exact_quote: 'x', status: 'pending',
      anchors: [{ file: CH, prefix: '', exact_quote: 'x', suffix: '', role: 'primary', right: true, kept: true }],
    })
    expect(parsed?.anchors?.[0]).toMatchObject({ right: true, kept: true })
  })
})
