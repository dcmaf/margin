import { test, expect, gotoApp, selectFileInSidebar, writeWorkspaceFile, gitInWorkspace, openCommitFiles } from '../helpers'

test.describe('Commit Dialog - Untracked documents', () => {
  test('tc-2-4: an untracked document with text is staged and committed', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, 'characters/villain.md', '# Villain\n\nA new character.\n')

    await gotoApp(page)
    await selectFileInSidebar(page, 'villain.md')

    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })

    await openCommitFiles(page)
    const dialog = page.locator('form')
    await expect(page.getByRole('checkbox', { name: 'Include characters/villain.md in commit' })).toBeChecked({ timeout: 5000 })
    await page.locator('#commit-title').fill('feat(cast): add villain')
    await dialog.locator('button[type="submit"]').click()
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).not.toBeVisible({ timeout: 10000 })

    expect(gitInWorkspace(ws, ['show', 'HEAD:characters/villain.md'])).toContain('A new character.')
  })
})
