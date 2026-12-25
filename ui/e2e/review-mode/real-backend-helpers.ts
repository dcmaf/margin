import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Page } from '@playwright/test'
import { API_BASE, expect, gotoApp, pace, selectFileInSidebar } from '../telemetry-inspector/helpers'

/**
 * Helpers for review-mode specs that run against the isolated backend itself instead of mocked
 * routes: review runs seeded on disk, a scripted stand-in for the Claude Code CLI, and a local
 * OpenAI-compatible endpoint with canned replies. Nothing leaves the machine and no real model
 * is called; the backend's own thread, changeset, lease, queue and recheck code runs for real.
 */

export type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// Workspace files and seeded runs
// ---------------------------------------------------------------------------

export function writeWorkspaceFile(wsPath: string, rel: string, text: string) {
  const full = join(wsPath, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text, 'utf-8')
}

export function readWorkspaceFile(wsPath: string, rel: string): string {
  return readFileSync(join(wsPath, rel), 'utf-8').replace(/\r\n/g, '\n')
}

export interface SeedIssue {
  id: string
  chapter: string
  exact_quote: string
  prefix?: string
  suffix?: string
  title?: string
  category?: string
  severity?: string
  status?: string
  placement?: 'queue' | 'held'
  diagnosis?: string
  suggested_replacement?: string
}

function issueRecord(runId: string, issue: SeedIssue, placement: 'queue' | 'held'): Json {
  return {
    kind: 'span',
    category: 'craft',
    severity: 'major',
    diagnosis: `Diagnosis for ${issue.id}.`,
    prefix: '',
    suffix: '',
    suggested_replacement: '',
    status: 'pending',
    origin: 'review',
    new_from_thread: null,
    ...issue,
    title: issue.title ?? issue.id,
    placement,
    run_id: runId,
  }
}

/** Writes a finished review run to `outputs/reviews/<runId>/`, as the review stream would have. */
export function seedRun(wsPath: string, runId: string, target: string, queue: SeedIssue[], held: SeedIssue[] = [], harness = 'claude-code') {
  const dir = join(wsPath, 'outputs', 'reviews', runId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'run.json'), JSON.stringify({
    run_id: runId,
    template_id: 'line-edit',
    template_name: 'Line edit',
    target,
    tier: 'whole',
    harness,
    status: 'complete',
    created_at: new Date().toISOString(),
    scope: { kind: 'chapter' },
    notes: [],
    author_focus: '',
  }, null, 2), 'utf-8')
  writeFileSync(join(dir, 'issues.json'), JSON.stringify({
    queue: queue.map(i => issueRecord(runId, i, 'queue')),
    held: held.map(i => issueRecord(runId, i, 'held')),
  }, null, 2), 'utf-8')
  // The run index is rebuilt from the run folders when it is missing
  rmSync(join(wsPath, 'outputs', 'reviews', 'index.json'), { force: true })
}

