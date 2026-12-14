import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { API_BASE, expect, test } from '../telemetry-inspector/helpers'
import { safeRemoveDirSync } from '../git-and-shadow-status/helpers'
import {
  enterReviewMode,
  installFakeHarness,
  openSeededRun,
  patchSettings,
  restoreSettings,
  seedRun,
  snapshotSettings,
  useFakeHarness,
  writeWorkspaceFile,
  type FakeHarness,
  type Json,
} from './real-backend-helpers'

const CHAPTER = 'chapters/chapter-1.md'
const TEXT = '# Chapter 1\n\nThe bell rang twice over the quay.\n'

let settings: Json = {}
let harness: FakeHarness | null = null
let other = ''

test.beforeEach(async () => {
  settings = await snapshotSettings()
  harness = installFakeHarness()
  await useFakeHarness(harness.executable)
  other = mkdtempSync(join(tmpdir(), 'margin_e2e_other_')).replace(/\\/g, '/')
})

test.afterEach(async () => {
  await restoreSettings(settings)
  harness?.dispose()
  harness = null
  safeRemoveDirSync(other)
})

async function switchFolder(page: Page, from: string, to: string) {
  await page.getByRole('button', { name: from, exact: true }).first().click()
  await page.getByRole('button', { name: to, exact: true }).click()
  await expect(page.getByRole('button', { name: from, exact: true })).toHaveCount(0)
}

test('a review open in one folder does not appear in another, and is there again on return', async ({ page, testWorkspace }) => {
  const ws = testWorkspace.path
  for (const folder of [ws, other]) writeWorkspaceFile(folder, CHAPTER, TEXT)
  seedRun(ws, 'rev_e2e_folder', CHAPTER, [{ id: 'iss-a', chapter: CHAPTER, exact_quote: 'The bell rang twice', title: 'Two bells' }])
  const current = (await (await fetch(`${API_BASE}/api/settings/`, { signal: AbortSignal.timeout(10000) })).json()) as { linked_workspace_dir: string }
  await patchSettings({
    workspace_profiles: [{ id: 'e2e-a', name: 'Folder A', path: current.linked_workspace_dir }, { id: 'e2e-b', name: 'Folder B', path: other }],
  })

  await openSeededRun(page, 'chapter-1.md', 'rev_e2e_folder')
  await expect(page.getByTestId('review-thread-tabs')).toBeVisible()

  await switchFolder(page, 'Folder A', 'Folder B')
  await enterReviewMode(page)
  await expect(page.locator('.ProseMirror')).toContainText('The bell rang twice')
  await expect(page.getByTestId('review-thread-tabs')).toHaveCount(0)
  await expect(page.getByText('Two bells')).toHaveCount(0)

  await switchFolder(page, 'Folder B', 'Folder A')
  await enterReviewMode(page)
  await expect(page.getByTestId('review-thread-tabs')).toBeVisible({ timeout: 10000 })
  await expect(page.getByText('Two bells').first()).toBeVisible()
})
