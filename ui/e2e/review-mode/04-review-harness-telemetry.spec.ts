import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace, AssistLogEntryMock } from '../telemetry-inspector/helpers'

test.describe('Review Mode - Phase 2 Autonomous Harness Telemetry Inspection', () => {
  test('tc-review-harness-telemetry-1: Telemetry modal displays harness mode, MCP tool calls, execution timing, and tokens', async ({
    page,
  }) => {
    // 1. Mock assist review log entry with harness details and tool calls
    const mockHarnessReviewLog: AssistLogEntryMock = {
      id: 'log-review-harness-001',
      timestamp: '2026-10-06T20:30:00Z',
      mode: 'review_harness',
      instruction: 'Run autonomous timeline and physical continuity audit',
      active_filename: 'chapter-1.md',
      selected_text: 'I arrived at nine sharp.',
      ref_files: [
        { name: 'chapter-1.md', path: 'chapters/chapter-1.md' },
        { name: 'elena.md', path: 'characters/elena.md' },
      ],
      injected_files: ['chapters/chapter-1.md', 'characters/elena.md'],
      context_window: 200000,
      success: true,
      duration_s: 3.42,
      model_used: 'harness:agy',
      total_tokens: 3840,
      prompt_tokens: 3100,
      completion_tokens: 740,
      system_prompt: 'You are the Margin Review Agent equipped with local MCP tools.',
      user_prompt: 'Analyze manuscript chapters and audit continuity.',
      output: 'Continuity issue identified: Elena arrived at eleven according to dossier.',
      thinking_output: 'Inspecting chapters/chapter-1.md and comparing against characters/elena.md timeline table.',
      tool_calls: [
        {
          tool: 'margin_audit_timeline',
          detail: 'chapters: chapters/chapter-1.md',
        },
        {
          tool: 'margin_get_sanitized_document',
          path: 'characters/elena.md',
          detail: 'Retrieved character dossier for Elena',
        },
      ],
    }

    // Mock GET /api/assist/simple/logs to return mockHarnessReviewLog
    await page.route('**/api/assist/simple/logs*', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([mockHarnessReviewLog]),
      })
    })

    // Mock SSE review endpoint
    await page.route('**/api/assist/review', async (route) => {
      const sseBody = [
        'data: {"status": "planning", "harness": "agy"}',
        '',
        'data: {"status": "tool_call", "tool": "margin_audit_timeline", "detail": "chapters: chapters/chapter-1.md"}',
        '',
        'data: {"status": "tool_call", "tool": "margin_get_sanitized_document", "detail": "characters/elena.md"}',
        '',
        'data: {"status": "issues", "issues": [{"id": "issue-harness-telemetry-1", "chapter": "chapters/chapter-1.md", "category": "continuity", "diagnosis": "Elena arrived at eleven according to dossier.", "prefix": "Elena entered and whispered, \\"", "exact_quote": "I arrived at nine sharp.", "suffix": "\\" then sat down.", "suggested_replacement": "I arrived at eleven sharp.", "source_ref": {"file": "characters/elena.md", "excerpt": "Elena arrived at eleven.", "line_hint": 2}}]}',
        '',
        'data: {"status": "complete", "total_issues": 1, "log_id": "log-review-harness-001"}',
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

    const chapterText = 'Elena entered and whispered, "I arrived at nine sharp." then sat down.'
    await setEditorContent(page, chapterText)
    await pace(page, 200)

    // 3. Switch to Review mode
    const modeSwitcher = page.getByTestId('mode-switcher-button')
    await modeSwitcher.click()
    await pace(page, 100)
    await modeSwitcher.click()
    await pace(page, 200)

    // 4. Run Review
    const runBtn = page.getByTestId('run-review-button')
    await runBtn.click()

    // 5. Verify Triage Queue is visible with Telemetry button
    await expect(page.locator('text=Triage Queue')).toBeVisible({ timeout: 10000 })
    const telemetryBtn = page.locator('button', { hasText: 'Telemetry' }).first()
    await expect(telemetryBtn).toBeVisible()
    await expect(telemetryBtn).toContainText('3,840 toks')

    // 6. Click Telemetry button to open AssistTelemetryModal
    await telemetryBtn.click()
    await pace(page, 200)

    const modal = page.locator('div[role="dialog"], .fixed').filter({ hasText: 'Assist Telemetry & Context Inspector' })
    await expect(modal).toBeVisible()
    await expect(modal.locator('text=Harness: harness')).toBeVisible()

    // 7. Verify Tool Invocations are visible on Overview / Context Breakdown tab
    await expect(modal.locator('text=Agent Tool Invocations (2)')).toBeVisible()
    await expect(modal.locator('text=margin_audit_timeline')).toBeVisible()
    await expect(modal.locator('text=margin_get_sanitized_document')).toBeVisible()

    // 8. Switch to Generator / Writer step to inspect sub-tabs
    const writerStepBtn = modal.locator('button', { hasText: 'Generator / Writer' })
    await expect(writerStepBtn).toBeVisible()
    await writerStepBtn.click()
    await pace(page, 150)

    // Inspect Tool Calls sub-tab
    const toolsTabBtn = modal.locator('button', { hasText: /Tool Calls \(2\)/ })
    await expect(toolsTabBtn).toBeVisible()
    await toolsTabBtn.click()
    await pace(page, 150)

    // Verify individual MCP tool calls are rendered in modal
    await expect(modal.locator('text=margin_audit_timeline')).toBeVisible()
    await expect(modal.locator('text=margin_get_sanitized_document')).toBeVisible()
    await expect(modal.locator('text=characters/elena.md').first()).toBeVisible()

    // 9. Inspect Raw Output tab
    const outputTabBtn = modal.locator('button', { hasText: 'Raw Output' })
    await expect(outputTabBtn).toBeVisible()
    await outputTabBtn.click()
    await pace(page, 150)

    await expect(modal.locator('text=Continuity issue identified: Elena arrived at eleven according to dossier.')).toBeVisible()

    // 10. Close Telemetry modal
    await page.keyboard.press('Escape')
    await expect(modal).not.toBeVisible()
  })
})
