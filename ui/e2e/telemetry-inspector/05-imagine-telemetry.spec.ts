import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, pace, API_BASE } from './helpers'

const DRAFTED = 'a red-haired woman at a harbor, dusk'

const contextStage = {
  id: 'context', label: 'Building the context', status: 'ok', model: 'llm-draft-1', duration_s: 0.9,
  usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
  system_prompt: 'SYSTEM: pick reference files.', user_prompt: 'SCENE INDEX', raw_output: '["lore/harbor.md"]',
  details: { 'Files used': 2, 'Selection call': 'ran' },
  sections: [{ id: 'files', label: 'Files', content: 'Sent with the draft:\n  characters/elara.md\n  lore/harbor.md' }],
}

const promptStage = {
  id: 'prompt', label: 'Building the prompt', status: 'ok', model: 'llm-draft-1', duration_s: 1.5,
  usage: { prompt_tokens: 200, completion_tokens: 15, total_tokens: 215 },
  system_prompt: 'SYSTEM: write an image prompt. ELARA VANCE: red hair.',
  user_prompt: 'SCENE: Elara reached the harbor at dusk.',
  raw_output: `Prompt: ${DRAFTED}`,
  details: { Look: 'None', 'Trimmed to fit': 'no' },
  sections: [{ id: 'drafted', label: 'Drafted prompt', content: DRAFTED }],
}

const draftTelemetry = {
  kind: 'image_prompt_draft',
  model: 'llm-draft-1',
  usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 },
  duration_s: 2.4,
  details: { Status: 'ok', 'LLM calls': 2, 'Context files': 'characters/elara.md, lore/harbor.md' },
  stages: [contextStage, promptStage],
}

const failedGenerationTelemetry = {
  kind: 'image_generation',
  model: 'img-1',
  duration_s: 0.31,
  details: { Status: 'error', Prompt: 'written by hand', Provider: 'main', Mode: 'generate' },
  stages: [{
    id: 'image', label: 'Creating the image', status: 'error', error: 'rejected the API key', model: 'img-1', duration_s: 0.31,
    details: { Provider: 'main', Type: 'openai-compatible', Mode: 'generate', 'HTTP calls': 1, Status: 'error' },
    sections: [
      { id: 'final_prompt', label: 'Final prompt', content: DRAFTED },
      { id: 'requests', label: 'HTTP requests', content: '{\n  "calls": [{"method": "POST", "headers": {"Authorization": "[redacted]"}, "status": 401}]\n}' },
    ],
  }],
}

// 1×1 PNG served by the stand-in image provider.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const mockDraft = (page: Page) =>
  page.route('**/api/images/prompt', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        prompt: DRAFTED, limit: 1000, budget: 1000, trimmed: false,
        context_files: ['characters/elara.md', 'lore/harbor.md'], telemetry: draftTelemetry,
      }),
    }),
  )

