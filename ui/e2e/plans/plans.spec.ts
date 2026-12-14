import { readFileSync } from 'fs'
import { join } from 'path'
import { test, expect, gotoApp, typeInEditor, saveActiveDocument } from '../git-and-shadow-status/helpers'

test('creates a chapter plan, keeps its fields readable after editing, and leaves it out of exports', async ({ page, testWorkspace }) => {
  const read = (path: string) => readFileSync(join(testWorkspace.path, path), 'utf8')
  await gotoApp(page)

  await page.getByRole('button', { name: 'New file, folder or plan' }).click()
  await page.getByRole('button', { name: 'New plan' }).click()
  const dialog = page.getByRole('dialog', { name: 'New plan' })
  await dialog.getByLabel('Title').fill('Chapter 2: The letter')
  await dialog.getByLabel('Chapter file (optional)').fill('chapter_2.md')
  await page.screenshot({ path: test.info().outputPath('new-plan.png') })
  await dialog.getByRole('button', { name: 'Create', exact: true }).click()

  // The plan opens, and both it and the index appear in the sidebar.
  await expect(dialog).toBeHidden()
  await expect(page.locator('.ProseMirror')).toContainText('Must stay true')
  await expect(page.locator('[data-filepath="plans/chapter-2-plan.md"]')).toBeVisible()
  await expect(page.locator('[data-filepath="plans/PLANS.md"]')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('plan-open.png') })
  expect(read('plans/PLANS.md')).toBe('- chapter-2-plan.md — Chapter 2: The letter\n')

  // The editor rewrites Markdown on save; the fields must still be one per line.
  await typeInEditor(page, 'Edited ')
  await saveActiveDocument(page)
  await expect.poll(() => read('plans/chapter-2-plan.md')).toContain('Edited')
  const saved = read('plans/chapter-2-plan.md').replaceAll('\\_', '_')
  expect(saved).toMatch(/^[-*] \*\*Status:\*\* Exploring/m)
  expect(saved).toMatch(/^[-*] \*\*Chapters:\*\* chapter_2\.md/m)
  expect(saved).toMatch(/^## Outline/m)

  // Plans give away the ending, so a project export never includes them by default.
  await page.getByRole('button', { name: 'Export project' }).click()
  const modal = page.getByTestId('export-modal')
  await expect(modal).toBeVisible()
  await expect(modal).not.toContainText('chapter-2-plan')
})
