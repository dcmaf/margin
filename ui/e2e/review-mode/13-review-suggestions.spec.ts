import { test, expect, gotoApp, selectFileInSidebar } from '../telemetry-inspector/helpers'
import {
  editorText,
  enterReviewMode,
  fakeHarnessCalls,
  getRun,
  installFakeHarness,
  openSeededRun,
  readWorkspaceFile,
  restoreSettings,
  scriptFakeHarness,
  seedRun,
  sendThreadMessage,
  snapshotSettings,
  useFakeHarness,
  writeWorkspaceFile,
  type Json,
} from './real-backend-helpers'

/**
 * Suggestions written one finding at a time (docs/design/review-automation.md, step 1a): they
 * arrive after the findings, and may be a cut or a question for the author. The first spec mocks
 * the review stream; the others use the real backend with a scripted stand-in for Claude Code.
 */

const CH = 'chapters/chapter-1.md'
const TEXT = 'The gulls were loud. She was afraid. He waved.\n\nA door shut.\n\nNobody came up the path.'

let settingsSnapshot: Json = {}

test.beforeEach(async () => {
  settingsSnapshot = await snapshotSettings()
})

test.afterEach(async () => {
  await restoreSettings(settingsSnapshot)
})

const finding = (id: string, exact_quote: string, extra: Json = {}): Json => ({
  id, chapter: CH, category: 'style', diagnosis: `Diagnosis for ${id}.`, prefix: '', suffix: '', exact_quote, suggested_replacement: '', ...extra,
})

test('tc-review-suggest-1: a cut arrives after its finding, and can be made, undone and reverted', async ({ page, testWorkspace }) => {
  writeWorkspaceFile(testWorkspace.path, CH, `${TEXT}\n`)
  const events: Json[] = [
    { status: 'planning', harness: 'claude-code' },
    { status: 'issues', issues: [finding('cut', 'She was afraid.'), finding('talk', 'A door shut.'), finding('none', 'Nobody came')] },
    { status: 'suggestions', issue_ids: ['cut', 'talk', 'none'] },
    {
      status: 'suggestion', issue_id: 'cut',
      issue: finding('cut', 'She was afraid. ', { suggestion_action: 'cut', suggestion_reason: 'The gulls already say it.' }),
    },
    {
      status: 'suggestion', issue_id: 'talk',
      issue: finding('talk', 'A door shut.', { suggestion_action: 'discuss', suggestion_reason: 'Who is in the house?' }),
    },
    { status: 'suggestion', issue_id: 'none', issue: finding('none', 'Nobody came', { suggestion_error: 'No suggestion written: the harness call failed.' }) },
    { status: 'complete', total_issues: 3 },
  ]
  await page.route('**/api/assist/review', route => route.fulfill({
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
    body: events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
  }))

  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  await enterReviewMode(page)
  await page.getByTestId('run-review-button').click()

  const card = page.getByTestId('review-issue-card-cut')
  await expect(card.getByTestId('accept-issue-cut')).toHaveText('Cut', { timeout: 10000 })
  await expect(page.getByTestId('suggestion-discuss-talk')).toContainText('Who is in the house?')
  await expect(page.getByTestId('suggestion-error-none')).toContainText('the harness call failed')
  await expect(page.getByTestId('write-suggestion-none')).toBeVisible()
  await expect(page.getByTestId('review-writing-indicator')).toHaveCount(0)

  // The popover: struck through, with the reason
  await card.click()
  const popover = page.getByTestId('review-popover')
  await expect(popover.getByTestId('review-quote-text')).toHaveAttribute('data-quote-style', 'struck')
  await expect(popover.getByTestId('suggestion-reason-cut')).toHaveText('The gulls already say it.')
  await popover.getByTestId('review-accept-button').click()
  const cutText = TEXT.replace('She was afraid. ', '')
  await expect.poll(() => editorText(page)).toBe(cutText)
  await expect(card.getByTestId('revert-issue-cut')).toBeVisible()

  // Undo brings the words and the suggestion back, redo makes the cut again
  await page.locator('.ProseMirror').focus()
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => editorText(page)).toBe(TEXT)
  await expect(card.getByTestId('accept-issue-cut')).toBeVisible()
  await expect(page.locator('.margin-review-highlight[data-review-id="cut"]')).toHaveText('She was afraid. ')
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await expect.poll(() => editorText(page)).toBe(cutText)

  // An applied cut opens at the place the words were
  await card.click()
  await expect(page.locator('.margin-review-cut-point')).toBeVisible()
  await expect(popover.getByTestId('review-update-button')).toHaveCount(0)
  await popover.getByTestId('review-revert-button').click()
  await expect.poll(() => editorText(page)).toBe(TEXT)
})

