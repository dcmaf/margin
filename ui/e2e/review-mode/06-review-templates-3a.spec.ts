import type { Page, Route } from '@playwright/test'
import {
  test,
  expect,
  gotoApp,
  selectFileInSidebar,
  setEditorContent,
  modifyFileOnDisk,
  pace,
  API_BASE,
} from '../telemetry-inspector/helpers'

/**
 * Phase 3a:
 * templates, letter, grouped queue, capability badges and chip, Show + Held + Promote, and a
 * watchdog-stopped run with Continue and the Run view.
 *
 * Templates, capabilities and Preview prompt come from the isolated backend. The review stream and
 * the run's own endpoints are mocked, so no model is called.
 */

type Json = Record<string, unknown>

const REVIEW_ROUTE = '**/api/assist/review'
const RUNS_ROUTE = '**/api/assist/review/runs/**'

function sseBody(events: Json[]): string {
  return events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')
}

async function fulfillSSE(route: Route, events: Json[]) {
  await route.fulfill({
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
    body: sseBody(events),
  })
}

/** Mocks `POST /api/assist/review` and returns the request bodies it received. */
async function mockReviewStream(page: Page, events: Json[]): Promise<Json[]> {
  const bodies: Json[] = []
  await page.route(REVIEW_ROUTE, async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    bodies.push(route.request().postDataJSON() as Json)
    await fulfillSSE(route, events)
  })
  return bodies
}

interface RunMocks {
  /** `GET /runs/{id}`: the saved run, so the panel keeps the run linked. */
  detail: Json
  /** `GET /runs/{id}/telemetry` */
  telemetry?: Json
  /** `POST /runs/{id}/held/{issue}/promote`, keyed by issue id */
  promote?: Record<string, Json[]>
}

/** Mocks one run's endpoints; issue PATCHes are acknowledged. */
async function mockRun(page: Page, runId: string, mocks: RunMocks) {
  await page.route(RUNS_ROUTE, async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    const base = `/api/assist/review/runs/${runId}`
    if (!path.startsWith(base)) return route.fallback()
    const rest = path.slice(base.length)
    if (req.method() === 'GET' && rest === '') return route.fulfill({ json: mocks.detail })
    if (req.method() === 'GET' && rest === '/telemetry' && mocks.telemetry) return route.fulfill({ json: mocks.telemetry })
    const promote = rest.match(/^\/held\/([^/]+)\/promote$/)
    if (req.method() === 'POST' && promote && mocks.promote?.[promote[1]]) {
      return fulfillSSE(route, mocks.promote[promote[1]])
    }
    if (req.method() === 'PATCH') return route.fulfill({ json: { ok: true } })
    return route.fallback()
  })
}

/** Edit → Chat → Review, as the existing review-mode specs do. */
async function enterReviewMode(page: Page) {
  const modeSwitcher = page.getByTestId('mode-switcher-button')
  await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
  await modeSwitcher.click()
  await pace(page, 100)
  await modeSwitcher.click()
  await expect(modeSwitcher).toHaveAttribute('title', /^Mode: Review/)
  await expect(page.getByTestId('review-setup-bar')).toBeVisible({ timeout: 10000 })
}

async function pickTemplate(page: Page, templateId: string) {
  await page.getByTestId('review-template-picker').click()
  const option = page.getByTestId(`review-template-option-${templateId}`)
  await expect(option).toBeEnabled()
  await option.click()
  await expect(page.getByTestId('review-template-menu')).toBeHidden()
}

function spanIssue(id: string, quote: string, prefix: string, suffix: string, extra: Json = {}): Json {
  return {
    id,
    kind: 'span',
    chapter: 'chapters/chapter-1.md',
    category: 'craft',
    severity: 'minor',
    diagnosis: `Diagnosis for ${id}.`,
    prefix,
    exact_quote: quote,
    suffix,
    suggested_replacement: '',
    ...extra,
  }
}

