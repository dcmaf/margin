import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, setCursorInEditor, pace } from '../helpers'

test.describe('Group 2: Auto-Targeting & Staging - TC-2.1 Auto-Paragraph Select on Focus', () => {
  test('automatically targets enclosing paragraph when focusing prompt without explicit selection', async ({ page }) => {
    await gotoApp(page)
    await pace(page, 400)

    await selectFileInSidebar(page, 'chapter-1.md')

    const p1 = 'First paragraph describing the morning mist over the valley.'
    const p2 = 'Second paragraph detailing the mysterious carriage arriving at midnight.'
    const p3 = 'Third paragraph with the villagers watching from behind closed shutters.'

    await setEditorContent(page, `${p1}\n\n${p2}\n\n${p3}`)

    // 1. Position cursor inside the second paragraph without any text selection
    await setCursorInEditor(page, 'mysterious carriage')

    // 2. Click / focus the AI assistant prompt input
    const promptInput = page.locator('.prompt-input')
    await promptInput.click()
    await pace(page, 300)

    // 3. Verify that the enclosing paragraph (p2) is auto-targeted into a selection chip
    const selectionChip = promptInput.locator('.inline-chip[data-role="selection"]')
    await expect(selectionChip).toBeVisible({ timeout: 5000 })
    await expect(selectionChip).toHaveAttribute('data-text', p2)
    await expect(selectionChip).toContainText(`${p2.length} ch`)

    // 4. Verify that .editor-active-selection highlights the second paragraph in the editor
    const activeHighlight = page.locator('.ProseMirror .editor-active-selection')
    await expect(activeHighlight).toBeVisible({ timeout: 5000 })
    await expect(activeHighlight).toHaveText(p2)

    // 5. Verify that focusing when on an empty line does not auto-target empty chips
    // Clear editor to empty doc
    await setEditorContent(page, '\n\n')
    await page.locator('.ProseMirror').click()
    await promptInput.click()
    await pace(page, 300)

    await expect(promptInput.locator('.inline-chip[data-role="selection"]')).toHaveCount(0)
  })

  test('does not auto-target the paragraph when the prompt already has text', async ({ page }) => {
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, 'Only paragraph about the lighthouse keeper.')

    const promptInput = page.locator('.prompt-input')
    await setCursorInEditor(page, 'lighthouse')

    // Put text in the prompt before it gains focus, then focus it.
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('.prompt-input')
      if (!el) return
      el.textContent = 'Tighten this'
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.focus()
    })
    await pace(page, 300)
    await expect(promptInput.locator('.inline-chip[data-role="selection"]')).toHaveCount(0)
  })

  test('does not auto-target the paragraph in Chat mode', async ({ page }) => {
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, 'Only paragraph about the lighthouse keeper.')

    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await expect(modeSwitcher).toHaveAttribute('title', /^Mode: Chat/)
    await setCursorInEditor(page, 'lighthouse')

    const promptInput = page.locator('.prompt-input')
    await promptInput.click()
    await pace(page, 300)
    await expect(promptInput.locator('.inline-chip[data-role="selection"]')).toHaveCount(0)
  })
})
