import { test, expect, gotoApp, pace, selectFileInSidebar } from '../helpers'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Always the isolated backend — never the user's app on :8000.
import { E2E_API_BASE as API_BASE } from '../../isolated-env'

test.describe('Session State Resilience - Mode Restoration', () => {
  test('tc-3-5: Restores edit/chat/review mode upon browser reload and preserves mode per workspace', async ({ page, testWorkspace }) => {
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')

    // Initially mode defaults to edit; switcher title is "Mode: Edit (click to switch to Chat)"
    const modeToggleBtn = page.getByTestId('mode-switcher-button')
    await expect(modeToggleBtn).toBeVisible({ timeout: 10000 })
    await expect(modeToggleBtn).toHaveAttribute('title', /^Mode: Edit/)

    // Verify initial placeholder is "Describe changes..."
    const promptInput = page.locator('.prompt-input').first()
    await expect(promptInput).toHaveAttribute('data-placeholder', 'Describe changes...')

    // Click toggle button to switch to Chat mode
    await modeToggleBtn.click()
    await pace(page, 200)

    // Switcher title now indicates Chat mode
    const chatBtn = page.getByTestId('mode-switcher-button')
    await expect(chatBtn).toHaveAttribute('title', /^Mode: Chat/, { timeout: 10000 })
    await expect(promptInput).toHaveAttribute('data-placeholder', 'Ask a question...')

    // Verify localStorage has 'chat' saved
    let storedGlobalMode = await page.evaluate(() => localStorage.getItem('margin-current-mode'))
    expect(storedGlobalMode).toBe('chat')

    // Reload the page
    await page.reload()

    // Assert that after page reload, Chat mode is restored
    const reloadedToggleBtn = page.getByTestId('mode-switcher-button')
    await expect(reloadedToggleBtn).toBeVisible({ timeout: 10000 })
    await expect(reloadedToggleBtn).toHaveAttribute('title', /^Mode: Chat/)
    const reloadedPromptInput = page.locator('.prompt-input').first()
    await expect(reloadedPromptInput).toHaveAttribute('data-placeholder', 'Ask a question...')

    // Switch to Review mode
    await reloadedToggleBtn.click()
    await pace(page, 200)

    // Switcher title now indicates Review mode
    await expect(reloadedToggleBtn).toHaveAttribute('title', /^Mode: Review/)
    storedGlobalMode = await page.evaluate(() => localStorage.getItem('margin-current-mode'))
    expect(storedGlobalMode).toBe('review')

    // Reload the page again to verify Review mode restoration
    await page.reload()
    const reviewToggleBtn = page.locator('button[data-testid="mode-switcher-button"]').first()
    await expect(reviewToggleBtn).toBeVisible({ timeout: 10000 })
    await expect(reviewToggleBtn).toHaveAttribute('title', /^Mode: Review/)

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
      const ws2ModeBtn = page.locator('button[data-testid="mode-switcher-button"]').first()
      await expect(ws2ModeBtn).toBeVisible({ timeout: 5000 })
      await expect(ws2ModeBtn).toHaveAttribute('title', /^Mode: Edit/)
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

      // Verify Workspace 1 has its Review mode restored
      const ws1RestoredBtn = page.locator('button[data-testid="mode-switcher-button"]').first()
      await expect(ws1RestoredBtn).toBeVisible({ timeout: 5000 })
      await expect(ws1RestoredBtn).toHaveAttribute('title', /^Mode: Review/)
    } finally {
      try {
        rmSync(secondWsPath, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })
})
