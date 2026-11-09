import { API_BASE } from './api'

export type ExportFormat = 'epub' | 'html' | 'pdf' | 'markdown'
export type ExportSeparator = 'page_break' | 'rule' | 'none'
export type ExportToc = 'off' | 'chapters' | 'sections'
/** EPUB paragraphs: gap + no indent, book-style indent, or the reading app's own. */
export type ParagraphStyle = 'spaced' | 'indented' | 'reader'

export interface PageOptions {
  size: 'auto' | 'letter' | 'a4' | 'a5' | '6x9'
  numbers: 'off' | 'center' | 'right'
  number_format: 'page' | 'page_of'
  title_page: boolean
  running_header: boolean
}

export interface ExportRequest {
  /** Chapters, in reading order. */
  files: string[]
  /** Other files; the backend groups them by folder into lettered appendices. */
  appendix: string[]
  format: ExportFormat
  title: string
  keep_margin_syntax: boolean
  separator: ExportSeparator
  toc: ExportToc
  cover: boolean
  paragraphs: ParagraphStyle
  /** BCP 47 language tag; the backend falls back to "en" if invalid. */
  language: string
  page: PageOptions
}

export interface ExportOutcome {
  filename: string
  warnings: string[]
}

export const DEFAULT_PAGE: PageOptions = {
  size: 'auto',
  numbers: 'center',
  number_format: 'page',
  title_page: true,
  running_header: false,
}

const EXPORT_TIMEOUT_MS = 60000
// Fallback removal if the browser never fires `afterprint`.
const PRINT_CLEANUP_MS = 10 * 60 * 1000
const BLOB_REVOKE_TIMEOUT_MS = 10000

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function detailOr(res: Response, fallback: string): Promise<string> {
  try {
    const data = await res.json()
    if (typeof data?.detail === 'string') return data.detail
  } catch {
    // Not JSON (proxy page, empty body): use the fallback message.
  }
  return fallback
}

async function post(path: string, req: ExportRequest, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(`${API_BASE}/api/export/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
    signal: withTimeout(signal, EXPORT_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(await detailOr(res, 'Export failed'))
  return res
}

/** The download name from Content-Disposition (RFC 5987 form preferred). */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (star) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      // Malformed percent-encoding: fall through to the plain filename.
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header)
  return plain ? plain[1] : fallback
}

export function parseWarnings(header: string | null): string[] {
  if (!header) return []
  try {
    const parsed: unknown = JSON.parse(header)
    return Array.isArray(parsed) ? parsed.filter((w): w is string => typeof w === 'string') : []
  } catch {
    return []
  }
}

function saveBlob(blob: Blob, filename: string, doc: Document = document): void {
  const url = URL.createObjectURL(blob)
  const a = doc.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  doc.body.appendChild(a)
  a.click()
  a.remove()
  // Revoke after the download manager has started spooling the blob.
  setTimeout(() => URL.revokeObjectURL(url), BLOB_REVOKE_TIMEOUT_MS)
}

export async function downloadExport(req: ExportRequest, signal?: AbortSignal): Promise<ExportOutcome> {
  const res = await post('file', req, signal)
  const filename = filenameFromDisposition(res.headers.get('Content-Disposition'), 'export')
  const warnings = parseWarnings(res.headers.get('X-Export-Warnings'))
  saveBlob(await res.blob(), filename)
  return { filename, warnings }
}

export async function estimateExport(req: ExportRequest, signal?: AbortSignal): Promise<{ bytes: number; warnings: string[] }> {
  const res = await post('estimate', req, signal)
  const data = await res.json()
  return { bytes: Number(data?.bytes) || 0, warnings: Array.isArray(data?.warnings) ? data.warnings : [] }
}

export async function fetchPrintHtml(req: ExportRequest, signal?: AbortSignal): Promise<{ html: string; title: string; warnings: string[] }> {
  const res = await post('print', req, signal)
  const data = await res.json()
  if (typeof data?.html !== 'string') throw new Error('Export failed')
  return { html: data.html, title: String(data.title ?? ''), warnings: Array.isArray(data.warnings) ? data.warnings : [] }
}

/**
 * Open the browser print dialog for `html` via a hidden iframe. The frame is
 * sandboxed without `allow-scripts`, so exported content can never run code;
 * `allow-same-origin` lets us call print() on it and `allow-modals` permits
 * the dialog. Resolves once the frame is removed again.
 *
 * Chrome names the saved PDF (and sets its Title metadata) from the top-level
 * page's title, not the printed frame's, so `title` replaces the app's title
 * while the dialog is open and the original is put back afterwards.
 */
export function printHtml(html: string, title = '', doc: Document = document): Promise<void> {
  return new Promise((resolve, reject) => {
    const appTitle = doc.title
    const frame = doc.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
    frame.setAttribute('aria-hidden', 'true')
    frame.setAttribute('data-export-print', '')
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden'
    let fallback: ReturnType<typeof setTimeout> | undefined
    const teardown = () => {
      if (fallback !== undefined) clearTimeout(fallback)
      frame.contentWindow?.removeEventListener('afterprint', onAfterPrint)
      frame.remove()
      doc.title = appTitle
    }
    const onAfterPrint = () => {
      teardown()
      resolve()
    }
    frame.addEventListener('load', () => {
      const win = frame.contentWindow
      if (!win) {
        teardown()
        reject(new Error('Could not open the print preview'))
        return
      }
      win.addEventListener('afterprint', onAfterPrint)
      fallback = setTimeout(onAfterPrint, PRINT_CLEANUP_MS)
      if (title.trim()) doc.title = title.trim()
      try {
        win.focus()
        win.print()
      } catch (err) {
        teardown()
        reject(err)
      }
    }, { once: true })
    frame.srcdoc = html
    doc.body.appendChild(frame)
  })
}

export async function printExport(req: ExportRequest, signal?: AbortSignal): Promise<string[]> {
  const { html, title, warnings } = await fetchPrintHtml(req, signal)
  // Don't await the dialog: callers can close their UI while it is open.
  printHtml(html, title || 'Untitled').catch((err: unknown) => console.error('Print export failed:', err))
  return warnings
}
