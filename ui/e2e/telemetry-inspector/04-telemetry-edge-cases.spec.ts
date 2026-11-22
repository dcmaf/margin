import {
  test,
  expect,
  gotoApp,
  selectFileInSidebar,
  mockAiAssistSession,
  sendAssistPrompt,
  pace,
  AssistLogEntryMock,
} from './helpers'

test.describe('Telemetry Inspector - Single-Agent Mode, Backdrop Dismissal & Fallback Resilience', () => {
  test('tc-4-1: Single-agent assist log omits planner step and defaults to Generator / Writer', async ({
    page,
  }) => {
    // 1. Mock a single-agent chat log without planner fields
    const mockSingleAgentLog: AssistLogEntryMock = {
      id: 'log-single-agent-002',
      timestamp: '2026-09-27T23:20:00Z',
      mode: 'chat',
      instruction: 'What is the significance of the citadel gates?',
      active_filename: 'chapter-1.md',
      system_prompt: 'You are a story lore advisor answering author queries.',
      user_prompt: 'What is the significance of the citadel gates?',
      output: 'The citadel gates represent the boundary between mortal realm and the forgotten abyss.',
      model_used: 'gpt-4o',
      prompt_tokens: 650,
      completion_tokens: 140,
      total_tokens: 790,
      duration_s: 1.15,
      success: true,
    }

    await mockAiAssistSession(page, {
      output: 'The citadel gates represent the boundary between mortal realm and the forgotten abyss.',
      modelUsed: 'gpt-4o',
      logEntry: mockSingleAgentLog,
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // Switch to Chat mode
    const modeBtn = page.getByTestId('mode-switcher-button')
    await expect(modeBtn).toBeVisible({ timeout: 10000 })
    await modeBtn.click()
    await pace(page, 200)

    // 2. Trigger prompt
    await sendAssistPrompt(page, 'What is the significance of the citadel gates?')

    const telemetryBtn = page.locator('button[title*="detailed telemetry"]').first()
    await expect(telemetryBtn).toBeVisible({ timeout: 10000 })
    await expect(telemetryBtn).toContainText('790 toks')
    await telemetryBtn.click()

    const modalTitle = page.locator('h3', { hasText: 'Assist Telemetry & Context Inspector' })
    await expect(modalTitle).toBeVisible({ timeout: 5000 })

    // Verify stepper: Planner step button must NOT exist for single-agent
    await expect(page.locator('button', { hasText: '① Planner' })).toHaveCount(0)

    // Generator / Writer step button exists and has label 'Generator / Writer' (not ② Generator)
    const writerBtn = page.locator('button', { hasText: 'Generator / Writer' })
    await expect(writerBtn).toBeVisible()
    await expect(writerBtn).toContainText('790 toks')

    // Switch to Generator / Writer step
    await writerBtn.click()
    await pace(page, 200)

    // Sub-tabs: 'Thinking / Reasoning' and 'Tool Calls' should NOT appear when absent
    await expect(page.locator('button', { hasText: 'Thinking / Reasoning' })).toHaveCount(0)
    await expect(page.locator('button', { hasText: 'Tool Calls' })).toHaveCount(0)

    // Default sub-tab is 'System Prompt'
    await expect(
      page.locator('text=You are a story lore advisor answering author queries.')
    ).toBeVisible()

    // Switch to User Prompt
    const userTab = page.locator('button', { hasText: 'User Prompt' })
    await userTab.click()
    await expect(
      page.locator('.fixed.z-\\[100\\] .font-mono', { hasText: 'What is the significance of the citadel gates?' })
    ).toBeVisible()

    // Switch to Raw Output
    const rawOutputTab = page.locator('button', { hasText: 'Raw Output' })
    await rawOutputTab.click()
    await expect(
      page.locator('.fixed.z-\\[100\\] .font-mono', { hasText: 'The citadel gates represent the boundary between mortal realm and the forgotten abyss.' })
    ).toBeVisible()

    // Close modal
    await page.keyboard.press('Escape')
    await expect(modalTitle).not.toBeVisible()
  })

  test('tc-4-2: Dismiss modal by clicking backdrop overlay', async ({ page }) => {
    const mockLog: AssistLogEntryMock = {
      id: 'log-backdrop-test',
      timestamp: '2026-09-27T23:25:00Z',
      mode: 'chat',
      instruction: 'Backdrop test question',
      system_prompt: 'System prompt',
      user_prompt: 'User prompt',
      output: 'Output text',
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      model_used: 'default-model',
    }

    await mockAiAssistSession(page, {
      output: 'Output text',
      logEntry: mockLog,
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // Switch to Chat mode
    const modeBtn2 = page.getByTestId('mode-switcher-button')
    await expect(modeBtn2).toBeVisible({ timeout: 10000 })
    await modeBtn2.click()
    await pace(page, 200)

    await sendAssistPrompt(page, 'Backdrop test question')

    const telemetryBtn = page.locator('button[title*="detailed telemetry"]').first()
    await expect(telemetryBtn).toBeVisible({ timeout: 10000 })
    await telemetryBtn.click()

    const modalTitle = page.locator('h3', { hasText: 'Assist Telemetry & Context Inspector' })
    await expect(modalTitle).toBeVisible({ timeout: 5000 })

    // Click outside the modal card (on the backdrop overlay)
    const backdrop = page.locator('.fixed.inset-0.z-\\[100\\]').first()
    await backdrop.click({ position: { x: 10, y: 10 } })

    // Modal should close
    await expect(modalTitle).not.toBeVisible()
  })
})
