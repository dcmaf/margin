import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page, Route } from '@playwright/test'
import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace } from '../telemetry-inspector/helpers'

/**
 * Phase 3b:
 * open an issue thread from the popover and talk in Discuss mode without any file changing, and
 * route a selection that overlaps an issue's anchor into that issue's thread. Also covers
 * "New issue from selection" and the General tab.
 *
 * The review stream, the run and the thread endpoints are mocked, so no model is called.
 * Propose/Apply and changesets are covered against the real backend in 08-review-changesets-3c-3d.
 */

type Json = Record<string, unknown>

const RUN_ID = 'run-e2e-threads'
const CHAPTER = 'chapters/chapter-1.md'
const TEXT =
  'At the rally someone yelled, "Nice try, loser!" Lena ignored it and climbed the bleachers. ' +
  'Her heart sank like a stone. She sat down beside the lane rope and waited for her heat.'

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

function spanIssue(id: string, quote: string, prefix: string, suffix: string, extra: Json = {}): Json {
  return {
    id,
    kind: 'span',
    chapter: CHAPTER,
    category: 'craft',
    severity: 'major',
    diagnosis: `Diagnosis for ${id}.`,
    prefix,
    exact_quote: quote,
    suffix,
    suggested_replacement: '',
    ...extra,
  }
}

const LONG_DIAGNOSIS =
  'A sinking heart is the stock way to show disappointment, and here it names the feeling the scene has already ' +
  'shown through Lena ignoring the heckle. Readers slide over the image because they have met it many times. ' +
  'Give her a physical action only she would take at a swim meet, such as checking the lane rope or counting the ' +
  'swimmers ahead of her heat, so the disappointment is shown through what she does. END-OF-DIAGNOSIS'

const ISSUES = [
  spanIssue('iss-heckle', 'Nice try, loser!', 'someone yelled, "', '" Lena ignored', {
    category: 'ai_pattern', priority: 1, title: 'Generic heckles', suggested_replacement: 'Back to the shallow end!',
  }),
  spanIssue('iss-brood', 'Her heart sank like a stone.', 'the bleachers. ', ' She sat', {
    category: 'telling', severity: 'minor', priority: 2, title: 'Stock phrasing', suggested_replacement: 'She stared at the lane rope.',
    diagnosis: LONG_DIAGNOSIS,
  }),
]

interface ThreadMock {
  /** Bodies of every `POST /thread`. */
  turns: Json[]
  /** Bodies of every `POST /runs/{id}/issues`. */
  created: Json[]
}

/** Mocks the review stream, the saved run, and the thread endpoints (turns are kept per issue). */
async function mockRunWithThreads(page: Page): Promise<ThreadMock> {
  const mock: ThreadMock = { turns: [], created: [] }
  const stored: Record<string, Json[]> = {}
  const issues: Json[] = [...ISSUES]

  await page.route('**/api/assist/review', async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    await fulfillSSE(route, [
      { status: 'run', run_id: RUN_ID, tier: 'whole', notes: [], template: { id: 'line-edit', source: 'app', hash: 'abc' } },
      { status: 'issues', issues: ISSUES },
      { status: 'complete', total_issues: ISSUES.length, held: 0, run_id: RUN_ID },
    ])
  })

  await page.route('**/api/assist/review/thread', async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    const body = route.request().postDataJSON() as Json
    mock.turns.push(body)
    const key = String(body.issue_id)
    const list = (stored[key] ??= [])
    const turn = {
      turn: list.length + 1,
      id: `turn-${key}-${list.length + 1}`,
      issue_id: key,
      at: new Date().toISOString(),
      mode: body.mode,
      message: body.message,
      selected_text: body.selected_text ?? null,
      reply: `Reply about ${key}: keep the heckle specific to the swim meet.`,
      status: 'ok',
      tier: 'whole',
    }
    list.push(turn)
    const issue = issues.find(i => i.id === key)
    if (issue) Object.assign(issue, { status: 'in_discussion', thread_id: `thr_${RUN_ID}__${key}` })
    await fulfillSSE(route, [
      { status: 'thread_start', issue_id: key, thread_id: `thr_${RUN_ID}__${key}`, turn: turn.turn },
      { status: 'chunk', chunk: String(turn.reply) },
      { status: 'thread_done', issue_id: key, turn, issue: issue ?? null },
    ])
  })

  await page.route('**/api/assist/review/runs/**', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    const base = `/api/assist/review/runs/${RUN_ID}`
    if (!path.startsWith(base)) return route.fallback()
    const rest = path.slice(base.length)
    if (req.method() === 'GET' && rest === '') {
      return route.fulfill({
        json: { run: { run_id: RUN_ID, template_id: 'line-edit', target: CHAPTER, tier: 'whole', status: 'complete' }, summary_markdown: null, issues, held: [] },
      })
    }
    const thread = rest.match(/^\/threads\/([^/]+)$/)
    if (req.method() === 'GET' && thread) {
      const key = decodeURIComponent(thread[1])
      return route.fulfill({ json: { run_id: RUN_ID, issue_id: key, session_id: `thr_${RUN_ID}__${key}`, turns: stored[key] ?? [], running: false } })
    }
    if (req.method() === 'POST' && rest === '/issues') {
      const body = req.postDataJSON() as Json
      mock.created.push(body)
      const issue = {
        id: 'iss-author-1', kind: 'passage', origin: 'author', category: 'author_note', chapter: body.file,
        title: body.title, diagnosis: body.note, prefix: body.prefix, exact_quote: body.exact_quote, suffix: body.suffix,
        status: 'pending', placement: 'queue', run_id: RUN_ID,
      }
      issues.push(issue)
      return route.fulfill({ json: { issue } })
    }
    if (req.method() === 'PATCH') return route.fulfill({ json: { ok: true } })
    // Discuss turns never make changesets (Phase 3c); the store still asks for the run's list
    if (req.method() === 'GET' && rest === '/changesets') return route.fulfill({ json: { changesets: [] } })
    return route.fallback()
  })
  return mock
}

