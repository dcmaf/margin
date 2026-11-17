import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace } from '../telemetry-inspector/helpers'

// Regression: the review's analysis text was mirrored into the review store from inside
// React state updater functions. React runs those during render, so every stage header
// and planner reasoning logged "Cannot update a component (`SimpleAssist`) while
// rendering a different component".
test.describe('Review Mode - Analysis text updates', () => {
  test('tc-review-7: streaming review stages and planner reasoning update the analysis without render-time store updates', async ({
    page,
  }) => {
    const renderUpdates: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' && msg.text().includes('Cannot update a component')) renderUpdates.push(msg.text())
    })
    await page.route('**/api/assist/review', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        body: [
          'data: {"status": "planning"}',
          '',
          'data: {"status": "plan_resolved", "chapters_needed": ["chapters/chapter-1.md"], "context_needed": [], "reasoning": "Check the opening for pacing."}',
          '',
          'data: {"status": "generating"}',
          '',
          'data: {"status": "issues", "issues": [{"id": "issue-render-1", "chapter": "chapters/chapter-1.md", "category": "pacing", "diagnosis": "Slow start.", "prefix": "", "exact_quote": "Elena waited.", "suffix": "", "suggested_replacement": "Elena moved."}]}',
          '',
          'data: {"status": "complete", "total_issues": 1}',
          '',
        ].join('\n'),
      })
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, 'Elena waited. Nothing happened.')
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)
    await page.getByTestId('run-review-button').click()

    await expect(page.getByTestId('review-issue-card-issue-render-1')).toBeVisible({ timeout: 10000 })
    await pace(page, 500)
    expect(renderUpdates).toEqual([])
  })
})
