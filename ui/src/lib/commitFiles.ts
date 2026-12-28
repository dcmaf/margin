import type { FileEntry, FileStatus } from '../stores/editorStore'
import { API_BASE } from './api'
import { toDisplaySrc } from './media'
import { normalizeMarkdownText } from './workspaceStatus'

/** How a file will end up in the commit. */
export type CommitFileKind =
  | 'staged' // staged, no further edits
  | 'staged_modified' // staged, with unstaged edits that will NOT be committed
  | 'auto_stage' // active document / manifest, staged by the editor on commit
  | 'asset_new' // untracked image asset, staged by the backend on commit
  | 'asset_modified' // modified image-group JSON (or asset), staged on commit
  | 'asset_deleted' // deleted asset, deletion staged on commit
  | 'unstaged_new' // new (untracked) file, staged on commit when selected
  | 'unstaged_modified' // tracked file with unstaged edits, staged on commit when selected

/** What the commit does to an asset relative to HEAD. */
export type AssetChange = 'added' | 'modified' | 'deleted' | 'renamed'

/**
 * Sections of the dialog's file list, in display order:
 * - staged: staged files plus the active document (and its manifest), selected;
 * - changes: new and modified files that are not staged, unselected;
 * - images_used / images_unused: pending image assets, selected only when a
 *   document references them (the image-group file follows the used images).
 */
export type CommitGroup = 'staged' | 'changes' | 'images_used' | 'images_unused'

export const COMMIT_GROUPS: readonly CommitGroup[] = ['staged', 'changes', 'images_used', 'images_unused']

export interface CommitFile {
  path: string
  name: string
  kind: CommitFileKind
  group: CommitGroup
  /** Checked when the dialog opens (until the user changes it). */
  defaultSelected: boolean
  /** Set for image assets / the image-group file (from commit-candidates). */
  change?: AssetChange
  /** Image assets only: documents that use this image (empty = none). */
  referencedBy?: string[]
}

/** Asset candidate as returned by GET /api/workspace/commit-candidates. */
export interface AssetCandidate {
  path: string
  status: 'untracked' | 'modified' | 'deleted' | 'staged'
  change?: AssetChange
  /** Saved documents whose text mentions this asset. */
  referenced_by?: string[]
}

/** New or modified file that isn't staged (commit-candidates `changes`). */
export interface UnstagedCandidate {
  path: string
  change: 'new' | 'modified'
}

export interface CommitFileInputs {
  fileStatusMap: Record<string, FileStatus>
  openedFiles: FileEntry[]
  filePath: string
  manifestPath: string | null
  assetCandidates: AssetCandidate[]
  unstagedCandidates?: UnstagedCandidate[]
  /** The active document's live text (may be ahead of what's saved). */
  currentContent?: string
}

const STAGED_CLEAN: ReadonlySet<FileStatus> = new Set(['staged', 'staged_renamed', 'staged_deleted'])
const STAGED_WITH_EDITS: ReadonlySet<FileStatus> = new Set(['staged_modified', 'staged_renamed_modified'])

const ASSET_KIND: Record<AssetCandidate['status'], CommitFileKind> = {
  untracked: 'asset_new',
  modified: 'asset_modified',
  deleted: 'asset_deleted',
  staged: 'staged',
}

const baseName = (path: string) => path.split('/').pop() || path

/** Workspace manifest for a document in a top-level folder (e.g. chapters/CHAPTERS.md). */
export function manifestPathFor(filePath: string): string | null {
  if (!filePath) return null
  const parts = filePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/')
  if (parts.length < 2) return null
  return `${parts[0]}/${parts[0].toUpperCase()}.md`
}

const normalizePath = (path: string) => path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')

/** A file directly in the workspace root (not in a subdirectory). Ignored by commits. */
export function isTopLevelPath(path: string): boolean {
  return !normalizePath(path).includes('/')
}

