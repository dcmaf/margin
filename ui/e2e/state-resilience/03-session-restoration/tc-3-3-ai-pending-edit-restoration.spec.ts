import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, selectTextInEditor, mockAiAssistSse, pace } from '../helpers'

test.describe('Session State Restoration - In-Progress AI Diff Review', () => {
  test('tc-3-3: Preserves active AI diff review, decorations, and review widget across reload', async ({ page }) => {
    const originalText = 'The ship sailed into the stormy harbor under dark clouds.'
    const targetPhrase = 'stormy harbor under dark clouds'
    const replacementText = 'A beautifully revised opening sentence that completely transforms the scene.'

    // Mock assist SSE stream with rewritten text
    await mockAiAssistSse(page, {
      output: replacementText,
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, originalText)

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toBeVisible({ timeout: 10000 })

    // Select passage in editor
    await selectTextInEditor(page, targetPhrase)

    // Open Rewrite mode in bubble menu
    const bubbleMenu = page.locator('.bubble-menu-wrapper')
    await expect(bubbleMenu).toBeVisible({ timeout: 5000 })

    const rewriteBtn = bubbleMenu.locator('button', { hasText: 'Rewrite' })
    await rewriteBtn.click()
    await pace(page, 200)

    // Fill instruction and submit
    const rewriteInput = bubbleMenu.locator('input[placeholder*="Describe changes"]')
    await expect(rewriteInput).toBeVisible({ timeout: 5000 })
    await rewriteInput.fill('Rewrite this passage')
    await rewriteInput.press('Enter')
    await pace(page, 500)

    // Wait for the AI edit review widget and diff addition to render
    const reviewWidget = page.locator('.ProseMirror .accept-btn')
    await expect(reviewWidget).toBeVisible({ timeout: 10000 })
    const acceptBtn = page.locator('.ProseMirror .accept-btn')
    const rejectBtn = page.locator('.ProseMirror .reject-btn')
    await expect(acceptBtn).toBeVisible({ timeout: 5000 })
    await expect(rejectBtn).toBeVisible({ timeout: 5000 })
    await expect(page.locator('.ProseMirror .ai-diff-block').first()).toBeVisible({ timeout: 5000 })

    // Verify localStorage has the pending edit stored
    const storedEdit = await page.evaluate(() => localStorage.getItem('margin-pending-edit'))
    expect(storedEdit).not.toBeNull()

    // Reload the page
    await page.reload()

    // After reload, verify that the in-progress AI diff review is restored:
    // 1. Accept / Reject review widget is visible
    const reloadedReviewWidget = page.locator('.ProseMirror .accept-btn')
    await expect(reloadedReviewWidget).toBeVisible({ timeout: 10000 })
    const reloadedAcceptBtn = page.locator('.ProseMirror .accept-btn')
    const reloadedRejectBtn = page.locator('.ProseMirror .reject-btn')
    await expect(reloadedAcceptBtn).toBeVisible({ timeout: 5000 })
    await expect(reloadedRejectBtn).toBeVisible({ timeout: 5000 })

    // 2. The inline diff decoration is visible
    await expect(page.locator('.ProseMirror .ai-diff-block').first()).toBeVisible({ timeout: 5000 })

    // 3. Rejecting the restored preview cleans up the preview and removes it from storage
    await reloadedRejectBtn.click()
    await pace(page, 400)

    await expect(page.locator('.ProseMirror .accept-btn')).toHaveCount(0)
    const storedEditAfterReject = await page.evaluate(() => localStorage.getItem('margin-pending-edit'))
    expect(storedEditAfterReject).toBeNull()
  })
})
