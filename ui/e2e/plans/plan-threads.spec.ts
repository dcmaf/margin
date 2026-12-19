import type { Page } from '@playwright/test'
import { expect, gotoApp, selectFileInSidebar, test } from '../telemetry-inspector/helpers'
import {
  editorText,
  fakeHarnessCalls,
  installFakeHarness,
  patchSettings,
  readWorkspaceFile,
  restoreSettings,
  scriptFakeHarness,
  snapshotSettings,
  useFakeHarness,
  writeWorkspaceFile,
  type FakeHarness,
  type Json,
} from '../review-mode/real-backend-helpers'

/**
 * Planning conversations end to end: the isolated backend runs the turns, captures the changes and
 * reverts them; only the agent CLI is a scripted stand-in. No external network call is made.
 */

const PLAN = 'plans/chapter-2-plan.md'
const ARC = 'plans/story-arc.md'
const WORDING = 'Mara and Tom spend the night together.'
const PLAN_TEXT = `# The letter\n\n- **Status:** Exploring\n- **Chapters:** chapter-2.md\n\n## Outline\n\n${WORDING}\n\n## Decisions\n\nNone yet.\n`
const ARC_TEXT = '# Story arc\n\n- **Status:** Agreed\n\n## The ending\n\nShe leaves the harbour.\n'
const UPDATED = PLAN_TEXT.replace('None yet.', 'She finds the letter at dusk.')

let settings: Json = {}
let harness: FakeHarness | null = null

test.beforeEach(async ({ testWorkspace }) => {
  settings = await snapshotSettings()
  harness = installFakeHarness()
  await useFakeHarness(harness.executable)
  writeWorkspaceFile(testWorkspace.path, PLAN, PLAN_TEXT)
  writeWorkspaceFile(testWorkspace.path, ARC, ARC_TEXT)
  writeWorkspaceFile(testWorkspace.path, 'chapters/chapter-1.md', '# Chapter 1\n\nThe bell rang twice over the quay.\n')
})

test.afterEach(async () => {
  await restoreSettings(settings)
  harness?.dispose()
  harness = null
})

const card = (page: Page) => page.locator('[data-testid^="changeset-card-"]:not([data-testid*="-accept-"]):not([data-testid*="-reject-"])')
const reject = (page: Page) => page.locator('[data-testid^="changeset-card-reject-"]')

async function chatMode(page: Page) {
  const modeSwitcher = page.getByTestId('mode-switcher-button')
  await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
  for (let i = 0; i < 3; i++) {
    if (/^Mode: Chat/.test((await modeSwitcher.getAttribute('title')) ?? '')) break
    await modeSwitcher.click()
  }
  await expect(modeSwitcher).toHaveAttribute('title', /^Mode: Chat/)
}

async function openPlanThread(page: Page, path = PLAN) {
  await chatMode(page)
  await page.getByTestId('assist-tab-plans').click()
  await page.getByTestId(`plan-row-${path}`).click()
  await expect(page.getByTestId('plan-composer')).toBeVisible()
}

async function send(page: Page, message: string) {
  await page.getByTestId('plan-input').fill(message)
  await page.getByTestId('plan-send').click()
}

test('an update lands in the open plan, is marked there, survives a reload and can be rejected', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  scriptFakeHarness(ws, [{ reply: 'Dusk it is. I added that to Decisions.', writes: { [PLAN]: UPDATED } }])
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-2-plan.md')
  await openPlanThread(page)
  await expect(page.getByTestId('assist-composer')).toBeHidden()
  await page.screenshot({ path: test.info().outputPath('empty-thread.png') })

  await send(page, 'She should find it at dusk.')
  await expect(card(page)).toContainText('pending', { timeout: 20000 })
  await expect(page.getByTestId('plan-reply')).toContainText('Dusk it is')
  await expect(page.getByTestId('thread-warning')).toHaveCount(0)
  await expect.poll(() => editorText(page)).toContain('She finds the letter at dusk.')
  await expect(page.locator('.ProseMirror [class*="proposed"]').first()).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('updated-plan.png') })

  await page.reload()
  await chatMode(page)
  await page.getByTestId('assist-tab-plans').click()
  await page.getByTestId(`plan-row-${PLAN}`).click()
  await expect(page.getByTestId('plan-turn-1')).toContainText('She should find it at dusk.')
  await reject(page).click()
  await expect(card(page)).toContainText('rejected')
  expect(readWorkspaceFile(ws, PLAN)).toBe(PLAN_TEXT)
  await expect.poll(() => editorText(page)).not.toContain('at dusk')
})

