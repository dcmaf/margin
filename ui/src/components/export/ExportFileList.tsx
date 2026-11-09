import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { ArrowDown, ArrowUp, ListOrdered, ListPlus, X } from 'lucide-react'
import type { ExportableFile } from '../../lib/exportSelection'
import {
  appendixGroups, manifestPathFor, moveFile, peersIn, selectFolder, splitSelection, toggleFile,
  visibleFiles,
} from '../../lib/exportSelection'
import { Check } from './exportUi'

interface Props {
  files: ExportableFile[]
  selection: string[]
  onChange: (selection: string[]) => void
  /** Sort the selected files of `folder` by its manifest (CHAPTERS.md …). */
  onManifestOrder: (folder: string) => void
  showAppendices: boolean
  onShowAppendices: (show: boolean) => void
}

const iconBtn =
  'p-1 rounded-[5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors'
const sectionLabel = 'text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]'

function groupByFolder(files: ExportableFile[]): Array<[string, ExportableFile[]]> {
  const groups = new Map<string, ExportableFile[]>()
  for (const f of files) groups.set(f.folder, [...(groups.get(f.folder) ?? []), f])
  return [...groups.entries()]
}

function FolderGroup({ folder, files, selection, onChange, onManifestOrder, hasManifest }: {
  folder: string; files: ExportableFile[]; selection: string[]; hasManifest: boolean
  onChange: Props['onChange']; onManifestOrder: Props['onManifestOrder']
}) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2 px-1 pt-2 pb-1">
        <span className={`${sectionLabel} truncate`}>{folder || 'Workspace root'}</span>
        <div className="flex items-center gap-0.5 shrink-0">
          {hasManifest && (
            <button type="button" className={iconBtn} title={`Use ${manifestPathFor(folder)} order`}
              aria-label={`Use chapter order for ${folder}`} onClick={() => onManifestOrder(folder)}>
              <ListOrdered className="w-3.5 h-3.5" />
            </button>
          )}
          <button type="button" className={iconBtn} title={`Add all of ${folder || 'root'}`}
            aria-label={`Add all files in ${folder || 'root'}`}
            onClick={() => onChange(selectFolder(selection, files, folder))}>
            <ListPlus className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      {files.map((f) => (
        <label key={f.path} className="flex items-center gap-2 px-1.5 py-1 rounded-[5px] text-xs hover:bg-[var(--bg-hover)] cursor-pointer">
          <input type="checkbox" className="accent-[var(--accent-brown)] cursor-pointer"
            checked={selection.includes(f.path)} onChange={() => onChange(toggleFile(selection, f.path))} />
          <span className={`truncate ${f.isManifest ? 'text-[var(--text-muted)]' : 'text-[var(--text)]'}`}>{f.name}</span>
        </label>
      ))}
    </div>
  )
}

type MoveDelta = -1 | 1
/**
 * The last move made from a row (arrow or Alt+↑/↓), so focus can follow the
 * row. `seq` makes each move a new value. Toolbar moves don't set it: their
 * buttons stay put and keep focus by themselves.
 */
interface LastMove { path: string; delta: MoveDelta; seq: number }
type Peers = (p: string) => boolean

interface RowProps {
  selection: string[]; names: Map<string, string>; active: string | null
  onChange: Props['onChange']; onSelect: (path: string) => void
  onMove: (path: string, delta: MoveDelta, peers: Peers, fromRow?: boolean) => void
}

function OrderRows({ paths, selection, onChange, onSelect, onMove, names, active }: RowProps & { paths: string[] }) {
  // Arrows move within this list only, so an enabled arrow always moves something.
  const peers = peersIn(paths)
  const onKeyDown = (path: string) => (e: KeyboardEvent) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
    e.preventDefault()
    onMove(path, e.key === 'ArrowUp' ? -1 : 1, peers, true)
  }
  return (
    <>
      {paths.map((path, i) => (
        <li key={path} data-path={path} tabIndex={-1} onKeyDown={onKeyDown(path)} onClick={() => onSelect(path)}
          aria-current={path === active ? 'true' : undefined}
          className={`flex items-center gap-1.5 pl-1.5 pr-0.5 py-0.5 rounded-[5px] text-xs cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-brown)] ${path === active
            ? 'bg-[var(--bg-selected)]' : 'hover:bg-[var(--bg-hover)]'}`}>
          <span className="w-4 text-right text-[10px] text-[var(--text-muted)] tabular-nums shrink-0">{i + 1}</span>
          <span className={`flex-1 truncate ${path === active ? 'text-[var(--text-heading)] font-medium' : 'text-[var(--text)]'}`}
            title={path}>{names.get(path) ?? path}</span>
          <button type="button" className={iconBtn} disabled={i === 0} aria-label={`Move ${path} up`}
            data-move="up" title="Move up (Alt+↑)" onClick={() => onMove(path, -1, peers, true)}><ArrowUp className="w-3 h-3" /></button>
          <button type="button" className={iconBtn} disabled={i === paths.length - 1} aria-label={`Move ${path} down`}
            data-move="down" title="Move down (Alt+↓)" onClick={() => onMove(path, 1, peers, true)}><ArrowDown className="w-3 h-3" /></button>
          <button type="button" className={iconBtn} aria-label={`Remove ${path}`}
            onClick={() => onChange(toggleFile(selection, path))}><X className="w-3 h-3" /></button>
        </li>
      ))}
    </>
  )
}

/**
 * After a move, put focus back on the moved row's same arrow so repeated
 * clicks / Enter keep moving it; at the top or bottom (arrow now disabled)
 * focus the row itself so Alt+↑/↓ still work. Also keeps it scrolled into view.
 */
