import type { Page } from '@playwright/test'
import { test, expect } from '../telemetry-inspector/helpers'
import {
  editorText,
  enterReviewMode,
  fakeHarnessCalls,
  getRun,
  installFakeHarness,
  openSeededRun,
  readWorkspaceFile,
  restoreSettings,
  scriptFakeHarness,
  seedRun,
  sendThreadMessage,
  snapshotSettings,
  startMockEndpoint,
  useFakeHarness,
  useMockEndpoint,
  writeWorkspaceFile,
  type FakeHarness,
  type Json,
  type MockEndpoint,
} from './real-backend-helpers'

/**
 * Phase 3c/3d end to end, plus Recheck open, Split from here and
 * Promote to known tic.
 *
 * Unlike the earlier review-mode specs, nothing here is a mocked route: the isolated backend
 * runs the thread turns, captures changesets, holds the write lease, queues endpoint calls and
 * rechecks issues itself. The model side is scripted: harness turns run a stand-in for the
 * Claude Code CLI that writes canned edits, and endpoint turns go to a local OpenAI-compatible
 * server with canned replies. No external network call is made.
 */

const CH1 = 'chapters/chapter-1.md'
const CH2 = 'chapters/chapter-2.md'
const LORE = 'lore/places.md'

const CH1_TEXT =
  '# Chapter 1\n\nThe harbour lights flickered as Mara counted the boats.\n\n' +
  'She glanced at the door. The wind was cold and grey.\n\n' +
  'Tomas waited by the nets, saying nothing.\n'
const CH2_TEXT = '# Chapter 2\n\nMorning came slowly to the quay.\n'
const LORE_TEXT =
  '# Places\n\nThe harbour has twelve moorings.\n\nThe lighthouse is painted white.\n\nThe market opens at dawn.\n'

const ISSUE_A = { id: 'iss-a', chapter: CH1, exact_quote: 'She glanced at the door.', title: 'Flat glance', prefix: 'boats.\n\n', suffix: ' The wind' }
const ISSUE_B = { id: 'iss-b', chapter: CH1, exact_quote: 'The harbour lights flickered', title: 'Stock image', suffix: ' as Mara' }
const ISSUE_C = { id: 'iss-c', chapter: CH1, exact_quote: 'Tomas waited by the nets', title: 'Passive waiting', suffix: ', saying' }

function seedChapters(wsPath: string) {
  writeWorkspaceFile(wsPath, CH1, CH1_TEXT)
  writeWorkspaceFile(wsPath, CH2, CH2_TEXT)
  writeWorkspaceFile(wsPath, LORE, LORE_TEXT)
}

async function openThreadFromCard(page: Page, issueId: string) {
  await page.getByTestId(`discuss-issue-${issueId}`).click()
  await expect(page.getByTestId(`review-thread-${issueId}`)).toBeVisible({ timeout: 10000 })
}

/** The changeset card of the given turn (there is one per turn in these tests). */
function changesetCard(page: Page) {
  return page.locator('[data-testid^="changeset-card-"]:not([data-testid*="-accept-"]):not([data-testid*="-reject-"])')
}

async function changesetId(page: Page): Promise<string> {
  const testId = await changesetCard(page).first().getAttribute('data-testid')
  return String(testId).replace('changeset-card-', '')
}

let settingsSnapshot: Json = {}
let harness: FakeHarness | null = null
let endpoint: MockEndpoint | null = null

test.beforeEach(async () => {
  settingsSnapshot = await snapshotSettings()
})

test.afterEach(async () => {
  await restoreSettings(settingsSnapshot)
  harness?.dispose()
  harness = null
  await endpoint?.close()
  endpoint = null
})

