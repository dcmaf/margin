import { test, expect } from '../telemetry-inspector/helpers'
import {
  installFakeHarness,
  openSeededRun,
  readWorkspaceFile,
  restoreSettings,
  scriptFakeHarness,
  seedRun,
  sendThreadMessage,
  snapshotSettings,
  useFakeHarness,
  writeWorkspaceFile,
  type FakeHarness,
  type Json,
} from './real-backend-helpers'

/** Saving what the author settles in a thread to the chapter's plan, on the real backend with a scripted Claude Code. */

const CH = 'chapters/chapter-1.md'
const PLAN = 'plans/chapter-1-plan.md'
const PLAN_TEXT = `# Chapter 1 plan\n\n- **Chapters:** ${CH}\n\n## Must stay true\n\n- The door stays shut.\n\n## Ruled out\n`
const RULING = 'Mara never says why she stayed.'

let settingsSnapshot: Json = {}
let harness: FakeHarness

test.beforeEach(async () => {
  settingsSnapshot = await snapshotSettings()
  harness = installFakeHarness()
})

test.afterEach(async () => {
  await restoreSettings(settingsSnapshot)
  harness.dispose()
})

test('tc-review-rulings-1: an offered ruling is edited, saved, undone, and the author can save their own', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  writeWorkspaceFile(ws, CH, 'Mara stayed by the door.\n\nNobody asked.\n')
  writeWorkspaceFile(ws, PLAN, PLAN_TEXT)
  seedRun(ws, 'rev_rulings', CH, [{ id: 'iss_why', exact_quote: 'Mara stayed by the door.', diagnosis: 'Say why she stays.' }] as never)
  scriptFakeHarness(ws, [
    { reply: `Then leave it out.\n\n\`\`\`margin-ruling\n${JSON.stringify({ ruling: 'Mara never explains.', section: 'Ruled out', scope: 'chapter' })}\n\`\`\`` },
    { reply: `Understood.\n\n\`\`\`margin-ruling\n${JSON.stringify({ ruling: 'Nobody asks.', section: 'Must stay true', scope: 'chapter' })}\n\`\`\`` },
  ])
  await useFakeHarness(harness.executable)
  await openSeededRun(page, 'chapter-1.md', 'rev_rulings')
  await page.getByTestId('discuss-issue-iss_why').click()

  await sendThreadMessage(page, 'discuss', 'She would never tell them why she stayed.')
  const card = page.getByTestId('ruling-card-1')
  await expect(card.getByTestId('ruling-offer')).toHaveText('Mara never explains.', { timeout: 20000 })
  await expect(page.getByTestId('thread-reply')).not.toContainText('margin-ruling')
  await expect(card.getByTestId('ruling-place')).toContainText('Ruled out (Chapter 1 plan)')
  expect(readWorkspaceFile(ws, PLAN)).toBe(PLAN_TEXT)
  await page.screenshot({ path: test.info().outputPath('ruling-card.png') })

  await card.getByTestId('ruling-edit').click()
  await card.getByTestId('ruling-text').fill(RULING)
  await card.getByTestId('ruling-save').click()
  await expect(page.getByTestId('ruling-saved-1')).toContainText(RULING)
  await expect(card).toHaveCount(0)
  expect(readWorkspaceFile(ws, PLAN)).toMatch(/## Ruled out\n\n- Mara never says why she stayed\. \(\d{4}-\d\d-\d\d\)\n/)
  await page.screenshot({ path: test.info().outputPath('ruling-saved.png') })

  await page.getByTestId('ruling-undo').click()
  await expect(page.getByTestId('ruling-saved-1')).toHaveCount(0)
  expect(readWorkspaceFile(ws, PLAN)).not.toContain(RULING)

  // Not now is kept, and the author's own words can be saved when nothing was offered
  await sendThreadMessage(page, 'discuss', 'And the door stays shut all night.')
  await page.getByTestId('ruling-card-2').getByTestId('ruling-decline').click()
  await expect(page.getByTestId('ruling-card-2')).toHaveCount(0)
  await page.getByTestId('thread-save-ruling-2').click()
  await expect(page.getByTestId('ruling-text')).toHaveValue('And the door stays shut all night.')
  await page.getByTestId('ruling-save').click()
  await expect(page.getByTestId('ruling-saved-2')).toBeVisible()
  expect(readWorkspaceFile(ws, PLAN)).toMatch(/## Must stay true\n\n- And the door stays shut all night\. \(.*\)\n- The door stays shut\./)
})
