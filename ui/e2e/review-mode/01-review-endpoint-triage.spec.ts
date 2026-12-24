import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace, API_BASE } from '../telemetry-inspector/helpers'

test.describe('Review Mode - Core Review Surface, State Resilience & Direct Endpoint Mode', () => {
  test('tc-review-1: End-to-end review lifecycle, inline highlight, triage queue, atomic accept/undo, and persistence', async ({
    page,
    testWorkspace,
  }) => {
    // 1. Mock the SSE stream from POST /api/assist/review
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning"}',
        '',
        'data: {"status": "plan_resolved", "chapters_needed": ["chapters/chapter-1.md"], "context_needed": ["characters/elena.md"], "reasoning": "Verify Elena voice and timeline."}',
        '',
        'data: {"status": "generating"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-e2e-1", "chapter": "chapters/chapter-1.md", "category": "continuity", "diagnosis": "Arrival time conflict with timeline.", "prefix": "Elena entered slowly and said, \\"", "exact_quote": "I arrived at nine sharp.", "suffix": "\\" Miller looked up.", "suggested_replacement": "I arrived at eleven sharp."}]}',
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

    // Set manuscript text with our target anchor
    const chapterText = 'Elena entered slowly and said, "I arrived at nine sharp." Miller looked up from his desk.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // 3. Switch to Review mode using the bottom mode switcher button
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
    // In edit mode initially; clicking once switches to chat, twice to review
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // 4. Fill custom review prompt and set max issues
    const promptInput = page.getByTestId('review-prompt-textarea')
    await expect(promptInput).toBeVisible()
    await promptInput.fill('Audit arrival timeline continuity')

    const maxIssuesSelect = page.locator('#max-issues-select')
    await expect(maxIssuesSelect).toBeVisible()
    await maxIssuesSelect.selectOption('10')

    // 5. Click "Run Review"
    const runReviewBtn = page.getByTestId('run-review-button')
    await runReviewBtn.click()

    // 6. Verify triage queue renders accordion for the active chapter with category badges
    const triageHeader = page.locator('text=Triage Queue')
    await expect(triageHeader).toBeVisible({ timeout: 10000 })

    const categoryBadge = page.locator('text=continuity').first()
    await expect(categoryBadge).toBeVisible()

    const diagnosisText = page.locator('text=Arrival time conflict with timeline.').first()
    await expect(diagnosisText).toBeVisible()

    // 7. Verify inline highlight renders in ProseMirror editor
    const highlight = page.locator('.margin-review-highlight[data-review-id="issue-e2e-1"]')
    await expect(highlight).toBeVisible({ timeout: 10000 })
    await expect(highlight).toHaveText('I arrived at nine sharp.')

    // 8. Click triage card to focus issue and show popover
    const triageCard = page.getByTestId('review-issue-card-issue-e2e-1')
    await expect(triageCard).toBeVisible({ timeout: 5000 })
    await triageCard.click()
    await pace(page, 200)

    // Verify popover appears with diagnosis and diff preview
    const popover = page.locator('.w-\\[360px\\]').first()
    await expect(popover).toBeVisible({ timeout: 5000 })
    await expect(popover.locator('text=I arrived at eleven sharp.')).toBeVisible()

    // 9. Click Accept in the popover
    const acceptBtn = popover.locator('button', { hasText: 'Accept' }).first()
    await acceptBtn.click()
    await pace(page, 200)

    // Assert that the text was updated atomically in the editor
    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toContainText('I arrived at eleven sharp.')
    await expect(editor).not.toContainText('nine sharp')

    // 10. Press Ctrl+Z / Cmd+Z and assert the replacement is undone
    await editor.press('ControlOrMeta+z')
    await pace(page, 200)
    await expect(editor).toContainText('I arrived at nine sharp.')

    // 11. Switch to Chat mode, then switch back to Review mode: assert review issues persist
    // Currently in Review mode; clicking switches to Edit, then Chat, then back to Review
    await modeSwitcher.click() // Review -> Edit
    await pace(page, 100)
    await modeSwitcher.click() // Edit -> Chat
    await pace(page, 200)

    // Now switch back to review (Chat -> Review)
    await modeSwitcher.click()
    await pace(page, 200)
    await expect(page.locator('text=Triage Queue')).toBeVisible()
    await expect(page.locator('text=Arrival time conflict with timeline.')).toBeVisible()

    // 12. Reload browser tab: Review mode itself is restored from localStorage,
    // along with the persisted review issues
    await page.reload()
    await selectFileInSidebar(page, 'chapter-1.md')
    const reloadedModeSwitcher = page.getByTestId('mode-switcher-button')
    await expect(reloadedModeSwitcher).toHaveAttribute('title', /^Mode: Review/, { timeout: 10000 })
    await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })
    await expect(page.locator('text=Arrival time conflict with timeline.')).toBeVisible()

    // 13. Open Settings > Context > Agent Prompts, verify review prompts exist in dropdown
    const settingsBtn = page.locator('button[title="Settings"]').first()
    await settingsBtn.click()
    await pace(page, 200)

    const contextTabBtn = page.locator('button', { hasText: 'Context' }).first()
    await contextTabBtn.click()
    await pace(page, 200)

    // Open prompt dropdown
    const promptDropdownBtn = page.getByTestId('agent-prompt-dropdown')
    await expect(promptDropdownBtn).toBeVisible({ timeout: 5000 })
    await promptDropdownBtn.click()
    await pace(page, 150)

    await expect(page.locator('button[role="option"]', { hasText: 'Review Planner' })).toBeVisible()
    await expect(page.locator('button[role="option"]', { hasText: 'Review Suggest (endpoint)' })).toBeVisible()
    await expect(page.locator('button[role="option"]', { hasText: 'Review Regenerate' })).toBeVisible()

    // Select Review Planner
    await page.locator('button[role="option"]', { hasText: 'Review Planner' }).click()
    await pace(page, 300)

    const promptTextarea = page.getByTestId('agent-prompt-textarea')
    await expect(promptTextarea).toBeVisible({ timeout: 10000 })
    await expect(promptTextarea).toHaveValue(/chapters_needed/)

    // 14. Edit prompt, verify save button enables, click save, verify toast and persisted content
    const originalValue = await promptTextarea.inputValue()
    const marker = '\n<!-- e2e-test-marker -->'
    await promptTextarea.fill(originalValue + marker)
    const saveBtn = page.getByTestId('save-prompt-button')
    await expect(saveBtn).toBeEnabled()
    await saveBtn.click()
    await expect(page.locator('text=Prompt saved.')).toBeVisible({ timeout: 5000 })
    await expect(promptTextarea).toHaveValue(/<!-- e2e-test-marker -->/)

    // Restore original prompt content to maintain test hermeticity
    await promptTextarea.fill(originalValue)
    await saveBtn.click()
    await expect(page.locator('text=Prompt saved.')).toBeVisible({ timeout: 5000 })
  })

  test('tc-review-2: Accept suggestion directly from triage queue card preserves prefix and replaces exact anchor', async ({
    page,
    testWorkspace,
  }) => {
    // 1. Mock the SSE stream from POST /api/assist/review
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-e2e-card", "chapter": "chapters/chapter-1.md", "category": "dialogue", "diagnosis": "Timing conflict with morning schedule.", "prefix": "Elena stepped forward and whispered, \\"", "exact_quote": "The meeting begins at dawn.", "suffix": "\\" Miller nodded silently.", "suggested_replacement": "The council convenes at midnight."}]}',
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

    const chapterText = 'Elena stepped forward and whispered, "The meeting begins at dawn." Miller nodded silently.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // 3. Switch to Review mode
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // 4. Click Run Review
    const runReviewBtn = page.getByTestId('run-review-button')
    await runReviewBtn.click()

    // 5. Verify triage queue is rendered with scrollable container
    const triageHeader = page.locator('text=Triage Queue')
    await expect(triageHeader).toBeVisible({ timeout: 10000 })

    const scrollContainer = page.locator('.overflow-y-auto').first()
    await expect(scrollContainer).toBeVisible()

    // 6. Click Accept directly on the triage queue card
    const acceptCardBtn = page.getByTestId('accept-issue-issue-e2e-card')
    await expect(acceptCardBtn).toBeVisible({ timeout: 5000 })
    await acceptCardBtn.click()
    await pace(page, 200)

    // 7. Verify editor text was accurately updated without eating the prefix
    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toContainText('Elena stepped forward and whispered, "The council convenes at midnight." Miller nodded silently.')
    await expect(editor).not.toContainText('The meeting begins at dawn.')

    // 8. Press Ctrl+Z / Cmd+Z and assert replacement is undone atomically
    await editor.press('ControlOrMeta+z')
    await pace(page, 200)
    await expect(editor).toContainText('The meeting begins at dawn.')
  })

  test('tc-review-3: Review prompt remains visible after review completes and is positioned above closed ThinkingDropdown', async ({
    page,
    testWorkspace,
  }) => {
    // 1. Mock the SSE stream with reasoning / thinking chunks, issues, and log_id
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning"}',
        '',
        'data: {"status": "plan_resolved", "chapters_needed": ["chapters/chapter-1.md"], "context_needed": [], "reasoning": "Analyzing narrative flow and pacing."}',
        '',
        'data: {"status": "generating"}',
        '',
        'data: {"status": "thinking_chunk", "chunk": "Checking dialogue tension and sentence length."}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-e2e-prompt-test", "chapter": "chapters/chapter-1.md", "category": "pacing", "diagnosis": "Paragraph dragging.", "prefix": "Elena paused and ", "exact_quote": "waited for the sound.", "suffix": " None came.", "suggested_replacement": "held her breath."}]}',
        '',
        'data: {"status": "complete", "total_issues": 1, "log_id": "test-review-log-active"}',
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

    // 2. Mock GET logs to include an older review log ("slop") and the new active review log
    await page.route('**/api/assist/simple/logs*', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            id: 'old-dummy-log',
            mode: 'review',
            timestamp: '2026-09-01T00:00:00',
            instruction: 'Identify and fix AI slop in this chapter',
            user_prompt: 'Old slop prompt',
            output: 'Old slop response',
            total_tokens: 100,
          },
          {
            id: 'test-review-log-active',
            mode: 'review',
            timestamp: '2026-10-04T12:00:00',
            instruction: 'Check chapter pacing and tension',
            user_prompt: 'AUTHOR_GOAL: Check chapter pacing and tension',
            output: 'Review output for pacing and tension',
            total_tokens: 500,
          },
        ]),
      })
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    const chapterText = 'Elena paused and waited for the sound. None came.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // Switch to Review mode
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // Type custom prompt
    const promptInput = page.getByTestId('review-prompt-textarea')
    await promptInput.fill('Check chapter pacing and tension')

    // Run Review
    const runReviewBtn = page.getByTestId('run-review-button')
    await runReviewBtn.click()

    // Verify Triage Queue is visible
    const triageHeader = page.locator('text=Triage Queue')
    await expect(triageHeader).toBeVisible({ timeout: 10000 })

    // Verify prompt bubble remains visible after review completes
    const promptBubble = page.locator('text=Check chapter pacing and tension').first()
    await expect(promptBubble).toBeVisible()

    // Verify ThinkingDropdown is visible and closed (collapsed)
    const thinkingDropdownBtn = page.getByRole('button', { name: /Thought Process/i })
    await expect(thinkingDropdownBtn).toBeVisible()

    // Bounding box comparison: Prompt bubble must be strictly above ThinkingDropdown
    const promptBox = await promptBubble.boundingBox()
    const thinkingBox = await thinkingDropdownBtn.boundingBox()
    expect(promptBox).not.toBeNull()
    expect(thinkingBox).not.toBeNull()
    if (promptBox && thinkingBox) {
      expect(promptBox.y).toBeLessThan(thinkingBox.y)
    }

    // ThinkingDropdown must be closed initially (its expanded content is hidden)
    const thinkingText = page.locator('text=Analyzing narrative flow and pacing.')
    await expect(thinkingText).not.toBeVisible()

    // Click to expand ThinkingDropdown and verify thinking text
    await thinkingDropdownBtn.click()
    await expect(thinkingText).toBeVisible()
    await expect(page.locator('text=Checking dialogue tension and sentence length.')).toBeVisible()

    // Verify Telemetry button opens the active review log, NOT the old slop log
    const telemetryBtn = page.locator('button', { hasText: 'Telemetry' }).first()
    await expect(telemetryBtn).toBeVisible()
    await telemetryBtn.click()
    await pace(page, 200)

    // Telemetry modal opens and displays current prompt
    const telemetryModal = page.locator('div[role="dialog"], .fixed').filter({ hasText: 'Assist Telemetry & Context Inspector' })
    await expect(telemetryModal).toBeVisible()
    await expect(telemetryModal.locator('text=Check chapter pacing and tension').first()).toBeVisible()
    await expect(telemetryModal.locator('text=Identify and fix AI slop in this chapter')).not.toBeVisible()
  })

  test('tc-review-4: Page reload preserves pending review issues and highlights without marking them stale; Regenerate and Refine update suggestions immediately', async ({
    page,
    testWorkspace,
  }) => {
    // 1. Mock review SSE endpoint
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning"}',
        '',
        'data: {"status": "plan_resolved", "chapters_needed": ["chapters/chapter-1.md"], "context_needed": [], "reasoning": "Check voice"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-e2e-refresh", "chapter": "chapters/chapter-1.md", "category": "dialogue", "diagnosis": "Arrival time mismatch.", "prefix": "Elena stepped inside and said, \\"", "exact_quote": "I came at dusk.", "suffix": "\\" Miller looked up.", "suggested_replacement": "I came at sunrise."}]}',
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

    // Open app and select chapter
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    const chapterText = 'Elena stepped inside and said, "I came at dusk." Miller looked up.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // Switch to Review mode
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // Run Review
    await page.getByTestId('run-review-button').click()

    // Verify issue is rendered as pending
    await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })
    await expect(page.locator('text=(1 pending / 1 total)')).toBeVisible()
    const highlight = page.locator('.margin-review-highlight[data-review-id="issue-e2e-refresh"]')
    await expect(highlight).toBeVisible({ timeout: 5000 })

    // Reload the page while review is active
    await page.reload()
    await selectFileInSidebar(page, 'chapter-1.md')

    // Verify issue remains pending and NOT stale
    await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })
    await expect(page.locator('text=(1 pending / 1 total)')).toBeVisible()
    await expect(page.locator('text=Stale')).not.toBeVisible()
    await expect(page.locator('text=Referenced text was edited')).not.toBeVisible()

    // Verify highlight in editor remains attached and visible
    await expect(page.locator('.margin-review-highlight[data-review-id="issue-e2e-refresh"]')).toBeVisible({ timeout: 5000 })

    // Open popover
    await page.getByTestId('review-issue-card-issue-e2e-refresh').click()
    const popover = page.locator('.w-\\[360px\\]').first()
    await expect(popover).toBeVisible({ timeout: 5000 })
    await expect(popover.locator('text=I came at sunrise.')).toBeVisible()

    // Test Regenerate
    const regenBtn = popover.locator('button', { hasText: 'Regenerate' })
    await regenBtn.click()
    await pace(page, 200)
    await expect(popover.locator('text=I arrived precisely at dawn.')).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('replacement-snippet-issue-e2e-refresh')).toContainText('I arrived precisely at dawn.')

    // Test Refine
    const refineBtn = page.getByTestId('review-refine-button')
    await refineBtn.click()
    const refineInput = page.getByTestId('refine-instruction-input')
    await expect(refineInput).toBeVisible()
    await refineInput.fill('make it nocturnal and stealthy')
    await page.getByTestId('refine-submit-button').click()
    await pace(page, 200)

    await expect(popover.locator('text=I slipped in under the midnight shadows.')).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('replacement-snippet-issue-e2e-refresh')).toContainText('I slipped in under the midnight shadows.')
  })
})