test.describe('Review Mode - Phase 3c changesets and 3d upkeep (real backend)', () => {
  test('tc-review-3c-3: Propose writes a 3-file changeset; reload restores it; reject one lore hunk and accept the rest', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    seedChapters(ws)
    seedRun(ws, 'rev_e2e_propose', CH1, [ISSUE_A])
    harness = installFakeHarness()
    await useFakeHarness(harness.executable)
    const ch1After = CH1_TEXT.replace('She glanced at the door.', 'She watched the door.')
    const ch2After = CH2_TEXT.replace('Morning came slowly to the quay.', 'Morning crept onto the quay.')
    const loreAfter = LORE_TEXT.replace('twelve moorings', 'fourteen moorings').replace('opens at dawn', 'opens at first light')
    scriptFakeHarness(ws, [{
      reply: 'I tightened the glance and kept the harbour details consistent in chapter 2 and the lore.',
      writes: { [CH1]: ch1After, [CH2]: ch2After, [LORE]: loreAfter },
    }])

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_propose')
    await openThreadFromCard(page, 'iss-a')
    await sendThreadMessage(page, 'propose', 'Sharpen the glance and keep the lore consistent.')

    // The captured changeset lists the three files the agent wrote
    await expect(changesetCard(page)).toHaveCount(1, { timeout: 20000 })
    await expect(changesetCard(page).first()).toContainText('3 files')
    await expect(changesetCard(page).first()).toContainText('pending')
    expect(fakeHarnessCalls(ws)).toBe(1)
    await expect.poll(() => editorText(page)).toContain('She watched the door.')
    const csId = await changesetId(page)

    // Scenario 6: reload restores the run, the thread tab and the pending changeset from disk
    await page.reload()
    await enterReviewMode(page)
    await expect(page.getByTestId('thread-tab-iss-a')).toBeVisible({ timeout: 15000 })
    await page.getByTestId('thread-tab-queue').click()
    await expect(page.getByTestId('review-pending-changesets-banner')).toBeVisible({ timeout: 15000 })
    await page.getByTestId('thread-tab-iss-a').click()
    // Paths in the turn note are workspace-relative and POSIX on every platform
    await expect(page.getByTestId('thread-turn-1')).not.toContainText('\\')
    await expect(page.getByTestId('thread-turn-1')).toContainText('Sharpen the glance')
    await expect(page.getByTestId(`changeset-card-${csId}`)).toContainText('pending')

    // Reject the first lore hunk, then 'Accept remaining' takes everything else
    await page.getByTestId(`changeset-open-diff-${csId}`).click()
    const modal = page.getByTestId('changeset-diff-modal')
    await expect(modal).toBeVisible()
    await modal.getByTestId(`changeset-file-tab-${LORE}`).click()
    const hunks = modal.locator('[data-testid^="changeset-hunk-"]')
    await expect(hunks).toHaveCount(2)
    await hunks.nth(0).locator('[data-testid^="hunk-reject-"]').click()
    await expect.poll(() => readWorkspaceFile(ws, LORE)).toContain('twelve moorings')
    // Once something is rejected, the bulk button says it won't re-accept it
    const acceptAll = modal.getByTestId('changeset-accept-all')
    await expect(acceptAll).toHaveText('Accept remaining')
    await expect(acceptAll).toHaveAttribute('title', /1 rejected change stays rejected/)
    await acceptAll.click()

    await expect.poll(() => readWorkspaceFile(ws, LORE)).toBe(
      LORE_TEXT.replace('opens at dawn', 'opens at first light'),
    )
    expect(readWorkspaceFile(ws, CH1)).toBe(ch1After)
    expect(readWorkspaceFile(ws, CH2)).toBe(ch2After)
    await expect.poll(() => editorText(page)).toContain('She watched the door.')
  })

  test('tc-review-3c-9: a changeset with many long hunks shows each in full and scrolls; it is named after its issue and turn', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    seedChapters(ws)
    // Six long paragraphs, each rewritten, with an unchanged line between them so they stay separate hunks
    const long = (n: number, word: string) =>
      `Paragraph ${n}: Mara's eyes ${word} on the harbour while the boats came in one by one, ` +
      'and the lights along the quay flickered as the wind picked up and the gulls wheeled over the nets. '.repeat(3).trim()
    const before = '# Chapter 1\n\n' + [1, 2, 3, 4, 5, 6].map(n => `${long(n, 'stayed')}\n\nUnchanged line ${n}.`).join('\n\n') + '\n'
    const after = before.replace(/Mara's eyes stayed/g, 'Mara kept watching')
    writeWorkspaceFile(ws, CH1, before)
    seedRun(ws, 'rev_e2e_long_cs', CH1, [{ ...ISSUE_A, exact_quote: 'Unchanged line 1.', prefix: 'nets.\n\n', suffix: '' }])
    harness = installFakeHarness()
    await useFakeHarness(harness.executable)
    scriptFakeHarness(ws, [{ reply: 'I replaced the six eye beats.', writes: { [CH1]: after } }])

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_long_cs')
    await openThreadFromCard(page, 'iss-a')
    await sendThreadMessage(page, 'propose', 'Replace the eye beats.')
    await expect(changesetCard(page)).toHaveCount(1, { timeout: 20000 })
    const csId = await changesetId(page)

    // Reviewing is the primary action; accepting everything unseen is the quieter one
    const review = page.getByTestId(`changeset-open-diff-${csId}`)
    await expect(review).toHaveText('Review changes')
    await expect(changesetCard(page).first()).toContainText('Changes from turn 1')
    await review.click()

    const modal = page.getByTestId('changeset-diff-modal')
    await expect(modal.getByTestId('changeset-title')).toContainText('Changes for')
    await expect(modal.getByTestId('changeset-title')).toContainText('Flat glance')
    await expect(modal.getByTestId('changeset-title')).toContainText('turn 1')
    await expect(modal.getByTestId('changeset-id')).toHaveText(csId)

    const hunks = modal.locator('[data-testid^="changeset-hunk-"]')
    await expect(hunks).toHaveCount(6)
    // No hunk is cut short: each is as tall as its text
    const clipped = await hunks.evaluateAll(els => els.filter(el => el.scrollHeight > el.clientHeight + 1).length)
    expect(clipped).toBe(0)
    // The list scrolls to the last hunk
    const list = modal.getByTestId('changeset-hunks')
    expect(await list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
    await hunks.nth(5).scrollIntoViewIfNeeded()
    await expect(hunks.nth(5)).toBeInViewport()
    await expect(hunks.nth(5)).toContainText('Paragraph 6')
  })

  test('tc-review-3c-10: a proposed change can be edited before accepting; the file and editor follow', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    seedChapters(ws)
    seedRun(ws, 'rev_e2e_edit_hunk', CH1, [ISSUE_A])
    harness = installFakeHarness()
    await useFakeHarness(harness.executable)
    const after = CH1_TEXT
      .replace('The harbour lights flickered as Mara counted the boats.', 'The harbour lights guttered as Mara counted the boats.')
      .replace('Tomas waited by the nets, saying nothing.', 'Tomas mended the nets in silence.')
    scriptFakeHarness(ws, [{ reply: 'Two changes.', writes: { [CH1]: after } }])

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_edit_hunk')
    await openThreadFromCard(page, 'iss-a')
    await sendThreadMessage(page, 'propose', 'Tighten the lights and the nets.')
    await expect(changesetCard(page)).toHaveCount(1, { timeout: 20000 })
    const csId = await changesetId(page)
    await page.getByTestId(`changeset-open-diff-${csId}`).click()
    const modal = page.getByTestId('changeset-diff-modal')
    const hunks = modal.locator('[data-testid^="changeset-hunk-h"]')
    await expect(hunks).toHaveCount(2)

    // Each change shows its unchanged neighbours, and only the changed words are marked
    const h1 = modal.getByTestId('changeset-hunk-h1')
    await expect(h1.getByTestId('hunk-context-above-h1')).toHaveText('# Chapter 1')
    await expect(h1.getByTestId('hunk-context-below-h1')).toHaveText('She glanced at the door. The wind was cold and grey.')
    await expect(h1.getByTestId('hunk-del')).toHaveText(['flickered'])
    await expect(h1.getByTestId('hunk-ins')).toHaveText(['guttered'])
    const h2 = modal.getByTestId('changeset-hunk-h2')
    await expect(h2.getByTestId('hunk-context-above-h2')).toHaveText('She glanced at the door. The wind was cold and grey.')
    await expect(h2.getByTestId('hunk-context-below-h2')).toHaveCount(0)

    // Esc cancels the edit, not the whole window
    await modal.getByTestId('hunk-edit-h1').click()
    await page.keyboard.press('Escape')
    await expect(modal).toBeVisible()
    await expect(modal.getByTestId('hunk-edit-input-h1')).toHaveCount(0)

    // Edit the first change: the file on disk and the open editor take the new wording
    await modal.getByTestId('hunk-edit-h1').click()
    await modal.getByTestId('hunk-edit-input-h1').fill('The harbour lamps guttered while Mara counted the boats.')
    await modal.getByTestId('hunk-edit-save-h1').click()
    await expect(modal.getByTestId('changeset-hunk-h1')).toContainText('The harbour lamps guttered')
    await expect.poll(() => readWorkspaceFile(ws, CH1)).toContain('The harbour lamps guttered while Mara counted the boats.')
    await expect.poll(() => editorText(page)).toContain('The harbour lamps guttered')

    // Reject the other change, then accept what is left: the edited wording is what stays
    await modal.getByTestId('hunk-reject-h2').click()
    await expect.poll(() => readWorkspaceFile(ws, CH1)).toContain('Tomas waited by the nets, saying nothing.')
    await modal.getByTestId('changeset-accept-all').click()
    await expect.poll(() => readWorkspaceFile(ws, CH1)).toBe(
      CH1_TEXT.replace('The harbour lights flickered as Mara counted the boats.', 'The harbour lamps guttered while Mara counted the boats.'),
    )
  })

  test('tc-review-3c-12: proposed changes are marked in each document until they are decided', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    seedChapters(ws)
    seedRun(ws, 'rev_e2e_marks', CH1, [ISSUE_A])
    harness = installFakeHarness()
    await useFakeHarness(harness.executable)
    const ch1After = CH1_TEXT
      .replace('lights flickered', 'lights guttered')
      .replace('\n\nTomas waited by the nets, saying nothing.', '')
    const loreAfter = LORE_TEXT.replace('twelve moorings', 'fourteen moorings').replace('The market opens at dawn.', 'Nobody trades here before first light.')
    scriptFakeHarness(ws, [{ reply: 'Three changes.', writes: { [CH1]: ch1After, [LORE]: loreAfter } }])

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_marks')
    await openThreadFromCard(page, 'iss-a')
    await sendThreadMessage(page, 'propose', 'Tighten it.')
    await expect(changesetCard(page)).toHaveCount(1, { timeout: 20000 })

    // Chapter 1: a replaced word in place, and a deleted paragraph shown where it was
    const doc = page.locator('.ProseMirror').first()
    await expect(doc.locator('.proposed-del')).toHaveText(['flickered'])
    await expect(doc.locator('.proposed-add')).toHaveText(['guttered'])
    await expect(doc.locator('.review-ghost')).toHaveText(['Tomas waited by the nets, saying nothing.'])
    await expect(doc.locator('.proposed-review')).toHaveCount(2)
    if (process.env.MARKS_SHOT) await page.screenshot({ path: `${process.env.MARKS_SHOT}-1.png` })

    // The marks are only drawn: neither the document nor the file holds the removed words
    expect(await editorText(page)).not.toContain('flickered')
    expect(readWorkspaceFile(ws, CH1)).toBe(ch1After)

    // Review opens the diff at that change; rejecting it there clears its marks in the document
    await doc.getByTestId('proposed-review-h2').click()
    const modal = page.getByTestId('changeset-diff-modal')
    await expect(modal.getByTestId('changeset-hunk-h2')).toBeInViewport()
    await modal.getByTestId('hunk-reject-h2').click()
    await expect(doc.locator('.review-ghost')).toHaveCount(0)
    await expect(doc.locator('.proposed-review')).toHaveCount(1)
    await page.keyboard.press('Escape')

    // The other file, from the card: a word in place, and a rewritten paragraph with the old one above
    await page.getByTestId(`changeset-show-${LORE}`).click()
    await expect(doc.locator('.proposed-del')).toHaveText(['twelve'])
    await expect(doc.locator('.review-ghost')).toHaveText(['The market opens at dawn.'])
    await expect(doc.locator('.proposed-add')).toHaveText(['fourteen', 'Nobody trades here before first light.'])
    if (process.env.MARKS_SHOT) await page.screenshot({ path: `${process.env.MARKS_SHOT}-2.png` })

    // Accepting the rest leaves clean text
    await changesetCard(page).first().locator('[data-testid^="changeset-card-accept-"]').click()
    await expect(doc.locator('.proposed-add, .proposed-del, .review-ghost, .proposed-review')).toHaveCount(0)
    expect(readWorkspaceFile(ws, LORE)).toBe(loreAfter)
  })

  test('tc-review-3c-11: a change a later turn rewrote is superseded: no Accept or Reject, and the later text stays', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    seedChapters(ws)
    seedRun(ws, 'rev_e2e_superseded', CH1, [ISSUE_A])
    harness = installFakeHarness()
    await useFakeHarness(harness.executable)
    const turnOne = CH1_TEXT.replace('She glanced at the door.', 'She looked toward the door.')
    const turnTwo = CH1_TEXT.replace('She glanced at the door.', 'Her eyes went to the door.')
    scriptFakeHarness(ws, [
      { reply: 'First try.', writes: { [CH1]: turnOne } },
      { reply: 'Second try.', writes: { [CH1]: turnTwo } },
    ])

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_superseded')
    await openThreadFromCard(page, 'iss-a')
    await sendThreadMessage(page, 'propose', 'Fix the glance.')
    await expect(changesetCard(page)).toHaveCount(1, { timeout: 20000 })
    const firstId = await changesetId(page)
    await sendThreadMessage(page, 'propose', 'Try again, differently.')
    await expect(changesetCard(page)).toHaveCount(2, { timeout: 20000 })
    await expect.poll(() => readWorkspaceFile(ws, CH1)).toContain('Her eyes went to the door.')

    // The first turn's change was rewritten by the second: it has nothing to accept or reject
    await expect(page.getByTestId(`changeset-superseded-${firstId}`)).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId(`changeset-card-accept-${firstId}`)).toHaveCount(0)
    await expect(page.getByTestId(`changeset-card-reject-${firstId}`)).toHaveCount(0)

    // Back on the queue only the second turn's change is awaiting review
    await page.getByTestId('thread-tab-queue').click()
    await expect(page.getByTestId('review-pending-changesets-banner')).toContainText('1 change awaiting review')

    // In the diff the rewritten change has no buttons, and Reject all can't bring the old text back
    await page.getByTestId(`thread-tab-iss-a`).click()
    await page.getByTestId(`changeset-open-diff-${firstId}`).click()
    const modal = page.getByTestId('changeset-diff-modal')
    await expect(modal.getByTestId('hunk-superseded-h1')).toBeVisible()
    await expect(modal.getByTestId('hunk-accept-h1')).toHaveCount(0)
    await expect(modal.getByTestId('hunk-reject-h1')).toHaveCount(0)
    await expect(modal.getByTestId('changeset-reject-all')).toBeDisabled()
    await expect(modal.getByTestId('changeset-accept-all')).toBeDisabled()
    expect(readWorkspaceFile(ws, CH1)).toBe(turnTwo)
  })

  test('tc-review-3d-5: an accepted changeset from one thread marks an issue it rewrote as affected', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    seedChapters(ws)
    seedRun(ws, 'rev_e2e_affected', CH1, [ISSUE_A, ISSUE_B, ISSUE_C])
    harness = installFakeHarness()
    await useFakeHarness(harness.executable)
    scriptFakeHarness(ws, [{
      reply: 'Rewrote the glance and, to keep the rhythm, the closing line.',
      writes: {
        [CH1]: CH1_TEXT.replace('She glanced at the door.', 'She watched the door.')
          .replace('Tomas waited by the nets, saying nothing.', 'Tomas mended the nets in silence.'),
      },
    }])

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_affected')
    await openThreadFromCard(page, 'iss-a')
    await sendThreadMessage(page, 'apply', 'Fix the glance.')
    await expect(changesetCard(page)).toHaveCount(1, { timeout: 20000 })
    const csId = await changesetId(page)
    await page.getByTestId(`changeset-card-accept-${csId}`).click()
    await expect(page.getByTestId(`changeset-card-${csId}`)).toContainText('accepted')

    await page.getByTestId('thread-tab-queue').click()
    // iss-c's sentence was rewritten by iss-a's thread; iss-b's anchor is untouched
    await expect(page.getByTestId('affected-badge-iss-c')).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('affected-badge-iss-b')).toHaveCount(0)
    await expect.poll(async () => (await getRun('rev_e2e_affected')).issues.find(i => i.id === 'iss-c')?.status).toBe('affected')
  })

  test('tc-review-3c-8: endpoint Apply makes a single-file changeset; cross-file follow-ups are located and applied one at a time', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    seedChapters(ws)
    seedRun(ws, 'rev_e2e_endpoint', CH1, [ISSUE_A], [], 'none')
    endpoint = await startMockEndpoint([
      'She stared hard at the door. The wind was cold and grey.',
      'The lighthouse is painted a weathered grey.',
      'The market opens before first light.',
    ])
    await useMockEndpoint(endpoint.url)

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_endpoint')
    await openThreadFromCard(page, 'iss-a')
    await sendThreadMessage(page, 'apply', 'Make the glance sharper.')
    await expect(changesetCard(page)).toHaveCount(1, { timeout: 20000 })
    await expect(changesetCard(page).first()).toContainText('1 file')
    await expect.poll(() => readWorkspaceFile(ws, CH1)).toContain('She stared hard at the door.')
    expect(readWorkspaceFile(ws, LORE)).toBe(LORE_TEXT)

    // The lore follow-ups: the author locates each passage and applies it, one at a time
    await page.getByTestId('thread-followup-toggle').click()
    const followUp = async (query: string, instruction: string, file = LORE) => {
      await page.getByTestId('followup-file-input').fill(file)
      await page.getByTestId('followup-query-input').fill(query)
      await page.getByTestId('followup-locate-button').click()
      // With no file named, Margin's scene search finds it, and the candidate says which file
      if (!file) await expect(page.getByTestId('followup-candidate-0')).toContainText(LORE)
      await page.getByTestId('followup-candidate-0').click()
      await page.getByTestId('followup-instruction-input').fill(instruction)
      await page.getByTestId('followup-apply-button').click()
    }
    await followUp('lighthouse', 'Give the lighthouse the same grey mood.')
    await expect.poll(() => readWorkspaceFile(ws, LORE)).toContain('painted a weathered grey')
    expect(readWorkspaceFile(ws, LORE)).toContain('opens at dawn')
    await followUp('market', 'Move the market opening earlier.', '')
    await expect.poll(() => readWorkspaceFile(ws, LORE)).toContain('opens before first light')
    expect(readWorkspaceFile(ws, LORE)).toContain('painted a weathered grey')
    expect(endpoint.requests).toHaveLength(3)
    await expect(changesetCard(page)).toHaveCount(3)
  })

  test('tc-review-3a-9b: an issue added from an endpoint thread lands in Held as New', async ({ page, testWorkspace }) => {
    const ws = testWorkspace.path
    seedChapters(ws)
    seedRun(ws, 'rev_e2e_added', CH1, [ISSUE_A], [], 'none')
    const added = {
      title: 'Stock harbour image',
      chapter: CH1,
      exact_quote: 'The harbour lights flickered',
      category: 'craft',
      severity: 'minor',
      diagnosis: 'A stock image; the boats could carry it instead.',
    }
    endpoint = await startMockEndpoint([
      `The glance is flat. Separately, the opening image is stock.\n\n\`\`\`margin-issue\n${JSON.stringify(added)}\n\`\`\``,
    ])
    await useMockEndpoint(endpoint.url)

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_added')
    await openThreadFromCard(page, 'iss-a')
    await sendThreadMessage(page, 'discuss', 'Anything else in this scene?')
    await expect(page.getByTestId('thread-turn-1')).toContainText('opening image is stock', { timeout: 20000 })

    await page.getByTestId('thread-tab-queue').click()
    const toggle = page.getByTestId('review-held-toggle')
    await expect(toggle).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId('held-new-count-badge')).toBeVisible()
    await toggle.click()
    await expect(page.locator('[data-testid^="held-new-badge-"]')).toHaveCount(1)
    const held = (await getRun('rev_e2e_added')).held
    expect(held).toHaveLength(1)
    expect(held[0]).toMatchObject({ exact_quote: added.exact_quote, placement: 'held' })
    expect(held[0].new_from_thread).toBeTruthy()
  })

  test('tc-review-3d-recheck: Recheck open resolves issues whose text changed, Split from here opens a child thread, and a resolved tic is promoted', async ({
    page,
    testWorkspace,
  }) => {
    const ws = testWorkspace.path
    // The glance was rewritten after the review, so iss-a's anchor is gone
    writeWorkspaceFile(ws, CH1, CH1_TEXT.replace('She glanced at the door.', 'She looked at the door.'))
    writeWorkspaceFile(ws, CH2, CH2_TEXT)
    seedRun(ws, 'rev_e2e_recheck', CH1, [
      ISSUE_A,
      ISSUE_C,
      { id: 'iss-tic', chapter: CH1, exact_quote: 'grey', title: 'Grey again', category: 'repetition', status: 'resolved' },
    ], [{ id: 'iss-held', chapter: CH1, exact_quote: 'Mara counted the boats slowly', title: 'Held rhythm' }], 'none')
    endpoint = await startMockEndpoint([
      'iss-a | no | The glance was rewritten.\niss-held | yes | The rhythm is still flat.',
      'Two things here: the passive verb, and the silence that follows it.',
    ])
    await useMockEndpoint(endpoint.url)

    await openSeededRun(page, 'chapter-1.md', 'rev_e2e_recheck')
    await page.getByTestId('review-recheck-button').click()
    await expect(page.getByText('Recheck complete: 1 issue resolved.')).toBeVisible({ timeout: 20000 })
    const run = await getRun('rev_e2e_recheck')
    expect(run.issues.find(i => i.id === 'iss-a')?.status).toBe('resolved')
    expect(run.issues.find(i => i.id === 'iss-c')?.status).toBe('pending') // anchor unchanged: never sent
    expect(run.held.find(i => i.id === 'iss-held')?.status).not.toBe('resolved')

    // Split from here: a thread turn becomes its own issue and thread
    await openThreadFromCard(page, 'iss-c')
    await sendThreadMessage(page, 'discuss', 'What is wrong with this line?')
    await expect(page.getByTestId('thread-turn-1')).toContainText('the silence that follows', { timeout: 20000 })
    await page.getByTestId('thread-split-1').click()
    await expect.poll(async () => (await getRun('rev_e2e_recheck')).issues.length).toBe(4)
    const child = (await getRun('rev_e2e_recheck')).issues.find(i => !['iss-a', 'iss-c', 'iss-tic'].includes(String(i.id)))
    expect(child).toBeTruthy()
    await expect(page.getByTestId(`review-thread-${String(child?.id)}`)).toBeVisible()

    // Promote a resolved repetition issue to the workspace's known tics
    await page.getByTestId('thread-tab-queue').click()
    await page.getByTestId('promote-known-tic-iss-tic').click()
    await expect.poll(() => {
      try {
        return readWorkspaceFile(ws, 'prompts/reviews/known-tics.md')
      } catch {
        return ''
      }
    }).toContain('- grey')
  })
})