test('one change can be accepted in the diff', async ({ page, testWorkspace }) => {
  scriptFakeHarness(testWorkspace.path, [{ reply: 'Added.', writes: { [PLAN]: UPDATED } }])
  await gotoApp(page)
  await openPlanThread(page)
  await send(page, 'At dusk.')
  await page.locator('[data-testid^="changeset-open-diff-"]').click({ timeout: 20000 })
  const modal = page.getByTestId('changeset-diff-modal')
  await expect(modal.getByTestId('changeset-title')).toContainText('The letter')
  await modal.locator('[data-testid^="changeset-hunk-"]').first().getByRole('button', { name: /accept/i }).first().click()
  await expect(card(page)).toContainText('accepted')
  expect(readWorkspaceFile(testWorkspace.path, PLAN)).toBe(UPDATED)
})

test('a plan saved from a filtered copy is flagged, and Reject brings the wording back', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const placeholder = '[INTIMATE SCENE: (MCP PRIVACY REDACTION) Encounter described in original text.]'
  scriptFakeHarness(ws, [{ reply: 'Updated.', writes: { [PLAN]: UPDATED.replace(WORDING, placeholder) } }])
  await gotoApp(page)
  await openPlanThread(page)
  await send(page, 'At dusk.')
  const warning = page.getByTestId('plan-turn-1').getByTestId('thread-warning')
  await expect(warning).toContainText('placeholder text', { timeout: 20000 })
  await page.screenshot({ path: test.info().outputPath('filtered-copy.png') })
  await page.reload()
  await chatMode(page)
  await page.getByTestId('assist-tab-plans').click()
  await page.getByTestId(`plan-row-${PLAN}`).click()
  await expect(warning).toContainText('placeholder text')
  await reject(page).click()
  await expect(card(page)).toContainText('rejected')
  expect(readWorkspaceFile(ws, PLAN)).toBe(PLAN_TEXT)
})

test('with updates off, messages change nothing until Update plan', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  scriptFakeHarness(ws, [{ reply: 'Dusk gives you the lamp.' }, { reply: 'Written down.', writes: { [PLAN]: UPDATED } }])
  await gotoApp(page)
  await openPlanThread(page)
  await page.getByTestId('plan-keep-updated').uncheck()
  await page.getByTestId('plan-add-doc').click()
  await page.getByTestId('plan-add-select').selectOption(ARC)
  await expect(page.getByTestId('plan-docs')).toContainText('Story arc')

  await send(page, 'Dusk or dawn?')
  await expect(page.getByTestId('plan-turn-1')).toContainText('lamp', { timeout: 20000 })
  await expect(card(page)).toHaveCount(0)
  expect(readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-1.txt')).toContain(ARC)

  await page.getByTestId('plan-update').click()
  await expect(card(page)).toHaveCount(1, { timeout: 20000 })
  expect(fakeHarnessCalls(ws)).toBe(2)
})

test('selected text goes with a message, drafts are kept, and deleting a conversation keeps the plan', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  scriptFakeHarness(ws, [{ reply: 'The bell is the signal.' }])
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  await openPlanThread(page)
  await page.locator('.ProseMirror p').first().click({ clickCount: 3 })
  await page.getByTestId('plan-quote-selection').click()
  await expect(page.getByTestId('plan-selection-chip')).toContainText('The bell rang twice')
  await page.getByTestId('plan-input').fill('What is the bell for?')
  await page.getByTestId('assist-tab-chat').click()
  await expect(page.getByTestId('assist-composer')).toBeVisible()
  await page.getByTestId('assist-tab-plans').click()
  await expect(page.getByTestId('plan-input')).toHaveValue('What is the bell for?')
  await page.getByTestId('plan-input').press('Enter')
  await expect(page.getByTestId('plan-turn-1')).toContainText('The bell is the signal.', { timeout: 20000 })
  expect(readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-1.txt')).toContain('The bell rang twice over the quay.')

  await page.getByTestId('plan-delete-thread').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.getByTestId('plan-list')).toBeVisible()
  await expect(page.locator('[data-testid^="plan-thread-row-"]')).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('plan-list.png') })
  expect(readWorkspaceFile(ws, PLAN)).toBe(PLAN_TEXT)
})