/** Compared as saving and staging compare it: the editor's copy can lack the file's final line
 *  break, which neither would ever write, so counting it would warn about edits nobody can stage. */
function isDirtyInMemory(openedFiles: FileEntry[], path: string): boolean {
  const f = openedFiles.find((entry) => entry.path === path)
  return Boolean(f && f.content && f.originalContent
    && normalizeMarkdownText(f.content) !== normalizeMarkdownText(f.originalContent))
}

/**
 * Text to send when auto-staging a manifest on commit: its unsaved editor
 * edits, or undefined so the backend stages the file as saved on disk.
 * Entries the editor never loaded carry '' and must never be sent — that
 * text would overwrite the manifest with an empty file.
 */
export function manifestStageContent(openedFiles: FileEntry[], manifestPath: string): string | undefined {
  if (!isDirtyInMemory(openedFiles, manifestPath)) return undefined
  return openedFiles.find((entry) => entry.path === manifestPath)?.content
}

function stagedKind(status: FileStatus, dirty: boolean): CommitFileKind | null {
  if (STAGED_WITH_EDITS.has(status)) return 'staged_modified'
  if (!STAGED_CLEAN.has(status)) return null
  return status === 'staged' && dirty ? 'staged_modified' : 'staged'
}

function manifestNeedsAutoStage(inputs: CommitFileInputs): boolean {
  const { manifestPath, fileStatusMap, openedFiles } = inputs
  if (!manifestPath) return false
  return fileStatusMap[manifestPath] === 'unstaged_modified' || isDirtyInMemory(openedFiles, manifestPath)
}

/** The image-group file (variant lineage), not an image itself. */
export const IMAGE_GROUPS_FILE = 'assets/generated/variants.json'

/** Documents whose text here differs from what's saved: files with unsaved
 *  edits, and the active document's live content. Everything else is read
 *  from disk by the backend (`referenced_by`). Entries that were never
 *  loaded carry no text and must not hide those saved references. */
function liveDocuments(inputs: CommitFileInputs): Map<string, string> {
  const docs = new Map<string, string>()
  for (const f of inputs.openedFiles) {
    if (typeof f.content === 'string' && f.content !== f.originalContent) docs.set(f.path, f.content)
  }
  if (inputs.filePath && typeof inputs.currentContent === 'string') docs.set(inputs.filePath, inputs.currentContent)
  return docs
}

function mentions(text: string, assetPath: string): boolean {
  return text.includes(assetPath) || text.includes(encodeURI(assetPath))
}

/**
 * Documents that use `assetPath` now: the saved documents the backend found
 * (`savedRefs`) whose text isn't loaded here, plus loaded documents whose
 * live text mentions it — so an image added or removed in the open
 * chapter counts before it is saved.
 */
export function referencingDocuments(assetPath: string, savedRefs: string[], live: Map<string, string>): string[] {
  const refs = savedRefs.filter((doc) => !live.has(doc))
  for (const [doc, text] of live) {
    if (mentions(text, assetPath)) refs.push(doc)
  }
  return refs
}

/** Every file the commit dialog offers, in display order (grouped). */
export function buildCommitFiles(inputs: CommitFileInputs): CommitFile[] {
  const list: CommitFile[] = []
  const add = (path: string, kind: CommitFileKind, group: CommitGroup, defaultSelected: boolean): CommitFile | null => {
    if (list.some((f) => f.path === path)) return null
    const file: CommitFile = { path, name: baseName(path), kind, group, defaultSelected }
    list.push(file)
    return file
  }

  for (const [path, status] of Object.entries(inputs.fileStatusMap)) {
    if (isTopLevelPath(path)) continue
    const kind = stagedKind(status, isDirtyInMemory(inputs.openedFiles, path))
    if (kind) add(path, kind, 'staged', true)
  }
  if (inputs.filePath && !isTopLevelPath(inputs.filePath)) add(inputs.filePath, 'auto_stage', 'staged', true)
  if (inputs.manifestPath && manifestNeedsAutoStage(inputs)) add(inputs.manifestPath, 'auto_stage', 'staged', true)
  for (const c of inputs.unstagedCandidates ?? []) {
    if (c.path.startsWith('assets/') || isTopLevelPath(c.path)) continue // assets have their own sections
    add(c.path, c.change === 'new' ? 'unstaged_new' : 'unstaged_modified', 'changes', false)
  }
  addAssets(list, inputs, add)
  return sortByGroup(list)
}

