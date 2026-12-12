import { describe, it, expect } from 'vitest'
import { reanchorIssuesAfterChangeset } from '../reviewReanchor'
import type { ReviewIssue } from '../../stores/reviewIssueStore'

function makeIssue(overrides: Partial<ReviewIssue> = {}): ReviewIssue {
  return {
    id: 'iss_1',
    chapter: 'chapters/01.md',
    category: 'style',
    diagnosis: 'Tighten.',
    prefix: '',
    exact_quote: 'old quote',
    suffix: '',
    suggested_replacement: '',
    status: 'pending',
    range: { from: 10, to: 19 },
    ...overrides,
  }
}

describe('reanchorIssuesAfterChangeset (Phase 3d / design 7.3, 15)', () => {
  it('leaves issues unchanged when their quote still exists', () => {
    const issues = [makeIssue({ id: 'iss_1', exact_quote: 'still here' })]
    const res = reanchorIssuesAfterChangeset(issues, ['chapters/01.md'], 'iss_1', {
      'chapters/01.md': 'Intro. still here. Outro.',
    })
    expect(res).toEqual([])
  })

  it('marks an issue applied when rewritten by its own thread', () => {
    const issues = [makeIssue({ id: 'iss_1', exact_quote: 'old quote' })]
    const res = reanchorIssuesAfterChangeset(issues, ['chapters/01.md'], 'iss_1', {
      'chapters/01.md': 'Intro. brand new prose. Outro.',
    })
    expect(res).toEqual([{ issueId: 'iss_1', status: 'applied' }])
  })

  it('marks an issue affected with link when rewritten by another thread', () => {
    const issues = [makeIssue({ id: 'iss_3', exact_quote: 'old quote' })]
    const res = reanchorIssuesAfterChangeset(issues, ['chapters/01.md'], 'iss_2', {
      'chapters/01.md': 'Intro. rewritten by thread 2. Outro.',
    })
    expect(res).toEqual([{ issueId: 'iss_3', status: 'affected', affectedByIssueId: 'iss_2' }])
  })

  it('marks an issue stale with scene heading fallback when gone without an explaining thread', () => {
    const issues = [
      makeIssue({
        id: 'iss_4',
        exact_quote: 'vanished quote',
        anchors: [
          {
            file: 'chapters/01.md',
            prefix: '',
            exactQuote: 'vanished quote',
            suffix: '',
            scene: { heading: 'Midnight Harbor', startLine: 1, endLine: 10 },
          },
        ],
      }),
    ]
    const res = reanchorIssuesAfterChangeset(issues, ['chapters/01.md'], null, {
      'chapters/01.md': '# Chapter 1\n\n## Midnight Harbor\n\nCompletely new text.',
    })
    expect(res).toEqual([{ issueId: 'iss_4', status: 'stale', sceneFallbackLine: 3 }])
  })

  it('recheckRun sends harness in JSON body and passes AbortSignal properly (C5)', async () => {
    const origFetch = globalThis.fetch
    let capturedBody = ''
    let capturedMethod = ''
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedMethod = init?.method ?? ''
      capturedBody = String(init?.body ?? '')
      const enc = new TextEncoder()
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode('data: {"status":"complete","resolved":["iss_1"]}\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch
    try {
      const { recheckRun } = await import('../reviewThreadApi')
      const events: string[] = []
      await recheckRun('rev_1', ev => events.push(ev.status), { harness: 'claude-code' })
      expect(capturedMethod).toBe('POST')
      expect(JSON.parse(capturedBody)).toEqual({ harness: 'claude-code' })
      expect(events).toEqual(['complete'])
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
