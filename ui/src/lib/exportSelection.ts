/**
 * Pure helpers for the Export dialog's file list: which workspace files can
 * be exported, the ordered selection, and ordering by a folder manifest
 * (e.g. chapters/CHAPTERS.md). No React, no DOM.
 *
 * Chapters (non-manifest files in `chapters/` or a folder inside it, such
 * as `chapters/part-1/`) are the export's body. Any
 * other file is an appendix; appendices are grouped by folder, lettered in
 * the order each folder first appears (mirrors the backend's load_plan).
 */
import { isManifestPath } from './manifestValidator'

export const CHAPTER_FOLDER = 'chapters'

export interface ExportableFile {
  path: string
  name: string
  folder: string
  isManifest: boolean
  isChapter: boolean
}

export interface AppendixGroup {
  label: string
  title: string
  paths: string[]
}

interface FileLike {
  path: string
  name?: string
  deleted?: boolean
}

function folderOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i === -1 ? '' : path.slice(0, i)
}

function isChapterFolder(folder: string): boolean {
  return folder === CHAPTER_FOLDER || folder.startsWith(`${CHAPTER_FOLDER}/`)
}

/** Workspace Markdown files that can be exported, grouped by folder order. */
export function exportableFiles(files: FileLike[]): ExportableFile[] {
  return files
    .filter((f) => !f.deleted && f.path.toLowerCase().endsWith('.md') && !f.path.startsWith('prompts/'))
    .map((f) => {
      const folder = folderOf(f.path)
      const isManifest = isManifestPath(f.path)
        || f.path.toLowerCase() === manifestPathFor(folder)?.toLowerCase()
      return {
        path: f.path,
        name: f.name || f.path.split('/').pop() || f.path,
        folder,
        isManifest,
        isChapter: isChapterFolder(folder) && !isManifest,
      }
    })
    // Folder order, manifests last within their folder, then by path.
    .sort((a, b) => a.folder.localeCompare(b.folder)
      || Number(a.isManifest) - Number(b.isManifest)
      || a.path.localeCompare(b.path))
}

/** Chapters only, unless other files are shown as possible appendices. */
export function visibleFiles(files: ExportableFile[], showAppendices: boolean): ExportableFile[] {
  return showAppendices ? files : files.filter((f) => f.isChapter)
}

function chapterSet(files: ExportableFile[]): Set<string> {
  return new Set(files.filter((f) => f.isChapter).map((f) => f.path))
}

/** The selection split into body chapters and appendix files (order kept). */
export function splitSelection(selection: string[], files: ExportableFile[]): { chapters: string[]; appendix: string[] } {
  const chapters = chapterSet(files)
  return {
    chapters: selection.filter((p) => chapters.has(p)),
    appendix: selection.filter((p) => !chapters.has(p)),
  }
}

/** Drop appendix files (when the advanced option is turned off). */
export function chaptersOnly(selection: string[], files: ExportableFile[]): string[] {
  return splitSelection(selection, files).chapters
}

/** 0 → A … 25 → Z, 26 → AA. */
export function appendixLetter(index: number): string {
  let n = index + 1
  let letters = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    letters = String.fromCharCode(65 + rem) + letters
    n = Math.floor((n - 1) / 26)
  }
  return letters
}

/** Appendix files grouped by folder, in the order each folder first appears. */
export function appendixGroups(appendix: string[]): AppendixGroup[] {
  const groups = new Map<string, string[]>()
  for (const p of appendix) groups.set(folderOf(p), [...(groups.get(folderOf(p)) ?? []), p])
  return [...groups.entries()].map(([folder, paths], i) => ({
    label: `Appendix ${appendixLetter(i)}`,
    title: titleFromName(folder.split('/').pop() || '') || 'Other files',
    paths,
  }))
}

export function initialSelection(files: ExportableFile[], preselect: string | null): string[] {
  return preselect && files.some((f) => f.path === preselect) ? [preselect] : []
}

/** Add to the end, or remove. */
export function toggleFile(selection: string[], path: string): string[] {
  return selection.includes(path) ? selection.filter((p) => p !== path) : [...selection, path]
}