type AddFn = (path: string, kind: CommitFileKind, group: CommitGroup, defaultSelected: boolean) => CommitFile | null

/** Image assets: pre-selected only when a document uses them. Staged ones
 *  stay in the staged section; the image-group file follows the used images. */
function addAssets(list: CommitFile[], inputs: CommitFileInputs, add: AddFn) {
  const live = liveDocuments(inputs)
  let groupsFile: AssetCandidate | null = null
  for (const asset of inputs.assetCandidates) {
    if (asset.path === IMAGE_GROUPS_FILE && asset.status !== 'staged') {
      groupsFile = asset
      continue
    }
    const refs = referencingDocuments(asset.path, asset.referenced_by ?? [], live)
    // A deleted image is never pre-selected: a document still linking to
    // it has a broken link, which is no reason to commit the deletion.
    const used = refs.length > 0 && asset.status !== 'deleted'
    const entry = add(asset.path, ASSET_KIND[asset.status], used ? 'images_used' : 'images_unused', used)
      ?? list.find((f) => f.path === asset.path)
    if (!entry) continue
    if (asset.change) entry.change = asset.change
    if (asset.path !== IMAGE_GROUPS_FILE) entry.referencedBy = refs
  }
  if (groupsFile) {
    const anyUsed = list.some((f) => f.group === 'images_used')
    const entry = add(groupsFile.path, ASSET_KIND[groupsFile.status], anyUsed ? 'images_used' : 'images_unused', anyUsed)
    if (entry && groupsFile.change) entry.change = groupsFile.change
  }
}

function sortByGroup(list: CommitFile[]): CommitFile[] {
  const order = (f: CommitFile) => COMMIT_GROUPS.indexOf(f.group)
  // Stable: keeps insertion order within a section.
  return list.map((f, i) => [f, i] as const).sort((a, b) => order(a[0]) - order(b[0]) || a[1] - b[1]).map(([f]) => f)
}

const IMAGE_ASSET_RE = /^assets\/(?:[^/]+\/)*[^/]+\.(?:png|jpe?g|webp|gif)$/i

/** An image under assets/ (the only files the commit dialog previews). */
export function isImageAssetPath(path: string): boolean {
  return IMAGE_ASSET_RE.test(path) && !path.split('/').some((part) => part.startsWith('.') || part === '..')
}

/** Before/after preview URLs for a commit-dialog row; either side may be absent. */
export interface ThumbnailSources {
  before?: string
  after?: string
}

/** Snapshot of an image as committed (`head`) or staged (`index`). */
export function snapshotUrl(path: string, rev: 'head' | 'index', version: string): string {
  const q = new URLSearchParams({ path, rev, v: version })
  return `${API_BASE}/api/workspace/commit-candidates/snapshot?${q.toString()}`
}

function diskUrl(path: string, version: string): string {
  return `${toDisplaySrc(path)}?v=${encodeURIComponent(version)}`
}

/** What will be committed (after) and, for replacements/deletions, what HEAD has (before). */
function afterSource(file: CommitFile, version: string): string | undefined {
  if (file.change === 'deleted' || file.kind === 'asset_deleted') return undefined
  // Already-staged assets commit their staged copy; auto-staged ones commit the file on disk.
  return file.kind === 'staged' && file.change ? snapshotUrl(file.path, 'index', version) : diskUrl(file.path, version)
}

