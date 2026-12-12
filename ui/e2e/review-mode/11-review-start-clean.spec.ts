import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace } from '../telemetry-inspector/helpers'

const SSE_HEADERS = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }

test.describe('Review Mode - a new run starts clean', () => {
  test('tc-review-start-1: a running review shows neither the last run\'s tool calls nor a prompt the author did not type', async ({
    page,
  }) => {
    let calls = 0
    let releaseSecond: () => void = () => {}
    const secondHeld = new Promise<void>(resolve => { releaseSecond = resolve })
    let releaseThird: () => void = () => {}
    const thirdHeld = new Promise<void>(resolve => { releaseThird = resolve })
    await page.route('**/api/assist/review', async route => {
      calls += 1
      if (calls === 2) await secondHeld
      if (calls === 3) await thirdHeld
      const body = [
        'data: {"status": "planning", "harness": "claude-code"}',
        '',
        ...(calls === 1 ? ['data: {"status": "tool_call", "tool": "Edit", "detail": "chapters/chapter-1.md", "state": "done"}', ''] : []),
        'data: {"status": "issues", "issues": [{"id": "iss-clean-1", "chapter": "chapters/chapter-1.md", "category": "style", "diagnosis": "Flat.", "exact_quote": "The rain fell.", "suggested_replacement": "Rain hammered the roof."}]}',
        '',
        'data: {"status": "complete", "total_issues": 1}',
        '',
      ].join('\n')
      await route.fulfill({ status: 200, headers: SSE_HEADERS, body })
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, 'The rain fell. Ada waited.')
    await pace(page, 200)
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // First run, with a tool call
    await page.getByTestId('run-review-button').click()
    await expect(page.getByTestId('review-issue-card-iss-clean-1')).toBeVisible({ timeout: 10000 })

    // Second run, held open: it is under way with nothing streamed yet
    await page.getByTestId('run-review-button').click()
    await page.getByTestId('confirm-start-review-btn').click()
    await expect.poll(() => calls).toBe(2)
    await pace(page, 300)
    await expect(page.locator('[title^="Edit"]')).toHaveCount(0)
    // No focus was typed, so there is no prompt bubble (not the default instruction)
    await expect(page.getByTestId('review-prompt-bubble')).toHaveCount(0)
    await expect(page.getByText('Review chapter for continuity, pacing, character voice, and style.')).toHaveCount(0)

    releaseSecond()
    await expect(page.getByTestId('review-issue-card-iss-clean-1')).toBeVisible({ timeout: 10000 })

    // A focus the author typed is shown while the run is under way
    await page.getByTestId('review-prompt-textarea').fill('Watch the rain.')
    await page.getByTestId('run-review-button').click()
    await page.getByTestId('confirm-start-review-btn').click()
    await expect.poll(() => calls).toBe(3)
    await expect(page.getByTestId('review-prompt-bubble')).toHaveText('Watch the rain.')
    releaseThird()
    await expect(page.getByTestId('review-issue-card-iss-clean-1')).toBeVisible({ timeout: 10000 })
  })
})
