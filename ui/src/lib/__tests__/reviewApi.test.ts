import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  capabilitiesFromApi,
  getRun,
  issuePatchToApi,
  listTemplates,
  parseSSEBody,
  patchIssue,
  promoteHeld,
  renderRequestToApi,
  ReviewApiError,
  ReviewNotImplementedError,
  runListItemFromApi,
  runTelemetryFromApi,
  templateListFromApi,
} from '../reviewApi'

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

describe('reviewApi mapping', () => {
  it('maps the template list, with availability and sections', () => {
    const list = templateListFromApi({
      tier: 'windowed',
      templates: [
        {
          id: 'line-edit',
          name: 'Line edit',
          description: 'd',
          source: 'workspace',
          applies_to: 'chapters',
          output: 'letter+issues',
          hash: 'abc123',
          defaults: { show: 12, min_severity: 'major', depth: 'quick' },
          sections: [
            { key: 'ai_patterns', label: 'AI patterns', to: 'issues', kind: 'span', mechanical: false, weight: 2 },
            { key: 'top', to: 'priority' },
            { label: 'no key' },
          ],
          availability: { status: 'adapted', reason: 'Windowed context', notes: ['n1'] },
          warnings: ['w1'],
        },
        { name: 'missing id' },
      ],
    })
    expect(list.tier).toBe('windowed')
    expect(list.templates).toHaveLength(1)
    const t = list.templates[0]
    expect(t.source).toBe('workspace')
    expect(t.output).toBe('letter+issues')
    expect(t.hash).toBe('abc123')
    expect(t.defaults).toEqual({ show: 12, minSeverity: 'major', depth: 'quick' })
    expect(t.sections.map(s => s.key)).toEqual(['ai_patterns', 'top'])
    expect(t.sections[1]).toMatchObject({ label: 'top', to: 'priority', mechanical: false, weight: 1 })
    expect(t.availability).toEqual({ status: 'adapted', reason: 'Windowed context', notes: ['n1'] })
  })

  it('maps the capability profile', () => {
    const p = capabilitiesFromApi({
      mode: 'endpoint',
      endpoint: 'LM Studio (test-model)',
      context_window: 16384,
      thinking: true,
      budget_tokens: 9100,
      chapter_tokens: 5200,
      tier: 'windowed',
      features: { threads: 'adapted' },
      notes: ['Reference chapters are summarized.'],
      harness: 'none',
    })
    expect(p).toEqual({
      mode: 'endpoint',
      endpoint: 'LM Studio (test-model)',
      contextWindow: 16384,
      thinking: true,
      budgetTokens: 9100,
      chapterTokens: 5200,
      tier: 'windowed',
      features: { threads: 'adapted' },
      notes: ['Reference chapters are summarized.'],
      harness: 'none',
    })
  })

  it('maps run list items and telemetry', () => {
    expect(
      runListItemFromApi({
        run_id: 'rev_1',
        template_id: 'line-edit',
        template_name: 'Line edit',
        target: 'chapters/01.md',
        created_at: '2026-01-01T00:00:00Z',
        tier: 'agent',
        counts: { presented: 12, held: 9, open: 4 },
      })
    ).toEqual({
      runId: 'rev_1',
      templateId: 'line-edit',
      templateName: 'Line edit',
      target: 'chapters/01.md',
      createdAt: '2026-01-01T00:00:00Z',
      tier: 'agent',
      counts: { presented: 12, held: 9, open: 4 },
    })
    const t = runTelemetryFromApi({
      tier: 'chunked',
      template: { id: 'line-edit', source: 'app', hash: 'h' },
      notes: ['n'],
      funnel: { found: 30, deduped: 25, presented: 12, held: 13, below_severity: 4 },
      stages: [
        { stage: 'triage', calls: 3, prompt_tokens: 900, completion_tokens: 120, duration_s: 4.5, guard_trips: [{ reason: 'loop', retried: true, salvaged: false }] },
      ],
      log_ids: ['log_1'],
    })
    expect(t.funnel).toEqual({ found: 30, deduped: 25, presented: 12, held: 13, belowSeverity: 4 })
    expect(t.stages[0]).toEqual({
      stage: 'triage',
      calls: 3,
      promptTokens: 900,
      completionTokens: 120,
      durationS: 4.5,
      guardTrips: [{ reason: 'loop', retried: true, salvaged: false }],
    })
    expect(t.logIds).toEqual(['log_1'])
  })

  it('maps requests and patches to snake_case', () => {
    expect(
      renderRequestToApi({
        harness: 'none',
        templateId: 'line-edit',
        targetFile: 'chapters/01.md',
        authorFocus: 'timeline',
        scope: { kind: 'scenes', selectionText: null, sceneIndexes: [0, 2] },
        focusSections: ['craft'],
      })
    ).toEqual({
      template_id: 'line-edit',
      target_file: 'chapters/01.md',
      author_focus: 'timeline',
      scope: { kind: 'scenes', selection_text: null, scene_indexes: [0, 2] },
      focus_sections: ['craft'],
      harness: 'none',
    })
    expect(
      issuePatchToApi({
        status: 'applied',
        suggestedReplacement: 'x',
        historyIndex: 1,
        anchors: [{ file: 'f.md', prefix: 'a', exactQuote: 'b', suffix: 'c', range: { from: 1, to: 2 } }],
      })
    ).toEqual({
      status: 'applied',
      suggested_replacement: 'x',
      history_index: 1,
      anchors: [{ file: 'f.md', prefix: 'a', exact_quote: 'b', suffix: 'c' }],
    })
  })

  it('parses SSE bodies and skips malformed lines', () => {
    const events = parseSSEBody('data: {"status":"issues","issues":[]}\n\ndata: {oops\n\ndata: {"status":"complete"}\n')
    expect(events.map(e => e.status)).toEqual(['issues', 'complete'])
  })
})

