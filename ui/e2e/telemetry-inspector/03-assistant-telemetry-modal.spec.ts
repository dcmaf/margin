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

test.describe('Telemetry Inspector - Simple Assist & AssistTelemetryModal', () => {
  test('tc-3-1: Dual-agent telemetry inspection, stepper navigation, context graph, and JSON copy', async ({
    page,
  }) => {
    // 1. Mock assist session with a rich dual-agent interaction record
    const mockDualAgentLog: AssistLogEntryMock = {
      id: 'log-dual-agent-001',
      timestamp: '2026-09-27T23:15:00Z',
      mode: 'edit_write',
      instruction: 'Make the confrontation with the shadow beast visceral and terrifying.',
      active_filename: 'chapter-1.md',
      selected_text: 'The shadow creature lunged forward from the darkness.',
      ref_files: [
        { name: 'shadow-lore.md', path: 'lore/shadow-lore.md' },
        { name: 'characters.md', path: 'manifests/characters.md' },
      ],
      injected_files: ['lore/shadow-lore.md', 'manifests/characters.md'],
      context_window: 128000,
      success: true,
      duration_s: 2.75,
      // Planner stage data
      planner_model: 'claude-3-5-haiku',
      planner_duration_s: 0.85,
      planner_system_prompt: 'You are the Margin Planning Agent. Analyze context requirements for manuscript revisions.',
      planner_user_prompt: 'Analyze excerpt and select lore files needed for shadow beast confrontation.',
      planner_output: JSON.stringify({
        context_needed: ['lore/shadow-lore.md'],
        refined_query: 'Incorporate shadow tentacles and icy frost breath.',
      }),
      planner_tokens: {
        prompt_tokens: 450,
        completion_tokens: 120,
        total_tokens: 570,
      },
      planner_thinking_output: 'Reviewing beast characteristics: needs sensory details of cold and suffocating darkness.',
      // Writer / Generator stage data
      model_used: 'claude-3-5-sonnet-20241022',
      writer_duration_s: 1.90,
      prompt_tokens: 1850,
      completion_tokens: 380,
      total_tokens: 2230,
      system_prompt: 'You are the Margin Creative Writing Agent. Rewrite the passage according to planner directive.',
      user_prompt: 'Target passage:\nThe shadow creature lunged forward.\n\nDirective:\nIncorporate shadow tentacles and icy frost breath.',
      output: 'Tendrils of black mist coiled violently as the entity lunged, frost searing the stonework under its razor-sharp claws.',
      thinking_output: 'Framing the lunge with atmospheric pressure drop and sensory chill.',
    }

    await mockAiAssistSession(page, {
      chunks: ['Tendrils of black mist coiled violently as the entity lunged'],
      output: 'Tendrils of black mist coiled violently as the entity lunged, frost searing the stonework under its razor-sharp claws.',
      modelUsed: 'claude-3-5-sonnet-20241022',
      logEntry: mockDualAgentLog,
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // 2. Trigger assistant prompt execution
    await sendAssistPrompt(page, 'Make the confrontation with the shadow beast visceral and terrifying.')

    // 3. Locate the Telemetry button in the assistant history stream
    const telemetryBtn = page.locator('button[title*="detailed telemetry"]').first()
    await expect(telemetryBtn).toBeVisible({ timeout: 10000 })
    // Asserts token count badge is formatted with thousands separator: "2,230 toks"
    await expect(telemetryBtn).toContainText('2,230 toks')

    // 4. Click Telemetry button to open AssistTelemetryModal
    await telemetryBtn.click()
    await pace(page, 300)

    // 5. Assert modal title and header metadata
    const modal = page.locator('.fixed.z-\\[100\\]')
    const modalTitle = modal.locator('h3', { hasText: 'Assist Telemetry & Context Inspector' })
    await expect(modalTitle).toBeVisible({ timeout: 5000 })
    await expect(modal.locator('text=Endpoint: Dual-Agent Edit')).toBeVisible()
    await expect(
      modal.locator('text=Make the confrontation with the shadow beast visceral and terrifying.').first()
    ).toBeVisible()

    // 6. Assert cumulative execution time & token summary in stepper bar
    // Total combined tokens = 570 (planner) + 2230 (writer) = 2800 tokens
    await expect(modal.locator('text=Cumulative:')).toBeVisible()
    await expect(modal.locator('text=2800 tokens').first()).toBeVisible()
    await expect(modal.locator('text=2.75s').first()).toBeVisible()

    // 7. Verify default step is 'Context Architecture'
    const contextArchBtn = modal.locator('button', { hasText: 'Context Architecture' })
    await expect(contextArchBtn).toHaveClass(/bg-\[var\(--accent-brown\)\]/)

    // Context Window capacity gauge is hidden on overview step for dual-agent logs (independent limits)
    await expect(modal.locator('text=Context Window:')).not.toBeVisible()
    await expect(modal.locator('text=Context Size & Execution Timing Breakdown')).toBeVisible()

    // Verify Architecture cards
    await expect(modal.locator('text=Target Document & Anchor')).toBeVisible()
    await expect(modal.locator('text=chapter-1.md').first()).toBeVisible()
    await expect(modal.locator('text=Editor Selection (Target):')).toBeVisible()
    await expect(
      modal.locator('text=The shadow creature lunged forward from the darkness.')
    ).toBeVisible()
    await expect(modal.locator('text=Context Injected')).toBeVisible()
    await expect(modal.locator('text=shadow-lore.md').first()).toBeVisible()
    await expect(modal.locator('text=characters.md').first()).toBeVisible()

    // 8. Test Stepper: Switch to Step ① Planner
    const plannerStepBtn = modal.locator('button', { hasText: '① Planner' })
    await expect(plannerStepBtn).toBeVisible()
    await expect(plannerStepBtn).toContainText('570 toks')
    await plannerStepBtn.click()
    await pace(page, 200)

    // Verify Planner step is active
    await expect(plannerStepBtn).toHaveClass(/bg-\[var\(--accent-brown\)\]/)
    // Model badge switches to planner model
    await expect(modal.locator('span.font-mono', { hasText: 'claude-3-5-haiku' })).toBeVisible()
    // Token metrics and context window gauge for planner
    await expect(modal.locator('text=In: 450')).toBeVisible()
    await expect(modal.locator('text=Out: 120')).toBeVisible()
    await expect(modal.locator('text=850ms')).toBeVisible()
    await expect(modal.locator('text=Context Window:')).toBeVisible()
    await expect(modal.locator('text=450 / 128000')).toBeVisible()

    // Test Planner Sub-tabs: System Prompt, User Prompt, Thinking, Raw Output
    await expect(
      modal.locator('text=You are the Margin Planning Agent. Analyze context requirements for manuscript revisions.')
    ).toBeVisible()

    const plannerThinkingTab = modal.locator('button', { hasText: 'Thinking / Reasoning' })
    await plannerThinkingTab.click()
    await expect(
      modal.locator('text=Reviewing beast characteristics: needs sensory details of cold and suffocating darkness.')
    ).toBeVisible()

    const plannerOutputTab = modal.locator('button', { hasText: 'Raw Output' })
    await plannerOutputTab.click()
    await expect(
      modal.locator('text=Incorporate shadow tentacles and icy frost breath.')
    ).toBeVisible()

    // 9. Test Stepper: Switch to Step ② Generator / Writer
    const writerStepBtn = modal.locator('button', { hasText: '② Generator / Writer' })
    await expect(writerStepBtn).toBeVisible()
    await expect(writerStepBtn).toContainText('2230 toks')
    await writerStepBtn.click()
    await pace(page, 200)

    // Verify Writer step is active
    await expect(writerStepBtn).toHaveClass(/bg-\[var\(--accent-brown\)\]/)
    // Model badge switches to writer model
    await expect(modal.locator('span.font-mono', { hasText: 'claude-3-5-sonnet-20241022' })).toBeVisible()
    // Token metrics and context window gauge for writer
    await expect(modal.locator('text=In: 1850')).toBeVisible()
    await expect(modal.locator('text=Out: 380')).toBeVisible()
    await expect(modal.locator('text=1.90s')).toBeVisible()
    await expect(modal.locator('text=Context Window:')).toBeVisible()
    await expect(modal.locator('text=1850 / 128000')).toBeVisible()

    // Test Writer Sub-tabs
    const writerRawOutputTab = modal.locator('button', { hasText: 'Raw Output' })
    await writerRawOutputTab.click()
    await expect(
      modal.locator('.font-mono', { hasText: 'Tendrils of black mist coiled violently' })
    ).toBeVisible()

    const writerThinkingTab = modal.locator('button', { hasText: 'Thinking / Reasoning' })
    await expect(writerThinkingTab).toBeVisible()
    await writerThinkingTab.click()
    await expect(
      modal.locator('.font-mono', { hasText: 'Framing the lunge with atmospheric pressure drop' })
    ).toBeVisible()

    // 10. Test Copy JSON button
    const copyJsonBtn = modal.locator('button', { hasText: 'Copy JSON' })
    await copyJsonBtn.click()
    await expect(modal.locator('button', { hasText: 'JSON Copied' })).toBeVisible()

    // 11. Close AssistTelemetryModal via Escape key
    await page.keyboard.press('Escape')
    await expect(modalTitle).not.toBeVisible()

    // 12. Reopen and close via '×' button
    await telemetryBtn.click()
    await expect(modalTitle).toBeVisible()
    const closeBtn = modal.locator('button[title="Close telemetry dialog (Esc)"]').first()
    await closeBtn.click()
    await expect(modalTitle).not.toBeVisible()
  })
})
