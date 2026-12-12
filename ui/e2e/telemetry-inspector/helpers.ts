import { test as base, expect, Page } from '@playwright/test'
import { tmpdir } from 'os'
import { join } from 'path'
import { rmSync, writeFileSync, statSync, readdirSync, chmodSync, existsSync } from 'fs'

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
    const editorInstance = (window as unknown as { __marginEditor?: { commands: { setContent: (c: string) => void } } }).__marginEditor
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

export interface TelemetryPayload {
  model?: string
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  } | null
  duration_s?: number
  system_prompt?: string
  user_prompt?: string
  raw_output?: string
}

/**
 * Mocks the /api/workspace/generate-commit-message endpoint with telemetry.
 */
export async function mockGenerateCommitMessage(
  page: Page,
  mockResponse: {
    title: string
    comment: string
    telemetry?: TelemetryPayload
  }
) {
  await page.route('**/api/workspace/generate-commit-message', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        title: mockResponse.title,
        comment: mockResponse.comment,
        telemetry: mockResponse.telemetry,
      }),
    })
  })
}

/**
 * Mocks the /api/workspace/generate-manifest-summary endpoint with telemetry.
 */
export async function mockGenerateManifestSummary(
  page: Page,
  mockResponse: {
    title: string
    summary: string
    summary_text?: string
    formatted_summary?: string
    telemetry?: TelemetryPayload
  }
) {
  await page.route('**/api/workspace/generate-manifest-summary', async (route) => {
    const req = route.request()
    const postData = req.postDataJSON() || {}
    const maxWords = postData.max_words || 50
    const summaryText = mockResponse.summary_text || mockResponse.summary
    const formatted = mockResponse.formatted_summary || `${mockResponse.title}. ${summaryText}`

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        title: mockResponse.title,
        summary: formatted,
        summary_text: summaryText,
        formatted_summary: formatted,
        filename: postData.path?.split('/').pop() || 'chapter-1.md',
        max_words: maxWords,
        telemetry: mockResponse.telemetry,
      }),
    })
  })
}

export interface AssistLogEntryMock {
  id: string
  timestamp: string
  mode: string
  session_id?: string
  system_prompt: string
  user_prompt: string
  output: string
  instruction?: string
  selected_text?: string
  ref_files?: Array<{ name: string; path: string }>
  injected_files?: string[]
  active_filename?: string
  context_window?: number
  success?: boolean
  thinking_output?: string
  planner_system_prompt?: string
  planner_user_prompt?: string
  planner_output?: string
  planner_tokens?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  } | null
  planner_model?: string
  planner_thinking_output?: string
  duration_s?: number
  planner_duration_s?: number
  writer_duration_s?: number
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  model_used?: string
  tool_calls?: Array<{ tool: string; detail: string; path?: string }>
}

/**
 * Mocks the /api/assist/simple/logs endpoint to return pre-configured assist logs.
 */
export async function mockAiAssistLogs(page: Page, logs: AssistLogEntryMock[]) {
  await page.route('**/api/assist/simple/logs*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(logs),
    })
  })
}

/**
 * Mocks full AI assist session: captures session_id from SSE and fulfills subsequent logs request with synced session_id.
 */
export async function mockAiAssistSession(
  page: Page,
  options: {
    chunks?: string[]
    output: string
    modelUsed?: string
    logEntry: AssistLogEntryMock
  }
) {
  let activeSessionId = options.logEntry.session_id || 'session-default'

  await page.route('**/api/assist/simple', async (route) => {
    const postData = route.request().postDataJSON() || {}
    if (postData.session_id) {
      activeSessionId = postData.session_id
    }

    const events: string[] = [
      'data: {"status": "planning"}\n\n',
      'data: {"status": "generating"}\n\n',
    ]

    if (options.chunks && options.chunks.length > 0) {
      for (const chunk of options.chunks) {
        events.push(`data: {"status": "chunk", "chunk": ${JSON.stringify(chunk)}}\n\n`)
      }
    }

    events.push(
      `data: {"status": "applied", "output": ${JSON.stringify(options.output)}${
        options.modelUsed ? `, "model_used": ${JSON.stringify(options.modelUsed)}` : ''
      }}\n\n`
    )
    events.push('data: {"status": "done"}\n\n')

    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: events.join(''),
    })
  })

  await page.route('**/api/assist/simple/logs*', async (route) => {
    const syncedLog = {
      ...options.logEntry,
      session_id: activeSessionId,
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([syncedLog]),
    })
  })
}

/**
 * Types an instruction into SimpleAssist and triggers execution.
 */
export async function sendAssistPrompt(page: Page, text: string) {
  const promptInput = page.locator('.prompt-input')
  await expect(promptInput).toBeVisible({ timeout: 10000 })
  await promptInput.focus()
  await page.keyboard.type(text)
  await pace(page, 200)

  const sendBtn = page.locator('button[title="Insert Content"], button[title="Replace Selection"], button[title="Send Message"]').first()
  if (await sendBtn.isVisible()) {
    await sendBtn.click()
  } else {
    await promptInput.press('Enter')
  }
  await pace(page, 500)
}

