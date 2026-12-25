import type { Page } from '@playwright/test'
import { test, expect } from '../telemetry-inspector/helpers'
import {
  editorText,
  getRun,
  openSeededRun,
  readWorkspaceFile,
  restoreSettings,
  seedRun,
  snapshotSettings,
  writeWorkspaceFile,
  type Json,
} from './real-backend-helpers'

/** The Review fixes window (docs/design/review-automation.md, step 2b), on the real backend. No model is called. */

const CH = 'chapters/chapter-1.md'
const PARAGRAPHS = [
  'Nobody on the quay spoke. The gulls circled overhead.',
  'The ferry turned slowly in the channel. Water slapped the pilings.',
  'It took its time in turning there.',
  'She sat down heavily on the bench.',
  '“I never liked boats,” she said.',
  'Rain came in from the west.',
  'The lamps were lit.',
  'She counted her change.',
  'The last bell rang.',
]
const TEXT = PARAGRAPHS.join('\n\n')

const fix = (id: string, exact_quote: string, suggested_replacement: string, extra: Json = {}) => ({
  id, chapter: CH, exact_quote, suggested_replacement, severity: 'minor', risk: 'low', risk_reasons: [],
  suggestion_action: suggested_replacement ? 'replace' : 'cut', change: 'stock_phrase', ...extra,
}) as never

const FIXES = [
  fix('gulls', 'circled overhead', 'wheeled'),
  fix('quiet', 'Nobody on the quay spoke.', 'The quay was still.'),
  fix('again', 'It took its time in turning there.', '', {
    change: 'restated', restates: { file: CH, exact_quote: 'The ferry turned slowly in the channel.', found: true },
  }),
  fix('bench', 'sat down heavily on', 'dropped onto'),
  fix('speech', 'never liked boats', 'hate boats', { risk: 'medium', risk_reasons: ['changes dialogue'] }),
  fix('motive', 'counted her change', 'hid her change', { change: 'motive', risk: 'high' }),
]

let settingsSnapshot: Json = {}
test.beforeEach(async () => {
  settingsSnapshot = await snapshotSettings()
})
test.afterEach(async () => {
  await restoreSettings(settingsSnapshot)
})

async function openWindow(page: Page, wsPath: string) {
  writeWorkspaceFile(wsPath, CH, `${TEXT}\n`)
  seedRun(wsPath, 'rev_fixes', CH, FIXES)
  await openSeededRun(page, 'chapter-1.md', 'rev_fixes')
  await expect(page.getByTestId('review-fixes-button')).toHaveText('Review fixes (5)')
  await page.getByTestId('review-fixes-button').click()
  await expect(page.getByTestId('review-fixes-window')).toBeVisible()
}

