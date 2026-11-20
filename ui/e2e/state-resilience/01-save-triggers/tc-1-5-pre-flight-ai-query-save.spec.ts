import { test, expect, gotoApp, selectFileInSidebar, readFileFromDisk, mockAiAssistSse, pace } from '../helpers'

test.describe('Save Trigger 5 - Pre-Flight AI Query Save', () => {
  test('tc-1-5: Flushes dirty editor edits to disk before initiating AI query', async ({ page, testWorkspace }) => {
    let diskContentAtRequestTime = ''

    // Intercept assist endpoint and inspect disk file at exact moment assist request arrives
    await page.route('**/api/assist/simple', async (route) => {
      diskContentAtRequestTime = readFileFromDisk(testWorkspace.path, 'chapter-1.md')
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: 'data: {"status": "generating"}\n\ndata: {"status": "done", "output": "AI reply"}\n\n',
      })
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toBeVisible({ timeout: 10000 })

    await editor.click()
    await page.keyboard.type('\n\nFresh paragraph typed right before querying assistant.')

    // Submit an instruction in SimpleAssist without waiting for the 2s debounce
    const assistInput = page.locator('div[contenteditable="true"]').filter({ hasText: '' }).last()
    await expect(assistInput).toBeVisible({ timeout: 5000 })
    await assistInput.click()
    await page.keyboard.type('Review this paragraph')

    // Click submit button in SimpleAssist
    const submitBtn = page.locator('button[title="Send instruction"], button[aria-label="Send instruction"]').first()
    if (await submitBtn.isVisible()) {
      await submitBtn.click()
    } else {
      await page.keyboard.press('Enter')
    }

    // Wait for the assist request to have completed
    await page.waitForTimeout(600)

    // Pre-flight trigger must guarantee that the disk already contained the unsaved text
    expect(diskContentAtRequestTime).toContain('Fresh paragraph typed right before querying assistant.')
  })
})
