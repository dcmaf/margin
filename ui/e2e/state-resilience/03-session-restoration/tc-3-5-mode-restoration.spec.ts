import { test, expect, gotoApp, pace } from '../helpers'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Always the isolated backend — never the user's app on :8000.
import { E2E_API_BASE as API_BASE } from '../../isolated-env'

test.describe('Session State Resilience - Mode Restoration', () => {
  test('tc-3-5: Restores edit/chat mode upon browser reload and preserves mode per workspace', async ({ page, testWorkspace }) => {
    await gotoApp(page)

    // Initially mode defaults to edit; toggle button title is "Switch to Chat mode"
    const modeToggleBtn = page.locator('button[title="Switch to Chat mode"]').first()
    await expect(modeToggleBtn).toBeVisible({ timeout: 10000 })

    // Verify initial placeholder is "Describe changes..."
    const promptInput = page.locator('.prompt-input').first()
    await expect(promptInput).toHaveAttribute('data-placeholder', 'Describe changes...')

    // Click toggle button to switch to Chat mode
    await modeToggleBtn.click()
    await pace(page, 200)

    // Button title now indicates option to switch to Plan mode
    const chatToggleBtn = page.locator('button[title="Switch to Plan mode"]').first()
    await expect(chatToggleBtn).toBeVisible({ timeout: 5000 })
    await expect(promptInput).toHaveAttribute('data-placeholder', 'Ask a question...')

    // Verify localStorage has 'chat' saved
    const storedGlobalMode = await page.evaluate(() => localStorage.getItem('margin-current-mode'))
    expect(storedGlobalMode).toBe('chat')

    // Reload the page
    await page.reload()

    // Assert that after page reload, Chat mode is restored
    const reloadedToggleBtn = page.locator('button[title="Switch to Plan mode"]').first()
    await expect(reloadedToggleBtn).toBeVisible({ timeout: 10000 })
    const reloadedPromptInput = page.locator('.prompt-input').first()
    await expect(reloadedPromptInput).toHaveAttribute('data-placeholder', 'Ask a question...')

    // Create a second workspace to test per-workspace mode restoration
    const secondWsName = `ws2-mode-${Date.now()}`
    const createRes = await fetch(`${API_BASE}/api/workspace/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parent_path: tmpdir(),
        name: secondWsName,
        init_git: false,
        set_as_active: false,
      }),
    })
    expect(createRes.ok).toBe(true)
    const createData = await createRes.json()
    const secondWsPath = createData.path || join(tmpdir(), secondWsName)

    // Register second workspace as profile so it appears in switcher menu
    await fetch(`${API_BASE}/api/workspace/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: secondWsPath,
        name: secondWsName,
      }),
    })

    try {
      // Switch to Workspace 2 via workspace switcher dropdown
      const switcherBtn = page.locator('button', { has: page.locator('svg.lucide-chevron-down') }).first()
      await expect(switcherBtn).toBeVisible({ timeout: 5000 })
      await switcherBtn.click()

      const ws2Option = page.locator('button', { hasText: secondWsName }).first()
      await expect(ws2Option).toBeVisible({ timeout: 5000 })
      await ws2Option.click()
      await pace(page, 500)

      // Workspace 2 has no stored mode yet, so it defaults to edit mode
      const ws2EditToggleBtn = page.locator('button[title="Switch to Chat mode"]').first()
      await expect(ws2EditToggleBtn).toBeVisible({ timeout: 5000 })
      await expect(page.locator('.prompt-input').first()).toHaveAttribute('data-placeholder', 'Describe changes...')

      // Switch back to Workspace 1
      await switcherBtn.click()
      const ws1Option = page.locator('button', { hasText: testWorkspace.path.split(/[\\/]/).pop()! }).first()
      if (await ws1Option.isVisible()) {
        await ws1Option.click()
      } else {
        await page.locator('button', { hasText: 'sample-workspace' }).first().click()
      }
      await pace(page, 500)

      // Verify Workspace 1 has its Chat mode restored
      await expect(page.locator('button[title="Switch to Plan mode"]').first()).toBeVisible({ timeout: 5000 })
      await expect(page.locator('.prompt-input').first()).toHaveAttribute('data-placeholder', 'Ask a question...')
    } finally {
      try {
        rmSync(secondWsPath, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })
})
