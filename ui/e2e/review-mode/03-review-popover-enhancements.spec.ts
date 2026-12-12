import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace } from '../telemetry-inspector/helpers'

test.describe('Review Mode - Popover Enhancements, Persistent Highlights & Editable Replacements', () => {
  test('tc-popover-1: Review pop-up displays before and after context, allows manual replacement editing, and updates manuscript', async ({
    page,
    testWorkspace,
  }) => {
    // 1. Mock the SSE stream from POST /api/assist/review
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning"}',
        '',
        'data: {"status": "plan_resolved", "chapters_needed": ["chapters/chapter-1.md"], "context_needed": [], "reasoning": "Verify pacing."}',
        '',
        'data: {"status": "generating"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-e2e-enh-1", "chapter": "chapters/chapter-1.md", "category": "pacing", "diagnosis": "Tension can be tightened here.", "prefix": "Elena paused in the shadows and ", "exact_quote": "waited for the sound.", "suffix": " None came, only the wind.", "suggested_replacement": "held her breath."}]}',
        '',
        'data: {"status": "complete", "total_issues": 1}',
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

    // 2. Open app and select chapter-1.md
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const chapterText = 'Elena paused in the shadows and waited for the sound. None came, only the wind.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // 3. Switch to Review mode
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // 4. Run Review
    const runReviewBtn = page.getByTestId('run-review-button')
    await runReviewBtn.click()

    // 5. Verify triage queue and inline highlight appear
    await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })
    const highlight = page.locator('.margin-review-highlight[data-review-id="issue-e2e-enh-1"]')
    await expect(highlight).toBeVisible({ timeout: 10000 })
    await expect(highlight).toHaveText('waited for the sound.')

    // 6. Open popover by clicking triage card
    const triageCard = page.getByTestId('review-issue-card-issue-e2e-enh-1')
    await expect(triageCard).toBeVisible({ timeout: 5000 })
    await triageCard.click()
    await pace(page, 200)

    const popover = page.locator('.w-\\[360px\\]').first()
    await expect(popover).toBeVisible({ timeout: 5000 })

    // 7. Verification Requirement 1: Pop-up displays before and after surrounding context around original text block
    await expect(popover.locator('text=Original Text:')).toBeVisible()
    await expect(popover.locator('text=Elena paused in the shadows and')).toBeVisible()
    await expect(popover.locator('text=waited for the sound.')).toBeVisible()
    await expect(popover.locator('text=None came, only the wind.')).toBeVisible()

    // 8. Verification Requirement 3: Suggested replacement is manually editable in textarea
    const replacementInput = page.getByTestId('suggested-replacement-input')
    await expect(replacementInput).toBeVisible()
    await expect(replacementInput).toHaveValue('held her breath.')

    // Manually edit the suggested replacement
    await replacementInput.fill('held her breath and listened in silence.')
    await pace(page, 100)

    // 9. Click Accept to apply the manually edited replacement
    const acceptBtn = popover.locator('button', { hasText: 'Accept' }).first()
    await acceptBtn.click()
    await pace(page, 200)

    // Assert the manually edited replacement was applied to the manuscript
    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toContainText('Elena paused in the shadows and held her breath and listened in silence. None came, only the wind.')
    await expect(editor).not.toContainText('waited for the sound.')

    // 10. A finished issue leaves no highlight in the text; opening it again shows the
    // replacement with the applied status
    await expect(page.locator('.ProseMirror [data-review-id="issue-e2e-enh-1"]')).toHaveCount(0)
    await triageCard.click()
    const appliedHighlight = page.locator('.margin-review-highlight.applied[data-review-id="issue-e2e-enh-1"]')
    await expect(appliedHighlight).toBeVisible({ timeout: 5000 })
    await expect(appliedHighlight).toHaveText('held her breath and listened in silence.')
  })

  test('tc-popover-2: Re-opening applied or dismissed review from editor highlight, reverting, and stale editing detection', async ({
    page,
    testWorkspace,
  }) => {
    // 1. Mock review issue
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-e2e-enh-2", "chapter": "chapters/chapter-1.md", "category": "style", "diagnosis": "Simplify sentence cadence.", "prefix": "The investigator examined the desk and ", "exact_quote": "searched through the old records.", "suffix": " Everything was in order.", "suggested_replacement": "checked the files."}]}',
        '',
        'data: {"status": "complete", "total_issues": 1}',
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

    // 2. Open app and set content
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const chapterText = 'The investigator examined the desk and searched through the old records. Everything was in order.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // 3. Switch to Review mode and run review
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    await page.getByTestId('run-review-button').click()
    await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })

    const triageCard = page.getByTestId('review-issue-card-issue-e2e-enh-2')
    await expect(triageCard).toBeVisible({ timeout: 5000 })

    // 4. Accept the issue
    await triageCard.click()
    await pace(page, 200)
    const popover = page.locator('.w-\\[360px\\]').first()
    await expect(popover).toBeVisible({ timeout: 5000 })

    const acceptBtn = popover.locator('button', { hasText: 'Accept' }).first()
    await acceptBtn.click()
    await pace(page, 200)

    // 5. The applied issue leaves no highlight until it is opened again; then its replacement
    // shows with distinct green applied styling
    const anyHighlight = page.locator('.ProseMirror [data-review-id="issue-e2e-enh-2"]')
    await expect(anyHighlight).toHaveCount(0)
    await triageCard.click()
    const appliedHighlight = page.locator('.margin-review-highlight.applied[data-review-id="issue-e2e-enh-2"]')
    await expect(appliedHighlight).toBeVisible({ timeout: 5000 })
    await expect(appliedHighlight).toHaveText('checked the files.')
    const appliedBg = await appliedHighlight.evaluate(el => window.getComputedStyle(el).backgroundColor)
    expect(appliedBg).toContain('16, 185, 129')

    // 6. The open issue's popover offers Revert
    await expect(popover).toBeVisible({ timeout: 5000 })
    await expect(popover.locator('text=Applied')).toBeVisible()
    const revertBtn = page.getByTestId('review-revert-button')
    await expect(revertBtn).toBeVisible()

    // 7. Click Revert to restore original text and return to pending state
    await revertBtn.click()
    await pace(page, 200)

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toContainText('searched through the old records.')
    await expect(editor).not.toContainText('checked the files.')

    // 8. Now dismiss the issue and verify dismissed highlight with distinct gray styling
    const dismissCardBtn = page.getByTestId('dismiss-issue-issue-e2e-enh-2')
    await dismissCardBtn.click()
    await pace(page, 200)

    await expect(anyHighlight).toHaveCount(0)
    await triageCard.click()
    const dismissedHighlight = page.locator('.margin-review-highlight.dismissed[data-review-id="issue-e2e-enh-2"]')
    await expect(dismissedHighlight).toBeVisible({ timeout: 5000 })
    await expect(dismissedHighlight).toHaveText('searched through the old records.')
    const dismissedBg = await dismissedHighlight.evaluate(el => window.getComputedStyle(el).backgroundColor)
    expect(dismissedBg).toContain('120, 113, 108')

    // 9. The open dismissed issue's popover offers Reopen
    await expect(popover).toBeVisible({ timeout: 5000 })
    await expect(popover.locator('text=Dismissed')).toBeVisible()
    const reopenBtn = page.getByTestId('review-reopen-button')
    await expect(reopenBtn).toBeVisible()

    // Click Reopen to set back to pending
    await reopenBtn.click()
    await pace(page, 200)

    // 10. Accept the issue again to test editing staleness
    await triageCard.click()
    await pace(page, 200)
    await popover.locator('button', { hasText: 'Accept' }).first().click()
    await pace(page, 200)
    await triageCard.click()

    await expect(appliedHighlight).toBeVisible({ timeout: 5000 })

    // 11. Double-click inside the applied text and edit it to trigger staleness
    await appliedHighlight.dblclick()
    await pace(page, 100)
    await page.keyboard.type('inspected')
    await pace(page, 300)

    // Verify issue transitions to Stale in the triage queue
    const staleBadge = page.locator('text=/stale/i').first()
    await expect(staleBadge).toBeVisible({ timeout: 5000 })
  })

  test('tc-popover-3: Review pop-up displays full sentences before and after with preserved paragraph line breaks', async ({
    page,
    testWorkspace,
  }) => {
    // 1. Mock review issue on multiline manuscript
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-e2e-multiline-1", "chapter": "chapters/chapter-1.md", "category": "style", "diagnosis": "Enhance descriptive sensory details.", "exact_quote": "Elena drew her cloak tight against the damp air.", "suggested_replacement": "Elena pulled her woolen cloak close to keep out the chill."}]}',
        '',
        'data: {"status": "complete", "total_issues": 1}',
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

    // 2. Open app and set multiline manuscript
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const chapterText = [
      'The castle courtyard was deserted. A chill wind swept across the stone battlements.',
      '',
      'Elena drew her cloak tight against the damp air.',
      '',
      'She noticed a figure standing by the watchtower. Beyond the courtyard, shadows stretched across the wall.',
    ].join('\n')

    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // 3. Switch to Review mode and run review
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    await page.getByTestId('run-review-button').click()
    await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })

    const triageCard = page.getByTestId('review-issue-card-issue-e2e-multiline-1')
    await expect(triageCard).toBeVisible({ timeout: 5000 })

    // 4. Open popover
    await triageCard.click()
    await pace(page, 200)

    const popover = page.locator('.w-\\[360px\\]').first()
    await expect(popover).toBeVisible({ timeout: 5000 })

    // 5. Verify before snippet contains the last full sentence before with line break
    await expect(popover.locator('text=A chill wind swept across the stone battlements.')).toBeVisible()

    // 6. Verify original text
    await expect(popover.locator('text=Elena drew her cloak tight against the damp air.')).toBeVisible()

    // 7. Verify after snippet contains the full sentence after
    await expect(popover.locator('text=She noticed a figure standing by the watchtower.')).toBeVisible()
  })
})