test('tc-review-fixes-1: ticked fixes are applied together, and each can be undone', async ({ page, testWorkspace }, info) => {
  const ws = testWorkspace.path
  await page.setViewportSize({ width: 1440, height: 900 })
  await openWindow(page, ws)
  const win = page.getByTestId('review-fixes-window')
  const tick = (id: string) => page.getByTestId(`fix-tick-${id}`)

  // Story order; Low is ticked, Medium isn't, and one paragraph takes one fix
  await expect(win.locator('[data-testid^="fix-row-"]')).toHaveCount(5)
  expect(await win.locator('[data-testid^="fix-row-"]').evaluateAll(rows => rows.map(r => r.getAttribute('data-testid'))))
    .toEqual(['fix-row-quiet', 'fix-row-gulls', 'fix-row-again', 'fix-row-bench', 'fix-row-speech'])
  await expect(win).toContainText('1 high-risk fix is left in the queue')
  await expect(page.getByTestId('fix-risk-speech')).toContainText('Medium risk: changes dialogue')
  await expect(tick('speech')).not.toBeChecked()
  await expect(page.getByTestId('review-fixes-apply')).toHaveText('Apply 3 fixes')
  const [on, off] = (await tick('gulls').isChecked()) ? ['gulls', 'quiet'] : ['quiet', 'gulls']
  await expect(tick(off)).toBeDisabled()
  await expect(page.getByTestId(`fix-note-${off}`)).toContainText('the other fix in this paragraph')
  await tick(on).uncheck()
  await expect(tick(off)).toBeEnabled()
  await tick('gulls').check()
  await tick('speech').check()

  // The pop-up: whole paragraphs, the words a cut repeats, and other ticked fixes as they'll read
  const popup = page.getByTestId('fix-context-popup')
  await page.getByTestId('fix-change-again').hover()
  await expect(popup).toBeVisible()
  await expect(popup.locator('[data-mark="said"]')).toHaveText('The ferry turned slowly in the channel.')
  await expect(popup.locator('[data-mark="cut"]')).toHaveText('It took its time in turning there.')
  await expect(popup.locator('[data-mark="other"]')).toHaveText('dropped onto')
  await expect(popup).toContainText('Water slapped the pilings.')
  const [box, rowBox] = [(await popup.boundingBox())!, (await win.boundingBox())!]
  expect(box.x).toBeGreaterThanOrEqual(rowBox.x + rowBox.width)
  await popup.hover()
  await page.waitForTimeout(500)
  await expect(popup).toBeVisible()
  await page.screenshot({ path: info.outputPath('window.png') })
  await page.keyboard.press('Escape')
  await expect(popup).toHaveCount(0)
  await expect(win).toBeVisible()
  await tick('bench').focus()
  await expect(popup).toContainText('dropped onto')
  await page.keyboard.press('Escape')

  await page.getByTestId('review-fixes-apply').click()
  const after = TEXT.replace('circled overhead', 'wheeled').replace(`${PARAGRAPHS[2]}\n\n`, '')
    .replace('sat down heavily on', 'dropped onto').replace('never liked boats', 'hate boats')
  await expect(win).toContainText('4 fixes applied')
  await expect(page.getByTestId('fix-results')).not.toContainText('Not applied')
  await expect.poll(() => editorText(page)).toBe(after)
  expect(readWorkspaceFile(ws, CH).trim()).toBe(after)
  await page.screenshot({ path: info.outputPath('applied.png') })

  // Undo one in the window, another from the card after a reload, a third from the finding itself
  await page.getByTestId('undo-fix-again').click()
  await expect(page.getByTestId('applied-fix-again')).toContainText('Undone')
  await expect.poll(() => editorText(page)).toContain(PARAGRAPHS[2])
  await page.getByTestId('review-fixes-back').click()
  await expect(win.locator('[data-testid^="fix-row-"]')).toHaveCount(2)
  await page.getByTestId('review-fixes-close').click()

  await page.reload()
  await openSeededRun(page, 'chapter-1.md', 'rev_fixes')
  await expect(page.getByTestId('applied-fixes-toggle')).toHaveText('Applied together (3)')
  await page.getByTestId('applied-fixes-toggle').click()
  await page.getByTestId('undo-fix-bench').click()
  await expect(page.getByTestId('applied-fixes-toggle')).toHaveText('Applied together (2)')
  await page.getByTestId('revert-issue-speech').click()
  await expect(page.getByTestId('applied-fixes-toggle')).toHaveText('Applied together (1)')
  const left = TEXT.replace('circled overhead', 'wheeled')
  await expect.poll(() => editorText(page)).toBe(left)
  await expect.poll(() => readWorkspaceFile(ws, CH).trim()).toBe(left)
  await expect.poll(async () => (await getRun('rev_fixes')).issues.filter(i => i.status === 'applied').map(i => i.id)).toEqual(['gulls'])
})

test('tc-review-fixes-2: undo keeps a paragraph edited since, and a passage edited before is not offered', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  await openWindow(page, ws)
  await page.getByTestId('fix-tick-again').uncheck()
  await page.getByTestId('review-fixes-apply').click()
  await expect(page.getByTestId('fix-results')).toBeVisible()
  await page.getByTestId('review-fixes-done').click()

  // Type at the end of the bench paragraph, unsaved
  await page.locator('.ProseMirror p', { hasText: 'dropped onto the bench.' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' It creaked.')
  await page.getByTestId('applied-fixes-toggle').click()
  await page.getByTestId('undo-fix-bench').click()
  const conflict = page.getByTestId('undo-conflict-bench')
  await expect(conflict).toContainText('She dropped onto the bench. It creaked.')
  await expect(conflict).toContainText('She sat down heavily on the bench.')
  await expect.poll(() => editorText(page)).toContain('She dropped onto the bench. It creaked.')

  // The author rewrote this one's passage before opening the window again
  await page.locator('.ProseMirror p', { hasText: 'It took its time' }).click({ clickCount: 3 })
  await page.keyboard.type('Slow.')
  await page.getByTestId('review-fixes-button').click()
  // Saving gave it a High label, so it is left to the queue
  await expect(page.getByTestId('fix-row-again')).toHaveCount(0)
  await expect(page.getByTestId('review-fixes-window')).toContainText('2 high-risk fixes are left in the queue')

  // Discuss closes the window and opens the thread
  await page.getByTestId('fix-discuss-speech').click()
  await expect(page.getByTestId('review-fixes-window')).toHaveCount(0)
  await expect(page.getByTestId('thread-input')).toBeVisible()
})

