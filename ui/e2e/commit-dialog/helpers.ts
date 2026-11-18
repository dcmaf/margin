import { test as base, expect, Page } from '@playwright/test'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { execFileSync } from 'child_process'
import { rmSync, writeFileSync, statSync, readdirSync, chmodSync, existsSync, mkdirSync } from 'fs'

import { E2E_API_BASE, E2E_UI_BASE } from '../isolated-env'

// Always the isolated backend — never the user's app on :8000.
export const API_BASE = E2E_API_BASE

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
 * and completely cleans it up after each test, unconditionally restoring original settings.
 */
export const test = base.extend<{ testWorkspace: TestWorkspace }>({
  testWorkspace: [
    async ({}, use, testInfo) => {
      const testTitle = testInfo.title.toLowerCase()
      const fileBase = (testInfo.file.split(/[/\\]/).pop() || '').toLowerCase()
      const isShadow =
        testTitle.includes('shadow') ||
        testTitle.includes('non-git') ||
        fileBase.includes('non-git') ||
        fileBase.includes('shadow')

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
      const uniqueName = `margin_e2e_ws_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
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
              show_additions: true,
              show_deletions: true,
              show_file_action_labels: true,
              theme_family: 'sand',
              theme: 'light',
              text_style: 'system',
              editor_stats: 'words',
              linked_workspace_dir: actualWsPath,
            },
          }),
          signal: AbortSignal.timeout(10000),
        })
      } catch {}

      // 5. Run test within isolated workspace
      await use({ path: actualWsPath, isGit: !isShadow })

      // 6. Cleanup: Restore original settings & remove temp workspace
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
export async function pace(page: Page, ms = 300) {
  if (process.env.HEADED || process.argv.includes('--headed')) {
    await page.waitForTimeout(Math.max(ms, 800))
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
  await pace(page, 200)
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
  await pace(page, 200)
}

/**
 * Stages a file via the backend API.
 */
export async function stageFileViaApi(wsPath: string, relPath: string, content?: string) {
  const res = await fetch(`${API_BASE}/api/workspace/stage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: relPath, content }),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) {
    throw new Error(`Failed to stage file ${relPath}: ${await res.text()}`)
  }
}

/**
 * Modifies a file directly on disk in the test workspace.
 */
export function modifyFileOnDisk(wsPath: string, relPath: string, content: string) {
  const fullPath = join(wsPath, relPath)
  writeFileSync(fullPath, content, 'utf-8')
}

/**
 * Mocks the /api/workspace/generate-commit-message endpoint.
 */
export async function mockGenerateCommitMessage(
  page: Page,
  mockResponse: {
    title: string
    comment: string
  }
) {
  await page.route('**/api/workspace/generate-commit-message', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        title: mockResponse.title,
        comment: mockResponse.comment,
      }),
    })
  })
}

/**
 * Opens the commit dialog: the sidebar's Commit button, then "Choose files…" in its popup.
 */
export async function openCommitFiles(page: Page) {
  await page.locator('[data-testid="commit-action"]').click()
  await page.locator('[data-testid="commit-choose-files"]').click()
  await expect(page.locator('#commit-title')).toBeVisible({ timeout: 5000 })
}

/**
 * Clicks the commit dialog's Generate / Regenerate button (generation is never automatic).
 */
export async function clickGenerateCommitMessage(page: Page, label: 'Generate' | 'Regenerate' = 'Generate') {
  const btn = page.locator('form button', { hasText: new RegExp(`^${label}$`) })
  await expect(btn).toBeEnabled({ timeout: 5000 })
  await btn.click()
}

/**
 * Runs git in the test workspace (explicit args, bounded time) and returns stdout.
 */
export function gitInWorkspace(wsPath: string, args: string[]): string {
  return execFileSync('git', args, { cwd: wsPath, encoding: 'utf-8', timeout: 10000 })
}

/**
 * Writes a file (creating parent folders) directly in the test workspace.
 */
export function writeWorkspaceFile(wsPath: string, relPath: string, data: string | Buffer) {
  const fullPath = join(wsPath, relPath)
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, data)
}

/**
 * Opens the Settings modal via the settings gear icon button.
 */
export async function openSettingsModal(page: Page) {
  const settingsBtn = page.locator('button[title*="Settings"], button[aria-label*="Settings"]').first()
  await expect(settingsBtn).toBeVisible({ timeout: 5000 })
  await settingsBtn.click()
  await expect(page.locator('button[title="Close settings"], button[aria-label="Close settings"]').first()).toBeVisible({ timeout: 5000 })
  await pace(page, 400)
}

/**
 * Closes the Settings modal and asserts it is no longer in the DOM.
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