describe('reviewApi transport', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('sends every request with an abort signal and the harness query', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ templates: [], tier: null }))
    globalThis.fetch = fetchMock
    await listTemplates('chapters/01 a.md', undefined, 'none')
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toContain('/api/assist/review/templates?file=chapters%2F01%20a.md&harness=none')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('loads a run, splitting queue and held issues', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse({
        run: { run_id: 'rev_1', target: 'chapters/01.md', tier: 'agent', notes: ['n'], harness: 'claude' },
        summary_markdown: '## Verdict',
        issues: [{ id: 'a', exact_quote: 'q' }],
        held: [{ id: 'b', exact_quote: 'r' }],
      })
    )
    const detail = await getRun('rev_1')
    expect(detail.run.runId).toBe('rev_1')
    expect(detail.summaryMarkdown).toBe('## Verdict')
    expect(detail.issues[0]).toMatchObject({ id: 'a', runId: 'rev_1', placement: 'queue', chapter: 'chapters/01.md' })
    expect(detail.held[0]).toMatchObject({ id: 'b', placement: 'held' })
  })

  it('PATCHes snake_case bodies and maps the updated issue back', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 'a', run_id: 'rev_1', status: 'dismissed', exact_quote: 'q' }))
    globalThis.fetch = fetchMock
    const updated = await patchIssue('rev_1', 'a', { status: 'dismissed' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toContain('/api/assist/review/runs/rev_1/issues/a')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body)).toEqual({ status: 'dismissed' })
    expect(updated?.status).toBe('dismissed')
  })

  it('throws ReviewNotImplementedError on 501 and ReviewApiError otherwise', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ detail: 'Not implemented' }, 501))
    await expect(promoteHeld('rev_1', 'b')).rejects.toBeInstanceOf(ReviewNotImplementedError)

    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ detail: 'Run not found' }, 404))
    const err = await getRun('rev_x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReviewApiError)
    expect((err as ReviewApiError).status).toBe(404)
    expect((err as ReviewApiError).message).toBe('Run not found')
  })

  it('reports an unreachable server as status 0', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const err = await getRun('rev_1').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReviewApiError)
    expect((err as ReviewApiError).status).toBe(0)
  })

  it('reads promoted issues from the promote stream', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => 'data: {"status":"issues","issues":[{"id":"b","exact_quote":"r","placement":"held"}]}\n\ndata: {"status":"complete"}\n',
    })
    const promoted = await promoteHeld('rev_1', 'b')
    expect(promoted.issues).toHaveLength(1)
    expect(promoted.issues[0]).toMatchObject({ id: 'b', runId: 'rev_1', placement: 'queue' })
    expect(promoted.written).toBe(true)
  })

  it('reports written=false and the note from the final promote event', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        'data: {"status":"issues","issues":[{"id":"b","exact_quote":"r"}]}\n\ndata: {"status":"complete","written":false,"note":"No replacement was written."}\n',
    })
    const promoted = await promoteHeld('rev_1', 'b')
    expect(promoted.written).toBe(false)
    expect(promoted.note).toBe('No replacement was written.')
  })

  it('shows the backend message for a promote HTTP error', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ detail: 'Template not found' }),
    })
    const err = await promoteHeld('rev_1', 'b').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReviewApiError)
    expect((err as ReviewApiError).message).toBe('Template not found')
  })
})

describe('suggestion decisions over the wire', () => {
  it('sends the action, reason and cut context, and clears them with null', () => {
    const cutContext = { before: 'a', after: 'b', block: false }
    expect(issuePatchToApi({ suggestionAction: 'cut', suggestionReason: 'Repeats.', cutContext })).toEqual({
      suggestion_action: 'cut', suggestion_reason: 'Repeats.', cut_context: cutContext,
    })
    expect(issuePatchToApi({ suggestionError: null, cutContext: null })).toEqual({ suggestion_error: null, cut_context: null })
  })
})
