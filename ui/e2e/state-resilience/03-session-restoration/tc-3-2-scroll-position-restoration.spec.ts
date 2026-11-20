import { test, expect, gotoApp, selectFileInSidebar, modifyFileOnDisk, pace } from '../helpers'

test.describe('Session State Restoration - Scroll Position', () => {
  test('tc-3-2: Restores per-document scroll position across page reload', async ({ page, testWorkspace }) => {
    // Generate a tall manuscript with 50 paragraphs so scrolling is required
    const paragraphs = Array.from({ length: 50 }, (_, i) => `Paragraph ${i + 1}: Line of text in the long manuscript to test scrolling behavior.`).join('\n\n')
    modifyFileOnDisk(testWorkspace.path, 'chapter-1.md', `# Chapter 1 - Long Manuscript\n\n${paragraphs}`)

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const scrollContainer = page.locator('.editor-scroll-container').first()
    await expect(scrollContainer).toBeVisible({ timeout: 10000 })

    // Scroll down to 800px
    await scrollContainer.evaluate((el) => {
      el.scrollTop = 800
      el.dispatchEvent(new Event('scroll'))
    })
    await pace(page, 300)

    // Verify scrollTop is near 800
    const scrollBefore = await scrollContainer.evaluate((el) => el.scrollTop)
    expect(scrollBefore).toBeGreaterThan(500)

    // Verify localStorage has stored the scroll position
    const storedScroll = await page.evaluate(() => {
      const raw = localStorage.getItem('margin-scroll-positions')
      return raw ? JSON.parse(raw) : {}
    })
    const scrollPos = storedScroll['chapters/chapter-1.md'] ?? storedScroll['chapter-1.md']
    expect(scrollPos).toBeGreaterThan(500)

    // Reload page
    await page.reload()

    // Wait for the reloaded scroll container to be visible and restored
    const reloadedContainer = page.locator('.editor-scroll-container').first()
    await expect(reloadedContainer).toBeVisible({ timeout: 10000 })

    // Wait for double requestAnimationFrame to settle scroll position
    await page.waitForTimeout(600)

    const scrollAfter = await reloadedContainer.evaluate((el) => el.scrollTop)
    expect(scrollAfter).toBeGreaterThan(500)
  })
})