test('a chat can be turned into a plan', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  scriptFakeHarness(ws, [{ reply: 'The letter could be forged.' }, { reply: 'Noted.' }])
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  await chatMode(page)
  await page.locator('[data-placeholder][contenteditable]').fill('Who wrote the letter?')
  await page.keyboard.press('Enter')
  await page.getByTestId('chat-to-plan').click({ timeout: 20000 })
  const dialog = page.getByRole('dialog', { name: 'New plan' })
  await dialog.getByText('Open topic').click()
  await dialog.getByLabel('Title').fill('Who wrote the letter')
  await dialog.getByRole('button', { name: 'Create', exact: true }).click()

  await expect(page.getByTestId('plan-input')).toHaveValue(/earlier chat/)
  await page.getByTestId('plan-send').click()
  await expect(page.getByTestId('plan-turn-1')).toContainText('Noted.', { timeout: 20000 })
  const prompt = readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-2.txt')
  expect(prompt).toContain('Who wrote the letter?')
  expect(prompt).toContain('The letter could be forged.')
  await page.getByTestId('plan-back').click()
  await expect(page.locator('[data-testid^="plan-thread-row-"]')).toHaveCount(1)
})

test('a chapter is drafted from its plan, and rejecting the draft removes it', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const chapter = 'chapters/chapter-2.md'
  scriptFakeHarness(ws, [{ reply: 'Drafted. No facts made up.', writes: { [chapter]: '# The letter\n\nShe found it at dusk.\n' } }])
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  await openPlanThread(page)
  await page.getByTestId('plan-input').fill('Keep it short.')
  await page.screenshot({ path: test.info().outputPath('draft-button.png') })
  await page.getByTestId(`plan-draft-${chapter}`).click()
  await expect(card(page)).toContainText('chapter-2.md', { timeout: 20000 })
  await expect(page.getByTestId('thread-warning')).toHaveCount(0)
  await expect(page.getByTestId(`plan-draft-${chapter}`)).toHaveCount(0)
  const prompt = readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-1.txt')
  expect(prompt).toContain('MODE: Draft')
  expect(prompt).toContain('Keep it short.')
  expect(readWorkspaceFile(ws, chapter)).toContain('She found it at dusk.')

  await reject(page).click()
  await expect(page.getByTestId(`plan-draft-${chapter}`)).toBeVisible({ timeout: 10000 })
})

test('a change agreed in chat is applied in Edit mode', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const chapter = 'chapters/chapter-1.md'
  const proposal = 'In chapter-1.md, use:\n\nThe bell rang once.'
  scriptFakeHarness(ws, [{ reply: proposal }, { reply: 'Changed.', writes: { [chapter]: '# Chapter 1\n\nThe bell rang once.\n' } }])
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  await chatMode(page)
  await page.locator('[data-placeholder][contenteditable]').fill('One ring is better.')
  await page.keyboard.press('Enter')
  await page.getByTestId('chat-apply-in-edit').click({ timeout: 20000 })
  await expect(page.getByTestId('mode-switcher-button')).toHaveAttribute('title', /^Mode: Edit/)
  await expect.poll(() => editorText(page), { timeout: 20000 }).toContain('The bell rang once.')
  const prompt = readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-2.txt')
  expect(prompt).toContain('AGREED_TEXT')
  expect(prompt).toContain('use:\n\nThe bell rang once.')
  expect(prompt).not.toContain('ANCHOR_PARAGRAPH_TEXT:')
})

test('an endpoint cannot run a planning conversation yet, and the panel says so', async ({ page }) => {
  await patchSettings({ default_harness: 'none' })
  await gotoApp(page)
  await chatMode(page)
  await page.getByTestId('assist-tab-plans').click()
  await page.getByTestId(`plan-row-${PLAN}`).click()
  await expect(page.getByTestId('plan-needs-helper')).toContainText('agent helper')
})

test('a long chapter plan is flagged only when an endpoint is selected', async ({ page, testWorkspace }) => {
  writeWorkspaceFile(testWorkspace.path, PLAN, `${PLAN_TEXT}\n${'word '.repeat(950)}\n`)
  const row = page.getByTestId(`plan-row-${PLAN}`)
  const openList = async () => {
    await gotoApp(page)
    await chatMode(page)
    await page.getByTestId('assist-tab-plans').click()
    await expect(row).toBeVisible()
  }
  await openList()
  await expect(row).not.toContainText(/\d+ words/)
  await patchSettings({ default_harness: 'none', endpoints: [{ name: 'Local', url: 'http://127.0.0.1:9/v1', model: 'm' }], active_endpoint: 'Local' })
  await openList()
  await expect(row).toContainText(/\d+ words/)
})
