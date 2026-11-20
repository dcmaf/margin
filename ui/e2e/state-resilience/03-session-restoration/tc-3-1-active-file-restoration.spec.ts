import { test, expect, gotoApp, selectFileInSidebar, modifyFileOnDisk, pace } from '../helpers'

test.describe('Session State Restoration - Active File', () => {
  test('tc-3-1: Restores previously active document upon browser reload', async ({ page, testWorkspace }) => {
    // Create an additional file in the workspace
    modifyFileOnDisk(testWorkspace.path, 'characters/antagonist.md', '# Antagonist\n\nThe rival mastermind.')

    await gotoApp(page)

    // Expand characters folder if needed and select antagonist.md
    const folderItem = page.locator('span', { hasText: 'characters' }).first()
    if (await folderItem.isVisible()) {
      await folderItem.click()
    }
    await selectFileInSidebar(page, 'antagonist.md')

    // Confirm antagonist.md is loaded in the editor
    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toContainText('The rival mastermind.', { timeout: 10000 })

    // Verify localStorage has the active file path stored
    const storedPath = await page.evaluate(() => localStorage.getItem('margin-current-file-path'))
    expect(storedPath).toBe('characters/antagonist.md')

    // Reload the page
    await page.reload()

    // Assert that after page reload, the same file is automatically restored and visible in the editor
    const reloadedEditor = page.locator('.ProseMirror').first()
    await expect(reloadedEditor).toBeVisible({ timeout: 10000 })
    await expect(reloadedEditor).toContainText('The rival mastermind.', { timeout: 10000 })

    // Verify document displays formatted without deleted/struck-through content
    await expect(page.locator('.diff-deletion-block')).toHaveCount(0)

    // Verify ctrl-Z has no effect after restored state
    await reloadedEditor.click()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
    await pace(page, 300)
    await expect(reloadedEditor).toContainText('The rival mastermind.', { timeout: 5000 })
    await expect(page.locator('.diff-deletion-block')).toHaveCount(0)
  })
})