async function enterReviewMode(page: Page) {
  const modeSwitcher = page.getByTestId('mode-switcher-button')
  await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
  await modeSwitcher.click()
  await pace(page, 100)
  await modeSwitcher.click()
  await expect(modeSwitcher).toHaveAttribute('title', /^Mode: Review/)
  await expect(page.getByTestId('review-setup-bar')).toBeVisible({ timeout: 10000 })
}

/** Opens the chapter, runs the (mocked) review and waits for its queue. */
async function startRun(page: Page, testWorkspacePath: string) {
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  await setEditorContent(page, TEXT)
  // Let the editor's save land first, so any later change on disk would be the thread's doing
  await expect.poll(() => readFileSync(join(testWorkspacePath, CHAPTER), 'utf-8'), { timeout: 10000 }).toContain('lane rope and waited')
  await enterReviewMode(page)
  await page.getByTestId('run-review-button').click()
  await expect(page.getByTestId('review-issue-card-iss-heckle')).toBeVisible({ timeout: 10000 })
  await expect(page.getByTestId('review-thread-tabs')).toBeVisible()
}

/** Selects `quote` in the editor (the first occurrence). */
async function selectInEditor(page: Page, quote: string) {
  await page.evaluate(q => {
    type PMNode = { isText: boolean; text?: string }
    const editor = (window as unknown as {
      __marginEditor?: {
        state: { doc: { descendants: (fn: (node: PMNode, pos: number) => boolean | void) => void } }
        commands: { setTextSelection: (r: { from: number; to: number }) => void }
      }
    }).__marginEditor
    if (!editor) throw new Error('editor missing')
    let found: { from: number; to: number } | null = null
    editor.state.doc.descendants((node, pos) => {
      if (found || !node.isText || !node.text) return
      const at = node.text.indexOf(q)
      if (at >= 0) found = { from: pos + at, to: pos + at + q.length }
    })
    if (!found) throw new Error(`"${q}" not in the document`)
    editor.commands.setTextSelection(found)
  }, quote)
}

/** Selects `quote` like a mouse would: the editor gets focus, so the selection menu appears. */
async function selectInFocusedEditor(page: Page, quote: string) {
  await selectInEditor(page, quote)
  await page.evaluate(() => {
    const editor = (window as unknown as { __marginEditor?: { commands: { focus: () => void } } }).__marginEditor
    editor?.commands.focus()
  })
}

