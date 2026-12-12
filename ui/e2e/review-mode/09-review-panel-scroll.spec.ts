import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { test, expect } from '../telemetry-inspector/helpers'
import {
  openSeededRun,
  restoreSettings,
  seedRun,
  snapshotSettings,
  writeWorkspaceFile,
  type Json,
} from './real-backend-helpers'

/**
 * Regression: with a long letter open above the triage queue, the queue collapsed to nothing and
 * could not be scrolled to. The letter, the category filters and the queue now scroll together,
 * the filters stay pinned while scrolling, and a short window scrolls the whole panel instead of
 * squeezing the queue away.
 */

const CH = 'chapters/chapter-1.md'
const CH_TEXT =
  '# Chapter 1\n\nThe harbour lights flickered as Ada counted the boats.\n\n' +
  'She glanced at the door. The wind was cold and grey.\n\n' +
  'Tom waited by the nets, saying nothing.\n\n' +
  'The lamp turned slowly above the water.\n'

const ISSUES = [
  { id: 'iss-1', chapter: CH, exact_quote: 'The harbour lights flickered', title: 'Stock image', suffix: ' as Ada' },
  { id: 'iss-2', chapter: CH, exact_quote: 'She glanced at the door.', title: 'Flat glance', suffix: ' The wind' },
  { id: 'iss-3', chapter: CH, exact_quote: 'The wind was cold and grey.', title: 'Weather filler', prefix: 'door. ' },
  { id: 'iss-4', chapter: CH, exact_quote: 'Tom waited by the nets', title: 'Passive waiting', suffix: ', saying' },
  { id: 'iss-5', chapter: CH, exact_quote: 'The lamp turned slowly', title: 'Slow lamp', suffix: ' above' },
]

/** A letter long enough to fill the panel on its own. */
const LETTER =
  '## Verdict\n\nAn atmospheric opening that leans on weather where Ada\'s choices should lead.\n\n' +
  '## Craft notes\n\n' +
  Array.from({ length: 30 }, (_, i) => `- Note ${i + 1}: the harbour image repeats; let Ada act instead of watching.`).join('\n') +
  '\n'

/** Elements around and inside the review panel that would scroll sideways (none should). */
async function sidewaysScrollers(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="review-panel"]')
    if (!panel) return ['no review panel']
    const found: string[] = []
    const check = (el: Element) => {
      const h = el as HTMLElement
      const ox = getComputedStyle(h).overflowX
      if ((ox === 'auto' || ox === 'scroll') && h.scrollWidth > h.clientWidth + 1) {
        found.push(`${h.getAttribute('data-testid') || h.className.slice(0, 60)} (${h.scrollWidth} > ${h.clientWidth})`)
      }
    }
    for (let el: Element | null = panel; el; el = el.parentElement) check(el)
    panel.querySelectorAll('*').forEach(check)
    return found
  })
}

let settingsSnapshot: Json = {}

test.beforeEach(async () => {
  settingsSnapshot = await snapshotSettings()
})

test.afterEach(async () => {
  await restoreSettings(settingsSnapshot)
})

