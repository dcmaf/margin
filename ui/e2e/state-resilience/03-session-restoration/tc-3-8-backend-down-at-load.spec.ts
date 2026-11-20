import { test, expect, gotoApp, selectFileInSidebar, pace } from '../helpers'
import { readFileSync } from 'fs'
import { join } from 'path'

// Regression: the page reloaded while the backend was still starting. The file
// list failed to load, the restored CHAPTERS.md stayed active with empty text,
// and the next window blur saved that empty text over the manifest.
test.describe('Session State Restoration - Backend down at load', () => {
  test('tc-3-8: a page loaded while the backend is down never blanks the restored file, and recovers', async ({ page, testWorkspace }) => {
    const manifestPath = join(testWorkspace.path, 'chapters', 'CHAPTERS.md')
    const before = readFileSync(manifestPath, 'utf-8')
    expect(before.trim().length).toBeGreaterThan(0)

    await gotoApp(page)
    await selectFileInSidebar(page, 'CHAPTERS.md')
    await expect(page.locator('.ProseMirror').first()).toContainText('chapter-1', { timeout: 10000 })

    const saves: string[] = []
    page.on('request', (req) => {
      if (req.method() === 'PUT' && req.url().includes('/api/workspace/files/')) saves.push(req.url())
    })

    // Backend unreachable while the page reloads.
    const down = (route: import('@playwright/test').Route) => route.abort('connectionrefused')
    await page.route('**/api/**', down)
    await page.reload()
    await pace(page, 1500)

    // Backend back; the window loses focus and is hidden before the page recovers.
    await page.unroute('**/api/**', down)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await pace(page, 300)

    expect(saves).toEqual([])
    expect(readFileSync(manifestPath, 'utf-8')).toBe(before)

    // Without a manual reload, the file list and the restored manifest come back.
    await expect(page.locator('.group').filter({ hasText: 'CHAPTERS.md' }).first()).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.ProseMirror').first()).toContainText('chapter-1', { timeout: 15000 })
    expect(saves).toEqual([])
    expect(readFileSync(manifestPath, 'utf-8')).toBe(before)
  })
})
