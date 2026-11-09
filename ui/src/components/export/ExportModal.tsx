import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Download, Loader2, Printer } from 'lucide-react'
import { API_BASE } from '../../lib/api'
import {
  DEFAULT_PAGE, downloadExport, printExport, type ExportRequest,
} from '../../lib/exportApi'
import {
  CHAPTER_FOLDER, allChapters, appendixGroups, applyManifestOrder, chaptersOnly, defaultTitle,
  exportableFiles, formatBytes, initialSelection, manifestPathFor, orderFolderByManifest,
  parseManifestOrder, splitSelection, type ExportableFile,
} from '../../lib/exportSelection'
import { workspaceDisplayName } from '../../lib/workspaceName'
import { useEditorStore } from '../../stores/editorStore'
import type { ExportStart } from '../../stores/exportStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { toast } from '../../stores/toastStore'
import { ExportFileList } from './ExportFileList'
import type { ExportSettings } from './exportModel'
import { ExportOptions, FormatPicker } from './ExportOptions'
import { useExportEstimate } from './useExportEstimate'

const LARGE_EXPORT_BYTES = 20 * 1024 * 1024

interface Props {
  /** One file (sidebar right-click) or the whole project (all chapters). */
  start: ExportStart
  onClose: () => void
  /** Flush the open document's pending save; false aborts the export. */
  onBeforeExport: () => Promise<boolean>
}

/** Chapters → `files`; other files → `appendix`, kept grouped by folder. */
function toRequest(selection: string[], files: ExportableFile[], s: ExportSettings): ExportRequest {
  const { chapters, appendix } = splitSelection(selection, files)
  return {
    files: chapters,
    appendix: chapters.length ? appendixGroups(appendix).flatMap((g) => g.paths) : appendix,
    format: s.format,
    title: s.title.trim(),
    keep_margin_syntax: s.keepMarginSyntax,
    separator: s.format === 'markdown' && s.separator === 'page_break' ? 'rule' : s.separator,
    toc: s.toc,
    cover: s.cover,
    paragraphs: s.paragraphs,
    language: s.language.trim(),
    page: s.page,
  }
}

/** Title from the body (chapters, else the other files): one file's name,
 *  or the project's name when there are several. */
function titleFor(selection: string[], files: ExportableFile[], projectName: string): string {
  const { chapters, appendix } = splitSelection(selection, files)
  return defaultTitle(chapters.length ? chapters : appendix, projectName)
}

/** The book's starting language: the browser's, which the backend validates. */
function browserLanguage(): string {
  return (typeof navigator !== 'undefined' && navigator.language) || 'en'
}

function startSelection(start: ExportStart, files: ExportableFile[]): string[] {
  return start.kind === 'file' ? initialSelection(files, start.path) : allChapters(files)
}

/** A project export starts with every chapter in CHAPTERS.md order — unless
 *  the user has already changed the selection by the time the manifest arrives. */