test.describe('Review Mode - panel scrolling', () => {
  test('tc-review-scroll-1: with the letter open, the queue scrolls into view and the filters stay pinned', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, CH_TEXT)
    seedRun(ws, 'rev_e2e_scroll', CH, ISSUES)
    writeFileSync(join(ws, 'outputs', 'reviews', 'rev_e2e_scroll', 'summary.md'), LETTER, 'utf-8')
    await page.setViewportSize({ width: 1280, height: 620 })

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_scroll')
    await expect(page.getByTestId('review-letter-section')).toBeVisible()
    await expect(page.getByTestId('review-letter-toggle')).toHaveAttribute('aria-expanded', 'true')

    // The queue keeps a usable height even with the letter open
    const queue = page.getByTestId('review-queue-scroll')
    const box = await queue.boundingBox()
    expect(box?.height ?? 0).toBeGreaterThan(150)

    // Every issue, the last included, can be scrolled to
    const last = page.getByTestId('review-issue-card-iss-5')
    await last.scrollIntoViewIfNeeded()
    await expect(last).toBeInViewport()
    // The category filters are pinned above the scrolled queue
    await expect(page.getByTestId('review-category-filters')).toBeInViewport()

    // Collapsing the letter still works and the queue stays reachable
    await page.getByTestId('review-letter-toggle').click()
    await expect(page.getByTestId('review-letter-toggle')).toHaveAttribute('aria-expanded', 'false')
    await page.getByTestId('review-issue-card-iss-1').scrollIntoViewIfNeeded()
    await expect(page.getByTestId('review-issue-card-iss-1')).toBeInViewport()
  })

  test('tc-review-scroll-3: hiding the input box gives its height to the queue; a draft and the choice are kept', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, CH_TEXT)
    seedRun(ws, 'rev_e2e_composer', CH, ISSUES)
    writeFileSync(join(ws, 'outputs', 'reviews', 'rev_e2e_composer', 'summary.md'), LETTER, 'utf-8')
    await page.setViewportSize({ width: 1280, height: 700 })
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_composer')

    const input = page.getByTestId('review-prompt-textarea')
    await input.click()
    await page.keyboard.type('Check the timeline')
    const panel = page.getByTestId('review-panel')
    const before = (await panel.boundingBox())?.height ?? 0

    await page.getByTestId('composer-collapse').click()
    await expect(input).toBeHidden()
    await expect(page.getByTestId('composer-expand')).toContainText('draft kept')
    // The space goes to the letter, queue and threads above
    await expect.poll(async () => ((await panel.boundingBox())?.height ?? 0) - before).toBeGreaterThan(100)

    await page.getByTestId('composer-expand').click()
    await expect(input).toBeVisible()
    await expect(input).toContainText('Check the timeline')

    // The choice survives a reload
    await page.getByTestId('composer-collapse').click()
    await page.reload()
    await expect(page.getByTestId('composer-expand')).toBeVisible()
    await expect(page.getByTestId('review-prompt-textarea')).toBeHidden()
  })

  test('tc-review-scroll-4: a finished run shows a terse settings line, its note on demand, and can hide it', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, CH_TEXT)
    seedRun(ws, 'rev_e2e_summary', CH, ISSUES)
    const runFile = join(ws, 'outputs', 'reviews', 'rev_e2e_summary', 'run.json')
    const run = JSON.parse(readFileSync(runFile, 'utf-8')) as Json
    writeFileSync(runFile, JSON.stringify({
      ...run, show: 12, min_severity: 'minor', depth: 'full',
      focus_sections: ['verdict', 'craft'], author_focus: 'Watch how often Ada only watches.',
    }), 'utf-8')
    await page.setViewportSize({ width: 1280, height: 700 })
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_summary')

    const summary = page.getByTestId('review-run-summary')
    await expect(summary).toBeVisible()
    await expect(page.getByTestId('review-run-summary-title')).toHaveText('Line & AI-pattern edit')
    await expect(page.getByTestId('review-run-summary-details')).toHaveText('· Whole chapter · show 12 · min minor · Full')
    await expect(page.getByTestId('review-run-summary-focus')).toHaveText('Focus: Verdict, Craft notes')
    // Two lines at most until the note is opened
    expect((await summary.boundingBox())?.height ?? 0).toBeLessThan(40)
    await expect(page.getByTestId('review-run-summary-note')).toHaveCount(0)
    await page.getByTestId('review-run-summary-note-toggle').click()
    await expect(page.getByTestId('review-run-summary-note')).toHaveText('Watch how often Ada only watches.')

    // The capability popover stays inside the panel whichever side the chip sits on
    await page.getByTestId('review-capability-chip').first().click()
    const pop = await page.getByTestId('review-capability-popover').boundingBox()
    const panel = await page.getByTestId('review-panel').boundingBox()
    expect(pop && panel && pop.x >= panel.x - 1 && pop.x + pop.width <= panel.x + panel.width + 1).toBe(true)
    await page.keyboard.press('Escape')

    // Hidden, it leaves a small link, and stays hidden after a reload
    await page.getByTestId('review-run-summary-hide').click()
    await expect(summary).toHaveCount(0)
    await page.reload()
    await expect(page.getByTestId('review-run-summary-show')).toBeVisible()
    await page.getByTestId('review-run-summary-show').click()
    await expect(page.getByTestId('review-run-summary')).toBeVisible()
  })

  test('tc-review-scroll-5: issue cards fold to one line and closed issues can be hidden; both are remembered', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, CH_TEXT)
    const issues = ISSUES.map(i =>
      i.id === 'iss-2' ? { ...i, status: 'resolved' } : i.id === 'iss-4' ? { ...i, status: 'dismissed' } : i.id === 'iss-5' ? { ...i, status: 'applied' } : i,
    )
    seedRun(ws, 'rev_e2e_fold', CH, issues)
    await page.setViewportSize({ width: 1280, height: 900 })
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_fold')

    const card = page.getByTestId('review-issue-card-iss-1')
    const tall = (await card.boundingBox())?.height ?? 0
    await expect(page.getByTestId('description-snippet-iss-1')).toBeVisible()

    // Folding leaves one line, with the title in the header
    await page.getByTestId('issue-fold-iss-1').click()
    await expect(page.getByTestId('description-snippet-iss-1')).toHaveCount(0)
    await expect(page.getByTestId('issue-folded-title-iss-1')).toHaveText('Stock image')
    await expect(page.getByTestId('issue-fold-iss-1')).toHaveAttribute('aria-expanded', 'false')
    expect((await card.boundingBox())?.height ?? 0).toBeLessThan(Math.min(tall - 40, 40))

    // Hiding closed issues drops the applied, resolved and dismissed cards and their counts
    const hide = page.getByTestId('review-hide-closed')
    await expect(hide).toHaveText('Hide closed (3)')
    await hide.click()
    await expect(page.getByTestId('review-issue-card-iss-2')).toHaveCount(0)
    await expect(page.getByTestId('review-issue-card-iss-4')).toHaveCount(0)
    await expect(page.getByTestId('review-issue-card-iss-5')).toHaveCount(0)
    await expect(page.getByTestId('review-issue-card-iss-3')).toBeVisible()
    await expect(page.getByTestId('review-category-filters')).toContainText('All (2)')
    await expect(hide).toHaveText('Show closed (3)')

    // Both choices survive a reload
    await page.reload()
    await expect(page.getByTestId('review-issue-card-iss-1')).toBeVisible()
    await expect(page.getByTestId('description-snippet-iss-1')).toHaveCount(0)
    await expect(page.getByTestId('review-issue-card-iss-2')).toHaveCount(0)

    // Fold all, then expand all
    await page.getByTestId('review-fold-all').click()
    await expect(page.locator('[data-testid^="review-issue-card-"][data-folded="true"]')).toHaveCount(2)
    await page.getByTestId('review-fold-all').click()
    await expect(page.locator('[data-testid^="review-issue-card-"][data-folded="true"]')).toHaveCount(0)

    await page.getByTestId('review-hide-closed').click()
    await expect(page.getByTestId('review-issue-card-iss-2')).toBeVisible()
  })

  test('tc-review-scroll-2: the panel never scrolls sideways, with many categories, a long letter word and many threads', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, CH_TEXT)
    const categories = ['repetition', 'continuity', 'telling', 'prose-clarity', 'ai-pattern', 'point-of-view', 'specificity', 'flat-rhythm']
    const issues = categories.map((category, i) => ({
      ...ISSUES[i % ISSUES.length],
      id: `wide-${i}`,
      category,
      title: `A fairly long issue title, number ${i + 1}, about ${category}`,
    }))
    seedRun(ws, 'rev_e2e_wide', CH, issues)
    writeFileSync(
      join(ws, 'outputs', 'reviews', 'rev_e2e_wide', 'summary.md'),
      '## Verdict\n\nWatch *the_harbour_lights_flickered_motif_that_runs_through_every_single_scene_without_a_break*.\n',
      'utf-8',
    )
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_wide')
    await expect(page.getByTestId('review-category-filters')).toBeVisible()
    expect(await sidewaysScrollers(page)).toEqual([])

    // Every category filter is on screen (they wrap instead of hiding off to the side)
    const panelBox = (await page.getByTestId('review-panel').boundingBox())!
    for (const category of categories) {
      const box = (await page.getByTestId('review-category-filters').getByRole('button', { name: new RegExp(`^${category}`, 'i') }).boundingBox())!
      expect(box.x + box.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1)
    }

    // Open six threads (five tabs stay open, the oldest closes): they wrap and stay inside the panel
    for (let i = 0; i < 6; i++) {
      await page.getByTestId(`review-issue-card-wide-${i}`).click()
      await page.getByTestId('review-popover').getByTestId('review-discuss-button').click()
      await expect(page.getByTestId(`review-thread-wide-${i}`)).toBeVisible()
      await page.getByTestId('thread-tab-queue').click()
    }
    await expect(page.getByTestId('review-thread-tabs').locator('[data-testid^="thread-tab-wide-"]')).toHaveCount(5)
    expect(await sidewaysScrollers(page)).toEqual([])
    for (let i = 1; i < 6; i++) {
      const box = (await page.getByTestId(`thread-tab-wide-${i}`).boundingBox())!
      expect(box.x + box.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1)
    }
  })
})

