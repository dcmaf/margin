import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_PAGE, downloadExport, filenameFromDisposition, parseWarnings, printHtml,
  type ExportRequest,
} from '../exportApi'

const req: ExportRequest = {
  files: ['chapters/a.md'], appendix: [], format: 'html', title: 'T', keep_margin_syntax: false,
  separator: 'page_break', toc: 'chapters', cover: false, paragraphs: 'spaced', language: 'en', page: DEFAULT_PAGE,
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('header parsing', () => {
  it('prefers the RFC 5987 filename', () => {
    expect(filenameFromDisposition(
      `attachment; filename="_n_code.zip"; filename*=UTF-8''%C3%BCn%C3%AFcode.zip`, 'x')).toBe('ünïcode.zip')
    expect(filenameFromDisposition('attachment; filename="book.html"', 'x')).toBe('book.html')
    expect(filenameFromDisposition(null, 'x')).toBe('x')
    expect(filenameFromDisposition(`attachment; filename*=UTF-8''%E0%A4%A`, 'x')).toBe('x')
  })

  it('reads warnings defensively', () => {
    expect(parseWarnings('["Missing image: assets/a.png"]')).toEqual(['Missing image: assets/a.png'])
    expect(parseWarnings('not json')).toEqual([])
    expect(parseWarnings('{"a":1}')).toEqual([])
    expect(parseWarnings(null)).toEqual([])
  })
})

describe('downloadExport', () => {
  it('posts with a timeout signal and saves the blob', async () => {
    const fetchMock = vi.fn(async () => new Response('<html></html>', {
      status: 200,
      headers: {
        'Content-Disposition': 'attachment; filename="t.html"',
        'X-Export-Warnings': '["Missing image: assets/x.png"]',
      },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const created = vi.fn(() => 'blob:mock')
    Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const out = await downloadExport(req)
    expect(out).toEqual({ filename: 't.html', warnings: ['Missing image: assets/x.png'] })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/api\/export\/file$/)
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(String(init.body)).files).toEqual(['chapters/a.md'])
    expect(click).toHaveBeenCalledOnce()
    expect(document.querySelector('a')).toBeNull()
  })

  it('surfaces the API detail on failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'File not found: x.md' }), { status: 404 })))
    await expect(downloadExport(req)).rejects.toThrow('File not found: x.md')
  })
})

describe('printHtml', () => {
  it('prints from a script-less sandboxed frame and removes it afterwards', async () => {
    const done = printHtml('<p>Hi</p>')
    const frame = document.querySelector('iframe[data-export-print]') as HTMLIFrameElement
    expect(frame).not.toBeNull()
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin allow-modals')
    expect(frame.srcdoc).toBe('<p>Hi</p>')

    const win = frame.contentWindow as Window
    const print = vi.spyOn(win, 'print').mockImplementation(() => {
      win.dispatchEvent(new Event('afterprint'))
    })
    frame.dispatchEvent(new Event('load'))
    await done
    expect(print).toHaveBeenCalledOnce()
    expect(document.querySelector('iframe')).toBeNull()
  })

  it('names the PDF after the export: the page title is the export title while printing, then restored', async () => {
    document.title = 'Margin app'
    const done = printHtml('<p>Hi</p>', 'Performance of Innocence')
    const frame = document.querySelector('iframe[data-export-print]') as HTMLIFrameElement
    const win = frame.contentWindow as Window
    let titleDuringPrint = ''
    vi.spyOn(win, 'print').mockImplementation(() => {
      titleDuringPrint = document.title
      win.dispatchEvent(new Event('afterprint'))
    })
    frame.dispatchEvent(new Event('load'))
    await done
    expect(titleDuringPrint).toBe('Performance of Innocence')
    expect(document.title).toBe('Margin app')
  })

  it('leaves the page title alone when no title is given', async () => {
    document.title = 'Margin app'
    const done = printHtml('<p>Hi</p>', '  ')
    const frame = document.querySelector('iframe[data-export-print]') as HTMLIFrameElement
    const win = frame.contentWindow as Window
    let titleDuringPrint = ''
    vi.spyOn(win, 'print').mockImplementation(() => {
      titleDuringPrint = document.title
      win.dispatchEvent(new Event('afterprint'))
    })
    frame.dispatchEvent(new Event('load'))
    await done
    expect(titleDuringPrint).toBe('Margin app')
  })

  it('rejects and cleans up if printing throws', async () => {
    const done = printHtml('<p>Error</p>', 'Doomed')
    const frame = document.querySelector('iframe[data-export-print]') as HTMLIFrameElement
    const win = frame.contentWindow as Window
    vi.spyOn(win, 'print').mockImplementation(() => {
      throw new Error('Print error')
    })
    frame.dispatchEvent(new Event('load'))
    await expect(done).rejects.toThrow('Print error')
    expect(document.querySelector('iframe')).toBeNull()
    expect(document.title).not.toBe('Doomed')
  })
})
