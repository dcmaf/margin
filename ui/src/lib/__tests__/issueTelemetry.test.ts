import { describe, expect, it } from 'vitest'
import type { AssistLogEntry } from '../../components/AssistTelemetryModal'
import type { ReviewIssue } from '../../stores/reviewIssueStore'
import { computedIssueLog, findRevisionLog, immediateIssueLog, pickIssueLog } from '../issueTelemetry'

function log(partial: Partial<AssistLogEntry> & Pick<AssistLogEntry, 'id' | 'mode'>): AssistLogEntry {
  return { timestamp: '2026-12-01T00:00:00', system_prompt: '', user_prompt: '', output: '', ...partial }
}

function issue(partial: Partial<ReviewIssue> = {}): ReviewIssue {
  return {
    id: 'iss-1', chapter: 'chapters/chapter-5.md', category: 'repetition', diagnosis: '“lamp” appears 6 times.',
    prefix: '', exact_quote: 'the lamp', suffix: '', suggested_replacement: '', status: 'pending',
    runId: 'rev_current', origin: 'review', ...partial,
  }
}

// An old run's refine on chapter 1: the log the popover used to show for every issue
const OTHER_RUN_REFINE = log({
  id: 'old', mode: 'review_refine', session_id: 'rev_old', selected_text: 'Ada counted the boats in chapter one.',
})
const CURRENT_RUN_LOG = log({ id: 'run', mode: 'review_harness', session_id: 'rev_current' })

describe('issue telemetry selection', () => {
  it('never shows a refine log from another issue or run', () => {
    const picked = pickIssueLog(issue(), [OTHER_RUN_REFINE, CURRENT_RUN_LOG], null)
    expect(picked?.id).toBe('run')
  })

  it('returns nothing rather than another run\'s log when the issue\'s run has none', () => {
    expect(pickIssueLog(issue(), [OTHER_RUN_REFINE], null)).toBeNull()
  })

  it('prefers the issue\'s own latest revision in its run', () => {
    const own = [
      log({ id: 'r1', mode: 'review_regenerate', session_id: 'rev_current', selected_text: 'the lamp' }),
      log({ id: 'r2', mode: 'review_refine', session_id: 'rev_current', selected_text: 'the lamp' }),
      log({ id: 'other-quote', mode: 'review_refine', session_id: 'rev_current', selected_text: 'the boats' }),
      log({ id: 'same-quote-old-run', mode: 'review_refine', session_id: 'rev_old', selected_text: 'the lamp' }),
    ]
    expect(findRevisionLog(issue(), own)?.id).toBe('r2')
    expect(pickIssueLog(issue(), [...own, CURRENT_RUN_LOG], null)?.id).toBe('r2')
  })

  it('ignores a stale run log id that belongs to another run', () => {
    const stale = log({ id: 'stale', mode: 'review', session_id: 'rev_old' })
    expect(pickIssueLog(issue(), [stale, CURRENT_RUN_LOG], 'stale')?.id).toBe('run')
  })

  it('gives each computed finding its own entry, with its own passages and no model call', () => {
    const a = issue({
      id: 'mech_a', origin: 'mechanical', title: 'Repeated word: “lamp” ×6',
      anchors: [
        { file: 'chapters/chapter-5.md', prefix: '', exactQuote: 'the lamp', suffix: '' },
        { file: 'chapters/chapter-5.md', prefix: '', exactQuote: 'a lamp', suffix: '' },
      ],
    })
    const b = issue({ id: 'mech_b', origin: 'mechanical', exact_quote: 'the tide', title: 'Repeated word: “tide” ×5' })
    const logA = pickIssueLog(a, [OTHER_RUN_REFINE, CURRENT_RUN_LOG], null)
    const logB = immediateIssueLog(b, null, CURRENT_RUN_LOG)
    expect(logA?.mode).toBe('review_computed')
    expect(logA?.output).toContain('“a lamp”')
    expect(logA?.total_tokens).toBe(0)
    expect(logB?.selected_text).toBe('the tide')
    expect(logB?.id).not.toBe(logA?.id)
    expect(computedIssueLog(a).instruction).toContain('Repeated word')
  })

  it('uses a loaded run log only when it is from the issue\'s run', () => {
    const stale = log({ id: 'stale', mode: 'review', session_id: 'rev_old' })
    expect(immediateIssueLog(issue(), null, stale)).toBeNull()
    expect(immediateIssueLog(issue(), null, CURRENT_RUN_LOG)?.id).toBe('run')
    const own = log({ id: 'own', mode: 'review_refine', session_id: 'rev_current', selected_text: 'the lamp' })
    expect(immediateIssueLog(issue(), own, CURRENT_RUN_LOG)?.id).toBe('own')
  })
})

describe('the log of the call that wrote a suggestion', () => {
  it('is matched by issue id, whatever words the suggestion ended up covering', () => {
    const issue = { id: 'i1', exact_quote: 'new words', chapter: 'c.md', diagnosis: '', runId: 'rev_1', title: '', category: 'style' }
    const log = (issue_id: string) => ({ id: `log-${issue_id}`, mode: 'review_suggest', run_id: 'rev_1', issue_id, selected_text: 'old words' })
    const logs = [log('i1'), log('i2')] as unknown as Parameters<typeof findRevisionLog>[1]
    expect(findRevisionLog(issue, logs)?.id).toBe('log-i1')
  })
})
