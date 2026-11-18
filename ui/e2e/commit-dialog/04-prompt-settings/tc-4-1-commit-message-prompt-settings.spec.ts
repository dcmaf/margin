import { test, expect, gotoApp, pace, openSettingsModal, closeSettingsModal, API_BASE } from '../helpers'

test.describe('Commit Dialog - Commit Message Prompt Settings', () => {
  test('tc-4-1: View, edit, and save Commit Message prompt in Settings Context tab', async ({ page }) => {
    // 1. Fetch original prompt content before the test to ensure restoration
    let originalPromptContent = ''
    try {
      const getRes = await fetch(`${API_BASE}/api/assist/prompts/commit-message.md`, {
        signal: AbortSignal.timeout(10000),
      })
      if (getRes.ok) {
        const data = await getRes.json()
        originalPromptContent = data.content || ''
      }
    } catch {}

    try {
      await gotoApp(page)

      // 2. Open Settings Modal
      await openSettingsModal(page)

      // 3. Click the Context tab in settings sidebar
      const contextTab = page.locator('button', { hasText: 'Context' }).first()
      await expect(contextTab).toBeVisible()
      await contextTab.click()

      // 4. Locate Agent Prompts dropdown and choose Commit Message
      const promptDropdown = page.locator('.w-\\[280px\\] button').first()
      await expect(promptDropdown).toBeVisible({ timeout: 5000 })
      await promptDropdown.click()

      const commitOption = page.locator('button', { hasText: 'Commit Message' }).last()
      await expect(commitOption).toBeVisible({ timeout: 5000 })
      await commitOption.click()

      // 5. Verify prompt description is visible
      await expect(
        page.locator('text=Generates conventional Git commit titles and narrative summaries describing document changes.')
      ).toBeVisible()

      // 6. Verify prompt textarea loads content containing conventional commit rules
      const promptTextarea = page.locator('textarea').filter({ hasText: 'Conventional commit format' }).first()
      await expect(promptTextarea).toBeVisible({ timeout: 10000 })
      await expect(promptTextarea).toContainText('Conventional commit format')
      await expect(promptTextarea).toContainText('{"title": "...", "comment": "..."}')

      // 7. Test editing and saving
      const currentVal = await promptTextarea.inputValue()
      const testEditedVal = `${currentVal}\n# E2E Test Verification Marker`
      await promptTextarea.fill(testEditedVal)

      // Verify "Unsaved changes" indicator appears
      await expect(page.locator('text=Unsaved changes')).toBeVisible()

      // Click "Save"
      const saveBtn = page.locator('button', { hasText: 'Save' })
      await expect(saveBtn).toBeEnabled()
      await saveBtn.click()

      // Verify "Saved" indicator appears
      await expect(page.locator('text=Saved')).toBeVisible({ timeout: 5000 })

      // 8. Close the settings modal
      await closeSettingsModal(page)
    } finally {
      // 9. Teardown: Unconditionally restore original prompt content to avoid git worktree residue
      if (originalPromptContent) {
        try {
          await fetch(`${API_BASE}/api/assist/prompts/commit-message.md`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: originalPromptContent }),
            signal: AbortSignal.timeout(10000),
          })
        } catch {}
      }
    }
  })
})
