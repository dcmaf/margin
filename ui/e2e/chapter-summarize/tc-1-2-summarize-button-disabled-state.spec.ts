import { test, expect, gotoApp, selectFileInSidebar, setEditorContent } from './helpers'

test.describe('Chapter Summarize - Disabled State When Not Qualified', () => {
  test('tc-1-2: Summarize button is disabled when document has fewer than 2 paragraphs', async ({ page }) => {
    await gotoApp(page)

    // Select chapter-1.md
    await selectFileInSidebar(page, 'chapter-1.md')

    const summarizeBtn = page.locator('button').filter({ hasText: 'Summarize' })
    await expect(summarizeBtn).toBeVisible({ timeout: 10000 })

    // Set content to only 1 paragraph
    await setEditorContent(page, 'A single short paragraph with no breaks.')

    // Button should be in disabled state
    await expect(summarizeBtn).toBeDisabled()
    await expect(summarizeBtn).toHaveAttribute(
      'title',
      'Document must contain at least 2 paragraphs to update summary'
    )

    // Attempting to click should not open the dialog
    await summarizeBtn.click({ force: true })
    await expect(page.locator('text=Update Manifest Summary')).not.toBeVisible()

    // Now add a second paragraph
    await setEditorContent(page, 'Paragraph one introduces the setting.\n\nParagraph two continues the narrative action.')

    // Button should now be enabled
    await expect(summarizeBtn).toBeEnabled()
    await expect(summarizeBtn).toHaveAttribute(
      'title',
      /Update summary in CHAPTERS\.md/
    )
  })
})