test.describe('Review Mode - Phase 3b issue threads (Discuss)', () => {
  test('tc-review-3b-note: the selection menu offers + Note in review mode, and only once a review is open', async ({ page, testWorkspace }) => {
    const mock = await mockRunWithThreads(page)
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, TEXT)
    await expect.poll(() => readFileSync(join(testWorkspace.path, CHAPTER), 'utf-8'), { timeout: 10000 }).toContain('lane rope and waited')
    const cue = page.getByTestId('bubble-cue')
    const rewrite = page.getByRole('button', { name: 'Rewrite', exact: true })

    // Edit mode: the assistant's + Margin
    await selectInFocusedEditor(page, 'climbed the bleachers')
    await expect(cue).toHaveText('+ Margin')

    // Review mode with no review open: nothing to send a note to, so no button; Rewrite stays
    await enterReviewMode(page)
    await selectInFocusedEditor(page, 'climbed the bleachers')
    await expect(rewrite).toBeVisible()
    await expect(cue).toHaveCount(0)

    // With a review open: + Note brings back a dismissed note box and puts the cursor in it
    await page.getByTestId('run-review-button').click()
    await expect(page.getByTestId('review-issue-card-iss-heckle')).toBeVisible({ timeout: 10000 })
    await selectInFocusedEditor(page, 'waited for her heat')
    await page.getByRole('button', { name: 'Ignore this selection' }).click()
    await expect(page.getByTestId('review-selection-router')).toHaveCount(0)
    // ...and opens the assist panel if it was collapsed, so the note box can be seen
    await page.getByRole('button', { name: 'Panels menu' }).click()
    await page.getByRole('button', { name: 'Margin AI' }).click()
    // Collapsed, the panel keeps its content but pushes it past the right edge of the window
    const panelLeft = () => page.getByTestId('review-thread-tabs').evaluate(el => el.getBoundingClientRect().left)
    const windowWidth = await page.evaluate(() => window.innerWidth)
    await expect.poll(panelLeft, { timeout: 5000 }).toBeGreaterThanOrEqual(windowWidth - 20)
    await page.evaluate(() => {
      const editor = (window as unknown as { __marginEditor?: { commands: { focus: () => void } } }).__marginEditor
      editor?.commands.focus()
    })
    await expect(cue).toHaveText('+ Note')
    await cue.click()
    const note = page.getByTestId('selection-router-note')
    await expect(note).toBeFocused()
    await expect(page.getByTestId('selection-route-primary')).toContainText('New issue from selection')
    await expect.poll(panelLeft, { timeout: 5000 }).toBeLessThan(windowWidth - 100)

    // The selection was kept, so the note goes to a new issue for that passage
    await page.keyboard.type('Name the heat number.')
    await page.keyboard.press('Enter')
    await expect.poll(() => mock.created.length, { timeout: 10000 }).toBe(1)
    expect(mock.created[0]).toMatchObject({ exact_quote: 'waited for her heat', note: 'Name the heat number.' })
  })

  test('tc-review-3b-2: open a thread from the popover and discuss; no file changes', async ({ page, testWorkspace }) => {
    const mock = await mockRunWithThreads(page)
    await startRun(page, testWorkspace.path)
    const before = readFileSync(join(testWorkspace.path, CHAPTER), 'utf-8')

    // Popover → Discuss ›
    await page.getByTestId('review-issue-card-iss-heckle').click()
    const discuss = page.getByTestId('review-discuss-button')
    await expect(discuss).toBeVisible({ timeout: 10000 })
    await discuss.click()

    const view = page.getByTestId('review-thread-iss-heckle')
    await expect(view).toBeVisible()
    await expect(page.getByTestId('thread-tab-iss-heckle')).toContainText('Generic heckles')
    // Discuss is the default mode; Propose and Apply (Phase 3c) are offered beside it
    await expect(page.getByTestId('thread-mode-discuss')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('thread-mode-propose')).toBeEnabled()
    await expect(page.getByTestId('thread-mode-apply')).toBeEnabled()

    await page.getByTestId('thread-input').fill('Would a swim-meet heckle work better here?')
    await page.getByTestId('thread-input').press('Enter')

    await expect(view.getByTestId('thread-reply')).toContainText('keep the heckle specific', { timeout: 10000 })
    expect(mock.turns).toHaveLength(1)
    expect(mock.turns[0]).toMatchObject({ run_id: RUN_ID, issue_id: 'iss-heckle', mode: 'discuss', message: 'Would a swim-meet heckle work better here?' })
    await expect(page.getByTestId('thread-issue-status')).toHaveText('in discussion')

    // The queue marks the issue as under discussion; back to the thread from its indicator
    await page.getByTestId('thread-tab-queue').click()
    await expect(page.getByTestId('thread-indicator-iss-heckle')).toBeVisible()
    await page.getByTestId('thread-indicator-iss-heckle').click()
    await expect(view.getByTestId('thread-turn-1')).toBeVisible()

    // Discuss never touches the manuscript: the editor and the file are unchanged
    await pace(page, 2500)
    expect(readFileSync(join(testWorkspace.path, CHAPTER), 'utf-8')).toBe(before)
    await expect(page.locator('.ProseMirror').first()).toContainText('Nice try, loser!')
  })

  test('tc-review-3b-4: a selection overlapping an anchor routes into that thread', async ({ page, testWorkspace }) => {
    const mock = await mockRunWithThreads(page)
    await startRun(page, testWorkspace.path)

    // Overlaps the "Nice try, loser!" anchor
    await selectInEditor(page, 'loser!" Lena ignored')
    const router = page.getByTestId('review-selection-router')
    await expect(router).toBeVisible()
    await expect(page.getByTestId('selection-route-primary')).toContainText('Add to thread #1 Generic heckles?')

    const note = page.getByTestId('selection-router-note')
    await note.fill('This is the line I mean.')
    await note.press('Enter') // Enter accepts

    await expect(page.getByTestId('review-thread-iss-heckle')).toBeVisible()
    await expect.poll(() => mock.turns.length, { timeout: 10000 }).toBe(1)
    expect(mock.turns[0]).toMatchObject({ issue_id: 'iss-heckle', message: 'This is the line I mean.', selected_text: 'loser!" Lena ignored' })
    await expect(page.getByTestId('review-thread-iss-heckle').getByTestId('thread-turn-1')).toContainText('loser!" Lena ignored')
  })

  test('tc-review-3b-4c: choosing an issue in the queue does not open the selection router', async ({ page, testWorkspace }) => {
    await mockRunWithThreads(page)
    await startRun(page, testWorkspace.path)

    // The card shows the issue in the manuscript without selecting its text
    await page.getByTestId('review-issue-card-iss-heckle').click()
    await expect(page.getByTestId('review-popover')).toBeVisible()
    await page.getByTestId('review-issue-card-iss-brood').click()
    await expect(page.getByTestId('review-popover')).toBeVisible()
    await expect(page.getByTestId('review-selection-router')).toHaveCount(0)

    // Text the author selects still brings it up
    await selectInEditor(page, 'loser!" Lena ignored')
    await expect(page.getByTestId('review-selection-router')).toBeVisible()
  })

  test('tc-review-3b-4b: a selection outside every anchor becomes a new issue, or goes to General', async ({ page, testWorkspace }) => {
    const mock = await mockRunWithThreads(page)
    await startRun(page, testWorkspace.path)

    await selectInEditor(page, 'waited for her heat')
    await expect(page.getByTestId('selection-route-primary')).toContainText('New issue from selection')
    await expect(page.getByTestId('selection-route-general')).toBeVisible()
    await page.getByTestId('selection-router-note').fill('Name the heat number.')
    await page.getByTestId('selection-route-primary').click()

    await expect.poll(() => mock.created.length, { timeout: 10000 }).toBe(1)
    expect(mock.created[0]).toMatchObject({ file: CHAPTER, exact_quote: 'waited for her heat', note: 'Name the heat number.', title: 'Name the heat number.' })
    expect(String(mock.created[0].prefix)).toContain('lane rope and ')
    await expect(page.getByTestId('review-thread-iss-author-1')).toBeVisible()
    await expect.poll(() => mock.turns.length, { timeout: 10000 }).toBe(1)
    expect(mock.turns[0]).toMatchObject({ issue_id: 'iss-author-1', selected_text: 'waited for her heat' })

    // General: the run-level thread
    await selectInEditor(page, 'climbed the bleachers')
    await page.getByTestId('selection-router-note').fill('Is the rally scene too long overall?')
    await page.getByTestId('selection-route-general').click()
    await expect(page.getByTestId('review-thread-general')).toBeVisible()
    await expect.poll(() => mock.turns.length, { timeout: 10000 }).toBe(2)
    expect(mock.turns[1]).toMatchObject({ issue_id: 'general', mode: 'discuss' })
    await expect(page.getByTestId('thread-tab-general')).toBeVisible()
  })
})

