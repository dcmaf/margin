import { test, expect, gotoApp, selectFileInSidebar } from '../telemetry-inspector/helpers'
import { enterReviewMode, restoreSettings, seedRun, snapshotSettings, writeWorkspaceFile, type Json } from './real-backend-helpers'

/**
 * Regression: the History button listed reviews among the chats, and opening one (or a chat while in
 * Review mode) changed nothing on screen. Reviews now have their own tab, which opens the saved run.
 */

const CH = 'chapters/chapter-1.md'

const LOGS = [
  { id: 'log-chat', mode: 'chat', session_id: 'sess-chat', instruction: 'Who is Ada?', output: 'A harbour keeper.', timestamp: '2026-01-02T10:00:00' },
  { id: 'log-review', mode: 'review_harness', session_id: 'rev_history', instruction: 'Watch the rain', output: '', timestamp: '2026-01-03T10:00:00' },
].map(log => ({ system_prompt: '', user_prompt: '', success: true, ...log }))

let settingsSnapshot: Json = {}

test.beforeEach(async () => {
  settingsSnapshot = await snapshotSettings()
})

test.afterEach(async () => {
  await restoreSettings(settingsSnapshot)
})

test('tc-review-history-1: History opens saved reviews and chats from any mode', async ({ page, testWorkspace }) => {
  writeWorkspaceFile(testWorkspace.path, CH, '# Chapter 1\n\nThe rain fell. Ada waited.\n')
  seedRun(testWorkspace.path, 'rev_history', CH, [{ id: 'iss-h1', chapter: CH, exact_quote: 'The rain fell.' }])
  await page.route('**/api/assist/simple/logs*', route => route.fulfill({ json: LOGS }))
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  const history = page.getByTestId('assist-history-button')
  const menu = page.getByTestId('assist-history-menu')
  const modeSwitcher = page.getByTestId('mode-switcher-button')

  // In Review mode, History starts on the reviews and opens one
  await enterReviewMode(page)
  await history.click()
  await menu.getByTestId('review-run-open-rev_history').click()
  await expect(menu).toHaveCount(0)
  await expect(page.getByTestId('review-issue-card-iss-h1')).toBeVisible({ timeout: 10000 })

  // A chat opened from Review mode is shown, and reviews are not listed as chats
  await history.click()
  await menu.getByTestId('history-tab-chats').click()
  await expect(menu.getByText('Watch the rain')).toHaveCount(0)
  await menu.getByText('Who is Ada?').click()
  await expect(modeSwitcher).toHaveAttribute('title', /^Mode: Chat/)
  await expect(page.getByText('A harbour keeper.')).toBeVisible()

  // Outside Review mode it starts on the chats, and opening a review switches to Review mode
  await history.click()
  await expect(menu.getByText('Who is Ada?')).toBeVisible()
  await menu.getByTestId('history-tab-reviews').click()
  await menu.getByTestId('review-run-open-rev_history').click()
  await expect(modeSwitcher).toHaveAttribute('title', /^Mode: Review/)
  await expect(page.getByTestId('review-issue-card-iss-h1')).toBeVisible({ timeout: 10000 })

  // Deleting there removes the run
  await history.click()
  await menu.getByTestId('review-run-delete-rev_history').click()
  await menu.getByTestId('review-run-delete-confirm-rev_history').click()
  await expect(menu.getByText('No saved runs yet.')).toBeVisible()
})
