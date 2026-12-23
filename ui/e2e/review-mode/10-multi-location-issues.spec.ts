import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../telemetry-inspector/helpers'
import {
  openSeededRun,
  restoreSettings,
  seedRun,
  snapshotSettings,
  writeWorkspaceFile,
  type Json,
  type SeedIssue,
} from './real-backend-helpers'

/**
 * Multi-location issues (a repeated word counted by Margin): the queue card and popover list every
 * occurrence instead of one struck-out quote, the navigator (buttons and Alt+↑/↓) moves between
 * them, and editing one occurrence drops only that location while the issue stays open. Keep and
 * Edit decide each location, the progress line counts them, and Mark resolved closes the issue.
 */

function savedAnchors(wsPath: string, runId: string, issueId: string): Array<{ kept?: boolean }> {
  const data = JSON.parse(readFileSync(join(wsPath, 'outputs', 'reviews', runId, 'issues.json'), 'utf-8'))
  const issues: Array<{ id: string; anchors?: Array<{ kept?: boolean }> }> = [...(data.queue ?? []), ...(data.held ?? [])]
  return issues.find(i => i.id === issueId)?.anchors ?? []
}

const CH = 'chapters/chapter-1.md'
const CH_TEXT =
  '# Chapter 1\n\nThe lamp turned above the harbour.\n\n' +
  'Ada lit a lamp again before the tide.\n\n' +
  'Tom carried one lamp more down to the boats.\n'

const OCCURRENCES = [
  { prefix: 'The ', quote: 'lamp', suffix: ' turned above' },
  { prefix: 'Ada lit a ', quote: 'lamp', suffix: ' again before' },
  { prefix: 'carried one ', quote: 'lamp', suffix: ' more down' },
]

const REPETITION: SeedIssue & Json = {
  id: 'mech_lamp',
  chapter: CH,
  exact_quote: 'lamp',
  prefix: 'The ',
  suffix: ' turned above',
  title: 'Repeated word: “lamp” ×3',
  category: 'repetition',
  severity: 'minor',
  diagnosis: '“lamp” appears 3 times. Vary or cut the weaker uses.',
  kind: 'chapter',
  origin: 'mechanical',
  metric: { kind: 'word', text: 'lamp', count: 3, threshold: 3 },
  anchors: OCCURRENCES.map((o, i) => ({
    file: CH, prefix: o.prefix, exact_quote: o.quote, suffix: o.suffix, role: i === 0 ? 'primary' : 'occurrence',
  })),
}

let settingsSnapshot: Json = {}

test.beforeEach(async () => {
  settingsSnapshot = await snapshotSettings()
})

test.afterEach(async () => {
  await restoreSettings(settingsSnapshot)
})