test('tc-review-fixes-3: clicking a fix scrolls the chapter to it behind the window', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const paragraphs = Array.from({ length: 30 }, (_, i) => `Boat ${i} was slow. ${'It moved along the quay without any noise at all. '.repeat(4).trim()}`)
  writeWorkspaceFile(ws, CH, `${paragraphs.join('\n\n')}\n`)
  seedRun(ws, 'rev_long', CH, [fix('first', 'Boat 1 was slow', 'Boat 1 crawled'), fix('later', 'Boat 24 was slow', 'Boat 24 crawled')])
  await openSeededRun(page, 'chapter-1.md', 'rev_long')
  await page.getByTestId('review-fixes-button').click()
  await page.getByTestId('fix-change-later').click()
  await expect(page.getByTestId('review-fixes-window')).toBeVisible()
  await expect(page.locator('.margin-review-highlight[data-review-id="later"]')).toBeInViewport()
})

test('tc-review-fixes-4: what the author refused stays unticked, and Revert works after Update', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  await openWindow(page, ws)
  const tick = (id: string) => page.getByTestId(`fix-tick-${id}`)
  await tick('bench').uncheck()
  await tick('speech').check()
  await page.getByTestId('review-fixes-apply').click()
  await page.getByTestId('undo-fix-again').click()
  await expect(page.getByTestId('applied-fix-again')).toContainText('Undone')
  await page.getByTestId('review-fixes-back').click()
  await expect(tick('bench')).not.toBeChecked()
  await expect(tick('again')).not.toBeChecked()
  await page.getByTestId('review-fixes-close').click()

  // Other wording for an applied fix, then back to the original words
  await page.getByTestId('description-snippet-speech').click()
  await page.getByTestId('suggested-replacement-input').fill('distrust boats')
  await page.getByTestId('review-update-button').click()
  await expect.poll(() => editorText(page)).toContain('“I distrust boats,” she said.')
  await expect(page.getByTestId('applied-fixes-toggle')).toHaveText('Applied together (2)')
  await page.getByTestId('revert-issue-speech').click()
  await expect.poll(() => editorText(page)).toContain('“I never liked boats,” she said.')
  await expect(page.getByTestId('applied-fixes-toggle')).toHaveText('Applied together (1)')
  await expect.poll(() => readWorkspaceFile(ws, CH)).toContain('“I never liked boats,” she said.')
})

test('tc-review-fixes-5: the window does not open later by itself, and a fix goes to the passage shown', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  const OTHER = 'chapters/chapter-2.md'
  const filler = Array.from({ length: 5 }, (_, i) => `Filler paragraph ${i}.`).join('\n\n')
  // The words before the second "she nodded" were rewritten after the review
  writeWorkspaceFile(ws, CH, `Mara waited and she nodded.\n\nTom asked again, and at last she nodded.\n\n${filler}\n`)
  writeWorkspaceFile(ws, OTHER, 'Another chapter.\n')
  seedRun(ws, 'rev_nod', CH, [fix('nod', 'she nodded', 'she gave in', { prefix: 'asked her twice, and finally ', suffix: '.', range: null })])
  await openSeededRun(page, 'chapter-2.md', 'rev_nod')

  // An AI edit keeps chapter 2 open
  const setRun = (run: { path: string } | null) => page.evaluate(async r => {
    const { useEditorStore } = await import(/* @vite-ignore */ '/src/stores/editorStore.ts' as string)
    useEditorStore.setState({ aiRun: r })
  }, run)
  await setRun({ path: OTHER })
  await page.getByTestId('review-fixes-button').click()
  await expect(page.getByText('Wait for the AI edit to finish')).toBeVisible()
  await setRun(null)
  await page.getByText('chapter-1.md').first().click()
  await expect.poll(() => editorText(page)).toContain('Mara waited')
  await expect(page.getByTestId('review-fixes-window')).toHaveCount(0)

  await page.getByTestId('review-fixes-button').click()
  const shown = await page.getByTestId('fix-change-nod').innerText()
  const [mara, tom] = ['Mara waited and', 'Tom asked again, and at last']
  await page.getByTestId('fix-tick-nod').check()
  await page.getByTestId('review-fixes-apply').click()
  await expect(page.getByTestId('review-fixes-window')).toContainText('1 fix applied')
  const [changed, kept] = shown.includes('Mara') ? [mara, tom] : [tom, mara]
  expect(readWorkspaceFile(ws, CH)).toContain(`${changed} she gave in.`)
  expect(readWorkspaceFile(ws, CH)).toContain(`${kept} she nodded.`)
})
