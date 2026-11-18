import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, mockGenerateCommitMessage, clickGenerateCommitMessage, pace, openCommitFiles } from '../helpers'

test.describe('Commit Dialog - Dismissal and Keyboard Shortcuts', () => {
  test('tc-3-4a: Escape key dismisses the dialog without committing', async ({ page }) => {
    await mockGenerateCommitMessage(page, {
      title: 'feat(ch01): draft opening',
      comment: 'Initial scene.',
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nTesting Escape dismissal.')
    await pace(page, 300)

    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    const dialog = page.locator('form')
    await expect(dialog).toBeVisible({ timeout: 5000 })

    // Press Escape
    await page.keyboard.press('Escape')

    // Dialog should be dismissed
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).not.toBeVisible({ timeout: 5000 })

    // Commit button remains enabled because changes were not committed
    await expect(commitBtn).toBeEnabled()
  })

  test('tc-3-4b: Cancel button dismisses the dialog without committing', async ({ page }) => {
    await mockGenerateCommitMessage(page, {
      title: 'feat(ch01): draft opening',
      comment: 'Initial scene.',
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nTesting Cancel button.')
    await pace(page, 300)

    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    await expect(page.locator('h3', { hasText: 'Commit Changes' })).toBeVisible({ timeout: 5000 })

    // Click Cancel button
    const cancelBtn = page.locator('button', { hasText: 'Cancel' })
    await expect(cancelBtn).toBeVisible()
    await cancelBtn.click()

    // Dialog should be dismissed
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).not.toBeVisible({ timeout: 5000 })
    await expect(commitBtn).toBeEnabled()
  })

  test('tc-3-4c: Clicking outside backdrop dismisses the dialog', async ({ page }) => {
    await mockGenerateCommitMessage(page, {
      title: 'feat(ch01): draft opening',
      comment: 'Initial scene.',
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nTesting backdrop dismissal.')
    await pace(page, 300)

    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    const modalTitle = page.locator('h3', { hasText: 'Commit Changes' })
    await expect(modalTitle).toBeVisible({ timeout: 5000 })

    // Click backdrop at top-left corner outside modal container
    await page.mouse.click(10, 10)

    // Dialog should be dismissed
    await expect(modalTitle).not.toBeVisible({ timeout: 5000 })
    await expect(commitBtn).toBeEnabled()
  })

  test('tc-3-4d: Ctrl+Enter (or Cmd+Enter) keyboard shortcut triggers commit submission', async ({ page }) => {
    await mockGenerateCommitMessage(page, {
      title: 'feat(ch01): hotkey commit test',
      comment: 'Committed via keyboard shortcut.',
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nTesting hotkey commit.')
    await pace(page, 300)

    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    const titleInput = page.locator('#commit-title')
    await clickGenerateCommitMessage(page)
    await expect(titleInput).toHaveValue('feat(ch01): hotkey commit test', { timeout: 5000 })

    // Press Control+Enter or Meta+Enter depending on platform
    const isMac = process.platform === 'darwin'
    if (isMac) {
      await page.keyboard.press('Meta+Enter')
    } else {
      await page.keyboard.press('Control+Enter')
    }

    // Dialog should close and commit should complete
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).not.toBeVisible({ timeout: 10000 })
    await expect(commitBtn).toBeDisabled({ timeout: 10000 })
  })
})
