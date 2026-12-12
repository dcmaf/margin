import { unlinkSync } from 'fs'
import { join } from 'path'
import { test, expect } from '../git-and-shadow-status/helpers'
import {
  applyImageSettings, editorImage, openChapter, readVariantPaths, writeImages, writeVariantGroups,
} from './imagineHelpers'

// variants.json heals itself when image files go missing: lookups drop
// variants whose file is gone, and a document pointing at a missing file
// can switch to the newest surviving variant.

const P = (name: string) => `assets/generated/${name}.png`

test.describe('Image variants with missing files', () => {
  test.beforeEach(async () => {
    await applyImageSettings()
  })

  test('a variant deleted from disk leaves the series and variants.json', async ({ page, testWorkspace }) => {
    writeImages(testWorkspace.path, ['a', 'b', 'c'])
    writeVariantGroups(testWorkspace.path, [['a', 'b', 'c']])
    unlinkSync(join(testWorkspace.path, 'assets', 'generated', 'b.png'))
    await openChapter(page, testWorkspace.path, `# One\n\n![shot](${P('c')})\n\nAfter.\n`)

    await editorImage(page).click()
    const counter = page.locator('.margin-image__variant-count')
    await expect(counter).toHaveText('2/2')
    await expect.poll(() => readVariantPaths(testWorkspace.path)).toEqual([[P('a'), P('c')]])

    // Stepping walks only the survivors.
    await page.getByRole('button', { name: 'Previous variant' }).click()
    await expect(editorImage(page)).toHaveAttribute('src', new RegExp(`${P('a')}$`))
    await expect(counter).toHaveText('1/2')
  })

  test('a series dissolves when only one image is left', async ({ page, testWorkspace }) => {
    writeImages(testWorkspace.path, ['a', 'b'])
    writeVariantGroups(testWorkspace.path, [['a', 'b']])
    unlinkSync(join(testWorkspace.path, 'assets', 'generated', 'a.png'))
    await openChapter(page, testWorkspace.path, `# One\n\n![shot](${P('b')})\n\nAfter.\n`)

    await editorImage(page).click()
    await expect.poll(() => readVariantPaths(testWorkspace.path)).toEqual([])
    await expect(page.locator('.margin-image__variant-count')).toHaveCount(0)
  })

  test('a missing shown image offers the newest surviving variant', async ({ page, testWorkspace }) => {
    writeImages(testWorkspace.path, ['d', 'e'])
    writeVariantGroups(testWorkspace.path, [['d', 'e', 'x']])
    await openChapter(page, testWorkspace.path, `# One\n\n![second](${P('x')})\n\nAfter.\n`)

    const fallback = page.getByRole('button', { name: /Image file missing/ })
    await expect(fallback).toBeVisible()
    // The shown (missing) image stays in variants.json so the series is reachable.
    await expect.poll(() => readVariantPaths(testWorkspace.path)).toEqual([[P('d'), P('e'), P('x')]])

    await fallback.click()
    await expect(editorImage(page)).toHaveAttribute('src', new RegExp(`${P('e')}$`))
    await expect(fallback).toHaveCount(0)

    // One undoable edit.
    await page.locator('.ProseMirror').first().press('ControlOrMeta+z')
    await expect(page.getByRole('button', { name: /Image file missing/ })).toBeVisible()
  })

  test('no link when nothing in the series survives', async ({ page, testWorkspace }) => {
    writeVariantGroups(testWorkspace.path, [['gone1', 'gone2']])
    await openChapter(page, testWorkspace.path, `# One\n\n![lost](${P('gone2')})\n\nAfter.\n`)
    await expect(page.locator('.margin-image__source--broken')).toBeVisible()
    await page.waitForTimeout(500)
    await expect(page.getByRole('button', { name: /Image file missing/ })).toHaveCount(0)
    // Every file missing looks like an unreachable folder: left untouched.
    expect(readVariantPaths(testWorkspace.path)).toEqual([[P('gone1'), P('gone2')]])
  })
})
