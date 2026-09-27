import { test as base, expect, Page } from '@playwright/test'
import { tmpdir } from 'os'
import { join } from 'path'
import { rmSync, statSync, readdirSync, chmodSync, existsSync } from 'fs'
import { E2E_API_BASE, E2E_UI_BASE } from '../isolated-env'

// Always the isolated backend — never the user's app on :8000.
const API_BASE = E2E_API_BASE

function safeRemoveDirSync(dirPath: string) {
  try {
    rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    try {
      const resetPerms = (cur: string) => {
        if (!existsSync(cur)) return
        const stat = statSync(cur)
        if (stat.isDirectory()) {
          for (const entry of readdirSync(cur)) {
            resetPerms(join(cur, entry))
          }
        }
        chmodSync(cur, 0o666)
      }
      resetPerms(dirPath)
      rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (err) {
      console.warn(`Cleanup error for test workspace ${dirPath}:`, err)
    }
  }
}

export interface TestWorkspace {
  path: string
  isGit: boolean
}

/**
 * Custom Playwright test fixture that scaffolds an isolated workspace in OS temp
 * and completely cleans it up after each test.
 */
export const test = base.extend<{ testWorkspace: TestWorkspace }>({
  testWorkspace: [
    async ({}, use, testInfo) => {
      const testTitle = testInfo.title.toLowerCase()
      const fileBase = (testInfo.file.split(/[/\\]/).pop() || '').toLowerCase()
      const isShadow =
        testTitle.includes('shadow') ||
        testTitle.includes('finalize') ||
        fileBase.includes('shadow') ||
        fileBase.includes('finalize')

      // 1. Capture original application settings
      let originalSettings: Record<string, unknown> | null = null
      try {
        const settingsRes = await fetch(`${API_BASE}/api/settings/`, {
          signal: AbortSignal.timeout(10000),
        })
        if (settingsRes.ok) {
          originalSettings = await settingsRes.json()
        }
      } catch {}

      // 2. Generate unique temp workspace path
      const uniqueName = `margin_e2e_selection_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const wsPath = join(tmpdir(), uniqueName).replace(/\\/g, '/')

      // 3. Create fresh workspace via backend API
      const parentDir = tmpdir().replace(/\\/g, '/')
      const createRes = await fetch(`${API_BASE}/api/workspace/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parent_path: parentDir,
          name: uniqueName,
          init_git: !isShadow,
          set_as_active: true,
        }),
        signal: AbortSignal.timeout(10000),
      })

      if (!createRes.ok) {
        const err = await createRes.text()
        throw new Error(`Failed to create test workspace at ${wsPath}: ${err}`)
      }
      const createData = await createRes.json()
      const actualWsPath = createData.path || wsPath

      // 4. Initialize known test default settings
      try {
        await fetch(`${API_BASE}/api/settings/`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            updates: {
              show_file_action_labels: true,
              theme_family: 'sand',
              theme: 'light',
              text_style: 'system',
              editor_stats: 'words',
              default_mode: 'edit',
              default_harness: 'none',
              linked_workspace_dir: actualWsPath,
            },
          }),
          signal: AbortSignal.timeout(10000),
        })
      } catch {}

      // 5. Run test within isolated workspace
      await use({ path: actualWsPath, isGit: !isShadow })

      // 6. Cleanup: Restore original settings (including linked_workspace_dir) & remove temp dir
      try {
        if (originalSettings) {
          await fetch(`${API_BASE}/api/settings/`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              updates: originalSettings,
            }),
            signal: AbortSignal.timeout(10000),
          }).catch(() => {})
        }

        safeRemoveDirSync(actualWsPath)
      } catch (err) {
        console.warn(`Cleanup error for test workspace ${actualWsPath}:`, err)
      }
    },
    { auto: true },
  ],
})

export { expect }

/**
 * Navigates to app root.
 */
export async function gotoApp(page: Page) {
  try {
    await page.goto('/')
  } catch {
    await page.goto(E2E_UI_BASE)
  }
}

/**
 * Paces actions for visual / headed debugging.
 */
export async function pace(page: Page, ms = 400) {
  if (process.env.HEADED || process.argv.includes('--headed')) {
    await page.waitForTimeout(Math.max(ms, 1000))
  } else {
    await page.waitForTimeout(ms)
  }
}

/**
 * Selects a file in the sidebar by name.
 */
export async function selectFileInSidebar(page: Page, fileName: string) {
  const row = page.locator('.group').filter({ hasText: fileName }).first()
  await expect(row).toBeVisible({ timeout: 10000 })
  await row.click()
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 10000 })
  await pace(page, 300)
}

/**
 * Sets editor content cleanly via TipTap commands.
 */
export async function setEditorContent(page: Page, text: string) {
  const editor = page.locator('.ProseMirror').first()
  await expect(editor).toBeVisible({ timeout: 10000 })
  await page.evaluate((val) => {
    const editorInstance = (window as any).__marginEditor
    if (editorInstance) {
      editorInstance.commands.setContent(val || '')
    }
  }, text)
  await pace(page, 300)
}

