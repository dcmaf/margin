import { test as base, expect, Page } from '@playwright/test'
import { tmpdir } from 'os'
import { join } from 'path'
import { rmSync, writeFileSync, readFileSync, statSync, readdirSync, chmodSync, existsSync } from 'fs'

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
 * Playwright fixture providing an isolated workspace in OS temp for each test.
 * Completely cleans up workspace files and restores original settings in teardown.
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
      const uniqueName = `margin_e2e_resilience_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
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

export async function gotoApp(page: Page) {
  try {
    await page.goto('/')
  } catch {
    await page.goto(E2E_UI_BASE)
  }
}

export async function pace(page: Page, ms = 300) {
  if (process.env.HEADED || process.argv.includes('--headed')) {
    await page.waitForTimeout(Math.max(ms, 800))
  } else {
    await page.waitForTimeout(ms)
  }
}

export async function selectFileInSidebar(page: Page, fileName: string) {
  const row = page.locator('.group').filter({ hasText: fileName }).first()
  await expect(row).toBeVisible({ timeout: 10000 })
  await row.click()
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 10000 })
  await pace(page, 200)
}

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

export function modifyFileOnDisk(wsPath: string, relPath: string, content: string) {
  let fullPath = join(wsPath, relPath)
  if (!existsSync(fullPath)) {
    for (const sub of ['chapters', 'characters', 'styles', 'prompts', 'outputs', 'assets']) {
      const candidate = join(wsPath, sub, relPath)
      if (existsSync(candidate)) {
        fullPath = candidate
        break
      }
    }
  }
  writeFileSync(fullPath, content, 'utf-8')
}

export function readFileFromDisk(wsPath: string, relPath: string): string {
  let fullPath = join(wsPath, relPath)
  if (!existsSync(fullPath)) {
    for (const sub of ['chapters', 'characters', 'styles', 'prompts', 'outputs', 'assets']) {
      const candidate = join(wsPath, sub, relPath)
      if (existsSync(candidate)) {
        fullPath = candidate
        break
      }
    }
  }
  return readFileSync(fullPath, 'utf-8')
}

/**
 * Selects text in the active ProseMirror editor by substring.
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
 * Mocks SSE endpoint for /api/assist/simple with custom chunks and final output.
 */
export async function mockAiAssistSse(
  page: Page,
  options: {
    chunks?: string[]
    output: string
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
    events.push('data: {"status": "done"}\n\n')

    await route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
      body: events.join(''),
    })
  })
}
