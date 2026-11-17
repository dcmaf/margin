import { isManifestPath } from './manifestValidator'

export interface AiPendingEdit {
  /** File the suggestion belongs to; previousContent is that file's text. */
  filePath: string
  previousContent: string
  /** Document text with the suggestion applied, so a reload can show the review again. */
  editorContent?: string
  selectionRange?: { from: number; to: number } | null
  highlightFrom?: number
  highlightTo?: number
  harness?: string
  aiContent?: string
  aiChangedIdx?: number[]
}

export type AssistMode = 'edit' | 'chat' | 'review'

const CURRENT_FILE_KEY = 'margin-current-file-path'
const WORKSPACE_CURRENT_FILES_KEY = 'margin-workspace-current-files'
const CURRENT_MODE_KEY = 'margin-current-mode'
const WORKSPACE_CURRENT_MODES_KEY = 'margin-workspace-current-modes'
const SCROLL_POSITIONS_KEY = 'margin-scroll-positions'
const PENDING_EDIT_KEY = 'margin-pending-edit'

export function normalizeWorkspaceKey(dir?: string | null): string {
  if (!dir || dir === 'sample' || dir === 'default') return 'default'
  return dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function getStoredWorkspaceCurrentModes(): Record<string, AssistMode> {
  try {
    const raw = localStorage.getItem(WORKSPACE_CURRENT_MODES_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

export function getStoredCurrentMode(workspaceDir?: string | null): AssistMode | null {
  try {
    if (workspaceDir !== undefined) {
      const wsKey = normalizeWorkspaceKey(workspaceDir)
      const map = getStoredWorkspaceCurrentModes()
      const val = map[wsKey]
      if (val === 'edit' || val === 'chat' || val === 'review') {
        return val
      }
      return null
    }
    const val = localStorage.getItem(CURRENT_MODE_KEY)
    if (val === 'edit' || val === 'chat' || val === 'review') {
      return val
    }
    return null
  } catch {
    return null
  }
}

export function setStoredCurrentMode(mode: AssistMode | null, workspaceDir?: string | null): void {
  try {
    if (mode) {
      localStorage.setItem(CURRENT_MODE_KEY, mode)
    } else {
      localStorage.removeItem(CURRENT_MODE_KEY)
    }

    if (workspaceDir !== undefined) {
      const wsKey = normalizeWorkspaceKey(workspaceDir)
      const map = getStoredWorkspaceCurrentModes()
      if (mode) {
        map[wsKey] = mode
      } else {
        delete map[wsKey]
      }
      localStorage.setItem(WORKSPACE_CURRENT_MODES_KEY, JSON.stringify(map))
    }
  } catch {
    // ignore localStorage errors (e.g. quota, private browsing)
  }
}

export function getStoredWorkspaceCurrentFiles(): Record<string, string> {
  try {
    const raw = localStorage.getItem(WORKSPACE_CURRENT_FILES_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

export function getStoredCurrentFilePath(workspaceDir?: string | null): string | null {
  try {
    if (workspaceDir !== undefined) {
      const wsKey = normalizeWorkspaceKey(workspaceDir)
      const map = getStoredWorkspaceCurrentFiles()
      if (typeof map[wsKey] === 'string' && map[wsKey].length > 0) {
        return map[wsKey]
      }
      return null
    }
    return localStorage.getItem(CURRENT_FILE_KEY)
  } catch {
    return null
  }
}

export function setStoredCurrentFilePath(path: string | null, workspaceDir?: string | null): void {
  try {
    if (path) {
      localStorage.setItem(CURRENT_FILE_KEY, path)
    } else {
      localStorage.removeItem(CURRENT_FILE_KEY)
    }

    if (workspaceDir !== undefined) {
      const wsKey = normalizeWorkspaceKey(workspaceDir)
      const map = getStoredWorkspaceCurrentFiles()
      if (path) {
        map[wsKey] = path
      } else {
        delete map[wsKey]
      }
      localStorage.setItem(WORKSPACE_CURRENT_FILES_KEY, JSON.stringify(map))
    }
  } catch {
    // ignore localStorage errors (e.g. quota, private browsing)
  }
}

export function getStoredScrollPositions(): Record<string, number> {
  try {
    const raw = localStorage.getItem(SCROLL_POSITIONS_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

export function getStoredScrollPosition(path: string, workspaceDir?: string | null): number | null {
  const map = getStoredScrollPositions()
  if (workspaceDir !== undefined) {
    const wsKey = normalizeWorkspaceKey(workspaceDir)
    const scopedKey = `${wsKey}::${path}`
    if (typeof map[scopedKey] === 'number') {
      return map[scopedKey]
    }
  }
  return typeof map[path] === 'number' ? map[path] : null
}

export function setStoredScrollPosition(path: string, pos: number, workspaceDir?: string | null): void {
  try {
    const map = getStoredScrollPositions()
    map[path] = pos
    if (workspaceDir !== undefined) {
      const wsKey = normalizeWorkspaceKey(workspaceDir)
      map[`${wsKey}::${path}`] = pos
    }
    localStorage.setItem(SCROLL_POSITIONS_KEY, JSON.stringify(map))
  } catch {
    // ignore
  }
}

export function getStoredAiPendingEdit(): AiPendingEdit | null {
  try {
    const raw = localStorage.getItem(PENDING_EDIT_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function setStoredAiPendingEdit(edit: AiPendingEdit | null): void {
  try {
    if (edit) {
      localStorage.setItem(PENDING_EDIT_KEY, JSON.stringify(edit))
    } else {
      localStorage.removeItem(PENDING_EDIT_KEY)
    }
  } catch {
    // ignore
  }
}

// Max extra frames to keep re-applying the target while the document is still
// laying out (e.g. editor content or images not yet rendered, so scrollTop clamps).
const SCROLL_RESTORE_MAX_RETRIES = 30

/**
 * Restores scroll position for a given element and document path
 * using double requestAnimationFrame to ensure layout pass has settled.
 * If the element is still too short to reach the target, it retries on
 * subsequent frames. `onSettled` fires once restoration is finished.
 */
export function restoreScrollPosition(
  element: HTMLElement | null,
  path: string,
  workspaceDir?: string | null,
  forcedPos?: number | null,
  onSettled?: () => void
): () => void {
  if (!element || !path) return () => {}

  const savedPos = forcedPos !== undefined && forcedPos !== null ? forcedPos : getStoredScrollPosition(path, workspaceDir)
  const targetPos = savedPos !== null ? savedPos : 0

  if (savedPos === null) {
    setStoredScrollPosition(path, 0, workspaceDir)
  }

  if (targetPos === 0) {
    element.scrollTop = 0
    onSettled?.()
    return () => {}
  }

  let frameId: number | null = null
  let retries = 0
  const apply = () => {
    element.scrollTop = targetPos
    if (Math.abs(element.scrollTop - targetPos) > 1 && retries < SCROLL_RESTORE_MAX_RETRIES) {
      retries++
      frameId = requestAnimationFrame(apply)
      return
    }
    frameId = null
    onSettled?.()
  }
  frameId = requestAnimationFrame(() => {
    frameId = requestAnimationFrame(apply)
  })

  return () => {
    if (frameId !== null) {
      cancelAnimationFrame(frameId)
    }
  }
}

export function compareChapterPaths(pathA: string, pathB: string): number {
  const normA = pathA.replace(/\\/g, '/').toLowerCase()
  const normB = pathB.replace(/\\/g, '/').toLowerCase()

  const getTier = (path: string): number => {
    const parts = path.split('/')
    const folder = parts.length > 1 ? parts[0] : ''
    const fileName = parts[parts.length - 1]

    if (folder === 'chapters' || folder === 'manuscript' || folder.startsWith('chapter')) {
      return 1
    }
    if (/^(?:chapter|ch|prologue|scene)[-_ ]*\d*/i.test(fileName)) {
      return 2
    }
    if (folder !== 'characters' && folder !== 'styles') {
      return 3
    }
    return 4
  }

  const tierA = getTier(normA)
  const tierB = getTier(normB)
  if (tierA !== tierB) {
    return tierA - tierB
  }

  const getSortKey = (path: string): string => {
    const parts = path.split('/')
    const fileName = parts[parts.length - 1]
    if (fileName.startsWith('prologue')) {
      return `000000_${path}`
    }
    return `000001_${path}`
  }

  const keyA = getSortKey(normA)
  const keyB = getSortKey(normB)
  return keyA.localeCompare(keyB, undefined, { numeric: true, sensitivity: 'base' })
}

/**
 * Detects the first chapter file in a workspace file list.
 * Prioritizes chapters/ or manuscript/ directory, natural numbering, and prologues.
 */
export function findFirstChapter(files: Array<{ path: string; deleted?: boolean }>): string | null {
  if (!files || files.length === 0) return null

  const candidates = files.filter((f) => {
    if (f.deleted) return false
    const lower = f.path.toLowerCase()
    if (!lower.endsWith('.md')) return false
    if (isManifestPath(f.path)) return false
    const parts = f.path.split('/')
    const fileName = parts[parts.length - 1].toLowerCase()
    if (fileName === 'manifest.md' || fileName === 'chapters.md') return false
    if (parts.some((p) => p.startsWith('.'))) return false
    if (parts[0] === 'prompts') return false
    return true
  })

  if (candidates.length === 0) return null

  candidates.sort((a, b) => compareChapterPaths(a.path, b.path))

  return candidates[0].path
}