/**
 * Types text into the ProseMirror TipTap editor canvas.
 */
export async function typeInEditor(page: Page, textToType: string) {
  const editor = page.locator('.ProseMirror').first()
  await expect(editor).toBeVisible({ timeout: 10000 })
  await editor.click()
  await page.keyboard.type(textToType)
  await pace(page, 300)
}

/**
 * Selects a specific text snippet inside the TipTap editor.
 */
export async function selectTextInEditor(page: Page, textSnippet: string) {
  const editor = page.locator('.ProseMirror').first()
  await expect(editor).toBeVisible({ timeout: 10000 })
  await page.evaluate((snippet) => {
    const editorInstance = (window as any).__marginEditor
    if (editorInstance) {
      const doc = editorInstance.state.doc
      const fullText = doc.textBetween(0, doc.content.size, '\n')
      const index = fullText.indexOf(snippet)
      if (index !== -1) {
        editorInstance.chain().focus().setTextSelection({
          from: index + 1,
          to: index + 1 + snippet.length,
        }).run()
      }
    }
  }, textSnippet)
  await pace(page, 300)
}

/**
 * Sets cursor position to a specific offset or near a snippet.
 */
export async function setCursorInEditor(page: Page, textSnippet: string) {
  const editor = page.locator('.ProseMirror').first()
  await expect(editor).toBeVisible({ timeout: 10000 })
  await page.evaluate((snippet) => {
    const editorInstance = (window as any).__marginEditor
    if (editorInstance) {
      const doc = editorInstance.state.doc
      const fullText = doc.textBetween(0, doc.content.size, '\n')
      const index = fullText.indexOf(snippet)
      if (index !== -1) {
        const pos = index + 1 + Math.floor(snippet.length / 2)
        editorInstance.chain().focus().setTextSelection(pos).run()
      }
    }
  }, textSnippet)
  await pace(page, 300)
}

/**
 * Mocks SSE endpoint for /api/assist/simple with custom chunks and final output.
 */
export async function mockAiAssistSse(
  page: Page,
  options: {
    chunks?: string[]
    output: string
    harnessDone?: boolean
  }
) {
  await page.route('**/api/assist/simple', async (route) => {
    const events: string[] = [
      'data: {"status": "planning"}\n\n',
      'data: {"status": "generating"}\n\n',
    ]

    if (options.chunks && options.chunks.length > 0) {
      for (const chunk of options.chunks) {
        events.push(`data: {"status": "chunk", "chunk": ${JSON.stringify(chunk)}}\n\n`)
      }
    }

    events.push(`data: {"status": "applied", "output": ${JSON.stringify(options.output)}}\n\n`)
    if (options.harnessDone) {
      events.push('data: {"status": "harness_done"}\n\n')
    }
    events.push('data: {"status": "done"}\n\n')

    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: events.join(''),
    })
  })
}

/**
 * Opens settings modal.
 */
export async function openSettingsModal(page: Page) {
  const settingsBtn = page.locator('button[title*="Settings"]').first()
  await expect(settingsBtn).toBeVisible({ timeout: 5000 })
  await settingsBtn.click()
  await expect(page.locator('button[title="Close settings"], button[aria-label="Close settings"]').first()).toBeVisible({ timeout: 5000 })
  await pace(page, 400)
}

/**
 * Closes settings modal.
 */
export async function closeSettingsModal(page: Page) {
  const closeBtn = page.locator('button[title="Close settings"], button[aria-label="Close settings"]').first()
  if (await closeBtn.isVisible()) {
    await closeBtn.click()
  } else {
    await page.keyboard.press('Escape')
  }
  await expect(page.locator('button[title="Close settings"], button[aria-label="Close settings"]')).toHaveCount(0, { timeout: 5000 })
  await pace(page, 400)
}

/**
 * Switches theme family and mode in settings modal.
 */
export async function switchTheme(page: Page, themeName: 'Sand' | 'Notion' | 'Sage' | 'Blue' | 'Rose', mode?: 'Light' | 'Dark') {
  await openSettingsModal(page)
  const appearanceTab = page.locator('button:has-text("Appearance")').first()
  await appearanceTab.click()
  await pace(page, 200)

  const themeBtn = page.locator(`button:has-text("${themeName}")`).first()
  if (await themeBtn.isVisible()) {
    await themeBtn.click()
    await pace(page, 200)
  }

  if (mode) {
    const modeBtn = page.locator(`button:has-text("${mode}")`).first()
    if (await modeBtn.isVisible()) {
      await modeBtn.click()
      await pace(page, 200)
    }
  }

  await closeSettingsModal(page)
}

/**
 * Clicks the Stage or Snapshot button in the bottom toolbar.
 */
export async function clickStageOrSnapshot(page: Page) {
  const btn = page.locator('[data-testid="stage-action"]')
  await expect(btn).toBeEnabled({ timeout: 10000 })
  await btn.click()
  await pace(page, 500)
}
