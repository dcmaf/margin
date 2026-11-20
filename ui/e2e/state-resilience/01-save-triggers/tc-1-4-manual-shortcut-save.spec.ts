import { test, expect, gotoApp, selectFileInSidebar, readFileFromDisk, pace } from '../helpers'

test.describe('Save Trigger 4 - Manual Shortcut (Ctrl+S / Cmd+S)', () => {
  test('tc-1-4: Forces immediate document save upon Mod+S keyboard shortcut', async ({ page, testWorkspace }) => {
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toBeVisible({ timeout: 10000 })

    await editor.click()
    await page.keyboard.type('\n\nSaved instantly via manual Ctrl+S shortcut.')

    // Press Control+S (or Meta+S)
    await page.keyboard.press('Control+s')

    // Brief wait for save network call
    await page.waitForTimeout(500)

    const diskContent = readFileFromDisk(testWorkspace.path, 'chapter-1.md')
    expect(diskContent).toContain('Saved instantly via manual Ctrl+S shortcut.')
  })
})
