import { test, expect } from '../telemetry-inspector/helpers'
import {
  openSeededRun,
  readWorkspaceFile,
  restoreSettings,
  seedRun,
  snapshotSettings,
  writeWorkspaceFile,
  type Json,
} from './real-backend-helpers'

/**
 * Reviews point to places by paragraph number, which is the file line the paragraph starts on
 * ("paragraph 209"). In review mode each paragraph, list item and quoted paragraph shows that
 * number in the left margin; the numbers are decorations, never part of the file.
 */

const CH = 'chapters/chapter-1.md'
const CH_TEXT =
  '**Harbour**\n\nThe harbour lights flickered as Ada counted the boats.\n\n' +
  '# Night\n\nShe glanced at the door. The wind was cold and grey.\n\n' +
  '- nets\n- rope\n  - twine\n\n> "I didn\'t sleep," Tom said.\n>\n> He looked away.\n\nEnd.\n'

const ISSUES = [{ id: 'iss-1', chapter: CH, exact_quote: 'The harbour lights flickered', title: 'Stock image', suffix: ' as Ada' }]

let settingsSnapshot: Json = {}

test.beforeEach(async () => {
  settingsSnapshot = await snapshotSettings()
})

test.afterEach(async () => {
  await restoreSettings(settingsSnapshot)
})

const numbers = (page: import('@playwright/test').Page) =>
  page.locator('.ProseMirror .margin-para-num').evaluateAll(els => els.map(el => (el as HTMLElement).dataset.paraLine))

test.describe('Review Mode - paragraph numbers', () => {
  test('tc-review-paranum-1: each paragraph shows its file line in review mode only, and the file stays clean', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, CH_TEXT)
    seedRun(ws, 'rev_e2e_paranum', CH, ISSUES)
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_paranum')

    await expect.poll(() => numbers(page)).toEqual(['1', '3', '5', '7', '9', '10', '11', '13', '15', '17'])

    // List items and quoted paragraphs line up with the other numbers, clear of their bullets
    const placed = await page.evaluate(() => {
      const editor = document.querySelector('.ProseMirror')!.getBoundingClientRect()
      return Array.from(document.querySelectorAll('.ProseMirror .margin-para-num')).map(el => {
        const gutter = parseFloat(getComputedStyle(el, '::before').width)
        return { gutter: Math.round(gutter), clear: el.getBoundingClientRect().left - editor.left >= gutter - 1 }
      })
    })
    expect(new Set(placed.map(p => p.gutter)).size).toBe(1)
    expect(placed.every(p => p.clear)).toBe(true)

    // Drawn in the margin, to the left of the text, and not selectable text
    const geometry = await page.evaluate(() => {
      const p = document.querySelectorAll('.ProseMirror > p.margin-para-num')[1] as HTMLElement
      const before = getComputedStyle(p, '::before')
      return { content: before.content, userSelect: before.userSelect, text: p.textContent }
    })
    expect(geometry.content).toBe('"3"')
    expect(geometry.text).toBe('The harbour lights flickered as Ada counted the boats.')
    expect(geometry.userSelect).toBe('none')

    // A new paragraph at the top renumbers everything after it
    await page.evaluate(() => {
      type Ed = { chain: () => { focus: (p: string) => { insertContentAt: (at: number, c: unknown) => { run: () => boolean } } } }
      const ed = (window as unknown as { __marginEditor: Ed }).__marginEditor
      ed.chain().focus('start').insertContentAt(0, { type: 'paragraph', content: [{ type: 'text', text: 'Gulls wheeled.' }] }).run()
    })
    await expect.poll(() => numbers(page)).toEqual(['1', '3', '5', '7', '9', '11', '12', '13', '15', '17', '19'])

    // The saved file has no trace of the numbers
    await page.keyboard.press('Control+s')
    await expect.poll(() => readWorkspaceFile(ws, CH)).toContain('Gulls wheeled.')
    expect(readWorkspaceFile(ws, CH)).not.toMatch(/margin-para-num|data-para-line/)

    // Leaving review mode removes them
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    for (let i = 0; i < 3 && /^Mode: Review/.test((await modeSwitcher.getAttribute('title')) ?? ''); i++) {
      await modeSwitcher.click()
    }
    await expect(modeSwitcher).not.toHaveAttribute('title', /^Mode: Review/)
    await expect.poll(() => numbers(page)).toEqual([])
  })
})
