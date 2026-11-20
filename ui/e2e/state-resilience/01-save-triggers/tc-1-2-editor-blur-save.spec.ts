import { test, expect, gotoApp, selectFileInSidebar, readFileFromDisk, pace } from '../helpers'

test.describe('Save Trigger 2 - Editor Blur', () => {
  test('tc-1-2: Persists document to disk immediately upon editor blur', async ({ page, testWorkspace }) => {
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toBeVisible({ timeout: 10000 })

    // Focus editor and type text
    await editor.click()
    await page.keyboard.type('\n\nImmediate save triggered on blur.')

    // Blur editor immediately by blurring ProseMirror
    await page.evaluate(() => {
      const editorInstance = (window as any).__marginEditor
      if (editorInstance) {
        editorInstance.commands.blur()
      }
    })

    // Brief wait for network PUT to resolve
    await page.waitForTimeout(500)

    // Verify disk has the content immediately without waiting for 2s debounce
    const diskContent = readFileFromDisk(testWorkspace.path, 'chapter-1.md')
    expect(diskContent).toContain('Immediate save triggered on blur.')
  })
})
