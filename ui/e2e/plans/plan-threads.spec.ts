import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, gotoApp, selectFileInSidebar, test } from '../telemetry-inspector/helpers'
import {
  editorText,
  enterReviewMode,
  fakeHarnessCalls,
  installFakeHarness,
  patchSettings,
  readWorkspaceFile,
  restoreSettings,
  scriptFakeHarness,
  seedRun,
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

test('a plan changed elsewhere is not overwritten by the older copy in the editor', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const elsewhere = UPDATED.replace(WORDING, 'Mara reads the letter alone.')
  const both = elsewhere.replace('Exploring', 'Agreed')
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-2-plan.md')
  await openPlanThread(page)
  await expect.poll(() => editorText(page)).toContain(WORDING)
  // Another window's conversation changes the plan; this editor still shows the text from before
  writeWorkspaceFile(ws, PLAN, elsewhere)
  scriptFakeHarness(ws, [{ reply: 'Nothing to change.' }, { reply: 'Agreed.', writes: { [PLAN]: both } }])

  await send(page, 'Anything else?')
  await expect(page.getByTestId('plan-turn-1')).toContainText('Nothing to change.', { timeout: 20000 })
  expect(readWorkspaceFile(ws, PLAN)).toBe(elsewhere)

  await send(page, 'Then it is agreed.')
  await expect(card(page)).toContainText('pending', { timeout: 20000 })
  await expect.poll(() => editorText(page)).toContain('Mara reads the letter alone.')
  await page.waitForTimeout(2500) // longer than the autosave delay
  expect(readWorkspaceFile(ws, PLAN)).toBe(both)
})