function useManifestStartOrder(start: ExportStart, files: ExportableFile[],
  setSelection: (fn: (s: string[]) => string[]) => void, userChanged: { current: boolean }) {
  useEffect(() => {
    const manifest = manifestPathFor(CHAPTER_FOLDER)
    if (start.kind !== 'project' || !files.some((f) => f.path === manifest)) return
    let cancelled = false
    readManifestOrder(CHAPTER_FOLDER)
      .then((order) => {
        if (cancelled || userChanged.current) return
        setSelection((s) => applyManifestOrder(s, CHAPTER_FOLDER, order))
      })
      .catch((err: unknown) => console.warn('Could not read the chapter order:', err))
    return () => { cancelled = true }
    // Once per opening: later file-list refreshes must not reorder the user's picks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}

function reportWarnings(warnings: string[]): void {
  if (warnings.length === 0) return
  const head = warnings.slice(0, 2).join('; ')
  const more = warnings.length > 2 ? ` (+${warnings.length - 2} more)` : ''
  toast.info(`${head}${more}`)
}

async function readManifestOrder(folder: string): Promise<string[]> {
  const path = manifestPathFor(folder)
  if (!path) return []
  const res = await fetch(`${API_BASE}/api/workspace/files/${encodeURIComponent(path)}`, {
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`Could not read ${path}`)
  const data = await res.json()
  return parseManifestOrder(String(data?.content ?? ''))
}

function useEscape(onClose: () => void, onCancel: () => void, busy: boolean) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (busy) {
        onCancel()
      } else {
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, false)
    return () => window.removeEventListener('keydown', onKey, false)
  }, [busy, onClose, onCancel])
}

function SizeNote({ bytes, format, warnings }: { bytes: number | null; format: ExportSettings['format']; warnings: string[] }) {
  const large = bytes !== null && bytes > LARGE_EXPORT_BYTES && format !== 'markdown'
  return (
    <div className="min-w-0 text-[11px] text-[var(--text-muted)] flex items-center gap-1.5">
      {(large || warnings.length > 0) && <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-[var(--accent-brown)]" />}
      <span className="truncate" title={warnings.join('\n')}>
        {bytes !== null && `About ${formatBytes(bytes)}`}
        {large && ' — large images make this slow to open on phones'}
        {warnings.length > 0 && `${bytes !== null ? ' · ' : ''}${warnings.length} image${warnings.length === 1 ? '' : 's'} missing`}
      </span>
    </div>
  )
}

export function ExportModal({ start, onClose, onBeforeExport }: Props) {
  const openedFiles = useEditorStore((s) => s.openedFiles)
  const projectName = workspaceDisplayName(useSettingsStore((s) => s.settings))
  const files = useMemo(() => exportableFiles(openedFiles), [openedFiles])
  const [selection, setSelection] = useState<string[]>(() => startSelection(start, files))
  const [showAppendices, setShowAppendices] = useState(
    () => (start.kind === 'file' && files.some((f) => f.path === start.path && !f.isChapter)) ||
          (start.kind === 'project' && files.every((f) => !f.isChapter)))
  const [settings, setSettings] = useState<ExportSettings>(() => ({
    format: 'epub', title: titleFor(startSelection(start, files), files, projectName), separator: 'page_break',
    toc: 'chapters', keepMarginSyntax: false, cover: false, paragraphs: 'spaced',
    language: browserLanguage(), page: DEFAULT_PAGE,
  }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const titleTouched = useRef(false)
  const selectionChanged = useRef(false)
  const exportAbort = useRef<AbortController | null>(null)

  const request = useMemo(() => toRequest(selection, files, settings), [selection, files, settings])
  const estimate = useExportEstimate(selection.length ? request : null)
  const handleCancel = useCallback(() => {
    if (busy) {
      exportAbort.current?.abort()
    } else {
      onClose()
    }
  }, [busy, onClose])
  useEscape(onClose, handleCancel, busy)
  useManifestStartOrder(start, files, setSelection, selectionChanged)
  useEffect(() => () => exportAbort.current?.abort(), [])

  const changeSelection = useCallback((next: string[]) => {
    selectionChanged.current = true
    setSelection(next)
    if (!titleTouched.current) setSettings((s) => ({ ...s, title: titleFor(next, files, projectName) }))
  }, [files, projectName])

  const changeShowAppendices = useCallback((show: boolean) => {
    setShowAppendices(show)
    if (!show) changeSelection(chaptersOnly(selection, files))
  }, [changeSelection, files, selection])

  const changeSettings = useCallback((patch: Partial<ExportSettings>) => {
    if (patch.title !== undefined) titleTouched.current = true
    setSettings((s) => ({ ...s, ...patch }))
  }, [])

  const orderByManifest = useCallback(async (folder: string) => {
    try {
      const order = await readManifestOrder(folder)
      changeSelection(orderFolderByManifest(selection, files, folder, order))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read the chapter order')
    }
  }, [changeSelection, files, selection])

  const runExport = useCallback(async () => {
    if (selection.length === 0 || busy) return
    setBusy(true)
    setError(null)
    exportAbort.current = new AbortController()
    try {
      if (!(await onBeforeExport())) {
        setError('The open document could not be saved, so nothing was exported.')
        return
      }
      if (request.format === 'pdf') {
        reportWarnings(await printExport(request, exportAbort.current.signal))
      } else {
        const { filename, warnings } = await downloadExport(request, exportAbort.current.signal)
        toast.success(`Exported ${filename}`)
        reportWarnings(warnings)
      }
      onClose()
    } catch (err) {
      if (!exportAbort.current?.signal.aborted) setError(err instanceof Error ? err.message : 'Export failed')
    } finally {
      setBusy(false)
    }
  }, [busy, onBeforeExport, onClose, request, selection.length])

  const ActionIcon = settings.format === 'pdf' ? Printer : Download
  return createPortal(
    <div
      className="fixed inset-0 z-[10006] flex items-center justify-center p-3 sm:p-4 bg-black/50 backdrop-blur-[2px] animate-fade-in"
      onMouseDown={(e) => { if (e.target === e.currentTarget) handleCancel() }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="export-heading" data-testid="export-modal"
        className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-lg shadow-xl max-w-2xl w-full max-h-[92vh] overflow-y-auto p-4 sm:p-5 space-y-4 text-[var(--text)]">
        <div className="space-y-0.5">
          <h3 id="export-heading" className="text-sm font-semibold text-[var(--text-heading)]">Export</h3>
          <p className="text-xs text-[var(--text-secondary)]">Combine files into one document. Only images the files use are included.</p>
        </div>
        <FormatPicker value={settings.format} onChange={(format) => changeSettings({ format })} />
        <ExportFileList files={files} selection={selection} onChange={changeSelection} onManifestOrder={orderByManifest}
          showAppendices={showAppendices} onShowAppendices={changeShowAppendices} />
        <ExportOptions settings={settings} onChange={changeSettings} />
        {error && <p role="alert" className="text-[11px] text-[var(--danger)] font-medium">{error}</p>}
        <form onSubmit={(e) => { e.preventDefault(); void runExport() }}
          className="flex items-center justify-between gap-3 pt-3 border-t border-[var(--border-subtle)]">
          <SizeNote bytes={estimate.bytes} format={settings.format} warnings={estimate.warnings} />
          <div className="flex items-center gap-2 shrink-0">
            <button type="button" onClick={handleCancel}
              className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] transition-colors cursor-pointer">
              {busy ? 'Cancel Export' : 'Cancel'}
            </button>
            <button type="submit" disabled={busy || selection.length === 0}
              className="px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--accent-brown)] hover:opacity-90 text-[var(--text-inverse)] transition-all cursor-pointer flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed">
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ActionIcon className="w-3.5 h-3.5" />}
              <span>{settings.format === 'pdf' ? 'Print…' : 'Export'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}
