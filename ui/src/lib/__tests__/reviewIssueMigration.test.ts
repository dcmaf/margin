import { describe, it, expect } from 'vitest'
import {
  anchorRange,
  canAcceptIssue,
  anchorToApi,
  issueAnchors,
  issueFromApi,
  migrateStoredIssues,
  normalizeIssue,
  pathsMatch,
  withPrimarySpan,
  withRenamedFile,
  withReviewAlternatives,
} from '../reviewIssueMigration'
import type { ReviewIssue } from '../../stores/reviewIssueStore'

// Synthetic fixtures only
const legacyStored = {
  id: 'iss-legacy',
  chapter: 'chapters/01-arrival.md',
  category: 'continuity',
  diagnosis: 'Clock time drifts.',
  prefix: 'She came at ',
  exact_quote: 'nine',
  suffix: ' sharp.',
  suggested_replacement: 'ten',
  status: 'applied',
  range: { from: 13, to: 17 },
  history: [
    { suggested_replacement: 'ten', prefix: 'She came at ', exact_quote: 'nine', suffix: ' sharp.', source: 'original' },
    { suggested_replacement: 'eleven', prefix: 'She came at ', exact_quote: 'nine', suffix: ' sharp.', source: 'regenerate' },
  ],
  historyIndex: 1,
}

const apiIssue = {
  id: 'iss_3f2a',
  run_id: 'rev_abc',
  kind: 'chapter',
  title: 'Repeated word: phone',
  group: 'Repetition',
  category: 'repetition',
  severity: 'major',
  priority: 2,
  diagnosis: 'phone ×3',
  anchors: [
    { file: 'chapters/02-call.md', prefix: 'her ', exact_quote: 'phone', suffix: ' rang', role: 'occurrence', offset: 40 },
    {
      file: 'chapters/02-call.md',
      prefix: 'the ',
      exact_quote: 'phone',
      suffix: ' again',
      role: 'occurrence',
      scene: { heading: 'Night', start_line: 3, end_line: 9 },
    },
  ],
  suggestion_note: 'Vary or cut most of these.',
  status: 'pending',
  placement: 'held',
  origin: 'mechanical',
  merged_ids: ['iss_a', 'iss_b'],
  held_reason: 'below severity',
}

describe('normalizeIssue: legacy issues', () => {
  it('turns a stored legacy issue into a span issue with one primary anchor', () => {
    const [issue] = migrateStoredIssues([legacyStored])
    expect(issue.kind).toBe('span')
    expect(issue.placement).toBe('queue')
    expect(issue.origin).toBe('review')
    expect(issue.runId).toBeNull()
    expect(issue.anchors).toEqual([
      { file: 'chapters/01-arrival.md', prefix: 'She came at ', exactQuote: 'nine', suffix: ' sharp.', role: 'primary' },
    ])
  })

  it('keeps the legacy mirror fields, status, range and history for the popover paths', () => {
    const [issue] = migrateStoredIssues([legacyStored])
    expect(issue.chapter).toBe('chapters/01-arrival.md')
    expect(issue.prefix).toBe('She came at ')
    expect(issue.exact_quote).toBe('nine')
    expect(issue.suffix).toBe(' sharp.')
    expect(issue.suggested_replacement).toBe('ten')
    expect(issue.status).toBe('applied')
    expect(issue.range).toEqual({ from: 13, to: 17 })
    expect(issue.history).toHaveLength(2)
    expect(issue.historyIndex).toBe(1)
  })

  it('drops malformed entries, keeps the rest and fills missing ids', () => {
    const issues = migrateStoredIssues([null, 'junk', { ...legacyStored, id: undefined }, legacyStored])
    expect(issues.map(i => i.id)).toEqual(['issue-restored-2', 'iss-legacy'])
  })

  it('returns an empty list for a payload that is not an array', () => {
    expect(migrateStoredIssues(undefined)).toEqual([])
    expect(migrateStoredIssues({ issues: [] })).toEqual([])
  })

  it('falls back to pending for an unknown status', () => {
    expect(normalizeIssue({ ...legacyStored, status: 'weird' })?.status).toBe('pending')
  })
})

