import { test, expect, gotoApp, setEditorContent, saveActiveDocument, clickStageOrSnapshot, pace } from '../helpers'

test.describe('Group 1: File Status Engine - TC-1.4 Untracked File Badge', () => {
  test('marks a new file Git does not track yet until it is staged', async ({ page }) => {
    await gotoApp(page)
    await pace(page, 1000)

    // 1. Committed files carry no badge
    const committedRow = page.locator('.group').filter({ hasText: 'chapter-1.md' }).first()
    await expect(committedRow).toBeVisible({ timeout: 10000 })
    await expect(committedRow.locator('[role="img"][aria-label^="Untracked"]')).toHaveCount(0)

    // 2. Create a new file in chapters/: Git does not track it yet
    const newFileName = `untracked-${Date.now().toString().slice(-5)}.md`
    const chaptersHeader = page.locator('.group').filter({ hasText: /^chapters/i }).first()
    await chaptersHeader.hover()
    await chaptersHeader.getByRole('button', { name: 'Actions for folder chapters' }).click()
    await page.getByRole('button', { name: 'New file', exact: true }).click()
    await page.locator('input[placeholder*="chapter-2.md"]').first().fill(newFileName)
    await page.locator('input[placeholder*="chapter-2.md"]').first().press('Enter')

    const fileRow = page.locator('.group').filter({ hasText: newFileName }).first()
    await expect(fileRow).toBeVisible({ timeout: 10000 })
    await setEditorContent(page, 'A scene Git has never seen.')
    await saveActiveDocument(page)

    const untrackedBadge = fileRow.locator('[role="img"][aria-label^="Untracked"]')
    await expect(untrackedBadge).toBeVisible({ timeout: 10000 })

    // 3. The collapsed folder shows that it holds a change
    await chaptersHeader.locator('span', { hasText: /^chapters/i }).first().click()
    await expect(chaptersHeader.locator('[data-tip="Contains modified files"]')).toBeVisible({ timeout: 5000 })
    await chaptersHeader.locator('span', { hasText: /^chapters/i }).first().click()
    await expect(fileRow).toBeVisible()

    // 4. Staging starts tracking it: the badge becomes Staged
    await clickStageOrSnapshot(page)
    await expect(fileRow.locator('[role="img"][aria-label="Staged changes"]')).toBeVisible({ timeout: 10000 })
    await expect(untrackedBadge).toHaveCount(0)
  })
})