// The second plan is written the way an agent may write one: the editor formats it differently, which isn't an edit
for (const [name, base] of [['a plan', PLAN_TEXT], ['a plan the editor formats differently', PLAN_TEXT.replace(/^(#+ .*)\n\n/gm, '$1\n')]] as const) {
  test(`pending changes to ${name} survive looking at a chapter and coming back`, async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    const first = base.replace('None yet.', 'She finds the letter at dusk.')
    const second = first.replace(WORDING, 'Mara reads the letter alone.')
    writeWorkspaceFile(ws, PLAN, base)
    scriptFakeHarness(ws, [
      { reply: 'Dusk it is.', writes: { [PLAN]: first } },
      { reply: 'She is alone.', writes: { [PLAN]: second } },
      { reply: 'Nothing to change.' },
    ])
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-2-plan.md')
    await openPlanThread(page)
    await send(page, 'At dusk.')
    await expect.poll(() => editorText(page), { timeout: 20000 }).toContain('She finds the letter at dusk.')

    // Away and back with the change still pending
    await selectFileInSidebar(page, 'chapter-1.md')
    await expect.poll(() => editorText(page)).toContain('The bell rang twice')
    await selectFileInSidebar(page, 'chapter-2-plan.md')
    await expect.poll(() => editorText(page)).toContain('She finds the letter at dusk.')
    expect(readWorkspaceFile(ws, PLAN)).toContain('She finds the letter at dusk.')

    // The next change lands while the chapter is on screen
    await selectFileInSidebar(page, 'chapter-1.md')
    await expect.poll(() => editorText(page)).toContain('The bell rang twice')
    await send(page, 'She is alone.')
    await expect(page.getByTestId('plan-turn-2')).toContainText('She is alone.', { timeout: 20000 })
    await expect.poll(() => readWorkspaceFile(ws, PLAN)).toContain('Mara reads the letter alone.')
    await expect(page.getByTestId('plan-send')).toBeVisible()
    await selectFileInSidebar(page, 'chapter-2-plan.md')
    await expect.poll(() => editorText(page)).toContain('Mara reads the letter alone.')
    await send(page, 'Anything else?')
    await expect(page.getByTestId('plan-turn-3')).toContainText('Nothing to change.', { timeout: 20000 })
    expect(readWorkspaceFile(ws, PLAN)).toContain('Mara reads the letter alone.')
    expect(readWorkspaceFile(ws, PLAN)).toContain('She finds the letter at dusk.')
  })
}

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

test('a draft is checked against its plan and repaired once, in one change card', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const chapter = 'chapters/chapter-2.md'
  const check = (verdict: string, note = '') => ({ reply: JSON.stringify({
    results: [{ id: 'beat-1', verdict, note, start: 'She found it' }], limits: [],
  }) })
  scriptFakeHarness(ws, [
    { reply: 'Drafted.', writes: { [chapter]: '# The letter\n\nShe found it at noon, on the step.\n' } },
    check('broken', 'She finds it at noon.'),
    { reply: 'Fixed.', writes: { [chapter]: '# The letter\n\nShe found it at dusk, on the step.\n' } },
    check('met'),
  ])
  await gotoApp(page)
  await openPlanThread(page)
  await page.getByTestId(`plan-draft-${chapter}`).click()
  await expect(page.getByTestId('plan-reply')).toContainText('Checked against the plan:', { timeout: 30000 })
  await expect(page.getByTestId('plan-reply')).toContainText('She finds it at noon.')
  await expect(page.getByTestId('plan-reply')).not.toContainText('verdict')
  await expect(card(page)).toHaveCount(1)
  expect(fakeHarnessCalls(ws)).toBe(4)
  expect(readWorkspaceFile(ws, chapter)).toContain('at dusk')
  await page.screenshot({ path: test.info().outputPath('draft-check.png') })
})

test('an interview asks questions, keeps unsent answers, and writes the sent ones into the plan', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const questions = { questions: [
    { question: 'What does Mara want from Tom?', why: 'It sets the tone of the scene.', options: ['The truth', 'A way out'] },
    { question: 'Who sent the letter?', why: '', options: ['Tom', 'Her sister'] },
  ] }
  scriptFakeHarness(ws, [
    { reply: `The plan skips what they want.\n\n\`\`\`margin-interview\n${JSON.stringify(questions)}\n\`\`\`` },
    { reply: 'Recorded. Nothing is left open.', writes: { [PLAN]: UPDATED } },
  ])
  await gotoApp(page)
  await openPlanThread(page)
  await page.getByTestId('plan-interview-start').click()
  const form = page.getByTestId('plan-interview')
  await expect(form).toBeVisible({ timeout: 20000 })
  await expect(page.getByTestId('plan-reply')).toHaveText('The plan skips what they want.')
  await expect(page.getByTestId('plan-interview-send')).toBeDisabled()
  expect(readWorkspaceFile(ws, PLAN)).toBe(PLAN_TEXT)

  await form.getByRole('button', { name: 'The truth' }).click()
  await form.getByLabel('Your own answer to question 1').fill('Even if it hurts.')
  await expect(form.locator('[aria-pressed="true"] svg')).toHaveCount(1)
  await page.screenshot({ path: test.info().outputPath('interview.png') })
  await page.reload()
  await chatMode(page)
  await page.getByTestId('assist-tab-plans').click()
  await page.getByTestId(`plan-row-${PLAN}`).click()
  await expect(form.getByRole('button', { name: 'The truth' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('plan-interview-count')).toHaveText('1 of 2 answered')

  await page.getByTestId('plan-interview-finish').click()
  await expect(card(page)).toContainText('pending', { timeout: 20000 })
  await expect(form).toHaveCount(0)
  const prompt = readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-2.txt')
  expect(prompt).toContain('What does Mara want from Tom?\nThe truth. Even if it hurts.')
  expect(prompt).toContain('Who sent the letter?\n(skipped)')
  expect(prompt).toContain('Finish the interview.')
  expect(readWorkspaceFile(ws, PLAN)).toBe(UPDATED)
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

test('on an endpoint an interview is not offered, and one already started says why it is paused and keeps its answers', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const questions = { questions: [{ question: 'Who sent the letter?', why: '', options: ['Tom', 'Her sister'] }] }
  scriptFakeHarness(ws, [{ reply: `One gap.\n\n\`\`\`margin-interview\n${JSON.stringify(questions)}\n\`\`\`` }, { reply: 'Recorded.' }])
  const openThread = async () => {
    await gotoApp(page)
    await chatMode(page)
    await page.getByTestId('assist-tab-plans').click()
    await page.getByTestId(`plan-row-${PLAN}`).click()
  }
  const helper = String((await snapshotSettings()).default_harness)
  const endpoint = { default_harness: 'none', endpoints: [{ name: 'Local', url: 'http://127.0.0.1:9/v1', model: 'm' }], active_endpoint: 'Local' }
  await patchSettings(endpoint)
  await openThread()
  await expect(page.getByTestId('plan-needs-helper')).toContainText('interviews need an agent helper')
  await expect(page.getByTestId('plan-interview-start')).toHaveCount(0)
  await expect(page.getByTestId('plan-thread')).not.toContainText('Interview me')
  await expect(page.getByTestId('plan-draft-chapters/chapter-2.md')).toBeVisible()

  await patchSettings({ default_harness: helper })
  await openThread()
  await page.getByTestId('plan-interview-start').click()
  await page.getByTestId('plan-interview').getByRole('button', { name: 'Tom' }).click({ timeout: 20000 })

  await patchSettings({ default_harness: 'none' })
  await openThread()
  await expect(page.getByTestId('plan-interview-needs-helper')).toContainText('Your answers are kept')
  await expect(page.getByTestId('plan-interview-send')).toBeDisabled()
  await expect(page.getByTestId('plan-interview-finish')).toBeDisabled()
  await page.screenshot({ path: test.info().outputPath('interview-on-endpoint.png') })

  await patchSettings({ default_harness: helper })
  await openThread()
  await expect(page.getByTestId('plan-interview-needs-helper')).toHaveCount(0)
  await page.getByTestId('plan-interview-finish').click()
  await expect(page.getByTestId('plan-turn-2')).toContainText('Recorded.', { timeout: 20000 })
  expect(readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-2.txt')).toContain('Who sent the letter?\nTom')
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

const CHAPTER_2 = 'chapters/chapter-2.md'
const OLD_VERSION = '# The letter\n\nMara opened the letter at noon and laughed at once.\n'
const NEW_VERSION = '# The letter\n\nMara put the letter down twice before she opened it.\n'

/** A finished review of chapter 2 with a letter, opened in Review mode. */
async function openReviewWithLetter(page: Page, ws: string) {
  seedRun(ws, 'rev_letter', CHAPTER_2, [{ id: 'iss_a', quote: 'laughed at once', diagnosis: 'She gives way too soon.' }])
  writeWorkspaceFile(ws, 'outputs/reviews/rev_letter/summary.md', '## Verdict\n\nShe gives way at the first try.\n')
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-2.md')
  await enterReviewMode(page)
  await page.getByTestId('review-run-picker-button').click()
  await page.getByTestId('review-run-open-rev_letter').click()
  await expect(page.getByTestId('review-letter-section')).toBeVisible({ timeout: 10000 })
}

test('a review letter goes into the plan, and a new version is drafted from it', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const revised = PLAN_TEXT.replace(WORDING, '1. Mara puts the letter down twice, then opens it.')
  writeWorkspaceFile(ws, CHAPTER_2, OLD_VERSION)
  scriptFakeHarness(ws, [
    { reply: 'She now resists first. Ready to draft.', writes: { [PLAN]: revised } },
    { reply: 'Written again.', writes: { [CHAPTER_2]: NEW_VERSION } },
    { reply: 'Not a verdict' },
  ])
  await openReviewWithLetter(page, ws)
  await page.getByTestId('review-letter-to-plan').click()
  await expect(page.getByTestId('plan-letter-chip')).toContainText('Review letter on chapter-2', { timeout: 10000 })
  await expect(page.getByTestId('plan-interview-start')).toHaveCount(0)
  await page.getByTestId('plan-input').fill('Keep it short.')
  await page.screenshot({ path: test.info().outputPath('letter-attached.png') })
  await page.getByTestId('plan-send').click()

  await expect(page.getByTestId('plan-reply')).toContainText('She now resists first.', { timeout: 20000 })
  await expect(card(page)).toHaveCount(1)
  await expect(page.getByTestId('plan-letter-chip')).toHaveCount(0)
  expect(readWorkspaceFile(ws, PLAN)).toBe(revised)
  expect(readWorkspaceFile(ws, CHAPTER_2)).toBe(OLD_VERSION)
  const asked = readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-1.txt')
  for (const part of ['She gives way at the first try.', 'She gives way too soon.', 'Keep it short.', 'outputs/drafts/chapters/chapter-2-']) {
    expect(asked).toContain(part)
  }

  await page.getByTestId(`plan-redraft-${CHAPTER_2}`).click()
  await expect(page.getByTestId('plan-turn-2')).toContainText('Written again.', { timeout: 30000 })
  await expect.poll(() => editorText(page)).toContain('put the letter down twice')
  expect(readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-2.txt')).toContain('EARLIER VERSION: `outputs/drafts/chapters/chapter-2-')
  await page.screenshot({ path: test.info().outputPath('new-version.png') })

  await reject(page).last().click()
  await expect.poll(() => readWorkspaceFile(ws, CHAPTER_2)).toBe(OLD_VERSION)
  await expect.poll(() => editorText(page)).toContain('laughed at once')
})

test('a letter on a chapter that was renamed since still finds its plan', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const now = 'chapters/0207-the-letter.md'
  writeWorkspaceFile(ws, now, OLD_VERSION)
  writeWorkspaceFile(ws, 'plans/0207-plan.md', PLAN_TEXT.replace('chapter-2.md', '0207-the-letter.md'))
  seedRun(ws, 'rev_before', 'chapters/0207.md', [{ id: 'iss_a', quote: 'laughed at once', diagnosis: 'She gives way too soon.' }])
  writeWorkspaceFile(ws, 'outputs/reviews/rev_before/summary.md', '## Verdict\n\nShe gives way at the first try.\n')
  await gotoApp(page)
  await selectFileInSidebar(page, '0207-the-letter.md')
  await enterReviewMode(page)
  await page.getByTestId('review-run-picker-button').click()
  await page.getByTestId('review-run-open-rev_before').click()
  await page.getByTestId('review-letter-to-plan').click()
  await expect(page.getByTestId('plan-letter-chip')).toContainText('Review letter on 0207-the-letter', { timeout: 15000 })
  await expect(page.getByText(/already exists/i)).toHaveCount(0)
})

test('a letter makes a plan when the chapter has none, and can be left out again', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  writeWorkspaceFile(ws, CHAPTER_2, OLD_VERSION)
  writeWorkspaceFile(ws, PLAN, PLAN_TEXT.replace('chapter-2.md', 'chapter-9.md'))
  await openReviewWithLetter(page, ws)
  // The made plan would share the other one's file name, so nothing is overwritten and the reason is shown
  await page.getByTestId('review-letter-to-plan').click()
  await expect(page.getByText(/already exists/i)).toBeVisible({ timeout: 10000 })
  expect(readWorkspaceFile(ws, PLAN)).toContain('chapter-9.md')

  writeWorkspaceFile(ws, 'plans/other.md', PLAN_TEXT.replace('chapter-2.md', 'chapter-9.md'))
  rmSync(join(ws, PLAN))
  await page.getByTestId('review-letter-to-plan').click()
  await expect(page.getByTestId('plan-letter-chip')).toBeVisible({ timeout: 15000 })
  expect(readWorkspaceFile(ws, PLAN)).toContain('chapter-2')
  await page.getByRole('button', { name: 'Leave the letter out' }).click()
  await expect(page.getByTestId('plan-letter-chip')).toHaveCount(0)
  await expect(page.getByTestId('plan-send')).toBeDisabled()
})

test('on an endpoint the letter and new versions say that they need an agent helper', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  writeWorkspaceFile(ws, CHAPTER_2, OLD_VERSION)
  await patchSettings({ default_harness: 'none', endpoints: [{ name: 'Local', url: 'http://127.0.0.1:9/v1', model: 'm' }], active_endpoint: 'Local' })
  await openReviewWithLetter(page, ws)
  await expect(page.getByTestId('review-letter-to-plan')).toBeDisabled()
  await expect(page.getByTestId('review-letter-section')).toContainText('Needs an agent helper')
  await chatMode(page)
  await page.getByTestId('assist-tab-plans').click()
  await page.getByTestId(`plan-row-${PLAN}`).click()
  await expect(page.getByTestId('plan-needs-helper')).toContainText('A new version of a chapter that already has text needs an agent helper too.')
  await expect(page.getByTestId(`plan-redraft-${CHAPTER_2}`)).toHaveCount(0)
})

test('an interview about a drafted chapter asks what to keep and what to leave out', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const passages = ['"Mara opened the letter": the opening. I would keep it.', 'The laugh: too soon. I would leave it out.', 'The noon light.']
  writeWorkspaceFile(ws, CHAPTER_2, OLD_VERSION)
  scriptFakeHarness(ws, [
    { reply: `Two things.\n\n\`\`\`margin-interview\n${JSON.stringify({ questions: [{ question: 'What stays?', why: 'It is carried over.', passages }] })}\n\`\`\`` },
    { reply: 'Recorded.', writes: { [PLAN]: UPDATED } },
  ])
  await gotoApp(page)
  await openPlanThread(page)
  await page.getByTestId('plan-interview-start').click()
  const form = page.getByTestId('plan-interview')
  await expect(form).toBeVisible({ timeout: 20000 })
  expect(readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-1.txt')).toContain('THE EARLIER DRAFT: chapters/chapter-2.md')
  const row = (n: number) => form.getByRole('group', { name: passages[n] })
  await expect(page.getByTestId('plan-interview-send')).toBeDisabled()
  await row(0).getByRole('button', { name: 'Keep' }).click()
  await row(1).getByRole('button', { name: 'Keep' }).click()
  await row(1).getByRole('button', { name: 'Leave out' }).click()
  await expect(row(1).getByRole('button', { name: 'Keep' })).toHaveAttribute('aria-pressed', 'false')
  await row(2).getByRole('button', { name: 'Let the AI decide' }).click()
  await expect(row(2).getByRole('button', { name: 'Let the AI decide' })).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: test.info().outputPath('keep-or-leave.png') })
  await page.getByTestId('plan-interview-finish').click()
  await expect(card(page)).toContainText('pending', { timeout: 20000 })
  expect(readWorkspaceFile(ws, 'outputs/e2e-fake-harness.prompt-2.txt'))
    .toContain(`What stays?\nKeep:\n- ${passages[0]}\nLeave out:\n- ${passages[1]}\nYou decide:\n- ${passages[2]}`)
})