/**
 * Preview sources for a row, or null when the file isn't an image asset.
 * `version` busts caches so a replaced image never shows a stale copy.
 */
export function thumbnailSourcesFor(file: CommitFile, version: string): ThumbnailSources | null {
  if (!isImageAssetPath(file.path)) return null
  const hasHeadVersion = file.change === 'modified' || file.change === 'deleted' || file.kind === 'asset_deleted'
  return {
    before: hasHeadVersion ? snapshotUrl(file.path, 'head', version) : undefined,
    after: afterSource(file, version),
  }
}

/** Kinds the backend stages itself (`auto_stage_paths`) before committing. */
export function isBackendAutoStaged(kind: CommitFileKind): boolean {
  return kind === 'asset_new' || kind === 'asset_modified' || kind === 'asset_deleted'
    || kind === 'unstaged_new' || kind === 'unstaged_modified'
}

export interface CommitSelection {
  paths: string[]
  autoStagePaths: string[]
}

/** The user's checks and unchecks, by path. Files without one use their
 *  default, so rows that arrive after the dialog opens get theirs too. */
export type SelectionOverrides = ReadonlyMap<string, boolean>

export function isSelected(file: CommitFile, overrides: SelectionOverrides): boolean {
  return overrides.get(file.path) ?? file.defaultSelected
}

/** Files to commit: each file's default unless the user changed it. */
export function selectCommitFiles(files: CommitFile[], overrides: SelectionOverrides): CommitSelection {
  const chosen = files.filter((f) => isSelected(f, overrides))
  return {
    paths: chosen.map((f) => f.path),
    autoStagePaths: chosen.filter((f) => isBackendAutoStaged(f.kind)).map((f) => f.path),
  }
}

export type GroupSelection = 'all' | 'some' | 'none'

/** How much of a section is selected (drives its tri-state checkbox). */
export function groupSelection(files: CommitFile[], overrides: SelectionOverrides, group: CommitGroup): GroupSelection {
  const members = files.filter((f) => f.group === group)
  const n = members.filter((f) => isSelected(f, overrides)).length
  if (n === 0) return 'none'
  return n === members.length ? 'all' : 'some'
}

/** Overrides with every file in `group` (or every file, for null) set to `value`. */
export function setGroupSelected(
  overrides: SelectionOverrides, files: CommitFile[], group: CommitGroup | null, value: boolean,
): Map<string, boolean> {
  const next = new Map(overrides)
  for (const f of files) {
    if (group === null || f.group === group) next.set(f.path, value)
  }
  return next
}

/** Pull a clean title/comment out of a model reply that may still carry JSON markup. */
export function cleanGeneratedMessage(rawTitle: string, rawComment: string): { title: string; comment: string } {
  let title = (rawTitle || '').trim()
  let comment = (rawComment || '').trim()
  if (title.startsWith('{') || title.includes('"title":') || title.includes('"comment":')) {
    try {
      const parsed = JSON.parse(title)
      title = String(parsed.title || parsed.commit_title || parsed.subject || title).trim()
      if (!comment) comment = String(parsed.comment || parsed.description || parsed.body || '').trim()
    } catch {
      const tMatch = title.match(/["'](?:title|commit_title|subject)["']\s*:\s*["']([\s\S]*?)["']/)
      const cMatch = title.match(/["'](?:comment|description|body)["']\s*:\s*["']([\s\S]*?)["']/)
      if (tMatch) title = tMatch[1].trim()
      if (cMatch && !comment) comment = cMatch[1].trim()
    }
  }
  title = title
    .replace(/^[{["']+|[}\],"']+$/g, '')
    .trim()
    .replace(/^["']?title["']?\s*:\s*["']?/i, '')
    .trim()
    .replace(/["']\s*,\s*["']?(?:comment|description)["']?\s*:.*$/i, '')
    .trim()
    .replace(/^["'{}]+|["'{}]+$/g, '')
    .trim()
  return { title, comment }
}
