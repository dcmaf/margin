import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, stageFileViaApi, clickGenerateCommitMessage, pace, openCommitFiles } from '../helpers'

async function openCommitDialog(page: import('@playwright/test').Page, editorText: string) {
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  await setEditorContent(page, editorText)
  await pace(page, 300)
  const commitBtn = page.locator('[data-testid="commit-action"]')
  await expect(commitBtn).toBeEnabled({ timeout: 5000 })
  await openCommitFiles(page)
  await expect(page.locator('#commit-title')).toBeVisible({ timeout: 5000 })
}

test.describe('Commit Dialog - AI Generation and Regeneration', () => {
  test('tc-3-2a: Dialog does not generate on open; Generate fills title and comment, which stay editable', async ({ page }) => {
    let callCount = 0
    await page.route('**/api/workspace/generate-commit-message', async (route) => {
      callCount++
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          title: 'feat(ch01): arrive at the forgotten gate',
          comment: 'Described the ancient city ruins and dusk atmosphere.',
        }),
      })
    })

    await openCommitDialog(page, '# Chapter 1\n\nShadows fell across the stone gates as dusk approached.')
    const titleInput = page.locator('#commit-title')
    const commentInput = page.locator('#commit-comment')

    // Nothing is requested just by opening the dialog
    await page.waitForTimeout(600)
    expect(callCount).toBe(0)
    await expect(titleInput).toHaveValue('')
    await expect(page.getByTestId('commit-ai-status')).toContainText('generate one from the selected files')

    await clickGenerateCommitMessage(page)
    await expect(titleInput).toHaveValue('feat(ch01): arrive at the forgotten gate', { timeout: 5000 })
    await expect(commentInput).toHaveValue('Described the ancient city ruins and dusk atmosphere.')
    expect(callCount).toBe(1)

    await titleInput.fill('feat(ch01): manual override title')
    await commentInput.fill('Manual description notes.')
    await expect(titleInput).toHaveValue('feat(ch01): manual override title')
    await expect(commentInput).toHaveValue('Manual description notes.')
  })

  test('tc-3-2b: Clicking Regenerate requests a fresh commit message and updates inputs', async ({ page }) => {
    await page.route('**/api/workspace/generate-commit-message', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ title: 'feat(ch01): first pass draft', comment: 'Rough initial thoughts.' }),
      })
    })

    await openCommitDialog(page, '# Chapter 1\n\nActive revised chapter content.')
    const titleInput = page.locator('#commit-title')
    await clickGenerateCommitMessage(page)
    await expect(titleInput).toHaveValue('feat(ch01): first pass draft', { timeout: 5000 })

    await titleInput.fill('User typed something')

    await page.route('**/api/workspace/generate-commit-message', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          title: 'feat(ch01): refined narrative and sensory details',
          comment: 'Polished prose with emphasis on twilight ambiance.',
        }),
      })
    })

    await clickGenerateCommitMessage(page, 'Regenerate')
    await expect(titleInput).toHaveValue('feat(ch01): refined narrative and sensory details', { timeout: 5000 })
    await expect(page.locator('#commit-comment')).toHaveValue('Polished prose with emphasis on twilight ambiance.')
  })

  test('tc-3-2c: Shows error badge when AI generation endpoint returns an error', async ({ page }) => {
    await page.route('**/api/workspace/generate-commit-message', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Simulated LLM rate limit or connection error' }),
      })
    })

    await openCommitDialog(page, '# Chapter 1\n\nTrigger commit generation error.')
    await clickGenerateCommitMessage(page)
    await expect(page.locator('text=Simulated LLM rate limit or connection error')).toBeVisible({ timeout: 5000 })

    const titleInput = page.locator('#commit-title')
    await titleInput.fill('feat(ch01): manual fallback title')
    await expect(titleInput).toHaveValue('feat(ch01): manual fallback title')
  })

  test('tc-3-2d: Generation request covers only the selected files', async ({ page, testWorkspace }) => {
    await stageFileViaApi(testWorkspace.path, 'characters/protagonist.md', '# Protagonist\n\nStaged background.')
    let requestedPaths: string[] | null = null
    await page.route('**/api/workspace/generate-commit-message', async (route) => {
      requestedPaths = route.request().postDataJSON().paths
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ title: 'edit(characters): protagonist background', comment: '' }),
      })
    })

    await openCommitDialog(page, '# Chapter 1\n\nChapter edits left out of this commit.')
    await page.getByRole('checkbox', { name: 'Include chapters/chapter-1.md in commit' }).uncheck()
    await clickGenerateCommitMessage(page)

    await expect(page.locator('#commit-title')).toHaveValue('edit(characters): protagonist background', { timeout: 5000 })
    expect(requestedPaths).toEqual(['characters/protagonist.md'])
  })
})
