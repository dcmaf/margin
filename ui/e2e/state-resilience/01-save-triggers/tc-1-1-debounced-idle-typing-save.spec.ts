import { test, expect, gotoApp, selectFileInSidebar, readFileFromDisk, pace } from '../helpers'

test.describe('Save Trigger 1 - Debounced Idle Typing (2s)', () => {
  test('tc-1-1: Persists document to disk automatically after 2s idle typing pause', async ({ page, testWorkspace }) => {
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toBeVisible({ timeout: 10000 })

    // Focus editor and type text
    await editor.click()
    await page.keyboard.type('\n\nNew paragraph persisted via idle debounce timer.')

    // Before debounce finishes (<2s), verify that disk does not have the new text yet
    await page.waitForTimeout(500)
    const diskBefore = readFileFromDisk(testWorkspace.path, 'chapter-1.md')
    expect(diskBefore).not.toContain('persisted via idle debounce timer')

    // Wait for the 2000ms debounce idle timer to expire
    await page.waitForTimeout(2200)

    // After 2s idle pause, verify that file on disk is flushed
    const diskAfter = readFileFromDisk(testWorkspace.path, 'chapter-1.md')
    expect(diskAfter).toContain('persisted via idle debounce timer')
  })
})