test.describe('Review Mode - Phase 3a templates, letter, held findings and watchdog', () => {
  test('tc-review-3a-1: pick a template, preview its prompt, run it; the letter and grouped queue render', async ({
    page,
  }) => {
    const runId = 'run-e2e-letter'
    const issues = [
      spanIssue('iss-heckle', 'Nice try, loser!', 'someone yelled, "', '" Lena ignored', {
        category: 'ai_pattern', severity: 'major', priority: 1, group: 'The rally', title: 'Generic heckles',
        suggested_replacement: 'Back to the shallow end!',
      }),
      spanIssue('iss-brood', 'Her heart sank like a stone.', 'the bleachers. ', ' She', {
        category: 'telling', severity: 'minor', priority: 2, group: 'Brooding section', title: 'Stock phrasing',
        suggested_replacement: 'She stared at the lane rope.',
      }),
    ]
    const letter = '## Verdict\n\nA strong rally undercut by **generic heckles**.\n\n## Top revisions\n\n1. Generic heckles\n2. Stock phrasing'
    const bodies = await mockReviewStream(page, [
      { status: 'run', run_id: runId, tier: 'whole', notes: ['The whole chapter fits: one triage pass, then suggestions in batches.'], template: { id: 'line-edit', source: 'app', hash: 'abc' } },
      { status: 'funnel', funnel: { found: 4, deduped: 3, presented: 2, held: 1, below_severity: 0 } },
      { status: 'issues', issues },
      { status: 'letter', markdown: letter },
      { status: 'complete', total_issues: 2, held: 0, run_id: runId },
    ])
    await mockRun(page, runId, {
      detail: {
        run: {
          run_id: runId, template_id: 'line-edit', target: 'chapters/chapter-1.md', tier: 'whole', status: 'complete',
          scope: { kind: 'chapter' }, depth: 'full', author_focus: 'Watch the timeline at the rally.',
        },
        summary_markdown: letter,
        issues,
        held: [],
      },
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(
      page,
      'At the rally someone yelled, "Nice try, loser!" Lena ignored it and climbed the bleachers. Her heart sank like a stone. She sat down.'
    )
    await enterReviewMode(page)

    // Review type comes from the backend's template list (app templates in prompts/reviews/)
    await pickTemplate(page, 'line-edit')
    await expect(page.getByTestId('review-template-picker')).toContainText('Line')
    await page.getByTestId('review-prompt-textarea').fill('Watch the timeline at the rally.')

    // Preview prompt renders the template on the backend, read-only
    await page.getByTestId('review-preview-prompt-button').click()
    const preview = page.getByTestId('preview-prompt-modal')
    await expect(preview).toBeVisible({ timeout: 10000 })
    await expect(preview.locator('[data-testid^="preview-stage-"]').first()).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('preview-prompt-error')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(preview).toBeHidden()

    await page.getByTestId('run-review-button').click()

    // The request carries the template and the author's focus
    await expect.poll(() => bodies.length).toBe(1)
    expect(bodies[0].template_id).toBe('line-edit')
    expect(String(bodies[0].author_focus)).toContain('timeline')

    // Letter above the queue, rendered from markdown (not as HTML)
    const letterSection = page.getByTestId('review-letter-section')
    await expect(letterSection).toBeVisible({ timeout: 10000 })
    await expect(letterSection).toContainText('Verdict')
    await expect(letterSection.locator('strong', { hasText: 'generic heckles' })).toBeVisible()
    await page.getByTestId('review-letter-toggle').click()
    await expect(letterSection).not.toContainText('Verdict')
    await page.getByTestId('review-letter-toggle').click()
    await expect(letterSection).toContainText('Verdict')

    // Queue grouped by letter section, sorted by priority
    const groups = page.getByTestId('review-issue-group')
    await expect(groups).toHaveCount(2)
    await expect(groups.nth(0)).toHaveText('The rally')
    await expect(groups.nth(1)).toHaveText('Brooding section')
    await expect(page.getByTestId('review-issue-card-iss-heckle')).toBeVisible()
    await expect(page.getByTestId('review-issue-card-iss-brood')).toBeVisible()
    await expect(page.locator('.margin-review-highlight[data-review-id="iss-heckle"]')).toHaveText('Nice try, loser!')

    // Once the run is saved, a terse settings line replaces the prompt bubble; the note opens on demand
    await expect(page.getByTestId('review-run-summary-title')).toHaveText('Line & AI-pattern edit')
    await expect(page.getByTestId('review-prompt-bubble')).toHaveCount(0)
    await page.getByTestId('review-run-summary-note-toggle').click()
    await expect(page.getByTestId('review-run-summary-note')).toHaveText('Watch the timeline at the rally.')
  })

  test('tc-review-3a-7: an 8K endpoint shows Adapted/Unavailable badges, the capability chip and run notes; repetition comes from mechanical checks', async ({
    page,
    testWorkspace,
  }) => {
    // A chapter too large for an 8K window's review budget lands on the Chunked tier
    const paragraphs = Array.from({ length: 60 }, (_, i) =>
      `Lap ${i + 1}: Lena checked her phone again and the phone stayed dark while the pool lights hummed over the water. ` +
      'The coach blew the whistle twice and the swimmers pushed off the wall into the cold lane. ' +
      'Nobody on the deck looked up from the clipboard while the clock ran past the hour.'
    )
    modifyFileOnDisk(testWorkspace.path, 'chapters/chapter-1.md', `# Chapter 1\n\n${paragraphs.join('\n\n')}\n`)

    const endpointId = 'e2e-local-8k'
    const settingsRes = await fetch(`${API_BASE}/api/settings/`, { signal: AbortSignal.timeout(10000) })
    const original = (await settingsRes.json()) as Json
    const patchSettings = (updates: Json) =>
      fetch(`${API_BASE}/api/settings/`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates }),
        signal: AbortSignal.timeout(10000),
      })
    await patchSettings({
      endpoints: {
        ...((original.endpoints as Json | undefined) ?? {}),
        [endpointId]: { name: 'Local test', url: 'http://127.0.0.1:9/v1', model: 'tiny-8k', context_window: 8192 },
      },
      active_endpoint: endpointId,
      default_harness: 'none',
    })

    try {
      const runId = 'run-e2e-endpoint'
      const runNote = 'Reviewed in 3 chunks on an 8K context; craft notes judge sections, not the whole chapter.'
      const occurrences = [1, 2, 3].map(n => ({
        file: 'chapters/chapter-1.md',
        prefix: `Lap ${n}: Lena checked her `,
        exact_quote: 'phone',
        suffix: ' again',
        role: n === 1 ? 'primary' : 'occurrence',
      }))
      const repetition = {
        id: 'iss-phone',
        kind: 'chapter',
        origin: 'mechanical',
        category: 'repetition',
        severity: 'minor',
        title: 'phone ×120',
        diagnosis: '"phone" appears 120 times (about 8 per 1,000 words).',
        chapter: 'chapters/chapter-1.md',
        anchors: occurrences,
        suggestion_note: 'Cut most of these; let the dark screen carry it.',
      }
      await mockReviewStream(page, [
        { status: 'run', run_id: runId, tier: 'chunked', notes: [runNote], template: { id: 'repetition', source: 'app', hash: 'def' } },
        { status: 'issues', issues: [repetition] },
        { status: 'letter', markdown: '## Verdict\n\nThe chapter leans on one word.' },
        { status: 'complete', total_issues: 1, held: 0, run_id: runId },
      ])
      await mockRun(page, runId, {
        detail: {
          run: { run_id: runId, template_id: 'repetition', target: 'chapters/chapter-1.md', tier: 'chunked', notes: [runNote], status: 'complete' },
          summary_markdown: '## Verdict\n\nThe chapter leans on one word.',
          issues: [repetition],
          held: [],
        },
      })

      await gotoApp(page)
      await selectFileInSidebar(page, 'chapter-1.md')
      await expect(page.locator('.ProseMirror').first()).toContainText('Lap 60:', { timeout: 10000 })
      await enterReviewMode(page)

      // Capability chip: endpoint, window and tier
      const chip = page.getByTestId('review-capability-chip')
      await expect(chip).toContainText('8K', { timeout: 10000 })
      await expect(chip).toContainText('Chunked')

      // Picker badges with their reasons on hover
      await page.getByTestId('review-template-picker').click()
      const developmental = page.getByTestId('review-template-option-developmental')
      await expect(developmental.getByTestId('review-availability-unavailable')).toBeVisible()
      await expect(developmental).toBeDisabled()
      await expect(developmental).toHaveAttribute('title', /whole chapter/)
      const lineEdit = page.getByTestId('review-template-option-line-edit')
      await expect(lineEdit.getByTestId('review-availability-adapted')).toBeVisible()
      await expect(lineEdit).toHaveAttribute('title', /Chunked/)
      await page.keyboard.press('Escape')

      await pickTemplate(page, 'repetition')
      await page.getByTestId('run-review-button').click()

      // Run notes at the top of the letter, and in the chip's popover
      await expect(page.getByTestId('review-letter-notes')).toContainText('Reviewed in 3 chunks', { timeout: 10000 })
      await chip.click()
      await expect(page.getByTestId('review-capability-popover')).toContainText('Reviewed in 3 chunks')
      await page.keyboard.press('Escape')

      // One chapter-kind repetition issue with an occurrence highlight per anchor
      await expect(page.getByTestId('review-issue-card-iss-phone')).toBeVisible()
      await expect(page.getByTestId('suggestion-note-iss-phone')).toContainText('dark screen')
      // The primary anchor is drawn as a highlight; the other occurrences get the dotted underline
      await expect(page.locator('.margin-review-highlight[data-review-id="iss-phone"]')).toHaveCount(1)
      await expect(page.locator('.margin-review-occurrence[data-review-id="iss-phone"]')).toHaveCount(2)
    } finally {
      await patchSettings({ active_endpoint: original.active_endpoint ?? null, default_harness: original.default_harness ?? null })
    }
  })

  test('tc-review-3a-9: Show 5 presents five issues and holds the rest; Promote writes a suggestion', async ({ page }) => {
    const runId = 'run-e2e-held'
    const sentences = Array.from({ length: 8 }, (_, i) => `Sentence number ${i + 1} sits here.`)
    const quote = (i: number) => sentences[i]
    const prefix = (i: number) => (i === 0 ? '' : ' ')
    const suffix = (i: number) => (i === sentences.length - 1 ? '' : ' Sentence')
    const presented = [0, 1, 2, 3, 4].map(i =>
      spanIssue(`iss-q${i}`, quote(i), prefix(i), suffix(i), { severity: 'major', priority: i + 1, suggested_replacement: `Rewrite ${i + 1}.` })
    )
    const held = [5, 6, 7].map(i =>
      spanIssue(`iss-h${i}`, quote(i), prefix(i), suffix(i), { severity: 'minor', placement: 'held' })
    )
    const promoted = { ...held[0], suggested_replacement: 'Sentence six, rewritten.', placement: 'queue' }

    const bodies = await mockReviewStream(page, [
      { status: 'run', run_id: runId, tier: 'whole', notes: [], template: { id: 'line-edit', source: 'app', hash: 'abc' } },
      { status: 'funnel', funnel: { found: 9, deduped: 8, presented: 5, held: 3, below_severity: 0 } },
      { status: 'issues', issues: presented },
      { status: 'held', held },
      { status: 'complete', total_issues: 5, held: 3, run_id: runId },
    ])
    await mockRun(page, runId, {
      detail: {
        run: { run_id: runId, template_id: 'line-edit', target: 'chapters/chapter-1.md', tier: 'whole', status: 'complete', show: 5 },
        issues: presented,
        held,
      },
      promote: {
        'iss-h5': [
          { status: 'issues', issues: [promoted] },
          { status: 'complete', written: true, run_id: runId },
        ],
        // A letter template moves the finding without writing a suggestion
        'iss-h6': [
          { status: 'issues', issues: [{ ...held[1], placement: 'queue' }] },
          { status: 'complete', written: false, note: null, run_id: runId },
        ],
      },
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, sentences.join(' '))
    await enterReviewMode(page)
    await pickTemplate(page, 'line-edit')
    await page.getByTestId('max-issues-select').selectOption('5')
    await page.getByTestId('run-review-button').click()

    await expect.poll(() => bodies.length).toBe(1)
    expect(bodies[0].show).toBe(5)

    // Five in the queue, three held (collapsed, no highlights)
    await expect(page.locator('[data-testid^="review-issue-card-"]')).toHaveCount(5, { timeout: 10000 })
    const heldToggle = page.getByTestId('review-held-toggle')
    await expect(heldToggle).toContainText('3 more lower-priority findings')
    await expect(page.locator('.margin-review-highlight[data-review-id="iss-h5"]')).toHaveCount(0)
    await heldToggle.click()
    await expect(page.locator('[data-testid^="held-item-"]')).toHaveCount(3)

    // Promote moves it into the queue with its newly written suggestion
    await page.getByTestId('promote-held-iss-h5').click()
    await expect(page.getByTestId('review-issue-card-iss-h5')).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('replacement-snippet-iss-h5')).toContainText('Sentence six, rewritten.')
    await expect(page.getByTestId('held-item-iss-h5')).toHaveCount(0)
    await expect(heldToggle).toContainText('2 more lower-priority findings')

    // Without a suggestion it still leaves the held list for the queue
    await page.getByTestId('promote-held-iss-h6').click()
    await expect(page.getByTestId('review-issue-card-iss-h6')).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('held-item-iss-h6')).toHaveCount(0)
    await expect(heldToggle).toContainText('1 more lower-priority finding')
  })

  test('tc-review-3a-10: a watchdog-stopped harness run keeps its findings, says why, offers Continue, and the Run view shows the trip', async ({
    page,
  }) => {
    const runId = 'run-e2e-watchdog'
    const reason = 'no progress for 4 minutes'
    const issues = [
      spanIssue('iss-w1', 'The water was cold.', '', ' She', { severity: 'major', suggested_replacement: 'The water bit.' }),
      spanIssue('iss-w2', 'She swam on.', 'cold. ', '', { severity: 'minor', suggested_replacement: 'She kept going.' }),
    ]
    const stopNote = 'Stopped after 4 minutes without progress; 2 findings recorded.'
    await mockReviewStream(page, [
      { status: 'run', run_id: runId, tier: 'agent', notes: [], template: { id: 'line-edit', source: 'app', hash: 'abc' } },
      { status: 'issues', issues },
      { status: 'watchdog', reason, recorded: 2 },
      { status: 'complete', total_issues: 2, held: 0, run_id: runId },
    ])
    await mockRun(page, runId, {
      detail: {
        run: {
          run_id: runId, template_id: 'line-edit', target: 'chapters/chapter-1.md', tier: 'agent',
          harness: 'claude-code', harness_session_id: 'harness-session-e2e', status: 'stopped', notes: [stopNote],
        },
        issues,
        held: [],
      },
      telemetry: {
        tier: 'agent',
        template: { id: 'line-edit', source: 'app', hash: 'abc' },
        notes: [stopNote],
        funnel: { found: 2, deduped: 2, presented: 2, held: 0, below_severity: 0 },
        stages: [
          { stage: 'harness', calls: 1, prompt_tokens: 1200, completion_tokens: 300, duration_s: 240, guard_trips: [{ reason, retried: false, salvaged: true }] },
        ],
        log_ids: [],
      },
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, 'The water was cold. She swam on.')
    await enterReviewMode(page)
    await pickTemplate(page, 'line-edit')
    await page.getByTestId('run-review-button').click()

    // Recorded findings survive the stop, and the author is told why it stopped
    await expect(page.getByTestId('review-issue-card-iss-w1')).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('review-issue-card-iss-w2')).toBeVisible()
    await expect(page.getByText(`stopped by a watchdog: ${reason}`).first()).toBeVisible()

    // The saved run is stopped with a harness session, so it can be continued
    await expect(page.getByTestId('review-continue-button')).toBeVisible({ timeout: 10000 })

    // Run view: the trip reason and the funnel
    await page.getByTestId('open-telemetry-button').click()
    await expect(page.getByTestId('review-run-view')).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('run-view-guard-trips')).toContainText(reason)
    const funnel = page.getByTestId('run-view-funnel')
    await expect(funnel).toContainText('found')
    await expect(funnel).toContainText('presented')
  })
})
