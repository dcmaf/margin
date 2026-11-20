import { test, expect, gotoApp, selectFileInSidebar, modifyFileOnDisk, pace } from '../helpers'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Always the isolated backend — never the user's app on :8000.
import { E2E_API_BASE as API_BASE } from '../../isolated-env'

test.describe('Session State Resilience - Workspace Switching Document Restoration', () => {
  test('tc-3-4: Restores first chapter at top when switching to a new workspace, and restores last active chapter upon return', async ({ page, testWorkspace }) => {
    // 1. Prepare Workspace 1: customize chapter-1 and add a character document
    modifyFileOnDisk(testWorkspace.path, 'chapters/chapter-1.md', '# Workspace 1 - Chapter 1\n\nOpening scene of workspace 1.')
    modifyFileOnDisk(testWorkspace.path, 'characters/protagonist.md', '# Protagonist W1\n\nThe hero of workspace 1.')

    await gotoApp(page)

    // Select protagonist.md in Workspace 1
    const charactersFolder = page.locator('span', { hasText: 'characters' }).first()
    if (await charactersFolder.isVisible()) {
      await charactersFolder.click()
    }
    await selectFileInSidebar(page, 'protagonist.md')

    const editor = page.locator('.ProseMirror').first()
    await expect(editor).toContainText('The hero of workspace 1.', { timeout: 10000 })

    // 2. Create a second workspace with its own distinct chapters
    const secondWsName = `ws2-${Date.now()}`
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
      // Setup chapters in Workspace 2
      modifyFileOnDisk(secondWsPath, 'chapters/chapter-1.md', '# Workspace 2 - Chapter 1\n\nWelcome to novel 2.')
      const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: Line of text in workspace 2 chapter 2.`).join('\n\n')
      modifyFileOnDisk(secondWsPath, 'chapters/chapter-2.md', `# Workspace 2 - Chapter 2\n\n${paragraphs}`)

      // 3. Switch to Workspace 2 via workspace switcher dropdown
      const switcherBtn = page.locator('button', { has: page.locator('svg.lucide-chevron-down') }).first()
      await expect(switcherBtn).toBeVisible({ timeout: 5000 })
      await switcherBtn.click()

      const ws2Option = page.locator('button', { hasText: secondWsName }).first()
      await expect(ws2Option).toBeVisible({ timeout: 5000 })
      await ws2Option.click()
      await pace(page, 500)

      // 4. Verify that the document from Workspace 1 does NOT remain in the editor.
      // Since Workspace 2 was never opened before, it displays the top (scroll 0) of the first chapter (chapter-1.md).
      await expect(editor).toContainText('Welcome to novel 2.', { timeout: 10000 })
      await expect(editor).not.toContainText('The hero of workspace 1.')

      const scrollContainer = page.locator('.editor-scroll-container').first()
      const scrollPos1 = await scrollContainer.evaluate((el) => el.scrollTop)
      expect(scrollPos1).toBe(0)

      // 5. In Workspace 2, open chapter-2.md and scroll down
      await selectFileInSidebar(page, 'chapter-2.md')
      await expect(editor).toContainText('Workspace 2 - Chapter 2', { timeout: 10000 })

      await scrollContainer.evaluate((el) => {
        el.scrollTop = 600
        el.dispatchEvent(new Event('scroll'))
      })
      await pace(page, 400)

      const scrollBeforeSwitch = await scrollContainer.evaluate((el) => el.scrollTop)
      expect(scrollBeforeSwitch).toBeGreaterThan(400)

      // 6. Switch back to Workspace 1
      await switcherBtn.click()
      const ws1Option = page.locator('button', { hasText: testWorkspace.path.split(/[\\/]/).pop()! }).first()
      if (await ws1Option.isVisible()) {
        await ws1Option.click()
      } else {
        // Fallback to sample or first profile
        await page.locator('button', { hasText: 'sample-workspace' }).first().click()
      }
      await pace(page, 500)

      // Verify that Workspace 1 restores its previously active document (protagonist.md)
      await expect(editor).toContainText('The hero of workspace 1.', { timeout: 10000 })

      // 7. Switch back to Workspace 2
      await switcherBtn.click()
      await expect(ws2Option).toBeVisible({ timeout: 5000 })
      await ws2Option.click()
      await pace(page, 600)

      // Verify Workspace 2 restores its most recent chapter (chapter-2.md) and scroll position
      await expect(editor).toContainText('Workspace 2 - Chapter 2', { timeout: 10000 })
      const scrollRestored = await scrollContainer.evaluate((el) => el.scrollTop)
      expect(scrollRestored).toBeGreaterThan(300)
    } finally {
      try {
        rmSync(secondWsPath, { recursive: true, force: true })
      } catch {}
    }
  })
})
