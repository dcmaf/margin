import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace } from '../telemetry-inspector/helpers'

test.describe('Review Mode - Triage Queue Scrollability', () => {
  test('verify triage queue scroll container metrics and wheel scrolling', async ({ page, testWorkspace }) => {
    // 1. Mock 15 issues from /api/assist/review
    await page.route('**/api/assist/review', async (route) => {
      const mockIssues = Array.from({ length: 15 }, (_, i) => ({
        id: `issue-scroll-${i + 1}`,
        chapter: 'chapters/chapter-1.md',
        category: i % 2 === 0 ? 'continuity' : 'style',
        diagnosis: `Issue number ${i + 1}: Diagnostic explanation for issue in chapter.`,
        prefix: `Paragraph ${i + 1} start: `,
        exact_quote: `Quote snippet ${i + 1}`,
        suffix: ` ending.`,
        suggested_replacement: `Replacement ${i + 1}`,
      }))

      const sseBody = [
        'data: {"status": "planning"}',
        '',
        'data: {"status": "plan_resolved", "chapters_needed": ["chapters/chapter-1.md"], "context_needed": [], "reasoning": "Check scrolling."}',
        '',
        'data: {"status": "generating"}',
        '',
        `data: {"status": "issues", "issues": ${JSON.stringify(mockIssues)}}`,
        '',
        'data: {"status": "complete", "total_issues": 15}',
        '',
      ].join('\n')

      await route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        },
        body: sseBody,
      })
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // Populate editor with quotes matching mock issues
    const allQuotes = Array.from({ length: 15 }, (_, i) => `Paragraph ${i + 1} start: Quote snippet ${i + 1} ending.`).join('\n\n')
    await setEditorContent(page, allQuotes)
    await pace(page, 200)

    // Switch to Review mode
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // Run review
    const runReviewBtn = page.getByTestId('run-review-button')
    await runReviewBtn.click()

    await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })

    // Find the scroll container
    // Let's inspect all candidate containers and their layout
    const info = await page.evaluate(() => {
      const cards = document.querySelectorAll('[data-testid^="review-issue-card-"]')

      // Find all elements with overflow scroll or auto
      const allElements = Array.from(document.querySelectorAll('*'))
      const scrollables = allElements.filter(el => {
        const style = window.getComputedStyle(el)
        return (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight
      }).map(el => ({
        tag: el.tagName,
        className: el.className,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        offsetHeight: (el as HTMLElement).offsetHeight,
        scrollTop: el.scrollTop,
      }))

      // Also inspect the parent hierarchy of the first card
      const firstCard = cards[0]
      const hierarchy: any[] = []
      let cur: HTMLElement | null = firstCard as HTMLElement
      while (cur && cur !== document.body) {
        const style = window.getComputedStyle(cur)
        hierarchy.push({
          tag: cur.tagName,
          className: cur.className,
          clientHeight: cur.clientHeight,
          scrollHeight: cur.scrollHeight,
          offsetHeight: cur.offsetHeight,
          overflowY: style.overflowY,
          display: style.display,
          flexDirection: style.flexDirection,
          flexGrow: style.flexGrow,
          flexShrink: style.flexShrink,
          height: style.height,
          maxHeight: style.maxHeight,
        })
        cur = cur.parentElement
      }

      return {
        cardCount: cards.length,
        scrollables,
        hierarchy,
      }
    })

    expect(info.scrollables.length).toBeGreaterThan(0)
    const queueScrollContainer = info.scrollables[0]
    expect(queueScrollContainer.scrollHeight).toBeGreaterThan(queueScrollContainer.clientHeight)

    // Try scrolling the first scrollable or the cards container
    const lastCard = page.getByTestId('review-issue-card-issue-scroll-10')
    const firstCard = page.getByTestId('review-issue-card-issue-scroll-1')

    // Check if last card is currently in viewport
    const lastCardBoxBefore = await lastCard.boundingBox()
    expect(lastCardBoxBefore).not.toBeNull()

    // Attempt wheel scroll on first card
    const firstCardBox = await firstCard.boundingBox()
    expect(firstCardBox).not.toBeNull()
    if (firstCardBox) {
      await page.mouse.move(firstCardBox.x + firstCardBox.width / 2, firstCardBox.y + firstCardBox.height / 2)
      await page.mouse.wheel(0, 500)
      await pace(page, 300)
    }

    const lastCardBoxAfter = await lastCard.boundingBox()
    expect(lastCardBoxAfter).not.toBeNull()
    // The card should have moved up toward or into the visible viewport
    expect(lastCardBoxAfter!.y).toBeLessThan(lastCardBoxBefore!.y)

    // Verify hover preview on original text snippet
    const quoteSnippet = page.getByTestId('quote-snippet-issue-scroll-10')
    await quoteSnippet.hover()
    await pace(page, 200)

    const hoverPopup = page.getByTestId('snippet-hover-popup')
    await expect(hoverPopup).toBeVisible({ timeout: 5000 })
    await expect(hoverPopup).toContainText('Original Text')
    await expect(hoverPopup).toContainText('Quote snippet 10')

    // Verify hover preview on description snippet
    const descriptionSnippet = page.getByTestId('description-snippet-issue-scroll-10')
    await descriptionSnippet.hover()
    await pace(page, 200)

    await expect(hoverPopup).toBeVisible({ timeout: 5000 })
    await expect(hoverPopup).toContainText('Issue Description')
    await expect(hoverPopup).toContainText('Issue number 10: Diagnostic explanation')

    // Verify hover preview on replacement snippet
    const replacementSnippet = page.getByTestId('replacement-snippet-issue-scroll-10')
    await replacementSnippet.hover()
    await pace(page, 200)

    await expect(hoverPopup).toBeVisible({ timeout: 5000 })
    await expect(hoverPopup).toContainText('Suggested Replacement')
    await expect(hoverPopup).toContainText('Replacement 10')

    // Verify scrolling inside the hover popup does NOT dismiss the popup
    const popupScrollArea = hoverPopup.locator('.overflow-y-auto')
    await popupScrollArea.hover()
    await page.mouse.wheel(0, 50)
    await pace(page, 200)
    await expect(hoverPopup).toBeVisible({ timeout: 3000 })

    // Click card to open popover and verify scrollable diff preview box
    await lastCard.click()
    await pace(page, 200)

    const diffBox = page.locator('.max-h-\\[220px\\]').first()
    await expect(diffBox).toBeVisible({ timeout: 5000 })
    await expect(diffBox).toContainText('Original Text:')
    await expect(diffBox).toContainText('Suggested Replacement:')

    // Verify Clear All opens the ClearQueueModal application modal (not system confirm)
    const clearAllBtn = page.getByTestId('clear-all-issues-button')
    await clearAllBtn.click()
    await pace(page, 200)

    const modalTitle = page.locator('#clear-queue-title')
    await expect(modalTitle).toBeVisible({ timeout: 5000 })
    await expect(modalTitle).toHaveText('Clear Triage Queue?')

    // Verify Cancel button closes modal without clearing
    const cancelBtn = page.locator('button:has-text("Cancel")').first()
    await cancelBtn.click()
    await pace(page, 200)
    await expect(modalTitle).not.toBeVisible()
    await expect(page.locator('text=Triage Queue')).toBeVisible()

    // Open modal again and confirm clear
    await clearAllBtn.click()
    await pace(page, 200)
    const confirmClearBtn = page.getByTestId('confirm-clear-queue-btn')
    await confirmClearBtn.click()
    await pace(page, 200)

    // Verify queue is now cleared and empty state is displayed
    await expect(page.locator('text=No active review issues.')).toBeVisible({ timeout: 5000 })
  })
})
