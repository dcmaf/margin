import { test, expect, gotoApp, selectFileInSidebar, setEditorContent } from './helpers'

test.describe('Chapter Summarize - Max Words Selection and Counter', () => {
  test('tc-3-1: Changing max words dropdown persists selection, updates counter, and sends max_words in request', async ({ page }) => {
    let lastRequestedMaxWords: number | null = null

    // Track requests to generate-manifest-summary
    await page.route('**/api/workspace/generate-manifest-summary', async (route) => {
      const postData = route.request().postDataJSON() || {}
      lastRequestedMaxWords = postData.max_words
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          title: 'Chapter One',
          summary: `Summary drafted with max ${postData.max_words} words.`,
          summary_text: `Summary drafted with max ${postData.max_words} words.`,
          formatted_summary: `Chapter One. Summary drafted with max ${postData.max_words} words.`,
          filename: 'chapter-1.md',
          max_words: postData.max_words,
        }),
      })
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    await setEditorContent(
      page,
      'First paragraph of the chapter introducing the characters.\n\nSecond paragraph advancing the plot beat.'
    )

    const summarizeBtn = page.locator('button').filter({ hasText: 'Summarize' })
    await summarizeBtn.click()

    await expect(page.locator('h3', { hasText: 'Update Manifest Summary' })).toBeVisible({ timeout: 5000 })

    const maxWordsSelect = page.locator('#manifest-max-words')
    // 1. Initial default is 50
    await expect(maxWordsSelect).toHaveValue('50')
    expect(lastRequestedMaxWords).toBe(50)
    await expect(page.locator('text=/ 50 words')).toBeVisible()

    // 2. Select 100 words
    await maxWordsSelect.selectOption('100')
    // Verify request had max_words: 100
    await expect.poll(() => lastRequestedMaxWords).toBe(100)
    // CRITICAL: Dropdown must remain 100 and NOT reset back to 50
    await expect(maxWordsSelect).toHaveValue('100')
    await expect(page.locator('text=/ 100 words')).toBeVisible()

    // 3. Select 250 words
    await maxWordsSelect.selectOption('250')
    await expect.poll(() => lastRequestedMaxWords).toBe(250)
    await expect(maxWordsSelect).toHaveValue('250')
    await expect(page.locator('text=/ 250 words')).toBeVisible()

    // 4. Select 500 words
    await maxWordsSelect.selectOption('500')
    await expect.poll(() => lastRequestedMaxWords).toBe(500)
    await expect(maxWordsSelect).toHaveValue('500')
    await expect(page.locator('text=/ 500 words')).toBeVisible()

    // Close modal
    await page.keyboard.press('Escape')
    await expect(page.locator('h3', { hasText: 'Update Manifest Summary' })).not.toBeVisible()
  })
})
