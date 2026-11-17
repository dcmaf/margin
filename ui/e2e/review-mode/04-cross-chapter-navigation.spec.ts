import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { Page } from '@playwright/test'
import { test, expect, gotoApp, selectFileInSidebar, pace } from '../telemetry-inspector/helpers'

const CH1 = 'chapters/chapter-1.md'
const CH2 = 'chapters/chapter-2.md'
const CH2_TEXT = '# Chapter 2\n\nMiller waited by the lockers until the hall went quiet.\n'

const readDisk = (wsPath: string, rel: string) => readFileSync(join(wsPath, rel), 'utf-8').replace(/\r\n/g, '\n')

/** Mock a review that reports one issue in each chapter. */
async function mockTwoChapterReview(page: Page, extraChapter?: string) {
  const issue = (id: string, chapter: string, quote: string) =>
    JSON.stringify({
      id,
      chapter,
      category: 'style',
      diagnosis: 'Flat phrasing.',
      prefix: '',
      exact_quote: quote,
      suffix: '',
      suggested_replacement: quote.toUpperCase(),
    })
  const issues = [issue('iss-ch1', CH1, 'Chapter 1'), issue('iss-ch2', CH2, 'Miller waited by the lockers')]
  if (extraChapter) issues.push(issue('iss-missing', extraChapter, 'Nowhere'))
  await page.route('**/api/assist/review', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      body: [
        'data: {"status": "planning"}',
        '',
        `data: {"status": "issues", "issues": [${issues.join(',')}]}`,
        '',
        `data: {"status": "complete", "total_issues": ${issues.length}}`,
        '',
      ].join('\n'),
    })
  })
}

/** Open chapter 1, type into it, and run the mocked review. */
async function editChapterOneAndReview(page: Page) {
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  const editor = page.locator('.ProseMirror').first()
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' Typed before the review.')
  await pace(page, 200)

  const modeSwitcher = page.getByTestId('mode-switcher-button')
  await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
  await modeSwitcher.click()
  await pace(page, 100)
  await modeSwitcher.click()
  await pace(page, 200)
  await page.getByTestId('run-review-button').click()
  await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })
}

// Regression: clicking a review card for another chapter set the open path without
// loading that chapter's text. The editor still held the previous chapter, and the
// next save wrote it into the clicked chapter (0005 overwrote 0010 in a real manuscript).
test.describe('Review Mode - Cross-chapter navigation', () => {
  test('tc-review-5: clicking a card in another chapter opens that chapter without overwriting it', async ({
    page,
    testWorkspace,
  }) => {
    writeFileSync(join(testWorkspace.path, CH2), CH2_TEXT)
    await mockTwoChapterReview(page)
    await editChapterOneAndReview(page)
    const editor = page.locator('.ProseMirror').first()

    await page.getByTestId('review-issue-card-iss-ch2').click()
    await expect(editor).toContainText('Miller waited by the lockers', { timeout: 5000 })
    await expect(editor).not.toContainText('Typed before the review.')

    // The outgoing chapter was saved before the switch, into its own file.
    await expect.poll(() => readDisk(testWorkspace.path, CH1), { timeout: 5000 }).toContain('Typed before the review.')

    // Saves on the new chapter (Mod+S, blur) keep its own text on disk. (Focus directly:
    // the selected issue's popover covers the editor.)
    await editor.focus()
    await page.keyboard.press('ControlOrMeta+s')
    await editor.blur()
    await pace(page, 1000)
    expect(readDisk(testWorkspace.path, CH2)).toBe(CH2_TEXT)

    // And back again: chapter 1 shows its saved edit, chapter 2 is still untouched.
    await page.getByTestId('review-issue-card-iss-ch1').click()
    await expect(editor).toContainText('Typed before the review.', { timeout: 5000 })
    await expect(editor).not.toContainText('Miller waited by the lockers')
    await pace(page, 500)
    expect(readDisk(testWorkspace.path, CH2)).toBe(CH2_TEXT)
  })

  test('tc-review-6: a card for a chapter missing from the workspace leaves the open chapter in place', async ({
    page,
    testWorkspace,
  }) => {
    writeFileSync(join(testWorkspace.path, CH2), CH2_TEXT)
    await mockTwoChapterReview(page, 'chapters/chapter-99.md')
    await editChapterOneAndReview(page)
    const editor = page.locator('.ProseMirror').first()

    await page.getByTestId('review-issue-card-iss-missing').click()
    await expect(page.getByText(/Could not find "chapters\/chapter-99\.md"/).first()).toBeVisible({ timeout: 5000 })
    await expect(editor).toContainText('Typed before the review.')
    await pace(page, 1000)
    expect(readDisk(testWorkspace.path, CH2)).toBe(CH2_TEXT)
  })
})
