import { test, expect, gotoApp, selectFileInSidebar } from './helpers'

test.describe('Chapter Summarize - Button Visibility on Manifest Files', () => {
  test('tc-1-1: Summarize button is hidden when a manifest document is selected', async ({ page }) => {
    await gotoApp(page)

    // 1. Select a regular chapter file (e.g. chapter-1.md)
    await selectFileInSidebar(page, 'chapter-1.md')

    // Summarize button should be present in the toolbar
    const summarizeBtn = page.locator('button').filter({ hasText: 'Summarize' })
    await expect(summarizeBtn).toBeVisible({ timeout: 10000 })

    // 2. Select CHAPTERS.md manifest file in sidebar
    await selectFileInSidebar(page, 'CHAPTERS.md')

    // Bottom toolbar is visible, but Summarize button MUST be completely hidden
    await expect(page.locator('.editor-bottom-bar')).toBeVisible({ timeout: 10000 })
    await expect(summarizeBtn).not.toBeVisible()

    // 3. Select CHARACTERS.md manifest file in sidebar
    await selectFileInSidebar(page, 'CHARACTERS.md')
    await expect(summarizeBtn).not.toBeVisible()

    // 4. Select STYLES.md manifest file in sidebar
    await selectFileInSidebar(page, 'STYLES.md')
    await expect(summarizeBtn).not.toBeVisible()

    // 5. Select chapter-1.md again -> Summarize button returns
    await selectFileInSidebar(page, 'chapter-1.md')
    await expect(summarizeBtn).toBeVisible({ timeout: 10000 })
  })
})
