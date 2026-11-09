import { readFileSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import type { Download, Page } from '@playwright/test'
import { E2E_API_BASE } from '../isolated-env'
import { test, expect, gotoApp } from '../git-and-shadow-status/helpers'

// 1×1 PNG; the Markdown asks for 300px so layout rules are exercised.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')

const CHAPTER_2 = [
  '# The Storm',
  '',
  'Rain fell. ![Map|300](assets/map.png "Old map"){align=right} The long road wound on and on.',
  '',
  '## Arrival',
  '',
  'She came at dusk, with a verylongwordthatshouldwrapinsteadofscrollingsidewaysonasmallphonescreen.',
  '',
].join('\n')

function seedWorkspace(ws: string) {
  writeFileSync(join(ws, 'chapters', 'chapter-2.md'), CHAPTER_2)
  writeFileSync(join(ws, 'assets', 'map.png'), PNG)
  writeFileSync(join(ws, 'assets', 'unused.png'), PNG)
}

/** Entry names from a zip's central directory (no zip library needed). */
function zipEntryNames(buf: Buffer): string[] {
  const names: string[] = []
  for (let i = 0; i + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(i) !== 0x02014b50) continue
    const len = buf.readUInt16LE(i + 28)
    names.push(buf.subarray(i + 46, i + 46 + len).toString('utf8'))
    i += 45 + len
  }
  return names
}

async function pdfPageCount(page: Page, html: string): Promise<number> {
  await page.setContent(html)
  const pdf = await page.pdf({ preferCSSPageSize: true })
  return (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length
}

/** The files panel's Export button: every chapter, in CHAPTERS.md order. */
async function openProjectExport(page: Page) {
  await gotoApp(page)
  await page.getByRole('button', { name: 'Export project' }).click()
  const modal = page.getByTestId('export-modal')
  await expect(modal).toBeVisible()
  return modal
}

/** Right-click → Export… on one file. */
async function openFileExport(page: Page, path: string) {
  await gotoApp(page)
  await page.locator(`[data-filepath="${path}"]`).click({ button: 'right' })
  await page.getByRole('button', { name: 'Export…' }).click()
  const modal = page.getByTestId('export-modal')
  await expect(modal).toBeVisible()
  return modal
}

async function exportAs(page: Page, format: string): Promise<{ download: Download; body: Buffer }> {
  const modal = page.getByTestId('export-modal')
  await modal.getByRole('radio', { name: format }).click()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    modal.getByRole('button', { name: 'Export', exact: true }).click(),
  ])
  const path = await download.path()
  return { download, body: readFileSync(path) }
}

