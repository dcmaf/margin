import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { deflateSync } from 'zlib'
import type { Page, Route } from '@playwright/test'
import { expect, gotoApp, selectFileInSidebar } from '../git-and-shadow-status/helpers'
import { E2E_API_BASE } from '../isolated-env'

// Shared setup for the Imagine specs. Image providers point at an
// unroutable address and every generation is mocked with page.route, so
// nothing leaves the machine and no API key is needed.

/** Image providers for these specs: dall-e-2 has a known 1000-character
 *  limit; `small-edit` edits on a separate model capped at 60. */
export const IMAGE_SETTINGS = {
  image_endpoints: {
    dalle2: { provider: 'openai-compatible', base_url: 'http://127.0.0.1:9', api_key: '', model: 'dall-e-2' },
    'small-edit': {
      provider: 'openai-compatible', base_url: 'http://127.0.0.1:9', api_key: '',
      model: 'dall-e-2', edit_model: 'editor', edit_max_prompt_chars: 60,
    },
  },
  active_image_endpoint: 'dalle2',
  image_default_style: 'None',
}

/** The fixture restores the original settings (these included) on teardown. */
export async function applyImageSettings(extra: Record<string, unknown> = {}) {
  const res = await fetch(`${E2E_API_BASE}/api/settings/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ updates: { ...IMAGE_SETTINGS, ...extra } }),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`Could not apply image settings: ${await res.text()}`)
}

/** A solid-colour PNG that browsers render. */
export function solidPng([r, g, b]: [number, number, number], w = 120, h = 80): Buffer {
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())])
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const COLOURS: [number, number, number][] = [[200, 90, 60], [60, 140, 200], [90, 180, 90], [180, 160, 60]]

/** Writes `assets/generated/<name>.png` for each name; returns the relative paths. */
export function writeImages(wsPath: string, names: string[]): string[] {
  const dir = join(wsPath, 'assets', 'generated')
  mkdirSync(dir, { recursive: true })
  return names.map((name, i) => {
    writeFileSync(join(dir, `${name}.png`), solidPng(COLOURS[i % COLOURS.length]))
    return `assets/generated/${name}.png`
  })
}

/** Writes variants.json with one group per list of image names. */
export function writeVariantGroups(wsPath: string, groups: string[][]) {
  const data = {
    version: 1,
    groups: Object.fromEntries(groups.map((names, g) => [`g_${g}`, {
      variants: names.map((n, i) => ({
        path: `assets/generated/${n}.png`, kind: i === 0 ? 'generate' : 'reimagine',
        parent: null, created: `2026-01-01T00:00:0${i}`,
      })),
    }])),
  }
  mkdirSync(join(wsPath, 'assets', 'generated'), { recursive: true })
  writeFileSync(join(wsPath, 'assets', 'generated', 'variants.json'), JSON.stringify(data, null, 2))
}

export function readVariantPaths(wsPath: string): string[][] {
  const data = JSON.parse(readFileSync(join(wsPath, 'assets', 'generated', 'variants.json'), 'utf-8'))
  return Object.values(data.groups as Record<string, { variants: { path: string }[] }>)
    .map((g) => g.variants.map((v) => v.path))
}

/** Writes chapters/<name>.md, opens the app and the chapter. */
export async function openChapter(page: Page, wsPath: string, markdown: string, name = 'one.md') {
  mkdirSync(join(wsPath, 'chapters'), { recursive: true })
  writeFileSync(join(wsPath, 'chapters', name), markdown, 'utf-8')
  await gotoApp(page)
  await selectFileInSidebar(page, name)
  await expect(page.locator('.ProseMirror').first()).toBeVisible()
}

/** The `index`-th image in the editor. */
export function editorImage(page: Page, index = 0) {
  return page.locator('.ProseMirror .margin-image__img').nth(index)
}

/** Mocks POST /api/images/generate, answering with `path` (an existing
 *  file) and recording each request body. */
export async function mockGenerate(page: Page, path: string, variants: unknown = null) {
  const bodies: Record<string, unknown>[] = []
  await page.route('**/api/images/generate', async (route: Route) => {
    bodies.push(route.request().postDataJSON())
    await route.fulfill({ json: { path, seed: null, variants } })
  })
  return bodies
}

export const promptCount = (scope: ReturnType<Page['locator']>) => scope.locator('[data-testid="prompt-count"]')
