import {
  test,
  expect,
  gotoApp,
  selectFileInSidebar,
  setEditorContent,
  mockGenerateManifestSummary,
  pace,
} from './helpers'

test.describe('Telemetry Inspector - Chapter Manifest Summary Telemetry Modal', () => {
  test('tc-2-1: Manifest summary telemetry capture, modal inspection, and tab navigation', async ({
    page,
  }) => {
    // 1. Mock the manifest summary generation endpoint with complete telemetry
    const mockTelemetry = {
      model: 'gemini-1.5-pro',
      usage: {
        prompt_tokens: 410,
        completion_tokens: 82,
        total_tokens: 492,
      },
      duration_s: 0.85,
      system_prompt: 'You are a chapter manifest summarizer. Generate concise title and summary.',
      user_prompt: 'Manuscript content:\n# Arrival at the Citadel\n\nThe iron gates swung open.',
      raw_output: 'Title: Arrival at the Citadel\nSummary: Lord Joshua enters the citadel.',
    }

    await mockGenerateManifestSummary(page, {
      title: 'Arrival at the Citadel',
      summary: 'Lord Joshua enters the citadel under heavy stormclouds.',
      telemetry: mockTelemetry,
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // 2. Insert valid chapter text with title and 2 paragraphs
    await setEditorContent(
      page,
      '# Arrival at the Citadel\n\nThe iron gates swung open with a grinding shudder of metal on ancient stone.\n\nLord Joshua stared into the shadowed darkness of the citadel courtyard.'
    )

    // 3. Open Summarize dialog
    const summarizeBtn = page.locator('button').filter({ hasText: 'Summarize' })
    await expect(summarizeBtn).toBeEnabled()
    await summarizeBtn.click()

    // 4. Verify Manifest Summary Dialog is open
    const summaryDialogTitle = page.locator('h3', { hasText: 'Update Manifest Summary' })
    await expect(summaryDialogTitle).toBeVisible({ timeout: 5000 })

    // 5. Verify Telemetry toggle button appeared with token count badge
    const telemetryBtn = page.locator('button[title*="View LLM prompts"]').first()
    await expect(telemetryBtn).toBeVisible({ timeout: 10000 })
    await expect(telemetryBtn).toContainText('492t')

    // 6. Click Telemetry button to launch TelemetryViewerModal
    await telemetryBtn.click()
    await pace(page, 200)

    // 7. Verify TelemetryViewerModal header
    const modalHeader = page.locator('h3', { hasText: 'Telemetry — Manifest Summary' })
    await expect(modalHeader).toBeVisible({ timeout: 5000 })

    // Verify Model badge
    await expect(page.locator('span.font-mono', { hasText: 'gemini-1.5-pro' })).toBeVisible()

    // Verify token counts
    await expect(page.locator('text=Prompt: 410')).toBeVisible()
    await expect(page.locator('text=Output: 82')).toBeVisible()
    await expect(page.locator('text=Total: 492')).toBeVisible()

    // Verify latency badge (0.85s -> 850ms)
    await expect(page.locator('text=850ms')).toBeVisible()

    // 8. Verify default tab is System Prompt
    const systemTabBtn = page.locator('button', { hasText: 'System Prompt' })
    await expect(systemTabBtn).toHaveClass(/border-\[var\(--accent-brown\)\]/)
    await expect(
      page.locator('text=You are a chapter manifest summarizer. Generate concise title and summary.')
    ).toBeVisible()

    // 9. Switch to User Prompt Tab
    const userTabBtn = page.locator('button', { hasText: 'User Prompt' })
    await userTabBtn.click()
    await expect(userTabBtn).toHaveClass(/border-\[var\(--accent-brown\)\]/)
    await expect(page.locator('text=Manuscript content:\n# Arrival at the Citadel')).toBeVisible()

    // 10. Switch to Raw AI Output Tab
    const outputTabBtn = page.locator('button', { hasText: 'Raw AI Output' })
    await outputTabBtn.click()
    await expect(outputTabBtn).toHaveClass(/border-\[var\(--accent-brown\)\]/)
    await expect(
      page.locator('text=Title: Arrival at the Citadel\nSummary: Lord Joshua enters the citadel.')
    ).toBeVisible()

    // 11. Dismiss modal via close button in TelemetryViewerModal footer
    const closeBtn = page.getByTestId('telemetry-viewer').locator('button', { hasText: 'Close' })
    await closeBtn.click()
    await expect(modalHeader).not.toBeVisible()

    // 12. Verify Manifest Summary Dialog remains intact with populated fields
    await expect(summaryDialogTitle).toBeVisible()
    await expect(page.locator('#manifest-title-input')).toHaveValue('Arrival at the Citadel')

    // 13. Reopen Telemetry and dismiss via Escape
    await telemetryBtn.click()
    await expect(modalHeader).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(modalHeader).not.toBeVisible()

    // Clean up summary dialog
    const cancelBtn = page.locator('button', { hasText: 'Cancel' })
    if (await cancelBtn.isVisible()) {
      await cancelBtn.click()
    }
  })
})
