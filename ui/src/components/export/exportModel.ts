import type {
  ExportFormat, ExportSeparator, ExportToc, PageOptions, ParagraphStyle,
} from '../../lib/exportApi'

export interface ExportSettings {
  format: ExportFormat
  title: string
  separator: ExportSeparator
  toc: ExportToc
  keepMarginSyntax: boolean
  cover: boolean
  paragraphs: ParagraphStyle
  /** Book language tag (e.g. "en-US"), sent as HTML lang / EPUB dc:language. */
  language: string
  page: PageOptions
}

export const FORMATS: ReadonlyArray<{ id: ExportFormat; label: string; hint: string }> = [
  { id: 'epub', label: 'EPUB', hint: 'Best for phones and e-readers' },
  { id: 'html', label: 'HTML', hint: 'Opens in any browser, works on phones' },
  { id: 'pdf', label: 'Print / PDF', hint: 'Opens the print dialog: print on paper, or save as PDF' },
  { id: 'markdown', label: 'Markdown', hint: 'Plain text, plus the images it uses' },
]

/** Chromium is the only engine that renders CSS page-margin boxes. */
export function supportsPageMarginBoxes(nav: Navigator = navigator): boolean {
  const brands = (nav as Navigator & { userAgentData?: { brands?: Array<{ brand: string }> } })
    .userAgentData?.brands
  if (brands) return brands.some((b) => /chromium/i.test(b.brand))
  return /\b(Chrome|Chromium|Edg)\//.test(nav.userAgent)
}
