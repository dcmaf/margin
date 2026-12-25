import type { Page } from '@playwright/test'
import { test, expect } from '../telemetry-inspector/helpers'
import {
  installFakeHarness,
  openSeededRun,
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

/** Reading a reply from its start: the message goes to the top, and the reply follows it without moving the view. */

const CH = 'chapters/chapter-1.md'
const longReply = (name: string) => Array.from({ length: 30 }, (_, i) => `${name} paragraph ${i + 1}, with enough words to wrap in a narrow panel.`).join('\n\n')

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

/** Distance from the top of the visible transcript to the latest message's top and bottom, and the view's height. */
async function latestMessage(page: Page) {
  return page.getByTestId('thread-transcript').evaluate(el => {
    const view = el.getBoundingClientRect()
    const box = [...el.querySelectorAll('[data-author-message]')].at(-1)!.getBoundingClientRect()
    return { top: Math.round(box.top - view.top), bottom: Math.round(box.bottom - view.top), height: el.clientHeight }
  })
}

const expectAtTop = async (page: Page) =>
  expect.poll(async () => Math.abs((await latestMessage(page)).top), { timeout: 5000 }).toBeLessThanOrEqual(2)

test('tc-review-reading-1: a message goes to the top, the AI is shown working, and the reply reads down from it', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  writeWorkspaceFile(ws, CH, 'Mara stayed by the door.\n\nNobody asked.\n')
  seedRun(ws, 'rev_reading', CH, [
    { id: 'iss_a', exact_quote: 'Mara stayed by the door.', diagnosis: 'Say why she stays.' },
    { id: 'iss_b', exact_quote: 'Nobody asked.', diagnosis: 'Too flat.' },
  ] as never)
  scriptFakeHarness(ws, [
    { reply: longReply('First') },
    { reply: longReply('Second'), pauseMs: 2500 },
    { reply: 'Short answer.' },
    { reply: longReply('Fourth') },
    { reply: longReply('Fifth'), pauseMs: 2500 },
  ])
  await useFakeHarness(harness.executable)
  await openSeededRun(page, 'chapter-1.md', 'rev_reading')
  await page.getByTestId('discuss-issue-iss_a').click()
  const transcript = page.getByTestId('thread-transcript')
  const status = page.getByTestId('thread-status')
  const replies = page.getByTestId('thread-reply')

  await sendThreadMessage(page, 'discuss', 'Why does she stay?')
  await expect(replies).toHaveCount(1, { timeout: 20000 })
  await expectAtTop(page)

  // While the AI is silent: the message is at the top with a working line under it
  await sendThreadMessage(page, 'discuss', 'And the second reason?')
  await expect(status).toHaveText('Working…')
  await expect(status).toBeInViewport()
  await expectAtTop(page)
  await page.screenshot({ path: test.info().outputPath('working.png') })
  await expect(replies).toHaveCount(2, { timeout: 20000 })
  await expect(status).toHaveCount(0)
  await expectAtTop(page)
  await expect(page.getByText('Second paragraph 1,')).toBeInViewport()
  await page.screenshot({ path: test.info().outputPath('replied.png') })

  // A short reply keeps its message at the top too
  await sendThreadMessage(page, 'discuss', 'In short?')
  await expect(replies).toHaveCount(3, { timeout: 20000 })
  await expectAtTop(page)

  // A message longer than the view ends in sight, with the reply under it
  await sendThreadMessage(page, 'discuss', Array.from({ length: 30 }, (_, i) => `Use ${i + 1}: she looked at the door again.`).join('\n'))
  await expect(replies).toHaveCount(4, { timeout: 20000 })
  const long = await latestMessage(page)
  expect(long.top).toBeLessThan(0)
  expect(long.bottom).toBeGreaterThan(0)
  expect(long.bottom).toBeLessThanOrEqual(long.height * 0.45)
  await expect(page.getByText('Fourth paragraph 1,')).toBeInViewport()

  // Scrolling away while the AI works is left alone when the reply comes
  await sendThreadMessage(page, 'discuss', 'Once more?')
  await expect(status).toHaveText('Working…')
  await transcript.evaluate(el => { el.scrollTop = 0 })
  await expect(replies).toHaveCount(5, { timeout: 20000 })
  await expect(status).toHaveCount(0)
  expect(await transcript.evaluate(el => el.scrollTop)).toBe(0)

  // Opening the thread again starts at the latest message
  await page.getByTestId('thread-tab-queue').click()
  await page.getByTestId('discuss-issue-iss_a').click()
  await expect(replies).toHaveCount(5)
  await expectAtTop(page)
})