async function dragUp(page: Page, testId: string, by: number) {
  const box = await page.getByTestId(testId).boundingBox()
  if (!box) throw new Error(`${testId} not visible`)
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y - by / 2)
  await page.mouse.move(x, y - by)
  await page.mouse.up()
}

async function heightOf(page: Page, testId: string): Promise<number> {
  return (await page.getByTestId(testId).boundingBox())?.height ?? 0
}

test.describe('Review Mode - resizable prompt inputs', () => {
  test('tc-review-3b-resize: the AI Assist and thread inputs drag taller, stay that size, and reset on double-click', async ({ page, testWorkspace }) => {
    await mockRunWithThreads(page)
    await startRun(page, testWorkspace.path)

    // Main input
    const mainBefore = await heightOf(page, 'review-prompt-textarea')
    await dragUp(page, 'assist-input-resize', 120)
    const mainAfter = await heightOf(page, 'review-prompt-textarea')
    expect(mainAfter).toBeGreaterThan(mainBefore + 100)
    expect(Number(await page.evaluate(() => localStorage.getItem('margin-assist-input-height')))).toBeCloseTo(mainAfter, -1)

    // Thread input
    await page.getByTestId('review-issue-card-iss-heckle').click()
    await page.getByTestId('review-discuss-button').click()
    await expect(page.getByTestId('review-thread-iss-heckle')).toBeVisible()
    const threadBefore = await heightOf(page, 'thread-input')
    await dragUp(page, 'thread-input-resize', 100)
    const threadAfter = await heightOf(page, 'thread-input')
    expect(threadAfter).toBeGreaterThan(threadBefore + 80)
    // Long text scrolls inside the taller box rather than growing it
    await page.getByTestId('thread-input').fill(Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`).join('\n'))
    expect(Math.abs((await heightOf(page, 'thread-input')) - threadAfter)).toBeLessThan(2)

    // Double-click resets to the default size and forgets the stored height
    await page.getByTestId('thread-input-resize').dblclick()
    expect(Math.abs((await heightOf(page, 'thread-input')) - threadBefore)).toBeLessThan(2)
    expect(await page.evaluate(() => localStorage.getItem('margin-thread-input-height'))).toBeNull()
  })
})

test.describe('Review Mode - thread drafts and the issue header', () => {
  test('tc-review-3b-drafts: an unsent message survives switching threads, and a long issue description opens in full on hover', async ({ page, testWorkspace }) => {
    await mockRunWithThreads(page)
    await startRun(page, testWorkspace.path)

    const openThread = async (id: string) => {
      await page.getByTestId('thread-tab-queue').click()
      await page.getByTestId(`review-issue-card-${id}`).click()
      await page.getByTestId('review-discuss-button').click()
      await expect(page.getByTestId(`review-thread-${id}`)).toBeVisible()
    }

    await openThread('iss-heckle')
    await page.getByTestId('thread-input').fill('Half-written question about the heckle')
    await openThread('iss-brood')
    await expect(page.getByTestId('thread-input')).toHaveValue('')
    await page.getByTestId('thread-input').fill('A note on the stone')

    await page.getByTestId('thread-tab-iss-heckle').click()
    await expect(page.getByTestId('thread-input')).toHaveValue('Half-written question about the heckle')
    await page.getByTestId('thread-tab-iss-brood').click()
    await expect(page.getByTestId('thread-input')).toHaveValue('A note on the stone')
    // Saved for a restart
    const saved = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(k => k.startsWith('margin-review-thread-drafts::'))
      return key ? JSON.parse(localStorage.getItem(key) ?? '{}') : null
    })
    expect(saved).toEqual({ 'iss-heckle': 'Half-written question about the heckle', 'iss-brood': 'A note on the stone' })

    // The clamped description shows its end only in the hover popup
    const diag = page.getByTestId('thread-diagnosis')
    expect(await diag.evaluate(el => el.scrollHeight > el.clientHeight + 1)).toBe(true)
    await diag.hover()
    const popup = page.getByTestId('thread-diagnosis-popup')
    await expect(popup).toBeVisible()
    await expect(popup).toContainText('END-OF-DIAGNOSIS')
    await popup.hover()
    await page.waitForTimeout(400)
    await expect(popup).toBeVisible()
    await page.mouse.move(5, 5)
    await expect(popup).toBeHidden()
  })
})
