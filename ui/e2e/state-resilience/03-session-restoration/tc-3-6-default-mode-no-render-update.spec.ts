import { test, expect, gotoApp, selectFileInSidebar } from '../helpers'
// Always the isolated backend — never the user's app on :8000.
import { E2E_API_BASE as API_BASE } from '../../isolated-env'

// Regression: SimpleAssist applied settings.default_mode during render. Once the mode
// moved into the editor store, that was a store update mid-render, and React logged
// "Cannot update a component (`SimpleAssist`) while rendering a different component"
// on every load. The default must still apply when no mode was picked yet.
test.describe('Session State Resilience - Default mode', () => {
  test('tc-3-6: the configured default mode applies on load without a render-time store update', async ({ page }) => {
    const renderUpdates: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' && msg.text().includes('Cannot update a component')) renderUpdates.push(msg.text())
    })
    // The fixture restores the original settings in teardown.
    const res = await fetch(`${API_BASE}/api/settings/`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updates: { default_mode: 'chat' } }),
      signal: AbortSignal.timeout(10000),
    })
    expect(res.ok).toBe(true)

    // Checked through the prompt placeholder and the stored mode, not the toggle button,
    // whose title differs once review mode adds a third mode.
    const prompt = page.locator('.prompt-input').first()
    await gotoApp(page)
    await selectFileInSidebar(page, 'chapter-1.md')
    await expect(prompt).toHaveAttribute('data-placeholder', 'Ask a question...', { timeout: 10000 })
    expect(await page.evaluate(() => localStorage.getItem('margin-current-mode'))).toBe('chat')
    // (A picked mode surviving reloads is covered by tc-3-5.)

    expect(renderUpdates).toEqual([])
  })
})
