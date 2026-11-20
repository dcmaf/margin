import { test, expect, gotoApp, selectFileInSidebar, readFileFromDisk, pace } from '../helpers'

test.describe('Unload Safety Net - Keepalive Request', () => {
  test('tc-2-1: Flushes unsaved edits to disk via keepalive on tab close or page reload', async ({ page, testWorkspace }) => {
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toBeVisible({ timeout: 10000 })

    await editor.click()
    await page.keyboard.type('\n\nCrucial unpersisted edits right before page reload.')

    // Verify disk does not have the text yet prior to reload
    const diskBefore = readFileFromDisk(testWorkspace.path, 'chapter-1.md')
    expect(diskBefore).not.toContain('Crucial unpersisted edits right before page reload.')

    // Reload the page immediately, triggering pagehide / unload keepalive request
    await page.reload()

    // Wait for the reloaded page to be active
    const reloadedEditor = page.locator('.ProseMirror').first()
    await expect(reloadedEditor).toBeVisible({ timeout: 10000 })

    // Verify disk was saved by the unload safety net
    const diskAfter = readFileFromDisk(testWorkspace.path, 'chapter-1.md')
    expect(diskAfter).toContain('Crucial unpersisted edits right before page reload.')
  })
})
