import { describe, expect, it } from 'vitest'
import type { IssueAnchor, ReviewIssue } from '../../stores/reviewIssueStore'
import { suggestFixPrompt } from '../threadSuggestPrompt'

const CH = 'chapters/01.md'

function issue(partial: Partial<ReviewIssue>): ReviewIssue {
  return {
    id: 'i', chapter: CH, category: 'repetition', diagnosis: '', prefix: '', exact_quote: 'lamp', suffix: '',
    suggested_replacement: '', status: 'pending', kind: 'chapter', ...partial,
  }
}

const uses: IssueAnchor[] = [
  { file: CH, prefix: 'The ', exactQuote: 'lamp', suffix: ' turned', role: 'primary', range: null },
  { file: CH, prefix: 'Ada lit a ', exactQuote: 'lamp', suffix: ' again', role: 'occurrence', range: { from: 30, to: 34 }, kept: true },
  { file: CH, prefix: 'one ', exactQuote: 'lamp', suffix: ' more', role: 'occurrence', range: { from: 50, to: 54 } },
]

describe('suggest-a-fix prompt', () => {
  it('asks which uses of a repeated word to keep, lists them with my decisions and the limit', () => {
    const text = suggestFixPrompt(issue({ range: { from: 3, to: 7 }, anchors: uses, metricInfo: { kind: 'word', count: 3, threshold: 3 } }), CH)
    expect(text).toContain('Suggest how to resolve this repetition. It is flagged at 3 uses, so leave fewer than that.')
    expect(text).toContain('Say which uses to keep')
    expect(text).toContain('1. Occurrence 1: …The [lamp] turned…')
    expect(text).toContain('2. Occurrence 2: …Ada lit a [lamp] again… (I am keeping this one)')
    expect(text).toContain('3. Occurrence 3: …one [lamp] more…')
  })

  it('asks which side of a conflict is right, or to fix the other side once I have chosen', () => {
    const anchors: IssueAnchor[] = [
      { file: CH, prefix: '', exactQuote: 'She slept until four', suffix: '', role: 'primary' },
      { file: 'characters/ada.md', prefix: '', exactQuote: 'She never sleeps past dawn.', suffix: '', role: 'evidence' },
    ]
    const conflict = issue({ kind: 'span', category: 'continuity', anchors, range: { from: 1, to: 21 } })
    const open = suggestFixPrompt(conflict, CH)
    expect(open).toContain('Say which passage is right')
    expect(open).toContain('2. Evidence · ada (in characters/ada.md): [She never sleeps past dawn.]')

    const chosen = suggestFixPrompt({ ...conflict, anchors: [anchors[0], { ...anchors[1], right: true, kept: true }] }, CH)
    expect(chosen).toContain('I have said which passage is right')
    expect(chosen).toContain('(I say this one is right)')
  })

  it('asks for a replacement and one alternative for a single passage', () => {
    const text = suggestFixPrompt(issue({ kind: 'span', category: 'telling', exact_quote: 'She felt  sad.' }), CH)
    expect(text).toBe('Suggest how to resolve this issue. Give the replacement text for “She felt sad.”, with a sentence on why it works. If there is a genuinely different way to fix it, give that as one alternative.')
  })

  it('for a passage that cites evidence, lists the passages and asks what to change, not which uses to keep', () => {
    const text = suggestFixPrompt(issue({
      kind: 'passage', category: 'structure', exact_quote: 'Lena did not look away.',
      anchors: [
        { file: CH, prefix: '', exactQuote: 'Lena did not look away.', suffix: '', role: 'primary' },
        { file: CH, prefix: '', exactQuote: 'and it ended.', suffix: '' },
        { file: CH, prefix: '', exactQuote: 'Her face held.', suffix: '', role: 'evidence' },
      ],
    }), CH)
    expect(text).toContain('the others are what the review cites in support')
    expect(text).toContain('1. Here: [Lena did not look away.]')
    expect(text).toContain('2. Evidence · Here: [Her face held.]')
    expect(text).not.toContain('and it ended.')
    expect(text).not.toContain('repetition')
  })

  it('does not state that a passage was edited when it only could not be found', () => {
    const text = suggestFixPrompt(issue({ anchors: uses, range: null }), CH)
    expect(text).toContain('1. Occurrence 1: …The [lamp] turned… (not found as quoted, so I may have edited it: check the file)')
    expect(text).not.toContain('already edited')
  })

  it('caps a long list of uses', () => {
    const many = Array.from({ length: 35 }, (_, i) => ({ file: CH, prefix: `p${i} `, exactQuote: 'lamp', suffix: '', role: (i ? 'occurrence' : 'primary') as 'primary' | 'occurrence' }))
    const text = suggestFixPrompt(issue({ anchors: many }), CH)
    expect(text).toContain('30. Occurrence 30')
    expect(text).not.toContain('31. Occurrence 31')
    expect(text).toContain('(5 more not listed)')
  })
})
