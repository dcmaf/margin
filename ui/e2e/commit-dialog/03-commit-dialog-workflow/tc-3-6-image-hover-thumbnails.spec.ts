import type { Locator, Page } from '@playwright/test'
import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, gitInWorkspace, writeWorkspaceFile, pace, openCommitFiles } from '../helpers'

// Two distinct, valid 1x1 PNGs.
const PNG_CLEAR = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
const PNG_RED = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

/** True once every <img> in the popover has decoded real pixels. */
async function imagesLoaded(popover: Locator): Promise<boolean> {
  return popover.evaluate((el) =>
    Array.from(el.querySelectorAll('img')).every((img) => img.complete && img.naturalWidth > 0)
  )
}

async function hoverRow(page: Page, path: string): Promise<Locator> {
  await page.locator(`form [data-commit-file="${path}"]`).hover()
  const popover = page.getByTestId('commit-thumbnail')
  await expect(popover).toHaveAttribute('data-path', path, { timeout: 5000 })
  return popover
}

test.describe('Commit Dialog - Image Hover Thumbnails', () => {
  test('tc-3-6: hovering image rows previews new, replaced (before/after) and deleted images', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, 'assets/old.png', PNG_RED)
    writeWorkspaceFile(ws, 'assets/swap.png', PNG_CLEAR)
    gitInWorkspace(ws, ['add', 'assets'])
    gitInWorkspace(ws, ['-c', 'user.name=e2e', '-c', 'user.email=e2e@local', 'commit', '-q', '-m', 'images'])

    // Delete one (staged removal, file gone), replace one, add one.
    gitInWorkspace(ws, ['rm', '-q', 'assets/old.png'])
    writeWorkspaceFile(ws, 'assets/swap.png', PNG_RED)
    writeWorkspaceFile(ws, 'assets/generated/fresh.png', PNG_CLEAR)

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, '# Chapter 1\n\nNow with pictures.')
    await pace(page, 300)
    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)
    await expect(page.locator('form [data-commit-file="assets/swap.png"]')).toBeVisible({ timeout: 5000 })

    // Replaced: HEAD snapshot before, file on disk after — both real images.
    let popover = await hoverRow(page, 'assets/swap.png')
    await expect(popover).toContainText('Before')
    await expect(popover).toContainText('After')
    await expect(popover.locator('img')).toHaveCount(2)
    await expect.poll(() => imagesLoaded(popover), { timeout: 5000 }).toBe(true)

    // Deleted (staged removal): only the last committed version, from HEAD.
    popover = await hoverRow(page, 'assets/old.png')
    await expect(popover).toContainText('Deleted (last committed)')
    await expect(popover.locator('img')).toHaveAttribute('src', /commit-candidates\/snapshot\?path=assets%2Fold\.png&rev=head/)
    await expect.poll(() => imagesLoaded(popover), { timeout: 5000 }).toBe(true)

    // New: the untracked file on disk.
    popover = await hoverRow(page, 'assets/generated/fresh.png')
    await expect(popover).toContainText('New')
    await expect.poll(() => imagesLoaded(popover), { timeout: 5000 }).toBe(true)

    // Documents have no preview, and moving off a row closes it.
    await page.locator('form [data-commit-file="chapters/chapter-1.md"]').hover()
    await expect(page.getByTestId('commit-thumbnail')).toHaveCount(0)
  })
})
