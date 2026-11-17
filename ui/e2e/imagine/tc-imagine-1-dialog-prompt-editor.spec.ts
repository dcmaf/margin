import { test, expect } from '../git-and-shadow-status/helpers'
import type { Page } from '@playwright/test'
import { applyImageSettings, editorImage, mockGenerate, openChapter, promptCount, writeImages } from './imagineHelpers'

// Imagine dialog: larger prompt editor, word / character counts, and the
// provider's prompt limit (less the look's share) enforced before sending.

async function openImagineDialog(page: Page) {
  const editor = page.locator('.ProseMirror').first()
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/imagine')
  await page.keyboard.press('Enter')
  const dialog = page.locator('div.fixed', { has: page.getByRole('heading', { name: 'Imagine', exact: true }) }).first()
  await expect(dialog).toBeVisible()
  return dialog
}

async function chooseLook(page: Page, dialog: ReturnType<Page['locator']>, look: string) {
  // The Look dropdown is the last one in the dialog (Provider comes first).
  await dialog.locator('button', { hasText: /^None$/ }).last().click()
  // Menu items are listbox options (see Dropdown).
  await page.getByRole('option', { name: look, exact: true }).click()
}

test.describe('Imagine dialog prompt editor', () => {
  test.beforeEach(async () => {
    await applyImageSettings()
  })

  test('counts words and characters against the model limit, less the look', async ({ page, testWorkspace }) => {
    await openChapter(page, testWorkspace.path, '# One\n\nThe cabin sat by the lake.\n')
    const dialog = await openImagineDialog(page)
    const prompt = dialog.locator('#imagine-prompt')
    const count = promptCount(dialog)

    // dall-e-2's known limit, no look.
    await expect(count).toHaveText('0 words · 0/1000 chars')
    await prompt.fill('A cabin by a frozen lake')
    await expect(count).toHaveText('6 words · 24/1000 chars')

    // Cinematic appends "\nStyle: " + its 74 characters: 82 fewer for the prompt.
    await chooseLook(page, dialog, 'Cinematic')
    await expect(count).toHaveText('6 words · 24/918 chars')
  })

  test('an over-limit prompt cannot be sent', async ({ page, testWorkspace }) => {
    await openChapter(page, testWorkspace.path, '# One\n\nText.\n')
    const generate = await mockGenerate(page, 'assets/generated/never.png')
    const dialog = await openImagineDialog(page)
    const imagine = dialog.getByRole('button', { name: /Imagine ✦/ })

    await dialog.locator('#imagine-prompt').fill('x'.repeat(1003))
    await expect(promptCount(dialog)).toHaveText('1 word · 1003/1000 chars')
    await expect(dialog.getByRole('alert')).toContainText('3 characters over this model\'s limit')
    await expect(imagine).toBeDisabled()

    // Ctrl/Cmd+Enter in the prompt box is held back the same way.
    await dialog.locator('#imagine-prompt').press('ControlOrMeta+Enter')
    await page.waitForTimeout(300)
    expect(generate).toHaveLength(0)

    await dialog.locator('#imagine-prompt').fill('x'.repeat(1000))
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(imagine).toBeEnabled()
  })

  test('larger editor edits a copy: "Use prompt" applies it, Escape drops it', async ({ page, testWorkspace }) => {
    await openChapter(page, testWorkspace.path, '# One\n\nText.\n')
    const dialog = await openImagineDialog(page)
    const prompt = dialog.locator('#imagine-prompt')
    await prompt.fill('A cabin')

    await dialog.getByRole('button', { name: 'Open the prompt in a larger editor' }).click()
    const big = page.getByRole('dialog', { name: 'Imagine prompt' })
    await expect(big).toBeVisible()
    await expect(big.getByText('Model: dall-e-2')).toBeVisible()
    const area = big.locator('textarea')
    await expect(area).toHaveValue('A cabin')
    await expect(area).toBeFocused()

    // Over the limit in the larger editor too.
    await area.fill('y'.repeat(1001))
    await expect(big.getByRole('alert')).toContainText('1 character over')
    await expect(promptCount(big)).toHaveText('1 word · 1001/1000 chars')

    await area.fill('A lantern-lit cabin at dusk\nbeside a frozen lake')
    await big.getByRole('button', { name: 'Use prompt' }).click()
    await expect(big).toHaveCount(0)
    await expect(prompt).toHaveValue('A lantern-lit cabin at dusk\nbeside a frozen lake')
    await expect(promptCount(dialog)).toHaveText('9 words · 48/1000 chars')

    // Escape closes only the larger editor and keeps the dialog's prompt.
    await dialog.getByRole('button', { name: 'Open the prompt in a larger editor' }).click()
    await expect(big).toBeVisible()
    await big.locator('textarea').fill('thrown away')
    await page.keyboard.press('Escape')
    await expect(big).toHaveCount(0)
    await expect(dialog).toBeVisible()
    await expect(prompt).toHaveValue('A lantern-lit cabin at dusk\nbeside a frozen lake')

    // Ctrl/Cmd+Enter applies from the larger editor.
    await dialog.getByRole('button', { name: 'Open the prompt in a larger editor' }).click()
    await big.locator('textarea').fill('Applied with the keyboard')
    await big.locator('textarea').press('ControlOrMeta+Enter')
    await expect(big).toHaveCount(0)
    await expect(prompt).toHaveValue('Applied with the keyboard')
  })

  test('a prompt written in the larger editor is what gets generated', async ({ page, testWorkspace }) => {
    const [made] = writeImages(testWorkspace.path, ['made'])
    await openChapter(page, testWorkspace.path, '# One\n\nText.\n')
    const generate = await mockGenerate(page, made)
    const dialog = await openImagineDialog(page)

    await dialog.getByRole('button', { name: 'Open the prompt in a larger editor' }).click()
    const big = page.getByRole('dialog', { name: 'Imagine prompt' })
    await big.locator('textarea').fill('A long, carefully edited prompt')
    await big.getByRole('button', { name: 'Use prompt' }).click()
    await dialog.getByRole('button', { name: /Imagine ✦/ }).click()

    await expect(dialog).toHaveCount(0)
    expect(generate).toHaveLength(1)
    expect(generate[0].prompt).toBe('A long, carefully edited prompt')
    await expect(editorImage(page)).toHaveAttribute('src', new RegExp(`${made}$`))
  })
})
