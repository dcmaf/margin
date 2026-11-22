import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace } from '../telemetry-inspector/helpers'

test.describe('Review Mode - Phase 2 Autonomous Harness Mode & Source Citations', () => {
  test('tc-review-harness-1: Harness tool streaming, citation badge in triage queue and popover, and sliding citation preview sheet', async ({
    page,
  }) => {
    // 1. Mock the SSE stream from POST /api/assist/review with tool calls and source_ref
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning", "harness": "agy"}',
        '',
        'data: {"status": "tool_call", "tool": "margin_audit_timeline", "detail": "chapters"}',
        '',
        'data: {"status": "tool_call", "tool": "margin_get_sanitized_document", "detail": "characters/elena.md"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-harness-1", "chapter": "chapters/chapter-1.md", "category": "continuity", "diagnosis": "Elena arrived at eleven according to character dossier.", "prefix": "Elena entered and whispered, \\"", "exact_quote": "I arrived at nine sharp.", "suffix": "\\" then sat down.", "suggested_replacement": "I arrived at eleven sharp.", "source_ref": {"file": "characters/elena.md", "excerpt": "Elena arrived at eleven.", "line_hint": 2}}]}',
        '',
        'data: {"status": "complete", "total_issues": 1, "log_id": "log_harness_test_1"}',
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

    // Mock file content for citation preview
    await page.route('**/api/workspace/files/**', async (route) => {
      const url = route.request().url()
      if (url.includes('elena.md')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            content: 'Elena dossier\nElena arrived at eleven.\nAdditional notes.',
          }),
        })
      } else {
        await route.continue()
      }
    })

    // 2. Open app and select chapter-1.md
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const chapterText = 'Elena entered and whispered, "I arrived at nine sharp." then sat down.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // 3. Switch to Review mode
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // 4. Fill review prompt and run review
    const promptInput = page.getByTestId('review-prompt-textarea')
    await expect(promptInput).toBeVisible()
    await promptInput.fill('Run autonomous timeline continuity audit')

    const runBtn = page.getByTestId('run-review-button')
    await expect(runBtn).toBeVisible()
    await runBtn.click()

    // 5. Verify triage queue displays the issue with citation badge
    const issueCard = page.locator('[data-testid="review-issue-card-issue-harness-1"]')
    await expect(issueCard).toBeVisible({ timeout: 10000 })
    await expect(issueCard).toContainText('Elena arrived at eleven according to character dossier.')

    const citationBadge = page.locator('[data-testid="citation-badge-issue-harness-1"]')
    await expect(citationBadge).toBeVisible()
    await expect(citationBadge).toContainText('elena.md:2')

    // 6. Click citation badge to open CitationPreviewModal sliding sheet
    await citationBadge.click()
    const sheet = page.locator('[data-testid="citation-preview-sheet"]')
    await expect(sheet).toBeVisible()
    await expect(sheet).toContainText('Cited Excerpt:')
    await expect(sheet).toContainText('Elena arrived at eleven.')

    // Close preview via Escape
    await page.keyboard.press('Escape')
    await expect(sheet).not.toBeVisible()

    // 7. Click the issue card to navigate and open ReviewPopover
    await issueCard.click()
    await pace(page, 200)

    const popoverCitationBtn = page.locator('[data-testid="citation-badge-btn"]')
    await expect(popoverCitationBtn).toBeVisible()
    await expect(popoverCitationBtn).toContainText('elena.md:2')

    // 8. Open CitationPreviewModal from popover citation button
    await popoverCitationBtn.click()
    await expect(sheet).toBeVisible()
    await expect(sheet.locator('text=elena.md (line 2)')).toBeVisible()

    // Test copy path button inside citation preview sheet
    const copyPathBtn = sheet.locator('button[title="Copy file path"]')
    await expect(copyPathBtn).toBeVisible()
    await copyPathBtn.click()
    await expect(page.locator('text=File path copied to clipboard')).toBeVisible({ timeout: 5000 })

    // Close sheet via close button (X)
    const closeSheetBtn = sheet.locator('button[title="Close preview"]')
    await closeSheetBtn.click()
    await expect(sheet).not.toBeVisible()
  })

  test('tc-review-harness-2: Popover regenerate/refine in autonomous harness mode and atomic application to editor', async ({
    page,
  }) => {
    // 1. Mock review SSE endpoint
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning", "harness": "agy"}',
        '',
        'data: {"status": "tool_call", "tool": "margin_audit_timeline", "detail": "chapters"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-harness-regen", "chapter": "chapters/chapter-1.md", "category": "continuity", "diagnosis": "Arrival time mismatch with timeline.", "prefix": "Elena stepped inside and whispered, \\"", "exact_quote": "I came at dusk.", "suffix": "\\" Miller looked up.", "suggested_replacement": "I arrived at sunrise.", "source_ref": {"file": "characters/elena.md", "line_hint": 5}}]}',
        '',
        'data: {"status": "complete", "total_issues": 1, "log_id": "log_harness_regen_1"}',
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

    // 2. Mock regenerate endpoint
    await page.route('**/api/assist/review/regenerate', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          suggested_replacement: 'I arrived precisely at dawn.',
        }),
      })
    })

    // 3. Mock refine endpoint
    await page.route('**/api/assist/review/refine', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          suggested_replacement: 'I slipped in under the midnight shadows.',
        }),
      })
    })

    // Setup page and chapter content
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    const chapterText = 'Elena stepped inside and whispered, "I came at dusk." Miller looked up.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // Switch to Review mode
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // Run review
    await page.getByTestId('run-review-button').click()

    // Open popover by clicking issue card
    const issueCard = page.locator('[data-testid="review-issue-card-issue-harness-regen"]')
    await expect(issueCard).toBeVisible({ timeout: 10000 })
    await issueCard.click()

    const popover = page.locator('.w-\\[360px\\]').first()
    await expect(popover).toBeVisible({ timeout: 5000 })
    await expect(popover.locator('text=I arrived at sunrise.')).toBeVisible()

    // Test Regenerate
    const regenBtn = popover.locator('button', { hasText: 'Regenerate' })
    await regenBtn.click()
    await pace(page, 200)
    await expect(popover.locator('text=I arrived precisely at dawn.')).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('replacement-snippet-issue-harness-regen')).toContainText('I arrived precisely at dawn.')

    // Test Refine
    const refineBtn = page.getByTestId('review-refine-button')
    await refineBtn.click()
    const refineInput = page.getByTestId('refine-instruction-input')
    await expect(refineInput).toBeVisible()
    await refineInput.fill('nocturnal and stealthy')
    await page.getByTestId('refine-submit-button').click()
    await pace(page, 200)

    await expect(popover.locator('text=I slipped in under the midnight shadows.')).toBeVisible({ timeout: 5000 })

    // Accept refined suggestion
    const acceptBtn = popover.locator('button', { hasText: 'Accept' }).first()
    await acceptBtn.click()
    await pace(page, 200)

    // Verify atomic editor replacement
    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toContainText('I slipped in under the midnight shadows.')
    await expect(editor).not.toContainText('I came at dusk.')
  })
})
