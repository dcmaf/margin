import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, selectTextInEditor, pace } from '../helpers'

test.describe('Group 1: Selection Highlighting - TC-1.1 Active Selection Highlight & Dismiss', () => {
  test('selecting text and clicking + Margin stages passage with persistent highlight and dismisses on editor click', async ({ page }) => {
    await gotoApp(page)
    await pace(page, 400)

    // 1. Select chapter-1.md in sidebar
    await selectFileInSidebar(page, 'chapter-1.md')

    // 2. Set deterministic editor content
    const sampleText = 'The old lighthouse stood sentinel over the storm-tossed harbor.\n\nEvery evening the keeper climbed the spiral staircase.'
    await setEditorContent(page, sampleText)

    // 3. Select a specific passage
    const targetSnippet = 'storm-tossed harbor'
    await selectTextInEditor(page, targetSnippet)

    // 4. Verify floating bubble menu appears with "+ Margin" button
    const bubbleMenu = page.locator('.bubble-menu-wrapper')
    await expect(bubbleMenu).toBeVisible({ timeout: 5000 })

    const addMarginBtn = bubbleMenu.locator('button', { hasText: '+ Margin' })
    await expect(addMarginBtn).toBeVisible()

    // 5. Click "+ Margin" to stage passage
    await addMarginBtn.click()
    await pace(page, 300)

    // 6. Verify .editor-active-selection view decoration is applied in the editor
    const activeHighlight = page.locator('.ProseMirror .editor-active-selection')
    await expect(activeHighlight).toBeVisible({ timeout: 5000 })
    await expect(activeHighlight).toHaveText(targetSnippet)

    // 7. Verify passage chip is staged in the assistant prompt
    const stagedChip = page.locator('.prompt-input .inline-chip[data-role="selection"]')
    await expect(stagedChip).toBeVisible({ timeout: 5000 })
    await expect(stagedChip).toHaveAttribute('data-text', targetSnippet)
    await expect(stagedChip).toContainText(`${targetSnippet.length} ch`)

    // 8. Verify prompt input is focused
    const promptInput = page.locator('.prompt-input')
    await expect(promptInput).toBeFocused()

    // 9. Click inside editor to resume typing and verify active selection highlight is cleared
    const editor = page.locator('.ProseMirror')
    await editor.click()
    await pace(page, 300)

    await expect(page.locator('.ProseMirror .editor-active-selection')).toHaveCount(0)
    await expect(page.locator('.prompt-input .inline-chip[data-role="selection"]')).toHaveCount(0)
  })
})
