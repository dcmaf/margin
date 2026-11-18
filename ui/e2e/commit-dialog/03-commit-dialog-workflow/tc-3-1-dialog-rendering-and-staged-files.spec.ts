import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, stageFileViaApi, modifyFileOnDisk, mockGenerateCommitMessage, pace, openCommitFiles } from '../helpers'

test.describe('Commit Dialog - Inspection Modal & Staged Files List', () => {
  test('tc-3-1: Dialog renders staged files, badges, and unstaged modification warnings', async ({ page, testWorkspace }) => {
    await mockGenerateCommitMessage(page, {
      title: 'feat(ch01): introduce novel prologue',
      comment: 'Initial scene and narrative setup.',
    })

    // Stage an external file (characters/protagonist.md)
    await stageFileViaApi(testWorkspace.path, 'characters/protagonist.md', '# Protagonist\n\nStaged character background.')

    // Add unstaged modification to that staged file
    modifyFileOnDisk(testWorkspace.path, 'characters/protagonist.md', '# Protagonist\n\nStaged character background.\n\nUnstaged addition!')

    await gotoApp(page)

    // Select chapter-1.md and modify it
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nActive chapter text awaiting commit.')
    await pace(page, 300)

    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    // Dialog should open
    const dialog = page.locator('form')
    await expect(dialog).toBeVisible({ timeout: 5000 })
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).toBeVisible()

    // Active file name badge in header
    await expect(page.locator('span', { hasText: 'chapter-1.md' }).first()).toBeVisible()

    // File selection list: everything listed is selected by default
    await expect(dialog.getByTestId('commit-file-count')).toHaveText('Files to Commit (2 of 2)')

    // Active file should show 'Auto-Stage & Commit' badge
    await expect(page.locator('span', { hasText: 'Auto-Stage & Commit' })).toBeVisible()

    // Staged modified file should show 'S / M' badge
    await expect(dialog.locator('text=characters/protagonist.md')).toBeVisible()
    await expect(page.locator('span', { hasText: 'S' }).first()).toBeVisible()

    // Warning alert box should indicate unstaged modifications in protagonist.md
    const alertBox = dialog.locator('.p-2', { hasText: 'Notice: Unstaged modifications in' })
    await expect(alertBox).toBeVisible()
    await expect(alertBox).toContainText('protagonist.md')
  })
})
