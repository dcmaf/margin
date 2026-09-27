import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, selectTextInEditor, pace } from '../helpers'

test.describe('Group 2: Auto-Targeting & Staging - TC-2.2 Passage Staging Removal & Backspace Lifecycle', () => {
  test('supports removing staged passage chip via remove button and backspace key', async ({ page }) => {
    await gotoApp(page)
    await pace(page, 400)

    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, 'The clock struck thirteen in the cold tower.')

    // 1. Stage passage using + Margin
    await selectTextInEditor(page, 'cold tower')
    const addMarginBtn = page.locator('.bubble-menu-wrapper button', { hasText: '+ Margin' })
    await addMarginBtn.click()
    await pace(page, 300)

    const promptInput = page.locator('.prompt-input')
    const selectionChip = promptInput.locator('.inline-chip[data-role="selection"]')
    await expect(selectionChip).toBeVisible({ timeout: 5000 })
    await expect(page.locator('.ProseMirror .editor-active-selection')).toBeVisible({ timeout: 5000 })

    // 2. Remove chip via clicking the 'x' remove button
    const removeBtn = selectionChip.locator('.chip-remove')
    await removeBtn.click()
    await pace(page, 300)

    // Verify chip is removed and highlight is cleared
    await expect(promptInput.locator('.inline-chip[data-role="selection"]')).toHaveCount(0)
    await expect(page.locator('.ProseMirror .editor-active-selection')).toHaveCount(0)
    await expect(promptInput).toHaveAttribute('data-show-placeholder', 'true')

    // 3. Stage passage again
    await selectTextInEditor(page, 'cold tower')
    await page.locator('.bubble-menu-wrapper button', { hasText: '+ Margin' }).click()
    await pace(page, 300)

    await expect(promptInput.locator('.inline-chip[data-role="selection"]')).toBeVisible()
    await expect(page.locator('.ProseMirror .editor-active-selection')).toBeVisible()

    // 4. Press Backspace inside empty prompt input to delete chip
    await promptInput.focus()
    await page.keyboard.press('Backspace')
    await pace(page, 300)

    await expect(promptInput.locator('.inline-chip[data-role="selection"]')).toHaveCount(0)
    await expect(page.locator('.ProseMirror .editor-active-selection')).toHaveCount(0)
  })
})
