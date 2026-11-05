import {
  test,
  expect,
  gotoApp,
  selectFileInSidebar,
  setEditorContent,
  mockGenerateCommitMessage,
  pace,
} from './helpers'
import { clickGenerateCommitMessage, openCommitFiles } from '../commit-dialog/helpers'

test.describe('Telemetry Inspector - Commit Dialog Telemetry Modal', () => {
  test('tc-1-1: Telemetry button visibility and token badge display on generation', async ({
    page,
  }) => {
    // 1. Mock generation endpoint with telemetry payload
    const mockTelemetry = {
      model: 'claude-3-5-sonnet-20241022',
      usage: {
        prompt_tokens: 320,
        completion_tokens: 100,
        total_tokens: 420,
      },
      duration_s: 1.42,
      system_prompt: 'You are an expert git commit generator adhering to conventional commits.',
      user_prompt: 'Diff:\n+ The alchemist prepared the distillation vial with rare herbs.\n\nGenerate commit.',
      raw_output: 'feat: add distillation vial preparation\n\nDocument alchemical preparation with rare herbs.',
    }

    await mockGenerateCommitMessage(page, {
      title: 'feat: add distillation vial preparation',
      comment: 'Document alchemical preparation with rare herbs.',
      telemetry: mockTelemetry,
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // 2. Modify editor content to trigger canCommit state
    await setEditorContent(page, '# Chapter 1\n\nThe alchemist prepared the distillation vial with rare herbs.')
    await pace(page, 300)

    // 3. Open Commit Dialog
    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    // 4. Verify Commit Dialog is visible
    const dialog = page.locator('form')
    await expect(dialog).toBeVisible({ timeout: 5000 })
    const commitModalTitle = page.locator('h3', { hasText: 'Commit Changes' })
    await expect(commitModalTitle).toBeVisible({ timeout: 5000 })

    // 5. Generation is user-initiated: no telemetry until Generate is clicked
    const telemetryBtn = dialog.locator('button', { hasText: 'Telemetry' })
    await expect(telemetryBtn).toHaveCount(0)
    await clickGenerateCommitMessage(page)
    await expect(telemetryBtn).toBeVisible({ timeout: 10000 })
    await expect(telemetryBtn).toContainText('420t')

    // 6. Verify title was populated from the AI response
    const titleInput = dialog.locator('input#commit-title')
    await expect(titleInput).toHaveValue('feat: add distillation vial preparation')
  })

  test('tc-1-2: Open TelemetryViewerModal, inspect tabs, metrics, and copy functionality', async ({
    page,
  }) => {
    // 1. Setup mock with detailed telemetry
    const mockTelemetry = {
      model: 'claude-3-5-sonnet-20241022',
      usage: {
        prompt_tokens: 350,
        completion_tokens: 95,
        total_tokens: 445,
      },
      duration_s: 1.25,
      system_prompt: 'System prompt: Maintain concise conventional commit format.',
      user_prompt: 'User prompt: Describe the iron gates opening in chapter-1.',
      raw_output: 'docs(ch1): describe entrance through the iron gates',
    }

    await mockGenerateCommitMessage(page, {
      title: 'docs(ch1): describe entrance through the iron gates',
      comment: 'Updated chapter 1 opening sequence.',
      telemetry: mockTelemetry,
    })

    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // 2. Edit content and open Commit Dialog
    await setEditorContent(page, '# Chapter 1\n\nThe iron gates opened with a hollow groan.')
    await pace(page, 300)

    const commitBtn = page.locator('[data-testid="commit-action"]')
    await expect(commitBtn).toBeEnabled({ timeout: 5000 })
    await openCommitFiles(page)

    const dialog = page.locator('form')
    await expect(dialog).toBeVisible({ timeout: 5000 })

    // 3. Generate, then click Telemetry button to open TelemetryViewerModal
    await clickGenerateCommitMessage(page)
    const telemetryBtn = dialog.locator('button', { hasText: 'Telemetry' })
    await expect(telemetryBtn).toBeVisible({ timeout: 10000 })
    await telemetryBtn.click()
    await pace(page, 200)

    // 4. Verify TelemetryViewerModal header and metrics
    const modalHeader = page.locator('h3', { hasText: 'Telemetry — Git Commit' })
    await expect(modalHeader).toBeVisible({ timeout: 5000 })

    // Verify model badge
    await expect(page.locator('span.font-mono', { hasText: 'claude-3-5-sonnet-20241022' })).toBeVisible()

    // Verify token counts
    await expect(page.locator('text=Prompt: 350')).toBeVisible()
    await expect(page.locator('text=Output: 95')).toBeVisible()
    await expect(page.locator('text=Total: 445')).toBeVisible()

    // Verify latency
    await expect(page.locator('text=1.25s')).toBeVisible()

    // 5. Inspect Default Tab: System Prompt
    const systemTabBtn = page.locator('button', { hasText: 'System Prompt' })
    await expect(systemTabBtn).toHaveClass(/border-\[var\(--accent-brown\)\]/)
    await expect(page.locator('text=System prompt: Maintain concise conventional commit format.')).toBeVisible()

    // 6. Switch to User Prompt Tab
    const userTabBtn = page.locator('button', { hasText: 'User Prompt' })
    await userTabBtn.click()
    await expect(userTabBtn).toHaveClass(/border-\[var\(--accent-brown\)\]/)
    await expect(page.locator('text=User prompt: Describe the iron gates opening in chapter-1.')).toBeVisible()

    // 7. Switch to Raw AI Output Tab
    const outputTabBtn = page.locator('button', { hasText: 'Raw AI Output' })
    await outputTabBtn.click()
    await expect(outputTabBtn).toHaveClass(/border-\[var\(--accent-brown\)\]/)
    await expect(page.locator('text=docs(ch1): describe entrance through the iron gates')).toBeVisible()

    // 8. Test Copy button in tab bar
    const copyBtn = page.locator('button', { hasText: 'Copy' })
    await copyBtn.click()
    await expect(page.locator('button', { hasText: 'Copied' })).toBeVisible()

    // 9. Close Telemetry modal using 'Close' button
    const closeBtn = page.locator('button', { hasText: 'Close' }).last()
    await closeBtn.click()
    await expect(modalHeader).not.toBeVisible()

    // 10. Assert Commit Dialog remains open and interactive
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).toBeVisible()
    const titleInput = dialog.locator('input#commit-title')
    await expect(titleInput).toHaveValue('docs(ch1): describe entrance through the iron gates')

    // 11. Re-open Telemetry modal and dismiss via Escape key
    await telemetryBtn.click()
    await expect(modalHeader).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(modalHeader).not.toBeVisible()
    // Escape steps back one level: the commit dialog itself stays open
    await expect(page.locator('h3', { hasText: 'Commit Changes' })).toBeVisible()
  })
})
