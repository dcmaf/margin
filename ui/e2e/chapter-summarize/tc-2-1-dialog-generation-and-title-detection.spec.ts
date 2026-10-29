import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, mockGenerateManifestSummary } from './helpers'

test.describe('Chapter Summarize - Dialog Generation and Structured Fields', () => {
  test('tc-2-1: Detects title and summary into separate editable fields with live manifest preview', async ({ page }) => {
    // Mock the backend AI endpoint with structured response
    await mockGenerateManifestSummary(page, {
      title: 'Arrival at the Citadel',
      summary: 'The iron gates open as Lord Joshua peers into the shadowed interior.',
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // Ensure document has 2+ paragraphs
    await setEditorContent(
      page,
      '# Arrival at the Citadel\n\nThe iron gates swung open with a grinding shudder of metal on ancient stone.\n\nLord Joshua stared into the shadowed darkness of the citadel courtyard.'
    )

    const summarizeBtn = page.locator('button').filter({ hasText: 'Summarize' })
    await expect(summarizeBtn).toBeEnabled()
    await summarizeBtn.click()

    // Dialog should open
    await expect(page.locator('h3', { hasText: 'Update Manifest Summary' })).toBeVisible({ timeout: 5000 })

    // Verify Title input received detected title
    const titleInput = page.locator('#manifest-title-input')
    await expect(titleInput).toHaveValue('Arrival at the Citadel', { timeout: 10000 })

    // Verify Summary textarea received summary text
    const summaryInput = page.locator('#manifest-summary-input')
    await expect(summaryInput).toHaveValue(
      'The iron gates open as Lord Joshua peers into the shadowed interior.',
      { timeout: 10000 }
    )

    // Verify formatted live preview
    const preview = page.locator('text=- chapter-1.md — Arrival at the Citadel. The iron gates open as Lord Joshua peers into the shadowed interior.')
    await expect(preview).toBeVisible()

    // Edit the title input and verify live preview reacts immediately
    await titleInput.fill('Arrival at the Iron Citadel')
    const updatedPreview = page.locator('text=- chapter-1.md — Arrival at the Iron Citadel. The iron gates open as Lord Joshua peers into the shadowed interior.')
    await expect(updatedPreview).toBeVisible()

    // Close the dialog
    await page.keyboard.press('Escape')
    await expect(page.locator('h3', { hasText: 'Update Manifest Summary' })).not.toBeVisible()
  })
})
