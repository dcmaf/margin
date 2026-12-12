import { test, expect } from '../git-and-shadow-status/helpers'
import type { Page } from '@playwright/test'
import { applyImageSettings, editorImage, mockGenerate, openChapter, promptCount, writeImages } from './imagineHelpers'

// Imagine again (the bar on a selected image): an edit is held to the
// edit model's own limit, with the same counts and larger editor.

async function openExpandedBar(page: Page) {
  await editorImage(page).click()
  await page.getByRole('button', { name: 'Imagine again' }).first().click()
  await page.getByRole('button', { name: 'Expand image prompt' }).click()
  const area = page.getByRole('textbox', { name: 'Describe image changes' })
  await expect(area).toBeVisible()
  return { area, bar: page.locator('.margin-image__controls--expanded') }
}

test.describe('Imagine again prompt limits', () => {
  test.beforeEach(async ({ page }) => {
    await applyImageSettings()
    // The per-browser edit-provider pick: the entry with a 60-char edit model.
    await page.addInitScript(() => {
      try { localStorage.setItem('margin.imagine.editProvider', 'small-edit') } catch { /* private mode */ }
    })
  })

  test('the edit model limit applies, and the larger editor fixes an over-limit prompt', async ({ page, testWorkspace }) => {
    const [first, edited] = writeImages(testWorkspace.path, ['first', 'edited'])
    await openChapter(page, testWorkspace.path, `# One\n\n![shot](${first})\n\nAfter.\n`)
    const generate = await mockGenerate(page, edited)
    const { area, bar } = await openExpandedBar(page)

    await expect(bar.getByText('Edit model: editor')).toBeVisible()
    await expect(promptCount(bar)).toHaveText('0 words · 0/60 chars')

    await area.fill('make it dusk with long violet shadows across the snow and a lantern')
    await expect(promptCount(bar)).toHaveText('13 words · 67/60 chars')
    await expect(bar.getByRole('alert')).toContainText('7 characters over')
    const send = bar.getByRole('button', { name: 'Imagine again' })
    await expect(send).toBeDisabled()
    await expect(send).toHaveAttribute('title', /7 characters over/)
    await area.press('ControlOrMeta+Enter')
    await page.waitForTimeout(300)
    expect(generate).toHaveLength(0)

    await bar.getByRole('button', { name: 'Open the prompt in a larger editor' }).click()
    const big = page.getByRole('dialog', { name: 'Imagine again' })
    await expect(big.locator('textarea')).toHaveValue('make it dusk with long violet shadows across the snow and a lantern')
    await expect(big.getByRole('alert')).toContainText('7 characters over')
    await big.locator('textarea').fill('make it dusk, violet shadows, a lantern')
    await big.getByRole('button', { name: 'Use prompt' }).click()
    await expect(big).toHaveCount(0)

    // Back in the bar, still open on the same image.
    await expect(area).toHaveValue('make it dusk, violet shadows, a lantern')
    await expect(promptCount(bar)).toHaveText('7 words · 39/60 chars')
    await expect(send).toBeEnabled()
    await send.click()

    await expect.poll(() => generate.length).toBe(1)
    expect(generate[0]).toMatchObject({
      prompt: 'make it dusk, violet shadows, a lantern',
      reference_path: first,
      replaces: first,
      endpoint_id: 'small-edit',
    })
    await expect(editorImage(page)).toHaveAttribute('src', new RegExp(`${edited}$`))
  })

  test('the single-line bar is held to the limit too', async ({ page, testWorkspace }) => {
    const [first] = writeImages(testWorkspace.path, ['first'])
    await openChapter(page, testWorkspace.path, `# One\n\n![shot](${first})\n\nAfter.\n`)
    const generate = await mockGenerate(page, first)

    await editorImage(page).click()
    await page.getByRole('button', { name: 'Imagine again' }).first().click()
    const input = page.getByRole('textbox', { name: 'Describe image changes' })
    await input.fill('z'.repeat(61))
    await expect(input).toHaveAttribute('aria-invalid', 'true')
    await expect(page.locator('.margin-image__controls').getByRole('button', { name: 'Imagine again' })).toBeDisabled()
    await input.press('Enter')
    await expect(page.getByText(/1 character over this model's limit/).first()).toBeVisible()
    expect(generate).toHaveLength(0)
  })
})