test.describe('Export', () => {
  test('Markdown zip holds the combined file and only referenced images', async ({ page, testWorkspace }) => {
    seedWorkspace(testWorkspace.path)
    const modal = await openProjectExport(page)

    // Every chapter is ticked, in CHAPTERS.md order; several chapters → project name.
    const order = modal.getByRole('list', { name: 'Export order' }).getByRole('listitem')
    await expect(order).toHaveCount(2)
    await expect(order.first()).toContainText('chapter-1.md')
    // The workspace folder (margin_e2e_<n>_<id>) becomes "Margin e2e <n> <id>".
    const folderTitle = basename(testWorkspace.path).replace(/[-_]+/g, ' ')
    await expect(modal.getByLabel('Title')).toHaveValue(folderTitle.charAt(0).toUpperCase() + folderTitle.slice(1))

    await modal.getByRole('button', { name: 'Move chapters/chapter-2.md up' }).click()
    await expect(order.first()).toContainText('chapter-2.md')
    await modal.getByLabel('Title').fill('My Book')

    const { download, body } = await exportAs(page, 'Markdown')
    expect(download.suggestedFilename()).toBe('my-book.zip')
    expect(zipEntryNames(body).sort()).toEqual(['assets/map.png', 'my-book.md'])
    await expect(modal).toBeHidden()
  })

  test('a moved file keeps focus and highlight, so it can be moved several places quickly', async ({ page, testWorkspace }) => {
    seedWorkspace(testWorkspace.path)
    writeFileSync(join(testWorkspace.path, 'chapters', 'chapter-3.md'), '# Three\n')
    writeFileSync(join(testWorkspace.path, 'chapters', 'chapter-4.md'), '# Four\n')
    const modal = await openProjectExport(page)
    const order = modal.getByRole('list', { name: 'Export order' }).getByRole('listitem')
    const names = () => order.evaluateAll((rows) => rows.map((r) => r.getAttribute('data-path')))
    await expect(order).toHaveCount(4)
    const start = await names()
    const first = start[0]!

    // Click once, then keep pressing Enter: focus stays on the same arrow.
    const down = modal.getByRole('button', { name: `Move ${first} down` })
    await down.click()
    await expect(down).toBeFocused()
    await page.keyboard.press('Enter')
    expect((await names()).indexOf(first)).toBe(2)
    await page.keyboard.press('Enter')
    expect((await names()).indexOf(first)).toBe(3)
    // At the bottom the down arrow is disabled; the row itself holds focus.
    const row = modal.locator(`li[data-path="${first}"]`)
    await expect(row).toBeFocused()
    await expect(row).toHaveAttribute('aria-current', 'true')

    // Alt+↑ moves it back up from the keyboard.
    await page.keyboard.press('Alt+ArrowUp')
    await page.keyboard.press('Alt+ArrowUp')
    expect((await names()).indexOf(first)).toBe(1)
    await expect(modal.getByRole('button', { name: `Move ${first} up` })).toBeFocused()

    // Mouse: click a row to select it; the pinned bar's buttons stay put, so
    // clicking the same spot repeatedly keeps moving that file.
    const lastPath = (await names())[3]!
    await modal.locator(`li[data-path="${lastPath}"]`).click()
    const bar = modal.getByTestId('export-selected-bar')
    await expect(bar).toContainText(lastPath.split('/').pop()!)
    const up = bar.getByRole('button', { name: 'Move selected file up' })
    const box = (await up.boundingBox())!
    for (let i = 0; i < 3; i++) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    expect((await names())[0]).toBe(lastPath)
    await expect(up).toBeDisabled()
  })

  test('lists chapters by default; other files export as lettered appendices', async ({ page, testWorkspace }) => {
    seedWorkspace(testWorkspace.path)
    const modal = await openProjectExport(page)
    const picker = modal.getByTestId('export-file-picker')
    await expect(picker.getByLabel('chapter-1.md')).toBeVisible()
    await expect(picker.getByText('protagonist.md')).toHaveCount(0)
    await expect(picker.getByText('CHAPTERS.md')).toHaveCount(0)

    await modal.getByLabel(/Include other files as appendices/).check()
    await picker.getByLabel('protagonist.md').check()
    await expect(modal.getByRole('listitem', { name: 'Appendix A: Characters' })).toContainText('protagonist.md')

    const { body } = await exportAs(page, 'HTML')
    const html = body.toString('utf8')
    expect(html).toContain('<p class="appendix-label">Appendix A</p><h1 class="appendix-title">Characters</h1>')
    expect(html).toContain('>Appendix A: Characters</a>')

    // Turning the option off drops the appendix files again.
    await openProjectExport(page)
    await modal.getByLabel(/Include other files as appendices/).check()
    await picker.getByLabel('protagonist.md').check()
    await modal.getByLabel(/Include other files as appendices/).uncheck()
    await expect(modal.getByRole('list', { name: 'Export order' })).not.toContainText('protagonist.md')
  })

  test('HTML is self-contained and reads well on a phone', async ({ page, testWorkspace }) => {
    seedWorkspace(testWorkspace.path)
    await openProjectExport(page)
    const { body } = await exportAs(page, 'HTML')
    const html = body.toString('utf8')
    expect(html).toContain('src="data:image/png;base64,')
    expect(html).not.toContain('assets/map.png')

    await page.setViewportSize({ width: 375, height: 812 })
    await page.setContent(html)
    const layout = await page.evaluate(() => {
      const img = document.querySelector('img') as HTMLImageElement
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        imgWidth: img.getBoundingClientRect().width,
        float: getComputedStyle(img).float,
      }
    })
    expect(layout.overflow).toBeLessThanOrEqual(0)
    expect(layout.imgWidth).toBeLessThanOrEqual(375)
    expect(layout.float).toBe('none')

    // Phone layout: the sidebar is hidden and contents collapse into <details>.
    await expect(page.locator('.toc-sidebar')).toBeHidden()
    await page.locator('details.toc summary').click()
    await page.locator('details.toc').getByRole('link', { name: 'The Storm' }).click()
    await expect(page).toHaveURL(/#c2$/)
    await expect(page.locator('#c2')).toBeInViewport()
  })

  test('right-click export of one chapter: EPUB named after it', async ({ page, testWorkspace }) => {
    seedWorkspace(testWorkspace.path)
    const modal = await openFileExport(page, 'chapters/chapter-2.md')
    await expect(modal.getByRole('list', { name: 'Export order' }).getByRole('listitem')).toHaveCount(1)
    await modal.getByRole('radio', { name: 'EPUB' }).click()
    await expect(modal.getByLabel('Paragraphs')).toHaveValue('spaced')
    await modal.getByLabel('Paragraphs').selectOption('indented')
    const sent = page.waitForRequest('**/api/export/file')
    const { download, body } = await exportAs(page, 'EPUB')
    expect((await sent).postDataJSON().paragraphs).toBe('indented')
    expect(download.suggestedFilename()).toBe('chapter-2.epub')
    const names = zipEntryNames(body)
    expect(names[0]).toBe('mimetype')
    expect(names).toEqual(expect.arrayContaining([
      'META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/text/ch001.xhtml',
      'OEBPS/images/map.png',
    ]))
    expect(names).not.toContain('OEBPS/images/unused.png')
  })

  test('PDF opens the print preview frame with page CSS', async ({ page, testWorkspace }) => {
    seedWorkspace(testWorkspace.path)
    const modal = await openProjectExport(page)
    await modal.getByRole('radio', { name: 'Print / PDF' }).click()
    await modal.getByLabel('Page numbers').selectOption('right')
    await modal.getByRole('button', { name: 'Print…' }).click()
    const frame = page.locator('iframe[data-export-print]')
    await expect(frame).toHaveCount(1)
    expect(await frame.getAttribute('sandbox')).toBe('allow-same-origin allow-modals')
    expect(await frame.getAttribute('srcdoc')).toContain('@bottom-right{content:counter(page)')
  })

  test('print layout paginates: title, contents, one page per chapter', async ({ page, request, testWorkspace }) => {
    seedWorkspace(testWorkspace.path)
    const res = await request.post(`${E2E_API_BASE}/api/export/print`, {
      data: { files: ['chapters/chapter-1.md', 'chapters/chapter-2.md'], format: 'pdf', title: 'Book',
        separator: 'page_break', toc: 'chapters', page: { size: 'a5', title_page: true } },
      timeout: 10000,
    })
    expect(res.ok()).toBe(true)
    const { html } = await res.json()
    expect(await pdfPageCount(page, html)).toBe(4)

    // An appendix adds its divider page plus the appendix file's page.
    const withAppendix = await request.post(`${E2E_API_BASE}/api/export/print`, {
      data: { files: ['chapters/chapter-1.md', 'chapters/chapter-2.md'], appendix: ['characters/protagonist.md'],
        format: 'pdf', title: 'Book', separator: 'page_break', toc: 'chapters', page: { size: 'a5', title_page: true } },
      timeout: 10000,
    })
    expect(await pdfPageCount(page, (await withAppendix.json()).html)).toBe(6)
  })
})