test.describe('Review Mode - multi-location issues', () => {
  test('tc-review-locations-1: navigate a repetition\'s occurrences and edit one', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, CH_TEXT)
    seedRun(ws, 'rev_e2e_locations', CH, [REPETITION])
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_locations')

    // The queue card shows the occurrence with a navigator, not a struck-out quote
    const card = page.getByTestId('review-issue-card-mech_lamp')
    await expect(card.getByTestId('location-label-mech_lamp')).toHaveText('1/3')
    await expect(card.locator('.line-through')).toHaveCount(0)
    await expect(page.locator('.margin-review-occurrence')).toHaveCount(2)

    // Opening the issue lists every location in the popover, without the "Original Text" diff
    await card.click()
    const popover = page.getByTestId('review-popover')
    await expect(popover).toBeVisible()
    await expect(popover.getByTestId('location-list-mech_lamp').locator('li')).toHaveCount(3)
    await expect(popover.getByText('Original Text:')).toHaveCount(0)
    await expect(popover.getByTestId('location-label-mech_lamp')).toHaveText('Occurrence 1 · 1 of 3')

    // Next moves the popover, the current highlight and the queue card together
    await popover.getByTestId('location-next-mech_lamp').click()
    await expect(popover.getByTestId('location-label-mech_lamp')).toHaveText('Occurrence 2 · 2 of 3')
    await expect(page.locator('.margin-review-occurrence.current')).toHaveAttribute('data-anchor-index', '1')
    await expect(card.getByTestId('location-label-mech_lamp')).toHaveText('2/3')
    await expect(popover.getByTestId('location-row-mech_lamp-1')).toHaveAttribute('aria-current', 'location')

    // Alt+↓ steps on and wraps round; a row click jumps straight to a location
    await page.keyboard.press('Alt+ArrowDown')
    await expect(popover.getByTestId('location-label-mech_lamp')).toHaveText('Occurrence 3 · 3 of 3')
    await page.keyboard.press('Alt+ArrowDown')
    await expect(popover.getByTestId('location-label-mech_lamp')).toHaveText('Occurrence 1 · 1 of 3')
    await popover.getByTestId('location-row-mech_lamp-2').click()
    await expect(page.locator('.margin-review-occurrence.current')).toHaveAttribute('data-anchor-index', '2')

    // Clicking an occurrence in the manuscript selects that location
    await page.locator('[data-review-id="mech_lamp"][data-anchor-index="1"]').click()
    await expect(popover.getByTestId('location-label-mech_lamp')).toHaveText('Occurrence 2 · 2 of 3')

    // Editing the first occurrence drops only that location; the issue stays open
    await page.evaluate(() => {
      const editor = (window as unknown as { __marginEditor: { state: { doc: { descendants: (f: (n: { isText: boolean; text?: string }, pos: number) => void) => void } }; commands: { insertContentAt: (r: { from: number; to: number }, t: string) => void } } }).__marginEditor
      let at = -1
      editor.state.doc.descendants((node, pos) => {
        if (at < 0 && node.isText && node.text?.startsWith('The lamp')) at = pos + 4
      })
      if (at >= 0) editor.commands.insertContentAt({ from: at, to: at + 4 }, 'light')
    })
    await expect(page.locator('[data-review-id="mech_lamp"]')).toHaveCount(2)
    await expect(popover.getByTestId('location-row-mech_lamp-0')).toContainText('edited')
    await expect(card).not.toContainText('stale')
    await expect(popover.getByTestId('location-progress-mech_lamp')).toContainText('2 of 3 left · 2 uses, under the limit of 3')

    // Keep marks a use as intended, quieter in the manuscript, and is saved with the run
    const saved = page.waitForResponse(r => r.url().includes('/issues/mech_lamp') && r.request().method() === 'PATCH')
    await popover.getByTestId('location-keep-mech_lamp-2').click()
    await expect(popover.getByTestId('location-keep-mech_lamp-2')).toHaveText('Kept')
    await expect(page.locator('[data-review-id="mech_lamp"][data-anchor-index="2"]')).toHaveClass(/kept/)
    await expect(card.getByTestId('location-progress-mech_lamp')).toContainText('1 left')
    expect((await saved).ok()).toBe(true)
    expect(savedAnchors(ws, 'rev_e2e_locations', 'mech_lamp').map(a => a.kept ?? false)).toEqual([false, false, true])

    // Edit puts the cursor at the end of the occurrence; retyping the word drops that location
    await popover.getByTestId('location-edit-mech_lamp-1').click()
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Backspace')
    await page.keyboard.type('candle')
    await expect(page.locator('.ProseMirror')).toContainText('Ada lit a candle again')
    await card.click()
    await expect(popover.getByTestId('location-progress-mech_lamp')).toContainText('All decided')

    // Every location decided: Mark resolved closes the issue
    await popover.getByTestId('location-resolve-mech_lamp').click()
    await expect(card).toContainText('resolved')
  })

  test('tc-review-locations-2: Recount after edits updates the count, or resolves the issue once under the limit', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    const sentences = [
      'The lamp turned above the harbour.',
      'Ada lit a lamp again before the tide.',
      'Tom carried one lamp more down to the boats.',
      'A lamp swung from the mast of the ferry.',
      'Her lamp guttered in the wind by the steps.',
      'The keeper trimmed the lamp at dusk.',
    ]
    writeWorkspaceFile(ws, CH, '# Chapter 1\n\n' + sentences.join('\n\n') + '\n')
    // The id Margin gives this finding (prose_metrics._issue_id), so the recount finds it again
    const id = 'mech_' + createHash('sha1').update(`${CH}|repetition|word:lamp:`).digest('hex').slice(0, 10)
    const quotes = sentences.map(t => {
      const at = t.indexOf('lamp')
      return { prefix: t.slice(0, at), suffix: t.slice(at + 4, at + 20) }
    })
    const seeded: SeedIssue & Json = {
      ...REPETITION,
      id,
      title: 'Repeated word: “lamp” ×6',
      prefix: quotes[0].prefix,
      suffix: quotes[0].suffix,
      metric: { kind: 'word', text: 'lamp', count: 6, threshold: 5 },
      anchors: quotes.map((q, i) => ({ file: CH, prefix: q.prefix, exact_quote: 'lamp', suffix: q.suffix, role: i === 0 ? 'primary' : 'occurrence' })),
    }
    seedRun(ws, 'rev_e2e_recount', CH, [seeded])
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_recount')
    const card = page.getByTestId(`review-issue-card-${id}`)
    await card.click()
    const popover = page.getByTestId('review-popover')

    const rewrite = async (from: string, to: string) => {
      await page.evaluate(([a, b]) => {
        const editor = (window as unknown as { __marginEditor: { state: { doc: { descendants: (f: (n: { isText: boolean; text?: string }, pos: number) => void) => void } }; commands: { insertContentAt: (r: { from: number; to: number }, t: string) => void } } }).__marginEditor
        let at = -1
        editor.state.doc.descendants((node, pos) => {
          const i = node.isText && node.text ? node.text.indexOf(a) : -1
          if (at < 0 && i >= 0) at = pos + i
        })
        if (at >= 0) editor.commands.insertContentAt({ from: at, to: at + a.length }, b)
      }, [from, to])
      await expect(page.locator('.ProseMirror')).toContainText(to)
    }

    // Still above the limit: the recount saves the chapter, then refreshes count, title and locations
    await rewrite('a lamp again', 'a candle again')
    await popover.getByTestId(`location-recount-${id}`).click()
    await expect(card).toContainText('×5')
    await expect(popover.getByTestId(`location-list-${id}`).locator('li')).toHaveCount(5)
    await expect(popover.getByTestId(`location-progress-${id}`)).toContainText('5 of 5 left · 5 uses, flagged at 5')
    expect(readFileSync(join(ws, CH), 'utf-8')).toContain('Ada lit a candle again')

    // Under the limit: the recount resolves the issue with the new count as its note
    await rewrite('Her lamp guttered', 'Her torch guttered')
    await popover.getByTestId(`location-recount-${id}`).click()
    await expect(card).toContainText('resolved')
    const data = JSON.parse(readFileSync(join(ws, 'outputs', 'reviews', 'rev_e2e_recount', 'issues.json'), 'utf-8'))
    const stored = [...(data.queue ?? []), ...(data.held ?? [])].find((i: { id: string }) => i.id === id)
    expect(stored.metric.count).toBe(4)
  })
  test('tc-review-locations-3: a continuity issue lists the passage it conflicts with, here and in another file', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, '# Chapter 1\n\nShe slept until four and woke to the gulls.\n\nThe kettle had gone cold.\n\n"I didn\'t sleep," she told him at breakfast.\n')
    writeWorkspaceFile(ws, 'characters/ada.md', '# Ada\n\nShe never sleeps past dawn.\n')
    const continuity: SeedIssue & Json = {
      id: 'issue_sleep',
      chapter: CH,
      exact_quote: 'She slept until four',
      prefix: '',
      suffix: ' and woke to',
      title: 'Slept, or not?',
      category: 'continuity',
      severity: 'major',
      diagnosis: 'Conflicts with her saying she did not sleep.',
      kind: 'span',
      origin: 'review',
      suggested_replacement: 'She lay awake until four',
      anchors: [
        { file: CH, prefix: '', exact_quote: 'She slept until four', suffix: ' and woke to', role: 'primary' },
        { file: CH, prefix: '', exact_quote: '"I didn\'t sleep," she told him', suffix: ' at breakfast.', role: 'evidence' },
        { file: 'characters/ada.md', prefix: '', exact_quote: 'She never sleeps past dawn.', suffix: '', role: 'evidence' },
      ],
    }
    seedRun(ws, 'rev_e2e_continuity', CH, [continuity])
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_continuity')

    // The card counts all three places; the popover lists them
    const card = page.getByTestId('review-issue-card-issue_sleep')
    await expect(card.getByTestId('quote-snippet-issue_sleep')).toContainText('1/3')
    await card.click()
    const popover = page.getByTestId('review-popover')
    const rows = popover.getByTestId('location-list-issue_sleep').locator('li')
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(0)).toContainText('Here')
    await expect(rows.nth(1)).toContainText('Evidence · Here')
    await expect(rows.nth(2)).toContainText('Evidence · ada')
    await expect(page.locator('.ProseMirror .margin-review-occurrence, .ProseMirror .margin-review-highlight')).toHaveCount(2)

    // Which is right? The later line: the suggestion for the first passage still applies
    await expect(popover.getByTestId('conflict-choice-issue_sleep')).toContainText('Which is right?')
    await popover.getByTestId('conflict-choose-issue_sleep-1').click()
    await expect(popover.getByTestId('conflict-answer-issue_sleep')).toContainText('Evidence · Here is right')
    await expect(popover.getByTestId('review-accept-button')).toBeVisible()
    await expect.poll(() => savedAnchors(ws, 'rev_e2e_continuity', 'issue_sleep').map(a => (a as { right?: boolean }).right ?? false)).toEqual([false, true, false])

    // Changed mind: the first passage is right, so its suggestion is set aside
    await popover.getByTestId('conflict-clear-issue_sleep').click()
    await popover.getByTestId('conflict-choose-issue_sleep-0').click()
    await expect(popover.getByTestId('conflict-suggestion-aside-issue_sleep')).toBeVisible()
    await expect(popover.getByTestId('review-accept-button')).toHaveCount(0)
    await expect(popover.getByTestId('review-regenerate-button')).toHaveCount(0)
    await expect(rows.nth(0)).toContainText('right')

    // The navigator moves to the contradicting line in this chapter
    await popover.getByTestId('location-next-issue_sleep').click()
    await expect(popover.getByTestId('location-label-issue_sleep')).toContainText('2')
    await expect(page.locator('.ProseMirror .current')).toContainText("I didn't sleep")

    // The character sheet's line opens its file
    await popover.getByTestId('location-row-issue_sleep-2').click()
    await expect(page.locator('.ProseMirror')).toContainText('She never sleeps past dawn.')
  })
  test('tc-review-locations-6: a developmental passage lists the passages it cites, and the navigator steps through them', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH,
      '# Chapter 1\n\nLena didn\'t look away. The pool lights hummed. She waited.\n\n' +
      'The crowd thinned toward the doors.\n\nLena\'s face held exactly as it was.\n')
    const structure: SeedIssue & Json = {
      id: 'issue_structure',
      chapter: CH,
      exact_quote: "Lena didn't look away.",
      prefix: '',
      suffix: ' The pool lights',
      title: 'The scene stalls after the opening',
      category: 'structure',
      severity: 'major',
      diagnosis: 'After the opening beat nothing changes until the end.',
      kind: 'passage',
      origin: 'review',
      suggested_replacement: '',
      anchors: [
        { file: CH, prefix: '', exact_quote: "Lena didn't look away.", suffix: ' The pool lights', role: 'primary' },
        { file: CH, prefix: 'lights hummed. ', exact_quote: 'She waited.', suffix: '' },
        { file: CH, prefix: '', exact_quote: "Lena's face held exactly as it was.", suffix: '', role: 'evidence' },
      ],
    }
    seedRun(ws, 'rev_e2e_structure', CH, [structure])
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_structure')

    // Two places: the passage and the line it cites (the passage's end is not a third)
    const card = page.getByTestId('review-issue-card-issue_structure')
    await expect(card.getByTestId('quote-snippet-issue_structure')).toContainText('1/2')
    await card.click()
    const popover = page.getByTestId('review-popover')
    const rows = popover.getByTestId('location-list-issue_structure').locator('li')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText('Here')
    await expect(rows.nth(1)).toContainText('Evidence · Here')

    await popover.getByTestId('location-next-issue_structure').click()
    await expect(page.locator('.ProseMirror .current')).toContainText("Lena's face held")
    // Round again: the passage itself is the current place, washed from its first to its last sentence
    await popover.getByTestId('location-next-issue_structure').click()
    await expect(page.locator('.ProseMirror .current')).toContainText("Lena didn't look away")
    await expect(page.locator('.ProseMirror .current')).toContainText('She waited.')
  })

  test('tc-review-locations-7: a quote with italics in it lights up whole on hover and on click, not piece by piece', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    const quote = 'Under it ran the tide. *She watched me row*, Ada had said on the quay.'
    writeWorkspaceFile(ws, CH, `# Chapter 1\n\n${quote} Then the rest.\n\nTom left without a word.\n`)
    seedRun(ws, 'rev_e2e_italics', CH, [{
      id: 'issue_italics', chapter: CH, exact_quote: quote, prefix: '', suffix: ' Then the rest.',
      title: 'Recap', category: 'pacing', severity: 'major', diagnosis: 'Retells the scene.', kind: 'passage', origin: 'review',
      suggested_replacement: '',
      anchors: [
        { file: CH, prefix: '', exact_quote: quote, suffix: ' Then the rest.', role: 'primary' },
        { file: CH, prefix: '', exact_quote: 'Tom left without a word.', suffix: '', role: 'evidence' },
      ],
    } as SeedIssue & Json])
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_italics')

    const pieces = page.locator('.ProseMirror [data-review-id="issue_italics"][data-anchor-index="0"]')
    const evidence = page.locator('.ProseMirror [data-review-id="issue_italics"][data-anchor-index="1"]')
    await expect(pieces).toHaveCount(3)
    const colours = () => pieces.evaluateAll(els => els.map(e => getComputedStyle(e).backgroundColor))
    const resting = (await colours())[0]

    // Any piece under the pointer lights the whole quote, and only that location
    for (const i of [0, 1, 2]) {
      await pieces.nth(i).hover()
      await expect(page.locator('.ProseMirror .hovered')).toHaveCount(3)
      await expect.poll(async () => new Set(await colours()).size).toBe(1)
      await expect.poll(async () => (await colours())[0]).not.toBe(resting)
      await expect(evidence).not.toHaveClass(/hovered/)
    }
    await page.getByTestId('review-issue-card-issue_italics').hover()
    await expect(page.locator('.ProseMirror .hovered')).toHaveCount(0)

    // Clicked, every piece is the current place, with no box of its own around each
    await pieces.first().click()
    await expect(page.locator('.ProseMirror .margin-review-passage.active.current')).toHaveCount(3)
    await expect.poll(async () => new Set(await colours()).size).toBe(1)
    expect(await pieces.evaluateAll(els => els.map(e => getComputedStyle(e).outlineStyle))).toEqual(['none', 'none', 'none'])
  })

  test('tc-review-locations-4: Suggest writes a fix for the passage that is wrong, and Accept changes only it', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, '# Chapter 1\n\nShe slept until four and woke to the gulls.\n\nThe kettle had gone cold.\n\n"I didn\'t sleep," she told him at breakfast.\n')
    const continuity: SeedIssue & Json = {
      id: 'issue_sleep2',
      chapter: CH,
      exact_quote: 'She slept until four',
      prefix: '',
      suffix: ' and woke to',
      title: 'Slept, or not?',
      category: 'continuity',
      severity: 'major',
      diagnosis: 'Conflicts with her saying she did not sleep.',
      kind: 'span',
      origin: 'review',
      suggested_replacement: 'She lay awake until four',
      anchors: [
        { file: CH, prefix: '', exact_quote: 'She slept until four', suffix: ' and woke to', role: 'primary' },
        { file: CH, prefix: '', exact_quote: '"I didn\'t sleep," she told him', suffix: ' at breakfast.', role: 'evidence' },
      ],
    }
    seedRun(ws, 'rev_e2e_suggest', CH, [continuity])
    // The model call is mocked: the request must carry the evidence passage and the side that is right
    let sent: Record<string, unknown> = {}
    await page.route('**/api/assist/review/regenerate', async route => {
      sent = route.request().postDataJSON() as Record<string, unknown>
      await route.fulfill({ json: { suggested_replacement: '"I barely slept," she told him' } })
    })
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_suggest')
    await page.getByTestId('review-issue-card-issue_sleep2').click()
    const popover = page.getByTestId('review-popover')

    await popover.getByTestId('conflict-choose-issue_sleep2-0').click()
    await popover.getByTestId('location-suggest-issue_sleep2-1').click()
    const preview = popover.getByTestId('location-suggestion-issue_sleep2-1')
    await expect(preview).toContainText('"I barely slept," she told him')
    expect(sent.quote).toBe('"I didn\'t sleep," she told him')
    expect(String(sent.diagnosis)).toContain('this passage is right: “She slept until four”')
    // Saved with the run, so it survives closing the popover
    await expect.poll(() => (savedAnchors(ws, 'rev_e2e_suggest', 'issue_sleep2')[1] as { suggestion?: { suggested_replacement?: string } }).suggestion?.suggested_replacement)
      .toBe('"I barely slept," she told him')

    await popover.getByTestId('location-accept-issue_sleep2-1').click()
    await expect(page.locator('.ProseMirror')).toContainText('"I barely slept," she told him at breakfast.')
    await expect(page.locator('.ProseMirror')).toContainText('She slept until four and woke')
    await expect(popover.getByTestId('location-progress-issue_sleep2')).toContainText('All decided')
    await expect(page.getByTestId('review-issue-card-issue_sleep2')).not.toContainText('resolved')
    await popover.getByTestId('location-resolve-issue_sleep2').click()
    await expect(page.getByTestId('review-issue-card-issue_sleep2')).toContainText('resolved')
  })
  test('tc-review-locations-5: Suggest a fix in the thread asks which uses to keep, listing them', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    writeWorkspaceFile(ws, CH, CH_TEXT)
    seedRun(ws, 'rev_e2e_suggest_fix', CH, [{ ...REPETITION, anchors: REPETITION.anchors.map((a, i) => (i === 1 ? { ...a, kept: true } : a)) }])
    // The thread turn is mocked: no model is called. After a turn the store reloads the thread,
    // so the stored turn is served from the mock too.
    let sent: Record<string, unknown> = {}
    const stored: Record<string, unknown>[] = []
    await page.route('**/api/assist/review/runs/rev_e2e_suggest_fix/threads/mech_lamp', async route => {
      if (route.request().method() !== 'GET') return route.fallback()
      await route.fulfill({ json: { run_id: 'rev_e2e_suggest_fix', issue_id: 'mech_lamp', session_id: 'thr_rev_e2e_suggest_fix__mech_lamp', turns: stored, running: false } })
    })
    await page.route('**/api/assist/review/thread', async route => {
      if (route.request().method() !== 'POST') return route.fallback()
      sent = route.request().postDataJSON() as Record<string, unknown>
      const turn = {
        turn: 1, id: 'turn-1', issue_id: 'mech_lamp', at: new Date().toISOString(), mode: sent.mode, message: sent.message,
        selected_text: null, reply: 'Keep uses 1 and 2. Change 3: "Tom carried one more down to the boats."', status: 'ok', tier: 'agent',
      }
      stored.push(turn)
      const events = [
        { status: 'thread_start', issue_id: 'mech_lamp', thread_id: 'thr_rev_e2e_suggest_fix__mech_lamp', turn: 1 },
        { status: 'chunk', chunk: turn.reply },
        { status: 'thread_done', issue_id: 'mech_lamp', turn, issue: null },
      ]
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        body: events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
      })
    })
    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_suggest_fix')
    await page.getByTestId('review-issue-card-mech_lamp').click()
    await page.getByTestId('review-popover').getByTestId('review-discuss-button').click()

    const view = page.getByTestId('review-thread-mech_lamp')
    await view.getByTestId('thread-suggest-fix').click()
    await expect(view.getByTestId('thread-reply')).toContainText('Keep uses 1 and 2')
    expect(sent.mode).toBe('discuss')
    const message = String(sent.message)
    expect(message).toContain('Suggest how to resolve this repetition. It is flagged at 3 uses')
    expect(message).toContain('2. Occurrence 2: …Ada lit a [lamp] again before… (I am keeping this one)')
    expect(message).toContain('3. Occurrence 3: …carried one [lamp] more down…')
    // The reply can be applied like any Discuss reply
    await expect(view.getByTestId('thread-apply-this-1')).toBeVisible()
  })
})

