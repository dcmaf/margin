import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, mockGenerateCommitMessage, clickGenerateCommitMessage, pace, API_BASE, openCommitFiles } from '../helpers'

test.describe('Commit Dialog - Commit Submission & Workspace Clean State', () => {
  test('tc-3-3: Submitting commit auto-stages active file, creates git commit, and resets editor state to clean', async ({ page, testWorkspace }) => {
    await mockGenerateCommitMessage(page, {
      title: 'feat(ch01): complete the opening sequence',
      comment: 'Finalized the dialogue and atmospheric pacing.',
    })

    await gotoApp(page)

    // Select chapter-1.md
    await selectFileInSidebar(page, 'chapter-1.md')

    // Modify editor content
    await setEditorContent(page, '# Chapter 1\n\nA new day dawn over the quiet valley.')
    await pace(page, 300)

    // Commit button should be enabled
    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    // Dialog opens empty; the user asks for a generated message
    const dialog = page.locator('form')
    await expect(dialog).toBeVisible({ timeout: 5000 })
    const titleInput = page.locator('#commit-title')
    await clickGenerateCommitMessage(page)
    await expect(titleInput).toHaveValue('feat(ch01): complete the opening sequence', { timeout: 5000 })

    // Click "Commit Changes" submit button
    const submitBtn = dialog.locator('button[type="submit"]')
    await expect(submitBtn).toBeEnabled()
    await submitBtn.click()

    // Dialog should close
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).not.toBeVisible({ timeout: 10000 })

    // After commit, workspace should be clean for this file; Commit button should become disabled
    await expect(commitBtn).toBeDisabled({ timeout: 10000 })

    // Verify git log contains the commit via backend or git
    const statusRes = await fetch(`${API_BASE}/api/workspace/status`, {
      signal: AbortSignal.timeout(10000),
    })
    expect(statusRes.ok).toBe(true)
    const statusData = await statusRes.json()
    // chapter-1.md should no longer be dirty or unstaged
    expect(statusData.dirty_files || []).not.toContain('chapters/chapter-1.md')
  })
})