describe('issueFromApi: Phase 3 JSON', () => {
  it('maps snake_case fields to camelCase', () => {
    const issue = issueFromApi(apiIssue)!
    expect(issue.runId).toBe('rev_abc')
    expect(issue.kind).toBe('chapter')
    expect(issue.title).toBe('Repeated word: phone')
    expect(issue.group).toBe('Repetition')
    expect(issue.severity).toBe('major')
    expect(issue.priority).toBe(2)
    expect(issue.suggestionNote).toBe('Vary or cut most of these.')
    expect(issue.placement).toBe('held')
    expect(issue.origin).toBe('mechanical')
    expect(issue.mergedIds).toEqual(['iss_a', 'iss_b'])
    expect(issue.heldReason).toBe('below severity')
    expect(issue.anchors?.[1].scene).toEqual({ heading: 'Night', startLine: 3, endLine: 9 })
    expect(issue.anchors?.[0].offset).toBe(40)
  })

  it('fills the legacy mirror from anchors[0] when the payload has none', () => {
    const issue = issueFromApi(apiIssue)!
    expect(issue.chapter).toBe('chapters/02-call.md')
    expect(issue.prefix).toBe('her ')
    expect(issue.exact_quote).toBe('phone')
    expect(issue.suffix).toBe(' rang')
    expect(issue.suggested_replacement).toBe('')
  })

  it('uses the fallback file and run id for old SSE payloads', () => {
    const issue = issueFromApi(
      { id: 'x', category: 'style', exact_quote: 'q', prefix: '', suffix: '', diagnosis: 'd', suggested_replacement: 'r' },
      { fallbackFile: 'chapters/03.md', fallbackRunId: 'rev_live' }
    )!
    expect(issue.chapter).toBe('chapters/03.md')
    expect(issue.anchors?.[0].file).toBe('chapters/03.md')
    expect(issue.runId).toBe('rev_live')
  })

  it('seeds history from alternatives', () => {
    const issue = issueFromApi({
      ...legacyStored,
      history: undefined,
      alternatives: [{ suggested_replacement: 'at ten', exact_quote: 'nine', prefix: '', suffix: '' }],
    })!
    expect(issue.history?.map(v => v.source)).toEqual(['original', 'alternative'])
    expect(issue.historyIndex).toBe(0)
  })

  describe('an empty first version saved before the first suggestion was written', () => {
    const version = (text: string, source: string, quote = 'nine') => ({ suggested_replacement: text, exact_quote: quote, prefix: '', suffix: '', source })
    const load = (history: unknown[], index: number, text: string) =>
      issueFromApi({ ...apiIssue, suggested_replacement: text, history, history_index: index })!

    it('is dropped, and the suggestion shown stays the same', () => {
      const issue = load([version('', 'original'), version('at ten', 'regenerate'), version('by ten', 'refine')], 2, 'by ten')
      expect(issue.history?.map(v => v.suggested_replacement)).toEqual(['at ten', 'by ten'])
      expect(issue.historyIndex).toBe(1)
      expect(issue.suggested_replacement).toBe('by ten')
    })

    it('gives way to the written suggestion when the author had stepped back to it', () => {
      const issue = load([version('', 'original'), version('at ten', 'regenerate', 'wider nine')], 0, '')
      expect(issue.history).toHaveLength(1)
      expect(issue.historyIndex).toBe(0)
      expect(issue.suggested_replacement).toBe('at ten')
      expect(issue.exact_quote).toBe('wider nine')
      expect(issue.anchors?.[0].exactQuote).toBe('wider nine')
    })

    it('leaves a real original, and a later suggestion cleared by hand, alone', () => {
      const issue = load([version('at nine', 'original'), version('', 'regenerate')], 1, '')
      expect(issue.history).toHaveLength(2)
      expect(issue.historyIndex).toBe(1)
    })
  })

  it('round-trips anchors back to snake_case without the resolved range', () => {
    const issue = issueFromApi(apiIssue)!
    const out = anchorToApi({ ...issue.anchors![1], range: { from: 1, to: 2 } })
    expect(out).toEqual({
      file: 'chapters/02-call.md',
      prefix: 'the ',
      exact_quote: 'phone',
      suffix: ' again',
      scene: { heading: 'Night', start_line: 3, end_line: 9 },
      role: 'occurrence',
    })
  })
})

describe('anchor helpers', () => {
  const bare: ReviewIssue = {
    id: 'b',
    chapter: 'chapters/a.md',
    category: 'style',
    diagnosis: '',
    prefix: 'p',
    exact_quote: 'q',
    suffix: 's',
    suggested_replacement: 'r',
    status: 'pending',
    range: { from: 1, to: 2 },
  }

  it('derives a primary anchor for issues without anchors', () => {
    expect(issueAnchors(bare)).toEqual([{ file: 'chapters/a.md', prefix: 'p', exactQuote: 'q', suffix: 's', role: 'primary' }])
  })

  it('reads the primary range from the legacy field and others from their anchor', () => {
    const issue: ReviewIssue = {
      ...bare,
      anchors: [
        { file: 'chapters/a.md', prefix: 'p', exactQuote: 'q', suffix: 's' },
        { file: 'chapters/a.md', prefix: '', exactQuote: 'q', suffix: '', range: { from: 8, to: 9 } },
      ],
    }
    expect(anchorRange(issue, 0)).toEqual({ from: 1, to: 2 })
    expect(anchorRange(issue, 1)).toEqual({ from: 8, to: 9 })
  })

  it('moves the legacy span and anchors[0] together', () => {
    const issue = normalizeIssue(legacyStored)!
    const moved = withPrimarySpan(issue, { prefix: 'A ', exact_quote: 'B', suffix: ' C' })
    expect(moved.exact_quote).toBe('B')
    expect(moved.anchors?.[0]).toMatchObject({ prefix: 'A ', exactQuote: 'B', suffix: ' C' })
  })

  it('renames anchors and chapter together, and reports no change for other files', () => {
    const issue = normalizeIssue(legacyStored)!
    const renamed = withRenamedFile(issue, 'chapters/01-arrival.md', 'chapters/01-new.md')!
    expect(renamed.chapter).toBe('chapters/01-new.md')
    expect(renamed.anchors?.[0].file).toBe('chapters/01-new.md')
    expect(withRenamedFile(issue, 'chapters/99.md', 'chapters/100.md')).toBeNull()
  })

  it('matches paths by suffix and separator, never on empty paths', () => {
    expect(pathsMatch('chapters\\01.md', 'chapters/01.md')).toBe(true)
    expect(pathsMatch('ws/chapters/01.md', 'chapters/01.md')).toBe(true)
    expect(pathsMatch('', 'chapters/01.md')).toBe(false)
  })

  it('ignores alternatives that are not suggestions', () => {
    const issue = normalizeIssue(legacyStored)!
    expect(withReviewAlternatives({ ...issue, history: undefined }, [{ nope: 1 }, null])).toEqual({ ...issue, history: undefined })
  })
})

describe('canAcceptIssue', () => {
  it('needs a non-blank replacement, for span issues too (B1)', () => {
    expect(canAcceptIssue({ suggested_replacement: 'A better line.' })).toBe(true)
    expect(canAcceptIssue({ suggested_replacement: '' })).toBe(false)
    expect(canAcceptIssue({ suggested_replacement: '   \n' })).toBe(false)
  })
})
