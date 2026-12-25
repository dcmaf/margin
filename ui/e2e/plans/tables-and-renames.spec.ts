import { execFileSync } from 'child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { test, expect, gotoApp, saveActiveDocument } from '../git-and-shadow-status/helpers'

const TABLE = '| Chapter  | What happens        | Plan             |\n|:---------|---------------------|------------------|\n| 0208     | Mara buys the boat  | 0208-plan.md     |\n| 0210     | Tom says no         | 0210-plan.md     |'
const ARC = `# Story arc\n\nWhere it goes.\n\n## Chapters ahead\n\n${TABLE}\n\n## Decisions\n\n- 2026-01-02: The boat moved to 0208.\n`
const PLAN = '# Chapter 0208: the boat\n\n- **Status:** Agreed\n- **Chapters:** 0208\n\n## Outline\n\n1. After 0208, she buys it.\n'

test('a table survives edits around it and in it, and a renamed plan brings its references along', async ({ page, testWorkspace }) => {
  const at = (path: string) => join(testWorkspace.path, path)
  const read = (path: string) => readFileSync(at(path), 'utf8')
  mkdirSync(at('plans'), { recursive: true })
  writeFileSync(at('plans/story-arc.md'), ARC)
  writeFileSync(at('plans/0208-plan.md'), PLAN)
  writeFileSync(at('plans/PLANS.md'), '- story-arc.md — Story arc\n- 0208-plan.md — Chapter 0208: the boat\n')
  await gotoApp(page)
  const editor = page.locator('.ProseMirror')
  await page.locator('[data-filepath="plans/story-arc.md"]').click()
  await expect(editor.locator('table tr')).toHaveCount(3)

  // An edit elsewhere leaves the table as it was written; one in a cell rewrites only its row
  await editor.getByText('Where it goes.').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' Onward.')
  await saveActiveDocument(page)
  await expect.poll(() => read('plans/story-arc.md')).toContain('Where it goes. Onward.')
  expect(read('plans/story-arc.md')).toContain(TABLE)
  await editor.locator('td', { hasText: 'Tom says no' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' | twice')
  await page.keyboard.press('Tab')
  await expect(editor.locator('.margin-table')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('table.png') })
  await saveActiveDocument(page)
  await expect.poll(() => read('plans/story-arc.md')).toContain('| 0210 | Tom says no \\| twice | 0210-plan.md |')
  expect(read('plans/story-arc.md')).toContain(TABLE.split('\n').slice(0, 3).join('\n'))

  // Its menu opens the plan, so the arc is no longer on screen
  const row = page.locator('[data-filepath="plans/0208-plan.md"]')
  await row.hover()
  await row.getByRole('button', { name: 'Actions for 0208-plan.md' }).click()
  await page.getByRole('button', { name: 'Rename' }).or(page.getByRole('menuitem', { name: 'Rename' })).first().click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('0209-plan.md')
  await page.keyboard.press('Enter')
  const dialog = page.getByTestId('rename-follow-up')
  await expect(dialog).toContainText('0208-plan.md is now 0209-plan.md')
  await page.screenshot({ path: test.info().outputPath('rename-follow-up.png') })
  const boxes = dialog.getByRole('checkbox')
  await expect(boxes).toHaveCount(3)
  await expect(boxes.nth(1)).toBeChecked()
  await expect(boxes.nth(2)).not.toBeChecked()
  expect(read('plans/0209-plan.md')).toBe(PLAN.replace('Chapter 0208', 'Chapter 0209').replace('** 0208', '** 0209'))
  expect(read('plans/PLANS.md')).toContain('0209-plan.md — Chapter 0209: the boat')
  // The keyboard belongs to the dialog, not to the plan behind it
  await expect(dialog).toBeFocused()
  await page.keyboard.type('zzz')
  await expect(editor).not.toContainText('zzz')
  await page.getByTestId('rename-follow-up-update').click()
  await expect(dialog).toBeHidden()
  await expect(editor).toBeFocused()
  await expect(editor).toContainText('After 0209, she buys it.')
  expect(read('plans/0209-plan.md')).toBe(PLAN.replaceAll('0208', '0209'))
  await page.locator('[data-filepath="plans/story-arc.md"]').click()
  await expect(editor.locator('td').first()).toHaveText('0209')
  await expect(editor.locator('tr').nth(1)).toContainText('0209-plan.md')

  // The editor holds the new text, so saving again doesn't bring the old number back
  await editor.getByText('Where it goes.').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' On.')
  await saveActiveDocument(page)
  await expect.poll(() => read('plans/story-arc.md')).toContain('Onward. On.')
  expect(read('plans/story-arc.md')).toContain('| 0209     | Mara buys the boat  | 0209-plan.md     |')
  expect(read('plans/story-arc.md')).toContain('The boat moved to 0208.')
})

test('the rename dialog closes with Escape and gives the keyboard back', async ({ page, testWorkspace }) => {
  const at = (path: string) => join(testWorkspace.path, path)
  const read = (path: string) => readFileSync(at(path), 'utf8')
  mkdirSync(at('plans'), { recursive: true })
  writeFileSync(at('plans/0208-plan.md'), PLAN)
  writeFileSync(at('plans/story-arc.md'), ARC)
  await gotoApp(page)
  const editor = page.locator('.ProseMirror')

  // Every line that is left here is dated, so nothing starts ticked
  writeFileSync(at('plans/0208-plan.md'), '# The boat\n\n- **Chapters:** 0208\n')
  writeFileSync(at('plans/story-arc.md'), '# Story arc\n\n- 2026-01-02: The boat moved to 0208.\n')
  const row = page.locator('[data-filepath="plans/0208-plan.md"]')
  await row.hover()
  await row.getByRole('button', { name: 'Actions for 0208-plan.md' }).click()
  await page.getByRole('button', { name: 'Rename' }).or(page.getByRole('menuitem', { name: 'Rename' })).first().click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('0209-plan.md')
  await page.keyboard.press('Enter')
  const dialog = page.getByTestId('rename-follow-up')
  await expect(dialog).toBeFocused()
  await expect(page.getByTestId('rename-follow-up-update')).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(editor).toBeFocused()
  expect(read('plans/story-arc.md')).toContain('moved to 0208')
})

test('rejecting a table in the diff restores every changed row', async ({ page, testWorkspace }) => {
  const file = join(testWorkspace.path, 'plans/story-arc.md')
  mkdirSync(join(testWorkspace.path, 'plans'), { recursive: true })
  // Ends in plain text: the editor drops a last line break and adds a line after a list, which the diff counts too
  const arc = `${ARC}\nThe end.`
  writeFileSync(file, arc)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: testWorkspace.path, timeout: 10000 })
  if (testWorkspace.isGit) {
    git('add', '--', 'plans/story-arc.md')
    git('commit', '-m', 'arc', '--', 'plans/story-arc.md')
  }
  await gotoApp(page)
  const editor = page.locator('.ProseMirror')
  await page.locator('[data-filepath="plans/story-arc.md"]').click()
  for (const cell of ['What happens', 'Tom says no']) {
    await editor.locator('td, th', { hasText: cell }).click()
    await page.keyboard.press('End')
    await page.keyboard.type(' twice')
  }
  await saveActiveDocument(page)
  await expect.poll(() => readFileSync(file, 'utf8')).toContain('Tom says no twice')
  await page.getByRole('button', { name: 'Toggle diff mode' }).click()
  const reject = page.locator('.ProseMirror .dv-btn-reject')
  await expect(reject).toHaveCount(1)
  await reject.click()
  await expect.poll(() => readFileSync(file, 'utf8').trimEnd()).toBe(arc)
})
