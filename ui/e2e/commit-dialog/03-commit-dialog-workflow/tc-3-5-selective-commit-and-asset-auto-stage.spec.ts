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

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const committedFiles = (wsPath: string) =>
  gitInWorkspace(wsPath, ['show', '--no-renames', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort()

const stagedFiles = (wsPath: string) =>
  gitInWorkspace(wsPath, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort()

test.describe('Commit Dialog - Selective Commit & Asset Auto-Stage', () => {
  test('tc-3-5: Commits only checked files and auto-stages used assets and the image-group JSON', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    // A saved document that uses the new image (committed, so it isn't itself a pending change).
    writeWorkspaceFile(ws, 'characters/gallery.md', '# Gallery\n\n![scene](assets/generated/new-scene.png)\n')
    gitInWorkspace(ws, ['add', '--', 'characters/gallery.md'])
    gitInWorkspace(ws, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'gallery'])
    await stageFileViaApi(ws, 'characters/protagonist.md', '# Protagonist\n\nStaged but left out of this commit.')
    writeWorkspaceFile(ws, 'assets/generated/new-scene.png', PNG_BYTES)
    writeWorkspaceFile(ws, 'assets/generated/variants.json', JSON.stringify({ groups: [['assets/generated/new-scene.png']] }))
    writeWorkspaceFile(ws, 'assets/generated/discarded.png', PNG_BYTES)

    let generateCalls = 0
    await page.route('**/api/workspace/generate-commit-message', async (route) => {
      generateCalls++
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"title":"x","comment":""}' })
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nThe new scene, now illustrated.')
    await pace(page, 300)

    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    const dialog = page.locator('form')
    const row = (path: string) => dialog.locator(`[data-commit-file="${path}"]`)
    const box = (path: string) => page.getByRole('checkbox', { name: `Include ${path} in commit` })

    // Untracked assets and the image-group JSON are offered; only the used image
    // (and the image-group file that goes with it) starts checked.
    await expect(row('assets/generated/new-scene.png')).toContainText('New asset', { timeout: 5000 })
    await expect(row('assets/generated/new-scene.png')).toContainText('used in gallery')
    await expect(row('assets/generated/discarded.png')).toContainText('not used')
    await expect(row('assets/generated/variants.json')).toBeVisible()
    await expect(dialog.getByTestId('commit-file-count')).toHaveText('Files to Commit (4 of 5)')
    for (const path of ['chapters/chapter-1.md', 'characters/protagonist.md', 'assets/generated/new-scene.png', 'assets/generated/variants.json']) {
      await expect(box(path)).toBeChecked()
    }
    await expect(box('assets/generated/discarded.png')).not.toBeChecked()

    // Leave the staged character sheet out
    await box('characters/protagonist.md').uncheck()
    await expect(dialog.getByTestId('commit-file-count')).toHaveText('Files to Commit (3 of 5)')

    await page.locator('#commit-title').fill('feat(ch01): illustrate the new scene')
    await dialog.locator('button[type="submit"]').click()
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).not.toBeVisible({ timeout: 10000 })

    expect(generateCalls).toBe(0)
    expect(committedFiles(ws)).toEqual([
      'assets/generated/new-scene.png',
      'assets/generated/variants.json',
      'chapters/chapter-1.md',
    ])
    // The unselected staged file stays staged; the unselected image stays untracked
    expect(stagedFiles(ws)).toEqual(['characters/protagonist.md'])
    expect(gitInWorkspace(ws, ['status', '--porcelain', '--untracked-files=all'])).toContain('?? assets/generated/discarded.png')
  })
})
