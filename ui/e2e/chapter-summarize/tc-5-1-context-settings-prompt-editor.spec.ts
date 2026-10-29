import { test, expect, gotoApp, openSettingsModal, closeSettingsModal } from './helpers'

test.describe('Chapter Summarize - Context Settings Prompt Editor', () => {
  test('tc-5-1: View and edit Manifest Summary prompt in Context settings tab', async ({ page }) => {
    await gotoApp(page)

    // 1. Open Settings Modal
    await openSettingsModal(page)

    // 2. Click the Context tab in settings sidebar
    const contextTab = page.locator('button', { hasText: 'Context' }).first()
    await expect(contextTab).toBeVisible()
    await contextTab.click()

    // 3. Locate Agent Prompts dropdown and choose Manifest Summary
    const promptDropdown = page.locator('.w-\\[280px\\] button').first()
    await expect(promptDropdown).toBeVisible({ timeout: 5000 })
    await promptDropdown.click()

    const summarizeOption = page.locator('button', { hasText: 'Manifest Summary' }).last()
    await expect(summarizeOption).toBeVisible({ timeout: 5000 })
    await summarizeOption.click()

    // 4. Verify prompt description is visible
    await expect(
      page.locator('text=Instructions for detecting/inferring document titles and generating concise summaries for folder manifests (e.g. CHAPTERS.md, CHARACTERS.md, STYLES.md).')
    ).toBeVisible()

    // 5. Verify prompt textarea loads content containing document title rules
    const promptTextarea = page.locator('textarea').filter({ hasText: 'Document Title' }).first()
    await expect(promptTextarea).toBeVisible({ timeout: 10000 })
    await expect(promptTextarea).toContainText('Document Title')
    await expect(promptTextarea).toContainText('{max_words}')

    // 6. Close the settings modal
    await closeSettingsModal(page)
  })
})
