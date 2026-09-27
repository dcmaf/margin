import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, selectTextInEditor, mockAiAssistSse, pace } from '../helpers'

test.describe('Group 3: Rewrite Review - TC-3.1 Rewrite & Accept', () => {
  test('executes rewrite via bubble menu, renders review highlight, and accepts changes', async ({ page }) => {
    await gotoApp(page)
    await pace(page, 400)

    await selectFileInSidebar(page, 'chapter-1.md')

    const originalText = 'The ship sailed into the stormy harbor under dark clouds.'
    await setEditorContent(page, originalText)

    const targetPhrase = 'stormy harbor under dark clouds'
    const replacementText = 'serene bay bathed in morning sunlight'

    // 1. Mock SSE assist endpoint
    await mockAiAssistSse(page, {
      chunks: ['serene bay ', 'bathed in morning sunlight'],
      output: replacementText,
    })

    // 2. Select passage in editor
    await selectTextInEditor(page, targetPhrase)

    // 3. Open Rewrite mode in bubble menu
    const bubbleMenu = page.locator('.bubble-menu-wrapper')
    await expect(bubbleMenu).toBeVisible({ timeout: 5000 })

    const rewriteBtn = bubbleMenu.locator('button', { hasText: 'Rewrite' })
    await rewriteBtn.click()
    await pace(page, 200)

    // 4. Fill instruction and submit
    const rewriteInput = bubbleMenu.locator('input[placeholder*="Describe changes"]')
    await expect(rewriteInput).toBeVisible({ timeout: 5000 })
    await rewriteInput.fill('Make it calm and bright')
    await rewriteInput.press('Enter')
    await pace(page, 500)

    // 5. Verify review highlight in editor
    await expect(page.locator('.ProseMirror .ai-diff-block')).toContainText(replacementText, { timeout: 5000 })

    const acceptBtn = page.locator('.accept-btn')
    const rejectBtn = page.locator('.reject-btn')
    await expect(acceptBtn).toBeVisible()
    await expect(rejectBtn).toBeVisible()

    // 6. Click Accept
    await acceptBtn.click()
    await pace(page, 400)

    // 7. Verify preview decorations are cleared and new content is kept
    await expect(page.locator('.ProseMirror .accept-btn')).toHaveCount(0)
    await expect(page.locator('.ProseMirror')).toContainText(replacementText)
    await expect(page.locator('.ProseMirror')).not.toContainText(targetPhrase)
  })
})