test('tc-review-suggest-2: cuts can be reverted after the chapter is saved and the app reloaded', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  writeWorkspaceFile(ws, CH, `${TEXT}\n`)
  seedRun(ws, 'rev_cut', CH, [
    { id: 'words', chapter: CH, exact_quote: 'She was afraid. ', suggestion_action: 'cut' } as never,
    { id: 'para', chapter: CH, exact_quote: 'A door shut.', suggestion_action: 'cut' } as never,
  ])
  await openSeededRun(page, 'chapter-1.md', 'rev_cut')
  await page.getByTestId('accept-issue-words').click()
  await page.getByTestId('accept-issue-para').click()
  const cutText = 'The gulls were loud. He waved.\n\nNobody came up the path.'
  await expect.poll(() => editorText(page)).toBe(cutText)
  await page.locator('.ProseMirror').focus()
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(() => readWorkspaceFile(ws, CH).trim()).toBe(cutText)
  await expect.poll(async () => (await getRun('rev_cut')).issues.map(i => [i.status, Boolean(i.cut_context)])).toEqual([['applied', true], ['applied', true]])

  await page.reload()
  await openSeededRun(page, 'chapter-1.md', 'rev_cut')
  await page.getByTestId('revert-issue-para').click()
  await page.getByTestId('revert-issue-words').click()
  await expect.poll(() => editorText(page)).toBe(TEXT)
})

test('tc-review-suggest-3: Write suggestion asks about that one finding, and its thread continues that conversation', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const harness = installFakeHarness()
  try {
    writeWorkspaceFile(ws, CH, `${TEXT}\n`)
    seedRun(ws, 'rev_write', CH, [{ id: 'w', chapter: CH, exact_quote: 'She was afraid.', title: 'Told feeling' }])
    scriptFakeHarness(ws, [
      { reply: JSON.stringify({ action: 'cut', passage: 'She was afraid.', revised: '', reason: 'The gulls already say it.', change: 'restated' }) },
      { reply: 'Because the gulls carry it.' },
    ])
    await useFakeHarness(harness.executable)
    await openSeededRun(page, 'chapter-1.md', 'rev_write')
    await page.getByTestId('write-suggestion-w').click()
    await expect(page.getByTestId('review-accept-button')).toHaveText('Cut', { timeout: 20000 })
    expect(fakeHarnessCalls(ws)).toBe(1)
    const saved = (await getRun('rev_write')).issues[0]
    expect(saved).toMatchObject({ suggestion_action: 'cut', change: 'restated', status: 'pending', exact_quote: 'She was afraid. ' })
    const prompt = (n: number) => readWorkspaceFile(ws, `outputs/e2e-fake-harness.prompt-${n}.txt`)
    expect(prompt(1)).toContain('MODE: Suggest')
    expect(prompt(1)).toContain('Told feeling')

    // Nothing says what the cut repeats, so it is High until the author says otherwise
    expect(saved).toMatchObject({ risk: 'high' })
    const label = page.getByTestId('review-popover').getByTestId('risk-w')
    await expect(label).toHaveAttribute('title', /^High risk: .*not what/)
    await label.selectOption('low')
    await expect.poll(async () => (await getRun('rev_write')).issues[0].risk_override).toBe('low')
    await expect(page.getByTestId('risk-filter-low')).toHaveText('Low risk (1)')

    // The thread picks that conversation up, so it isn't told about the issue again
    await page.getByTestId('review-discuss-button').click()
    await sendThreadMessage(page, 'discuss', 'Why cut it?')
    await expect(page.getByText('Because the gulls carry it.')).toBeVisible({ timeout: 20000 })
    expect(prompt(2)).toContain('Why cut it?')
    expect(prompt(2)).not.toContain('Told feeling')
  } finally {
    harness.dispose()
  }
})