/**
 * Swap `path` with its previous/next peer. Peers default to every file;
 * pass `isPeer` to move only among, e.g., chapters or one appendix folder.
 */
export function moveFile(selection: string[], path: string, delta: -1 | 1,
  isPeer: (p: string) => boolean = () => true): string[] {
  const peers = selection.map((p, i) => [p, i] as const).filter(([p]) => isPeer(p) || p === path)
  const at = peers.findIndex(([p]) => p === path)
  const other = peers[at + delta]
  if (at === -1 || !other) return selection
  const next = [...selection]
  next[peers[at][1]] = other[0]
  next[other[1]] = path
  return next
}

/** Peers for moving within one displayed list (chapters, one appendix, …):
 *  exactly the paths that list shows, so every enabled arrow moves something. */
export function peersIn(paths: string[]): (p: string) => boolean {
  const shown = new Set(paths)
  return (p) => shown.has(p)
}

/** Append every non-manifest file of `folder` that isn't selected yet. */
export function selectFolder(selection: string[], files: ExportableFile[], folder: string): string[] {
  const chosen = new Set(selection)
  const added = files.filter((f) => f.folder === folder && !f.isManifest && !chosen.has(f.path))
  return [...selection, ...added.map((f) => f.path)]
}

const MANIFEST_ROW_RE = /^\s*[-*+]\s+`?([^\s`—–]+?\.md)`?(?=\s|$)/

/** File names in the order a manifest lists them (`- chapter-1.md — …`). */
export function parseManifestOrder(manifestText: string): string[] {
  const names: string[] = []
  for (const line of manifestText.replace(/\r\n?/g, '\n').split('\n')) {
    const m = MANIFEST_ROW_RE.exec(line)
    if (m && !names.includes(m[1])) names.push(m[1])
  }
  return names
}

/**
 * Reorder the selected files of `folder` to follow `order` (file names).
 * They keep the slots the folder's files already occupy; unlisted files go
 * after listed ones, and files from other folders don't move.
 */
export function applyManifestOrder(selection: string[], folder: string, order: string[]): string[] {
  const rank = (p: string) => {
    const rel = folder ? p.slice(folder.length + 1) : p
    const i = order.indexOf(rel)
    return i === -1 ? order.length : i
  }
  const inFolder = selection.filter((p) => folderOf(p) === folder)
  const sorted = [...inFolder].sort((a, b) => rank(a) - rank(b))
  let k = 0
  return selection.map((p) => (folderOf(p) === folder ? sorted[k++] : p))
}

/**
 * The "chapter order" button: sort the folder's selected files by its
 * manifest. Only when none of them is selected does it tick the whole
 * folder first, so files the user unticked are never re-added.
 */
export function orderFolderByManifest(selection: string[], files: ExportableFile[],
  folder: string, order: string[]): string[] {
  const hasAny = selection.some((p) => folderOf(p) === folder)
  return applyManifestOrder(hasAny ? selection : selectFolder(selection, files, folder), folder, order)
}

export function manifestPathFor(folder: string): string | null {
  return folder ? `${folder}/${folder.split('/').pop()!.toUpperCase()}.md` : null
}

/**
 * A display title from a file name, matching the backend's title_from_name:
 * a name without whitespace ("the-storm") uses hyphens and underscores as
 * word separators; one that already has spaces ("Jean-Luc returns") keeps
 * them. Only the first letter is capitalized.
 */
export function titleFromName(name: string): string {
  let words = name.replace(/\.md$/i, '').trim()
  if (!/\s/.test(words)) words = words.replace(/[-_]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : ''
}

/** A starting title: one file's name, or the project's name for several. */
export function defaultTitle(selection: string[], projectName: string): string {
  if (selection.length === 0) return ''
  if (selection.length === 1) return titleFromName(selection[0].split('/').pop() || '')
  return titleFromName(projectName) || projectName
}

/** Every chapter, in workspace order (the manifest order is applied later). */
export function allChapters(files: ExportableFile[]): string[] {
  return files.filter((f) => f.isChapter).map((f) => f.path)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
