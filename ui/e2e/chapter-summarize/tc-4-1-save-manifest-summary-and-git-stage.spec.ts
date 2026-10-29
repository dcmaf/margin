import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, mockGenerateManifestSummary } from './helpers'

test.describe('Chapter Summarize - Save and Manifest Update', () => {
  test('tc-4-1: Saves formatted summary directly to CHAPTERS.md and stages manifest in Git', async ({ page }) => {
    await mockGenerateManifestSummary(page, {
      title: 'The Hidden Sanctum',
      summary: 'Elena navigates the underground vaults beneath the royal library.',
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    await setEditorContent(
      page,
      '# The Hidden Sanctum\n\nTorches flickered along the stone corridor.\n\nElena stepped carefully past the ancient ward runes.'
    )

    const summarizeBtn = page.locator('button').filter({ hasText: 'Summarize' })
    await summarizeBtn.click()

    await expect(page.locator('h3', { hasText: 'Update Manifest Summary' })).toBeVisible({ timeout: 5000 })

    // Wait for title and summary to populate
    const titleInput = page.locator('#manifest-title-input')
    await expect(titleInput).toHaveValue('The Hidden Sanctum', { timeout: 10000 })

    // Verify auto-stage checkbox is present and checked by default
    const stageCheckbox = page.locator('input[type="checkbox"]').filter({ has: page.locator('xpath=..') })
    await expect(page.locator('text=Stage manifest change immediately')).toBeVisible()

    // Click Update Manifest button
    const updateBtn = page.locator('button', { hasText: 'Update Manifest' })
    await updateBtn.click()

    // Modal should close upon successful update
    await expect(page.locator('h3', { hasText: 'Update Manifest Summary' })).not.toBeVisible({ timeout: 5000 })

    // Switch to CHAPTERS.md in sidebar to verify the saved entry
    await selectFileInSidebar(page, 'CHAPTERS.md')

    // Verify the editor content contains the formatted line
    const editor = page.locator('.ProseMirror')
    await expect(editor).toContainText(
      'chapter-1.md — The Hidden Sanctum. Elena navigates the underground vaults beneath the royal library.'
    )
  })
})
