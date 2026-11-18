import {
  test,
  expect,
  gotoApp,
  selectFileInSidebar,
  setEditorContent,
  stageFileViaApi,
  gitInWorkspace,
  writeWorkspaceFile,
  pace,
  openCommitFiles,
} from '../helpers'

const committedFiles = (wsPath: string) =>
  gitInWorkspace(wsPath, ['show', '--no-renames', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort()

test.describe('Commit Dialog - New and modified files', () => {
  test('tc-3-7: offers unstaged new and modified files unselected, selectable one by one or as a group', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    // elara.md is committed, then edited on disk without staging; villain.md is brand new.
    writeWorkspaceFile(ws, 'characters/elara.md', '# Elara\n\nOriginal sheet.\n')
    gitInWorkspace(ws, ['add', '--', 'characters/elara.md'])
    gitInWorkspace(ws, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'elara'])
    writeWorkspaceFile(ws, 'characters/elara.md', '# Elara\n\nRevised sheet, saved but not staged.\n')
    writeWorkspaceFile(ws, 'characters/villain.md', '# Villain\n\nA new character.\n')
    await stageFileViaApi(ws, 'characters/protagonist.md', '# Protagonist\n\nStaged.')

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nThe villain arrives.')
    await pace(page, 300)
    await openCommitFiles(page)

    const dialog = page.locator('form')
    const row = (path: string) => dialog.locator(`[data-commit-file="${path}"]`)
    const box = (path: string) => page.getByRole('checkbox', { name: `Include ${path} in commit` })
    const group = page.getByRole('checkbox', { name: 'Select all new and modified files' })

    await expect(dialog.getByText('New and modified — not staged')).toBeVisible({ timeout: 5000 })
    await expect(row('characters/elara.md')).toContainText('Modified')
    await expect(row('characters/villain.md')).toContainText('New')
    // Staged and the open document start checked; the new/modified section doesn't.
    await expect(box('characters/protagonist.md')).toBeChecked()
    await expect(box('chapters/chapter-1.md')).toBeChecked()
    await expect(box('characters/elara.md')).not.toBeChecked()
    await expect(box('characters/villain.md')).not.toBeChecked()
    await expect(group).not.toBeChecked()

    // One file makes the group partial; the group checkbox then takes all of them.
    await box('characters/villain.md').check()
    await expect(group).toHaveJSProperty('indeterminate', true)
    await group.check()
    await expect(box('characters/elara.md')).toBeChecked()
    await expect(box('characters/villain.md')).toBeChecked()
    // ...and clears them all again.
    await group.uncheck()
    await expect(box('characters/elara.md')).not.toBeChecked()
    await expect(box('characters/villain.md')).not.toBeChecked()

    // Commit the modified sheet only.
    await box('characters/elara.md').check()
    await page.locator('#commit-title').fill('edit(cast): revise Elara')
    await dialog.locator('button[type="submit"]').click()
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).not.toBeVisible({ timeout: 10000 })

    expect(committedFiles(ws)).toEqual(['chapters/chapter-1.md', 'characters/elara.md', 'characters/protagonist.md'])
    expect(gitInWorkspace(ws, ['show', 'HEAD:characters/elara.md'])).toContain('Revised sheet, saved but not staged.')
    expect(gitInWorkspace(ws, ['status', '--porcelain', '--untracked-files=all'])).toContain('?? characters/villain.md')
  })
})
