import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, selectTextInEditor, mockAiAssistSse, clickStageOrSnapshot, pace } from '../helpers'

test.describe('Group 3: Rewrite Review - TC-3.2 Rewrite & Reject', () => {
  test('rejects rewrite, safely restoring previous text', async ({ page }) => {
    await gotoApp(page)
    await pace(page, 400)

    await selectFileInSidebar(page, 'chapter-1.md')

    const originalText = 'The explorer found an ancient silver key on the desk.'
    await setEditorContent(page, originalText)
    await clickStageOrSnapshot(page)

    const targetPhrase = 'ancient silver key'
    const replacementText = 'glowing crystal orb'

    // 1. Mock SSE assist endpoint
    await mockAiAssistSse(page, {
      chunks: ['glowing crystal orb'],
      output: replacementText,
    })

    // 2. Select passage and execute rewrite
    await selectTextInEditor(page, targetPhrase)
    const bubbleMenu = page.locator('.bubble-menu-wrapper')
    await bubbleMenu.locator('button', { hasText: 'Rewrite' }).click()
    const rewriteInput = bubbleMenu.locator('input[placeholder*="Describe changes"]')
    await rewriteInput.fill('Change key to orb')
    await rewriteInput.press('Enter')
    await pace(page, 500)

    // 3. The rewrite is in place, highlighted for review
    await expect(page.locator('.ProseMirror .ai-diff-block')).toContainText(replacementText, { timeout: 5000 })

    // 4. Click Reject button
    const rejectBtn = page.locator('.reject-btn')
    await rejectBtn.click()
    await pace(page, 400)

    // 5. Verify diff decorations are cleared and original text is restored
    await expect(page.locator('.ProseMirror .accept-btn')).toHaveCount(0)
    await expect(page.locator('.ProseMirror')).toHaveText(originalText)
  })
})
