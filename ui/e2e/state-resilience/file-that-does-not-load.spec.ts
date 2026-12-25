import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { test, expect, gotoApp } from '../git-and-shadow-status/helpers'

const INDEX = '- 0001-the-boat.md — The boat. Mara buys it.\n- 0002-the-letter.md — The letter. Tom hides it.\n'

test('a file that does not load is never shown blank or saved over', async ({ page, testWorkspace }) => {
  const index = join(testWorkspace.path, 'chapters/CHAPTERS.md')
  const chapter = join(testWorkspace.path, 'chapters/0001-the-boat.md')
  mkdirSync(join(testWorkspace.path, 'chapters'), { recursive: true })
  writeFileSync(index, INDEX)
  writeFileSync(chapter, 'Mara looked at the boat.')
  await gotoApp(page)
  const editor = page.locator('.ProseMirror')
  await page.locator('[data-filepath="chapters/0001-the-boat.md"]').click()
  await expect(editor).toContainText('Mara looked at the boat.')

  // The server is down for the click, and back by the time the author types
  const load = /\/api\/workspace\/files\/chapters(%2F|\/)CHAPTERS\.md/
  await page.route(load, route => route.request().method() === 'GET' ? route.abort() : route.continue())
  await page.locator('[data-filepath="chapters/CHAPTERS.md"]').click()
  await expect(page.getByText(/Could not open "CHAPTERS\.md"/)).toBeVisible()
  await page.unroute(load)
  await expect(editor).toContainText('Mara looked at the boat.')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' Twice.')
  await expect.poll(() => readFileSync(chapter, 'utf8')).toContain('boat. Twice.')
  expect(readFileSync(index, 'utf8')).toBe(INDEX)

  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(editor).toContainText('Tom hides it.')
  expect(readFileSync(index, 'utf8')).toBe(INDEX)
})