async function useImageProvider(baseUrl: string, apiKey: string) {
  // Isolated backend only (see isolated-env.ts): never the user's settings.
  const res = await fetch(`${API_BASE}/api/settings/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      updates: {
        image_endpoints: { e2e: { provider: 'openai-compatible', base_url: baseUrl, api_key: apiKey, model: 'img-e2e' } },
        active_image_endpoint: 'e2e',
      },
    }),
    signal: AbortSignal.timeout(10000),
  })
  expect(res.ok).toBe(true)
}

/** A local stand-in for an OpenAI-compatible image API, on an ephemeral port.
 *  Generations succeed; edits answer with `editError` (status + message) when given. */
async function startFakeImageProvider(
  editError?: { status: number; message: string },
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const route = req.method === 'POST' ? req.url : null
      if (route === '/v1/images/generations' || (route === '/v1/images/edits' && !editError)) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }))
        return
      }
      const failure = route === '/v1/images/edits' && editError ? editError : { status: 404, message: 'not found' }
      res.writeHead(failure.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: failure.message, type: 'invalid_request_error' } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

async function openImagine(page: Page) {
  await gotoApp(page)
  await selectFileInSidebar(page, 'chapter-1.md')
  await setEditorContent(page, '# Chapter 1\n\nElara reached the harbor at dusk.')
  await pace(page, 200)
  const editor = page.locator('.ProseMirror').first()
  await editor.click()
  await page.keyboard.press('Control+End')
  // The slash menu opens at the start of a line.
  await page.keyboard.press('Enter')
  await page.keyboard.type('/imagine', { delay: 30 })
  await expect(page.getByText('Image from words')).toBeVisible({ timeout: 5000 })
  await page.keyboard.press('Enter')
  await expect(page.locator('h3', { hasText: /^Imagine$/ })).toBeVisible({ timeout: 5000 })
}

const viewer = (page: Page) => page.getByTestId('telemetry-viewer')
const stageTab = (page: Page, name: RegExp | string) => viewer(page).getByTestId('telemetry-stage-tab').filter({ hasText: name })

test.describe('Telemetry Inspector - Imagine', () => {
  test('tc-5-1: draft telemetry opens on a summary with context and prompt stages; Escape closes only the viewer', async ({ page }) => {
    await mockDraft(page)
    await openImagine(page)

    const telemetryBtn = page.locator('button', { hasText: 'Telemetry' })
    await expect(telemetryBtn).toHaveCount(0)
    await page.locator('#imagine-guidance').fill('focus on Elara')
    await page.locator('button', { hasText: /^Draft$/ }).click()
    await expect(page.locator('#imagine-prompt')).toHaveValue(DRAFTED)
    await expect(telemetryBtn).toContainText('320t')

    await telemetryBtn.click()
    await expect(viewer(page).locator('h3', { hasText: 'Telemetry — Imagine prompt draft' })).toBeVisible()
    await expect(viewer(page).getByTestId('telemetry-stage-tab')).toHaveText([
      'Summary', /^1\. Building the context/, /^2\. Building the prompt/,
    ])
    await expect(viewer(page).getByTestId('telemetry-stage-card')).toHaveCount(2)
    await expect(viewer(page).getByTestId('telemetry-summary')).toContainText(DRAFTED)
    await expect(viewer(page)).toContainText('Total: 320')

    await stageTab(page, 'Building the context').click()
    await expect(viewer(page)).toContainText('SYSTEM: pick reference files.')
    await viewer(page).locator('button', { hasText: /^Files$/ }).click()
    await expect(viewer(page)).toContainText('lore/harbor.md')
    await stageTab(page, 'Building the prompt').click()
    await expect(viewer(page)).toContainText('SYSTEM: write an image prompt.')

    await page.keyboard.press('Escape')
    await expect(viewer(page)).toHaveCount(0)
    await expect(page.locator('h3', { hasText: /^Imagine$/ })).toBeVisible()
  })

  test('tc-5-2: a failed generation shows its image-stage telemetry', async ({ page }) => {
    await page.route('**/api/images/generate', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Image provider rejected the API key (401/403)', telemetry: failedGenerationTelemetry }),
      }),
    )
    await openImagine(page)
    await page.locator('#imagine-prompt').fill(DRAFTED)
    await page.locator('button', { hasText: 'Imagine ✦' }).click()

    await expect(page.getByText('Image provider rejected the API key (401/403)').first()).toBeVisible({ timeout: 5000 })
    await page.locator('button', { hasText: 'View telemetry' }).click()

    await expect(viewer(page).locator('h3', { hasText: 'Telemetry — Image generation (failed)' })).toBeVisible()
    await expect(viewer(page).locator('text=Tokens:')).toHaveCount(0)
    await expect(viewer(page).getByTestId('telemetry-stage-card')).toContainText('rejected the API key')
    await stageTab(page, 'Creating the image').click()
    await viewer(page).locator('button', { hasText: 'HTTP requests' }).click()
    await expect(viewer(page)).toContainText('"Authorization": "[redacted]"')
  })

  test('tc-5-3: the real backend records a failed provider invocation, with the key redacted', async ({ page }) => {
    const secret = 'sk-e2e-must-not-appear'
    // A closed local port: the request is attempted (and recorded) but nothing leaves the machine.
    await useImageProvider('http://127.0.0.1:9', secret)

    await openImagine(page)
    await page.locator('#imagine-prompt').fill('a lighthouse in fog')
    await page.locator('button', { hasText: 'Imagine ✦' }).click()
    await expect(page.locator('button', { hasText: 'View telemetry' })).toBeVisible({ timeout: 15000 })
    await page.locator('button', { hasText: 'View telemetry' }).click()

    await expect(viewer(page).locator('h3', { hasText: 'Telemetry — Image generation (failed)' })).toBeVisible()
    await expect(viewer(page).getByTestId('telemetry-stage-tab')).toHaveText(['Summary', /^1\. Creating the image/])
    await expect(viewer(page).locator('[data-testid="telemetry-detail"]', { hasText: 'Prompt:' })).toContainText('written by hand')
    await stageTab(page, 'Creating the image').click()
    await expect(viewer(page).locator('[data-testid="telemetry-detail"]', { hasText: 'Type:' })).toContainText('openai-compatible')
    await expect(viewer(page).locator('[data-testid="telemetry-detail"]', { hasText: 'HTTP calls:' })).toContainText('1')
    await viewer(page).locator('button', { hasText: 'HTTP requests' }).click()
    await expect(viewer(page)).toContainText('http://127.0.0.1:9/v1/images/generations')
    await expect(viewer(page)).toContainText('"Authorization": "[redacted]"')
    await expect(viewer(page)).toContainText('"error": "ConnectionError"')
    await expect(viewer(page)).toContainText('"prompt": "a lighthouse in fog"')
    await viewer(page).locator('button', { hasText: /^Invocation$/ }).click()
    await expect(viewer(page)).toContainText('"api_key": "[redacted]"')
    await expect(viewer(page)).not.toContainText(secret)
  })

  test('tc-5-4: a created image opens the whole run (context → prompt → image) from its pill', async ({ page }) => {
    const secret = 'sk-e2e-fake-provider'
    const { server, baseUrl } = await startFakeImageProvider()
    try {
      await useImageProvider(baseUrl, secret)
      await mockDraft(page)
      await openImagine(page)
      await page.locator('button', { hasText: /^Draft$/ }).click()
      await expect(page.locator('#imagine-prompt')).toHaveValue(DRAFTED)
      // Edit the drafted prompt so the record notes it.
      await page.locator('#imagine-prompt').fill(`${DRAFTED}, wide shot`)
      await page.locator('button', { hasText: 'Imagine ✦' }).click()
      await expect(page.locator('h3', { hasText: /^Imagine$/ })).toHaveCount(0, { timeout: 15000 })

      const image = page.locator('.margin-image img').first()
      await expect(image).toBeVisible({ timeout: 10000 })
      await image.click()
      await page.getByRole('button', { name: 'View image telemetry' }).click()

      await expect(viewer(page).locator('h3', { hasText: 'Telemetry — Image generation' })).toBeVisible({ timeout: 5000 })
      await expect(viewer(page).getByTestId('telemetry-stage-tab')).toHaveText([
        'Summary', /^1\. Building the context/, /^2\. Building the prompt/, /^3\. Creating the image/,
      ])
      await expect(viewer(page).locator('[data-testid="telemetry-detail"]', { hasText: 'Prompt:' })).toContainText('drafted, then edited')
      await expect(viewer(page)).toContainText('Total: 320')
      const summary = viewer(page).getByTestId('telemetry-summary')
      await expect(summary).toContainText(DRAFTED)
      await expect(summary).toContainText(`${DRAFTED}, wide shot`)

      await stageTab(page, 'Building the prompt').click()
      await expect(viewer(page)).toContainText('SYSTEM: write an image prompt.')
      await stageTab(page, 'Creating the image').click()
      await viewer(page).locator('button', { hasText: 'HTTP requests' }).click()
      await expect(viewer(page)).toContainText(`${baseUrl}/v1/images/generations`)
      await expect(viewer(page)).toContainText('"status": 200')
      await viewer(page).locator('button', { hasText: /^Result$/ }).click()
      await expect(viewer(page)).toContainText('assets/generated/')
      await expect(viewer(page)).not.toContainText(secret)

      await page.keyboard.press('Escape')
      await expect(viewer(page)).toHaveCount(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('tc-5-5: a provider rejecting an edit is reported in its own words, key redacted, from the toast', async ({ page }) => {
    const secret = 'sk-e2e-echoed-key-123'
    const providerWords = "Invalid value for 'size': must be one of 256x256, 512x512"
    const { server, baseUrl } = await startFakeImageProvider({
      status: 400,
      message: `${providerWords}. Request made with key ${secret}.`,
    })
    try {
      await useImageProvider(baseUrl, secret)
      await openImagine(page)
      await page.locator('#imagine-prompt').fill('a lighthouse in fog')
      await page.locator('button', { hasText: 'Imagine ✦' }).click()
      await expect(page.locator('h3', { hasText: /^Imagine$/ })).toHaveCount(0, { timeout: 15000 })

      // Imagine again = an edit with the image as reference.
      await page.locator('.margin-image img').first().click()
      await page.getByRole('button', { name: 'Imagine again' }).click()
      await page.getByRole('textbox', { name: 'Describe image changes' }).fill('make it night')
      await page.keyboard.press('Enter')

      await expect(page.getByText(`Image provider error (400): ${providerWords}`)).toBeVisible({ timeout: 15000 })
      await page.locator('button', { hasText: 'View telemetry' }).click()

      await expect(viewer(page).locator('h3', { hasText: 'Telemetry — Imagine again (failed)' })).toBeVisible()
      await expect(viewer(page).getByTestId('telemetry-stage-card')).toContainText(providerWords)
      await stageTab(page, 'Creating the image').click()
      await expect(viewer(page).locator('[data-testid="telemetry-detail"]', { hasText: 'Mode:' })).toContainText('edit')
      await viewer(page).locator('button', { hasText: 'HTTP requests' }).click()
      await expect(viewer(page)).toContainText(`${baseUrl}/v1/images/edits`)
      await expect(viewer(page)).toContainText('"status": 400')
      await expect(viewer(page)).toContainText('"response_body"')
      await expect(viewer(page)).toContainText(providerWords)
      await expect(viewer(page)).toContainText('Request made with key [redacted]')
      await expect(viewer(page)).not.toContainText(secret)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