function useFocusAfterMove(root: RefObject<HTMLElement | null>, last: LastMove | null) {
  useLayoutEffect(() => {
    if (!last || !root.current) return
    const row = root.current.querySelector<HTMLElement>(`li[data-path="${CSS.escape(last.path)}"]`)
    if (!row) return
    const arrow = row.querySelector<HTMLButtonElement>(`[data-move="${last.delta < 0 ? 'up' : 'down'}"]`)
    const target = arrow && !arrow.disabled ? arrow : row
    target.focus({ preventScroll: true })
    row.scrollIntoView?.({ block: 'nearest' })
  }, [root, last])
}

/**
 * Moves the selected row. Pinned to the top of the order pane so its buttons
 * stay under the pointer: repeated clicks keep moving the same file, unlike
 * the per-row arrows, which travel with their row.
 */
function SelectedBar({ path, name, index, count, onMove }: {
  path: string; name: string; index: number; count: number; onMove: (delta: MoveDelta) => void
}) {
  return (
    <div className="sticky -top-1.5 z-10 -mx-1.5 -mt-1.5 mb-1 px-1.5 py-1 flex items-center gap-1.5 bg-[var(--bg-elevated)] border-b border-[var(--border-subtle)] text-xs"
      data-testid="export-selected-bar">
      <span className="flex-1 truncate text-[var(--text-secondary)]" title={path}>
        <span className="text-[var(--text-muted)]">Selected:</span> {name}
      </span>
      <button type="button" className={iconBtn} disabled={index === 0} aria-label="Move selected file up"
        title="Move selected file up" onClick={() => onMove(-1)}><ArrowUp className="w-3.5 h-3.5" /></button>
      <button type="button" className={iconBtn} disabled={index === count - 1} aria-label="Move selected file down"
        title="Move selected file down" onClick={() => onMove(1)}><ArrowDown className="w-3.5 h-3.5" /></button>
    </div>
  )
}

/** Chapters first, then each appendix under its generated divider name. */
function OrderList({ selection, onChange, names, files }: {
  selection: string[]; onChange: Props['onChange']; names: Map<string, string>; files: ExportableFile[]
}) {
  const listRef = useRef<HTMLOListElement>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [last, setLast] = useState<LastMove | null>(null)
  useFocusAfterMove(listRef, last)
  const onMove: RowProps['onMove'] = (path, delta, peers, fromRow = false) => {
    const next = moveFile(selection, path, delta, peers)
    if (next === selection) return
    onChange(next)
    setSelected(path)
    if (fromRow) setLast((prev) => ({ path, delta, seq: (prev?.seq ?? 0) + 1 }))
  }
  if (selection.length === 0) {
    return <p className="px-2 py-6 text-center text-xs text-[var(--text-muted)]">Tick files to add them here.</p>
  }
  const { chapters, appendix } = splitSelection(selection, files)
  // With no chapters, the other files are the content: no divider pages.
  const groups = chapters.length ? appendixGroups(appendix) : []
  const body = chapters.length ? chapters : appendix
  const active = selected && selection.includes(selected) ? selected : null
  // The list the selected file moves within (chapters, or its own appendix).
  const own = active ? [body, ...groups.map((g) => g.paths)].find((l) => l.includes(active)) ?? null : null
  const rowProps = { selection, onChange, onSelect: setSelected, onMove, names, active }
  return (
    <>
      {active && own && (
        <SelectedBar path={active} name={names.get(active) ?? active} index={own.indexOf(active)} count={own.length}
          onMove={(delta) => onMove(active, delta, peersIn(own))} />
      )}
      <ol ref={listRef} className="space-y-0.5" aria-label="Export order">
        <OrderRows paths={body} {...rowProps} />
        {groups.map((g) => (
          <li key={g.label} aria-label={`${g.label}: ${g.title}`}>
            <div className={`${sectionLabel} px-1.5 pt-2.5 pb-1`}>{g.label} · {g.title}</div>
            <ol className="space-y-0.5"><OrderRows paths={g.paths} {...rowProps} /></ol>
          </li>
        ))}
      </ol>
    </>
  )
}

/** Pick files (left) and set their order (right); stacks on narrow screens. */
export function ExportFileList({ files, selection, onChange, onManifestOrder, showAppendices, onShowAppendices }: Props) {
  const shown = useMemo(() => visibleFiles(files, showAppendices), [files, showAppendices])
  const groups = useMemo(() => groupByFolder(shown), [shown])
  const names = useMemo(() => new Map(files.map((f) => [f.path, f.name])), [files])
  const manifests = useMemo(() => new Set(files.filter((f) => f.isManifest).map((f) => f.path)), [files])
  const pane = 'border border-[var(--border-subtle)] rounded-[8px] p-1.5 overflow-y-auto max-h-56 sm:max-h-64'

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="min-w-0">
          <div className="text-[11px] font-medium text-[var(--text-secondary)] mb-1">{showAppendices ? 'Files' : 'Chapters'}</div>
          <div className={pane} data-testid="export-file-picker">
            {groups.length === 0 && (
              <p className="px-2 py-6 text-center text-xs text-[var(--text-muted)]">No chapters in this workspace.</p>
            )}
            {groups.map(([folder, items]) => (
              <FolderGroup key={folder} folder={folder} files={items} selection={selection}
                onChange={onChange} onManifestOrder={onManifestOrder}
                hasManifest={manifests.has(manifestPathFor(folder) ?? '')} />
            ))}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            Order {selection.length > 0 && <span className="text-[var(--text-muted)]">· {selection.length}</span>}
          </div>
          <div className={pane}>
            <OrderList selection={selection} onChange={onChange} names={names} files={files} />
          </div>
        </div>
      </div>
      <Check label="Include other files as appendices (characters, styles, notes…)"
        checked={showAppendices} onChange={onShowAppendices} />
    </div>
  )
}
