import { test, expect, gotoApp, selectFileInSidebar, readFileFromDisk, pace } from '../helpers'

test.describe('Save Trigger 3 - Tab Visibility Change', () => {
  test('tc-1-3: Persists document to disk on tab visibilitychange to hidden', async ({ page, testWorkspace }) => {
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toBeVisible({ timeout: 10000 })

    await editor.click()
    await page.keyboard.type('\n\nSaved when tab switches away.')

    // Simulate tab visibility change to hidden
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      })
      document.dispatchEvent(new Event('visibilitychange'))
    })

    // Brief wait for network PUT to resolve
    await page.waitForTimeout(500)

    const diskContent = readFileFromDisk(testWorkspace.path, 'chapter-1.md')
    expect(diskContent).toContain('Saved when tab switches away.')
  })
})