export async function getRun(runId: string): Promise<{ issues: Json[]; held: Json[] }> {
  const res = await fetch(`${API_BASE}/api/assist/review/runs/${encodeURIComponent(runId)}`, { signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(`GET run ${runId}: ${res.status}`)
  return (await res.json()) as { issues: Json[]; held: Json[] }
}

// ---------------------------------------------------------------------------
// Settings (restored by the caller's teardown)
// ---------------------------------------------------------------------------

const TOUCHED_SETTINGS = ['default_harness', 'harnesses', 'endpoints', 'active_endpoint', 'review_auto_accept'] as const

export async function patchSettings(updates: Json) {
  const res = await fetch(`${API_BASE}/api/settings/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ updates }),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`PATCH settings: ${res.status} ${await res.text()}`)
}

/** Snapshot of the settings these specs change; pass it to `restoreSettings` in teardown. */
export async function snapshotSettings(): Promise<Json> {
  const res = await fetch(`${API_BASE}/api/settings/`, { signal: AbortSignal.timeout(10000) })
  const all = (await res.json()) as Json
  const out: Json = {}
  for (const key of TOUCHED_SETTINGS) out[key] = all[key] ?? null
  return out
}

export async function restoreSettings(snapshot: Json) {
  await patchSettings(snapshot).catch(err => console.warn('[e2e] could not restore settings', err))
}

// ---------------------------------------------------------------------------
// Scripted stand-in for the Claude Code CLI
// ---------------------------------------------------------------------------

export interface FakeHarnessTurn {
  /** Reply text streamed back as the assistant's message. */
  reply: string
  /** Workspace-relative files the "agent" writes during the turn. */
  writes?: Record<string, string>
  /** Silence before the reply, as when a real agent is reading or thinking. */
  pauseMs?: number
}

const FAKE_HARNESS_SOURCE = String.raw`
// Speaks the subset of 'claude -p --output-format stream-json' that Margin parses.
const fs = require('fs')
const path = require('path')
if (process.argv.includes('--version')) {
  process.stdout.write('0.0.0-e2e (fake Claude Code)' + String.fromCharCode(10))
  process.exit(0)
}
const ws = process.env.MARGIN_WORKSPACE_DIR || process.cwd()
const scriptPath = path.join(ws, 'outputs', 'e2e-fake-harness.json')
const countPath = path.join(ws, 'outputs', 'e2e-fake-harness.count')
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', d => { input += d })
process.stdin.on('end', () => {
  const turns = JSON.parse(fs.readFileSync(scriptPath, 'utf8')).turns
  const n = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) : 0
  fs.writeFileSync(countPath, String(n + 1))
  fs.writeFileSync(path.join(ws, 'outputs', 'e2e-fake-harness.prompt-' + (n + 1) + '.txt'), input)
  const turn = turns[Math.min(n, turns.length - 1)]
  const out = obj => process.stdout.write(JSON.stringify(obj) + '\n')
  out({ type: 'system', subtype: 'init', session_id: 'fake-session-1' })
  for (const [rel, text] of Object.entries(turn.writes || {})) {
    const full = path.join(ws, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: full } }] } })
    fs.writeFileSync(full, text)
  }
  setTimeout(() => {
    out({ type: 'assistant', message: { content: [{ type: 'text', text: turn.reply }] } })
    out({ type: 'result', session_id: 'fake-session-1', usage: { input_tokens: 120, output_tokens: 40 } })
  }, turn.pauseMs || 0)
})
`

export interface FakeHarness {
  executable: string
  dispose: () => void
}

/** Writes the fake CLI outside the workspace and returns the path to register as `claude-code`. */
export function installFakeHarness(): FakeHarness {
  // Answers `--version` at once: the harness list probes it, and a probe that waited on stdin
  // would hold a backend worker until the probe's timeout
  const dir = mkdtempSync(join(tmpdir(), 'margin_e2e_fake_harness_'))
  const script = join(dir, 'fake-claude.cjs')
  writeFileSync(script, FAKE_HARNESS_SOURCE, 'utf-8')
  let executable: string
  if (process.platform === 'win32') {
    executable = join(dir, 'fake-claude.cmd')
    writeFileSync(executable, `@"${process.execPath}" "${script}" %*\r\n`, 'utf-8')
  } else {
    executable = join(dir, 'fake-claude')
    writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf-8')
    chmodSync(executable, 0o755)
  }
  return { executable, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

export function scriptFakeHarness(wsPath: string, turns: FakeHarnessTurn[]) {
  writeWorkspaceFile(wsPath, 'outputs/e2e-fake-harness.json', JSON.stringify({ turns }))
  rmSync(join(wsPath, 'outputs', 'e2e-fake-harness.count'), { force: true })
}

export function fakeHarnessCalls(wsPath: string): number {
  const p = join(wsPath, 'outputs', 'e2e-fake-harness.count')
  return existsSync(p) ? Number(readFileSync(p, 'utf-8')) : 0
}

export async function useFakeHarness(executable: string) {
  await patchSettings({ default_harness: 'claude-code', harnesses: { 'claude-code': { executable } }, active_endpoint: null, review_auto_accept: false })
}

// ---------------------------------------------------------------------------
// Local OpenAI-compatible endpoint with canned replies
// ---------------------------------------------------------------------------

export interface MockEndpoint {
  url: string
  /** Request bodies of every chat completion, in order. */
  requests: Json[]
  close: () => Promise<void>
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

/** Serves `replies` in order (the last one repeats) as streamed or plain chat completions. */
export async function startMockEndpoint(replies: string[]): Promise<MockEndpoint> {
  const requests: Json[] = []
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'e2e-model' }] }))
      return
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end()
      return
    }
    const body = JSON.parse(await readBody(req)) as Json
    requests.push(body)
    const text = replies[Math.min(requests.length - 1, replies.length - 1)]
    const usage = { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 }
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`)
      res.end('data: [DONE]\n\n')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

export async function useMockEndpoint(url: string, contextWindow = 32000) {
  await patchSettings({
    default_harness: 'none',
    endpoints: { e2e: { url, api_key: 'e2e', model: 'e2e-model', context_window: contextWindow, is_thinking: false } },
    active_endpoint: 'e2e',
    review_auto_accept: false,
  })
}

// ---------------------------------------------------------------------------
// UI steps
// ---------------------------------------------------------------------------

export async function enterReviewMode(page: Page) {
  const modeSwitcher = page.getByTestId('mode-switcher-button')
  await expect(modeSwitcher).toBeVisible({ timeout: 10000 })
  for (let i = 0; i < 3; i++) {
    if (/^Mode: Review/.test((await modeSwitcher.getAttribute('title')) ?? '')) break
    await modeSwitcher.click()
    await pace(page, 100)
  }
  await expect(modeSwitcher).toHaveAttribute('title', /^Mode: Review/)
}

/** Opens the app on `fileName`, switches to Review mode and opens the seeded run. */
export async function openSeededRun(page: Page, fileName: string, runId: string) {
  await gotoApp(page)
  await selectFileInSidebar(page, fileName)
  await enterReviewMode(page)
  await page.getByTestId('review-run-picker-button').click()
  await page.getByTestId(`review-run-open-${runId}`).click()
  await expect(page.getByTestId('review-thread-tabs')).toBeVisible({ timeout: 10000 })
}

export async function sendThreadMessage(page: Page, mode: 'discuss' | 'propose' | 'apply', message: string) {
  await page.getByTestId(`thread-mode-${mode}`).click()
  await page.getByTestId('thread-input').fill(message)
  await page.getByTestId('thread-send').click()
}

export async function editorText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const ed = (window as unknown as { __marginEditor?: { getText: (o?: { blockSeparator?: string }) => string } }).__marginEditor
    return ed ? ed.getText({ blockSeparator: '\n\n' }) : ''
  })
}
