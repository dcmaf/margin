import {
  test,
  expect,
  gotoApp,
  selectFileInSidebar,
  setEditorContent,
  gitInWorkspace,
  writeWorkspaceFile,
  pace,
  openCommitFiles,
} from '../helpers'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const committedFiles = (wsPath: string) =>
  gitInWorkspace(wsPath, ['show', '--no-renames', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort()

test.describe('Commit Dialog - Referenced and unused images', () => {
  test('tc-3-8: pre-selects images documents use, marks the rest unused, and selects all unused on request', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    // gallery.md (saved, committed) uses saved.png; the open chapter will use live.png
    // before it is saved; spare-1/2 are used nowhere.
    writeWorkspaceFile(ws, 'characters/gallery.md', '# Gallery\n\n![a](assets/generated/saved.png)\n')
    gitInWorkspace(ws, ['add', '--', 'characters/gallery.md'])
    gitInWorkspace(ws, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'gallery'])
    for (const name of ['saved', 'live', 'spare-1', 'spare-2']) {
      writeWorkspaceFile(ws, `assets/generated/${name}.png`, PNG_BYTES)
    }

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nSee assets/generated/live.png for the scene.')
    await pace(page, 300)
    await openCommitFiles(page)

    const dialog = page.locator('form')
    const row = (path: string) => dialog.locator(`[data-commit-file="${path}"]`)
    const box = (path: string) => page.getByRole('checkbox', { name: `Include ${path} in commit` })
    const used = dialog.getByRole('group', { name: 'Images used in documents' })
    const unused = dialog.getByRole('group', { name: 'Images not used in any document' })

    await expect(used.locator('[data-commit-file]')).toHaveCount(2, { timeout: 5000 })
    await expect(used.locator('[data-commit-file="assets/generated/saved.png"]')).toContainText('used in gallery')
    await expect(used.locator('[data-commit-file="assets/generated/live.png"]')).toContainText('used in chapter-1')
    await expect(unused.locator('[data-commit-file]')).toHaveCount(2)
    await expect(row('assets/generated/spare-1.png')).toContainText('not used')

    await expect(box('assets/generated/saved.png')).toBeChecked()
    await expect(box('assets/generated/live.png')).toBeChecked()
    await expect(box('assets/generated/spare-1.png')).not.toBeChecked()
    await expect(box('assets/generated/spare-2.png')).not.toBeChecked()

    await page.getByRole('checkbox', { name: 'Select all unused images' }).check()
    await expect(box('assets/generated/spare-1.png')).toBeChecked()
    await expect(box('assets/generated/spare-2.png')).toBeChecked()
    // Then leave one back out.
    await box('assets/generated/spare-2.png').uncheck()
    await expect(page.getByRole('checkbox', { name: 'Select all unused images' })).toHaveJSProperty('indeterminate', true)

    await page.locator('#commit-title').fill('feat(art): scene images')
    await dialog.locator('button[type="submit"]').click()
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).not.toBeVisible({ timeout: 10000 })

    expect(committedFiles(ws)).toEqual([
      'assets/generated/live.png',
      'assets/generated/saved.png',
      'assets/generated/spare-1.png',
      'chapters/chapter-1.md',
    ])
    expect(gitInWorkspace(ws, ['status', '--porcelain', '--untracked-files=all'])).toContain('?? assets/generated/spare-2.png')
  })
})
