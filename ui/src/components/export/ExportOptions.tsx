import type { ExportFormat, PageOptions } from '../../lib/exportApi'
import { FORMATS, supportsPageMarginBoxes, type ExportSettings } from './exportModel'
import { Check, Field, Select, inputClass } from './exportUi'

const TOC_OPTIONS = [['off', 'None'], ['chapters', 'Chapters'], ['sections', 'Chapters + sections']] as const
const SIZE_OPTIONS = [['auto', 'Browser default'], ['letter', 'Letter'], ['a4', 'A4'], ['a5', 'A5'], ['6x9', '6 × 9 in']] as const
const NUMBER_OPTIONS = [['off', 'Off'], ['center', 'Bottom center'], ['right', 'Bottom right']] as const
const PARAGRAPH_OPTIONS = [
  ['spaced', 'Spaced, no indent'], ['indented', 'Indented, no gap'], ['reader', 'Reading app’s default'],
] as const
const NUMBER_FORMATS =[['page', '3'], ['page_of', '3 of 12']] as const

function separatorOptions(format: ExportFormat) {
  return format === 'markdown'
    ? ([['rule', 'Horizontal rule'], ['none', 'Blank line']] as const)
    : ([['page_break', 'New page'], ['rule', 'Horizontal rule'], ['none', 'Nothing']] as const)
}

export function FormatPicker({ value, onChange }: { value: ExportFormat; onChange: (f: ExportFormat) => void }) {
  const hint = FORMATS.find((f) => f.id === value)?.hint
  return (
    <div className="space-y-1">
      <div role="radiogroup" aria-label="Format" className="grid grid-cols-4 gap-1 p-0.5 rounded-[8px] bg-[var(--bg)] border border-[var(--border-subtle)]">
        {FORMATS.map((f) => (
          <button key={f.id} type="button" role="radio" aria-checked={value === f.id}
            onClick={() => onChange(f.id)}
            className={`py-1.5 rounded-[6px] text-xs font-medium transition-colors cursor-pointer ${value === f.id
              ? 'bg-[var(--bg-elevated)] text-[var(--text-heading)] shadow-sm border border-[var(--border-subtle)]'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-heading)] border border-transparent'}`}>
            {f.label}
          </button>
        ))}
      </div>
      <p className="text-[11px] text-[var(--text-muted)] px-0.5">{hint}</p>
    </div>
  )
}

function PageFields({ page, onPage }: { page: PageOptions; onPage: (p: Partial<PageOptions>) => void }) {
  const marginBoxes = supportsPageMarginBoxes()
  return (
    <div className="space-y-2.5 pt-1">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <Field label="Paper" htmlFor="export-size">
          <Select id="export-size" value={page.size} options={SIZE_OPTIONS} onChange={(size) => onPage({ size })} />
        </Field>
        <Field label="Page numbers" htmlFor="export-numbers">
          <Select id="export-numbers" value={page.numbers} options={NUMBER_OPTIONS} onChange={(numbers) => onPage({ numbers })} />
        </Field>
        <Field label="Number style" htmlFor="export-number-format">
          <Select id="export-number-format" value={page.number_format} options={NUMBER_FORMATS}
            onChange={(number_format) => onPage({ number_format })} />
        </Field>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        <Check label="Title page" checked={page.title_page} onChange={(title_page) => onPage({ title_page })} />
        <Check label="Title in page header" checked={page.running_header} onChange={(running_header) => onPage({ running_header })} />
      </div>
      <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        {marginBoxes
          ? 'In the print dialog, choose “Save as PDF” and turn off “Headers and footers” so they don’t overlap the page numbers.'
          : 'This browser doesn’t draw custom page numbers or headers. Use its own “Headers and footers” print option instead, or export from Chrome or Edge.'}
      </p>
    </div>
  )
}

export function ExportOptions({ settings, onChange }: {
  settings: ExportSettings; onChange: (s: Partial<ExportSettings>) => void
}) {
  const { format } = settings
  const showSeparator = format !== 'epub'
  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div className="sm:col-span-1">
          <Field label="Title" htmlFor="export-title">
            <input id="export-title" className={inputClass} value={settings.title} maxLength={200}
              placeholder="Untitled" onChange={(e) => onChange({ title: e.target.value })} />
          </Field>
        </div>
        {showSeparator && (
          <Field label="Between files" htmlFor="export-separator">
            <Select id="export-separator"
              value={format === 'markdown' && settings.separator === 'page_break' ? 'rule' : settings.separator}
              options={separatorOptions(format)} onChange={(separator) => onChange({ separator })} />
          </Field>
        )}
        {format !== 'markdown' && (
          <Field label="Contents" htmlFor="export-toc">
            <Select id="export-toc" value={settings.toc} options={TOC_OPTIONS} onChange={(toc) => onChange({ toc })} />
          </Field>
        )}
      </div>
      {format === 'markdown' && (
        <Check label="Keep Margin image syntax (sizes and alignment, for re-importing into Margin)"
          checked={settings.keepMarginSyntax} onChange={(keepMarginSyntax) => onChange({ keepMarginSyntax })} />
      )}
      {format === 'epub' && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
          <Field label="Paragraphs" htmlFor="export-paragraphs">
            <Select id="export-paragraphs" value={settings.paragraphs} options={PARAGRAPH_OPTIONS}
              onChange={(paragraphs) => onChange({ paragraphs })} />
          </Field>
          <Field label="Language" htmlFor="export-language">
            <input id="export-language" className={inputClass} value={settings.language} maxLength={35}
              placeholder="en" title="Language code, e.g. en, en-GB, fr, de"
              onChange={(e) => onChange({ language: e.target.value })} />
          </Field>
          <div className="pb-1.5">
            <Check label="Use the first image as the cover" checked={settings.cover} onChange={(cover) => onChange({ cover })} />
          </div>
        </div>
      )}
      {format === 'pdf' && (
        <PageFields page={settings.page} onPage={(p) => onChange({ page: { ...settings.page, ...p } })} />
      )}
    </div>
  )
}
