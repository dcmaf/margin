import { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { FileText } from 'lucide-react'
import { PanelsControl } from '../components/PanelsControl'
import { ExportModal } from '../components/export/ExportModal'
import { useExportStore } from '../stores/exportStore'
import { NovelEditor } from '../components/Editor/NovelEditor'
import { SimpleAssist } from '../components/SimpleAssist'
import { FileSidebar } from '../components/FileSidebar'
import { HoverTooltip } from '../components/HoverTooltip'
import { useEditorStore, type ApiFileItem } from '../stores/editorStore'
import { resolveParagraphSpacing, useSettingsStore } from '../stores/settingsStore'
import { toast } from '../stores/toastStore'
import { SettingsModal } from '../components/SettingsModal'
import { RestoreConfirmModal } from '../components/RestoreConfirmModal'
import type { RestoreMode } from '../lib/restoreOptions'
import { ManifestSummaryDialog } from '../components/ManifestSummaryDialog'
import { parseManifestEntry } from '../lib/manifestSummary'
import { CommitDialog } from '../components/CommitDialog'
import { API_BASE } from '../lib/api'
import { manifestStageContent } from '../lib/commitFiles'
import { refuseWhileAiBusy, savableContent } from '../lib/aiRunGuard'
import { openReviewFor } from '../lib/applyHarnessResult'
import { countReview } from '../lib/diffReview'
import { useReviewStore } from '../stores/reviewStore'
import {
  initWorkspaceStatusSync,
  refreshWorkspaceStatus,
  refreshDiffBase,
  normalizeMarkdownText,
  syncManifestFile,
} from '../lib/workspaceStatus'
import { isManifestPath } from '../lib/manifestValidator'


const PANEL_MIN_WIDTH = 220
const PANEL_MAX_WIDTH = 600
const PANEL_DEFAULT_WIDTH = 320

function getStoredWidth(key: string, fallback: number): number {
  try {
    const stored = localStorage.getItem(key)
    if (stored) {
      const w = parseInt(stored, 10)
      if (w >= PANEL_MIN_WIDTH && w <= PANEL_MAX_WIDTH) return w
    }
  } catch { /* ignore */ }
  return fallback
}
async function savePromptFile(filePath: string, fileContent: string, markFileClean: (p: string, c?: string) => void): Promise<boolean> {
  try {
    const filename = filePath.replace('prompts/', '')
    const res = await fetch(`${API_BASE}/api/assist/prompts/${encodeURIComponent(filename)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: fileContent }),
      signal: AbortSignal.timeout(10000),
    })
    if (res.ok) {
      markFileClean(filePath, fileContent)
      return true
    }
    return false
  } catch (err) {
    console.error("Failed to save prompt file:", err)
    toast.error("Could not save prompt file — your changes are still in the editor.")
    return false
  }
}

async function saveWorkspaceFile(filePath: string, fileContent: string, markFileClean: (p: string, c?: string) => void): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/api/workspace/files/${encodeURIComponent(filePath)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: fileContent }),
      signal: AbortSignal.timeout(10000),
    })
    if (res.ok) {
      markFileClean(filePath, fileContent)
      refreshWorkspaceStatus(true)
      return true
    }
    return false
  } catch (err) {
    console.error("Failed to save file:", err)
    toast.error("Could not save file — your changes are still in the editor.")
    return false
  }
}

async function executeSave(
  path: string,
  contentToSave: string,
  markFileClean: (p: string, c?: string) => void
): Promise<boolean> {
  if (path.startsWith('prompts/')) {
    return await savePromptFile(path, contentToSave, markFileClean)
  }
  return await saveWorkspaceFile(path, contentToSave, markFileClean)
}

async function syncOpenedFilesAfterRestore(
  targetPath: string,
  restored: string,
  previousPath?: string
): Promise<void> {
  try {
    const filesRes = await fetch(`${API_BASE}/api/workspace/files`, {
      signal: AbortSignal.timeout(10000),
    })
    if (filesRes.ok) {
      const files: ApiFileItem[] = await filesRes.json()
      const { setOpenedFiles, openedFiles: existingFiles } = useEditorStore.getState()
      const promptEntries = existingFiles.filter((f) => f.path.startsWith('prompts/'))
      const mappedFiles = files.map((f: ApiFileItem) => {
        const existing = existingFiles.find((ef) => ef.path === f.path)
        return {
          name: f.name,
          path: f.path,
          content: f.path === targetPath ? restored : (existing ? existing.content : ''),
          originalContent: f.path === targetPath ? restored : (existing ? existing.originalContent : ''),
          deleted: Boolean(f.deleted),
          tracked: f.tracked !== undefined ? Boolean(f.tracked) : true,
        }
      })
      setOpenedFiles([...mappedFiles, ...promptEntries])
    }
  } catch {
    if (previousPath && previousPath !== targetPath) {
      const { setOpenedFiles, openedFiles: existingFiles } = useEditorStore.getState()
      const targetName = targetPath.split('/').pop() || targetPath
      setOpenedFiles(
        existingFiles.map((f) =>
          f.path === previousPath
            ? { ...f, name: targetName, path: targetPath, content: restored, originalContent: restored, deleted: false, tracked: true }
            : f
        )
      )
    }
  }
}

export default function SimpleEditor() {
  const markFileClean = useEditorStore((s) => s.markFileClean)
  const updateFileContent = useEditorStore((s) => s.updateFileContent)
  const currentFilePath = useEditorStore((s) => s.currentFilePath)
  const setCurrentFilePath = useEditorStore((s) => s.setCurrentFilePath)
  const content = useEditorStore((s) => s.content)
  const setContent = useEditorStore((s) => s.setContent)
  const diffBaseContent = useEditorStore((s) => s.diffBaseContent)
  const setDiffBaseContent = useEditorStore((s) => s.setDiffBaseContent)
  const hasCommittedVersion = useEditorStore((s) => s.hasCommittedVersion)
  const currentStatus = useEditorStore((s) => s.currentFilePath ? s.fileStatusMap[s.currentFilePath] : undefined)
  const isAiBusy = useEditorStore((s) =>
    Boolean(s.aiRun) || Boolean(s.aiPendingEdit?.harness && s.aiPendingEdit.filePath === s.currentFilePath)
  )
  const isGitWorkspace = useEditorStore((s) => s.isGitWorkspace)
  const openedFiles = useEditorStore((s) => s.openedFiles)
  const fileStatusMap = useEditorStore((s) => s.fileStatusMap)
  const aiPendingEdit = useEditorStore((s) => s.aiPendingEdit)
  const workspaceDir = useEditorStore((s) => s.workspaceDir)
  const { showSettings, setShowSettings, settings } = useSettingsStore()

  const [showRestoreModal, setShowRestoreModal] = useState(false)
  const [isRestoring, setIsRestoring] = useState(false)
  const [isStaging, setIsStaging] = useState(false)
  const [isUnstaging, setIsUnstaging] = useState(false)
  const [showCommitDialog, setShowCommitDialog] = useState(false)
  const [isCommitting, setIsCommitting] = useState(false)
  const [diffState, setDiffState] = useState<{ filePath: string; baseContent: string; label: string; source: 'head' | 'index' | 'branch' | null; ref?: string | null; loading?: boolean } | null>(null)
  const diffMode = useEditorStore((s) => s.diffMode)
  const setDiffMode = useEditorStore((s) => s.setDiffMode)
  const [manifestInfo, setManifestInfo] = useState<{
    manifest_exists: boolean
    manifest_path: string
    current_summary: string
    filename: string
    current_title?: string
    current_summary_text?: string
  } | null>(null)
  const [showManifestDialog, setShowManifestDialog] = useState(false)

  // Adjust during render (codebase pattern): another document closes the dialog and
  // drops the summary, so a stale one is never shown for it.
  const manifestKey = `${workspaceDir ?? ''}::${currentFilePath ?? ''}`
  const [prevManifestKey, setPrevManifestKey] = useState(manifestKey)
  if (prevManifestKey !== manifestKey) {
    setPrevManifestKey(manifestKey)
    setShowManifestDialog(false)
    setManifestInfo(null)
  }

  const isManifest = useMemo(() => {
    if (!currentFilePath) return false
    return (
      isManifestPath(currentFilePath) ||
      currentFilePath.toLowerCase() === 'manifest.md' ||
      currentFilePath.toLowerCase().endsWith('/manifest.md')
    )
  }, [currentFilePath])

  // Fetch manifest info whenever currentFilePath or workspaceDir changes (skipped for manifest files)
  useEffect(() => {
    if (!currentFilePath || isManifest) {
      return
    }
    const targetPath = currentFilePath
    const controller = new AbortController()
    fetch(`${API_BASE}/api/workspace/manifest-summary?path=${encodeURIComponent(targetPath)}`, {
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!controller.signal.aborted && data && data.filename === targetPath.split('/').pop()) {
          setManifestInfo(data)
        }
      })
      .catch((err) => {
        if (err.name !== 'AbortError') {
          console.error('Failed to fetch manifest summary info:', err)
        }
      })

    return () => {
      controller.abort()
    }
  }, [currentFilePath, workspaceDir, isManifest])

  const paragraphCount = useMemo(() => {
    if (!content) return 0
    const rawBlocks = content.split(/\n\s*\n/)
    const validParagraphs = rawBlocks
      .map((b) => b.trim())
      .filter((b) => b.length > 0 && !b.startsWith('#'))
    return validParagraphs.length
  }, [content])

  const wordCount = content.trim() ? content.trim().split(/\s+/).length : 0
  const charCount = content.length

  const normalizedContent = normalizeMarkdownText(content || '')
  const normalizedDiffBase = normalizeMarkdownText(diffBaseContent || '')

  const currentFile = openedFiles.find((f) => f.path === currentFilePath)
  const isDeleted = Boolean(currentFile?.deleted) || currentStatus === 'staged_deleted' || currentStatus === 'unstaged_deleted'
  const normalizedOriginal = normalizeMarkdownText(currentFile?.originalContent || '')
  const isDirty = currentFile && !isDeleted ? normalizedContent !== normalizedOriginal : false

  const isDirtyRef = useRef(false)
  const savePromiseRef = useRef<Promise<boolean> | null>(null)
  const isSavingRef = useRef<boolean>(false)
  const pendingSaveQueueRef = useRef<Map<string, string>>(new Map())
  const activeFilePathRef = useRef<string | null>(null)

  useEffect(() => {
    isDirtyRef.current = isDirty
    activeFilePathRef.current = currentFilePath
  }, [isDirty, currentFilePath])

  useEffect(() => {
    const handlePageHide = () => {
      if (!isDirtyRef.current || !activeFilePathRef.current) return

      const fileContent = savableContent(activeFilePathRef.current)
      if (fileContent === null) return

      const isPrompt = activeFilePathRef.current.startsWith('prompts/')
      let url = `${API_BASE}/api/workspace/files/${encodeURIComponent(activeFilePathRef.current)}`
      if (isPrompt) {
        const filename = activeFilePathRef.current.replace('prompts/', '')
        url = `${API_BASE}/api/assist/prompts/${encodeURIComponent(filename)}`
      }

      fetch(url, {
        method: isPrompt ? 'POST' : 'PUT',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: fileContent }),
      }).catch(() => {
        // ignore unload network error
      })
    }
    window.addEventListener('pagehide', handlePageHide)
    return () => window.removeEventListener('pagehide', handlePageHide)
  }, [])

  const isStaged =
    currentStatus === 'staged' ||
    currentStatus === 'staged_renamed' ||
    currentStatus === 'staged_modified' ||
    currentStatus === 'staged_renamed_modified' ||
    currentStatus === 'staged_deleted'
  const hasDiffChanges =
    diffBaseContent !== null
      ? normalizedContent !== normalizedDiffBase ||
        currentStatus === 'unstaged_modified' ||
        currentStatus === 'staged_modified' ||
        currentStatus === 'staged_renamed_modified' ||
        isDeleted
      : normalizedContent.length > 0
  const isRenamed =
    currentStatus === 'staged_renamed' ||
    currentStatus === 'staged_renamed_modified'
  const canRestore =
    Boolean(currentFilePath) &&
    !isRestoring &&
    !isAiBusy &&
    (isDeleted ||
      isRenamed ||
      (isStaged && hasCommittedVersion) ||
      (diffBaseContent !== null && normalizedContent !== normalizedDiffBase))

  const canSummarize = Boolean(
    currentFilePath &&
    !isManifest &&
    !isDeleted &&
    !aiPendingEdit &&
    manifestInfo?.manifest_exists &&
    manifestInfo?.filename === currentFilePath.split('/').pop() &&
    paragraphCount >= 2
  )

  const showSummarize = !isManifest && !isDeleted && Boolean(manifestInfo?.manifest_exists)
  const showStats = Boolean(settings?.editor_stats && settings.editor_stats !== 'none')

  const summarizeTooltip = useMemo(() => {
    if (isDeleted) {
      return 'Cannot summarize a deleted file'
    }
    if (aiPendingEdit) {
      return 'Resolve pending AI edit preview before updating summary'
    }
    if (!manifestInfo?.manifest_exists) {
      return manifestInfo?.manifest_path
        ? `No manifest exists (${manifestInfo.manifest_path.split('/').pop() || 'manifest'})`
        : 'Document does not have an associated manifest'
    }
    if (paragraphCount < 2) {
      return 'Document must contain at least 2 paragraphs to update summary'
    }
    return `Update summary in ${manifestInfo.manifest_path.split('/').pop() || 'manifest'}`
  }, [isDeleted, aiPendingEdit, manifestInfo, paragraphCount])

  const associatedManifestPath = useMemo(() => {
    if (!currentFilePath) return null
    const normalized = currentFilePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const parts = normalized.split('/')
    if (parts.length >= 2) {
      const folder = parts[0]
      return `${folder}/${folder.toUpperCase()}.md`
    }
    return null
  }, [currentFilePath])

  const isAssociatedManifestModified = useMemo(() => {
    if (!associatedManifestPath) return false
    const st = fileStatusMap[associatedManifestPath]
    if (
      st === 'unstaged_modified' ||
      st === 'staged_modified' ||
      st === 'staged_renamed_modified' ||
      st === 'unstaged_deleted'
    ) {
      return true
    }
    const f = openedFiles.find((file) => file.path === associatedManifestPath)
    if (f && f.content && f.originalContent) {
      return normalizeMarkdownText(f.content) !== normalizeMarkdownText(f.originalContent)
    }
    return false
  }, [associatedManifestPath, fileStatusMap, openedFiles])

  // Initialize event-driven status sync on focus/visibility change
  useEffect(() => {
    const cleanup = initWorkspaceStatusSync()
    return cleanup
  }, [])

  // Fetch diff base whenever currentFilePath or workspace settings change
  useEffect(() => {
    if (!currentFilePath) {
      setDiffBaseContent(null)
      return
    }
    refreshDiffBase(currentFilePath)
  }, [currentFilePath, settings?.linked_workspace_dir, setDiffBaseContent])

  useEffect(() => {
    if (!settings?.theme) return

    const root = document.documentElement
    const themeMode = settings.theme
    const themeFamily = settings.theme_family || 'sand'
    const textStyle = settings.text_style || 'system'
    const paraSpacing = resolveParagraphSpacing(settings.paragraph_spacing)
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const applyTheme = () => {
      const isDark = themeMode === 'dark' || (themeMode === 'system' && media.matches)
      root.classList.toggle('dark', isDark)
      root.dataset.themeFamily = themeFamily
      root.dataset.textStyle = textStyle
      root.dataset.paraSpacing = paraSpacing
      localStorage.setItem('simple-dark-mode', String(isDark))
      localStorage.setItem('simple-theme-mode', themeMode)
      localStorage.setItem('simple-theme-family', themeFamily)
      localStorage.setItem('simple-text-style', textStyle)
      localStorage.setItem('simple-para-spacing', paraSpacing)
    }

    applyTheme()
    if (themeMode !== 'system') return

    media.addEventListener('change', applyTheme)
    return () => media.removeEventListener('change', applyTheme)
  }, [settings?.theme, settings?.theme_family, settings?.text_style, settings?.paragraph_spacing])
  const [panelOpen, setPanelOpen] = useState(true)
  const [panelWidth, setPanelWidth] = useState(() => getStoredWidth('simple-ai-panel-width', PANEL_DEFAULT_WIDTH))
  const aiDraggingRef = useRef(false)

  const [filesPanelOpen, setFilesPanelOpen] = useState(true)
  const [filesPanelWidth, setFilesPanelWidth] = useState(() => getStoredWidth('simple-files-panel-width', PANEL_DEFAULT_WIDTH))
  const filesDraggingRef = useRef(false)
  const [isResizing, setIsResizing] = useState(false)
  const filesPanelWidthRef = useRef(filesPanelWidth)
  const panelWidthRef = useRef(panelWidth)

  useEffect(() => {
    filesPanelWidthRef.current = filesPanelWidth
  }, [filesPanelWidth])

  useEffect(() => {
    panelWidthRef.current = panelWidth
  }, [panelWidth])

  // Peek-to-reveal for the panels icon while the files sidebar is collapsed.
  const [peekVisible, setPeekVisible] = useState(false)
  const peekTimerRef = useRef<number | null>(null)
  const clearPeekTimer = useCallback(() => {
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current)
      peekTimerRef.current = null
    }
  }, [])
  const scheduleHidePeek = useCallback(() => {
    clearPeekTimer()
    peekTimerRef.current = window.setTimeout(() => setPeekVisible(false), 2000)
  }, [clearPeekTimer])
  const showPeek = useCallback(() => {
    clearPeekTimer()
    setPeekVisible(true)
  }, [clearPeekTimer])

  // Adjust during render (codebase pattern): collapsing the files panel
  // peeks the panel toggle, which then fades after a couple of seconds.
  const [prevFilesOpen, setPrevFilesOpen] = useState(filesPanelOpen)
  if (prevFilesOpen !== filesPanelOpen) {
    setPrevFilesOpen(filesPanelOpen)
    setPeekVisible(!filesPanelOpen)
  }

  useEffect(() => {
    if (filesPanelOpen || !peekVisible) return
    const t = window.setTimeout(() => setPeekVisible(false), 2500)
    return () => window.clearTimeout(t)
  }, [filesPanelOpen, peekVisible])

  const editorContainerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = editorContainerRef.current
    if (!el) return

    let timeoutId: number
    const handleScroll = () => {
      el.classList.add('is-scrolling')
      clearTimeout(timeoutId)
      timeoutId = window.setTimeout(() => {
        el.classList.remove('is-scrolling')
      }, 1000)
    }

    el.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', handleScroll)
      clearTimeout(timeoutId)
    }
  }, [])

  const handleSave = useCallback(
    async (explicitPath?: string, explicitContent?: string): Promise<boolean> => {
      const targetPath = explicitPath || useEditorStore.getState().currentFilePath
      if (!targetPath) return true

      const store = useEditorStore.getState()
      const currentStatus = store.fileStatusMap[targetPath]
      if (currentStatus === 'staged_deleted' || currentStatus === 'unstaged_deleted') {
        return true
      }

      const targetFile = store.openedFiles.find((f) => f.path === targetPath)
      const fileContent =
        explicitContent !== undefined
          ? explicitContent
          : targetPath === store.currentFilePath
          ? savableContent(targetPath)
          : targetFile?.content ?? ''
      // A pending harness review: disk already holds the agent's version.
      if (fileContent === null) return true

      const currentFile = targetFile
      if (!currentFile || currentFile.deleted) {
        return true
      }
      if (!isSavingRef.current && pendingSaveQueueRef.current.size === 0) {
        const normContent = normalizeMarkdownText(fileContent || '')
        const normOriginal = normalizeMarkdownText(currentFile.originalContent || '')
        if (normContent === normOriginal) {
          return true
        }
      }

      pendingSaveQueueRef.current.set(targetPath, fileContent)

      if (isSavingRef.current) {
        if (savePromiseRef.current) {
          return (await savePromiseRef.current) ?? false
        }
        return false
      }

      const drainQueue = async (): Promise<boolean> => {
        isSavingRef.current = true
        let overallSuccess = true
        try {
          while (pendingSaveQueueRef.current.size > 0) {
            const nextEntry = pendingSaveQueueRef.current.entries().next().value
            if (!nextEntry) break
            const [nextPath, nextContent] = nextEntry
            pendingSaveQueueRef.current.delete(nextPath)

            const currentStore = useEditorStore.getState()
            const fileStatus = currentStore.fileStatusMap[nextPath]
            if (fileStatus === 'staged_deleted' || fileStatus === 'unstaged_deleted') {
              continue
            }

            const latestFile = currentStore.openedFiles.find((f) => f.path === nextPath)
            if (!latestFile || latestFile.deleted) {
              continue
            }

            const normContent = normalizeMarkdownText(nextContent || '')
            const normOriginal = normalizeMarkdownText(latestFile.originalContent || '')
            if (normContent === normOriginal) {
              continue
            }

            const success = await executeSave(nextPath, nextContent, markFileClean)
            if (!success) {
              overallSuccess = false
            }
          }
        } finally {
          isSavingRef.current = false
          savePromiseRef.current = null
        }
        return overallSuccess
      }

      const p = drainQueue()
      savePromiseRef.current = p
      return await p
    },
    [markFileClean]
  )

  // Lets code outside the editor (workspace switching in Settings) flush the open file.
  useEffect(() => {
    useEditorStore.getState().setSaveActiveFile(() => handleSave())
    return () => useEditorStore.getState().setSaveActiveFile(null)
  }, [handleSave])

  const isExportOpen = useExportStore((s) => s.isOpen)
  const exportStart = useExportStore((s) => s.start)
  const closeExport = useExportStore((s) => s.closeExport)
  const flushBeforeExport = useCallback(() => handleSave(), [handleSave])

  // Mod+Shift+E opens a whole-project Export (same as the files panel button).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey || e.key.toLowerCase() !== 'e') return
      e.preventDefault()
      if (useExportStore.getState().isOpen) return
      useExportStore.getState().openProjectExport()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const handleStageOrSnapshot = async () => {
    if (!currentFilePath) return
    setIsStaging(true)
    try {
      const saveOk = await handleSave()
      if (!saveOk) {
        console.error("Staging aborted because save operation failed.")
        return
      }
      const contentToStage = savableContent(currentFilePath)
      if (contentToStage === null) {
        toast.info('Accept or reject the AI changes before staging this file.')
        return
      }
      const res = await fetch(`${API_BASE}/api/workspace/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentFilePath, content: contentToStage }),
        signal: AbortSignal.timeout(10000),
      })
      if (res.ok) {
        const data = await res.json()
        setDiffBaseContent(data.base_content ?? contentToStage)
        if (data.has_committed_version !== undefined) {
          useEditorStore.getState().setHasCommittedVersion(Boolean(data.has_committed_version))
        }
        const curStore = useEditorStore.getState()
        curStore.setOpenedFiles(
          curStore.openedFiles.map((f) => (f.path === currentFilePath ? { ...f, tracked: true } : f))
        )
        markFileClean(currentFilePath, contentToStage)
        refreshWorkspaceStatus(true)
      } else {
        const err = await res.json().catch(() => null)
        toast.error(`Failed to stage/snapshot: ${err?.detail || 'Unknown error'}`)
      }
    } catch (err) {
      console.error('Failed to stage/snapshot file:', err)
      toast.error('Network error while staging/snapshotting file')
    } finally {
      setIsStaging(false)
    }
  }

  const handleRestoreConfirm = async (mode: RestoreMode = 'committed') => {
    if (!currentFilePath) return
    if (refuseWhileAiBusy()) return
    setIsRestoring(true)
    try {
      const res = await fetch(`${API_BASE}/api/workspace/restore-diff-base`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentFilePath, mode }),
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        toast.error(`Failed to restore: ${err?.detail || 'Unknown error'}`)
        return
      }

      const data = await res.json()
      const restored = data.restored_content ?? ''
      const targetPath = (data.restored_path as string) || currentFilePath
      const isPathChanged = targetPath !== currentFilePath

      const editorInstance = useEditorStore.getState().editor
      if (editorInstance) {
        editorInstance.commands.setContent(restored, { emitUpdate: false })
      }
      if (isDeleted || isPathChanged) {
        await syncOpenedFilesAfterRestore(targetPath, restored, currentFilePath)
      }
      if (isPathChanged) {
        const nextStatusMap = { ...useEditorStore.getState().fileStatusMap }
        if (currentFilePath in nextStatusMap) {
          delete nextStatusMap[currentFilePath]
          useEditorStore.getState().setFileStatusMap(nextStatusMap)
        }
        setCurrentFilePath(targetPath)
      }
      setContent(restored)
      setDiffBaseContent(data.base_content !== undefined ? data.base_content : restored)
      if (data.base_content !== undefined) {
        useEditorStore.getState().setHasCommittedVersion(data.base_content !== null)
      }
      markFileClean(targetPath, restored)
      const folder = targetPath.includes('/') ? targetPath.split('/')[0] : ''
      if (folder) {
        await syncManifestFile(folder)
      }
      setShowRestoreModal(false)
      refreshWorkspaceStatus(true)
    } catch (err) {
      console.error('Failed to restore file:', err)
      toast.error('Network error while restoring file')
    } finally {
      setIsRestoring(false)
    }
  }

  const handleUnstage = useCallback(async () => {
    if (!currentFilePath || refuseWhileAiBusy()) return
    setIsUnstaging(true)
    try {
      const res = await fetch(`${API_BASE}/api/workspace/unstage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentFilePath }),
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        toast.error(`Failed to unstage: ${err?.detail || res.statusText}`)
        return
      }
      await refreshDiffBase(currentFilePath)
      refreshWorkspaceStatus(true)
      toast.success(isGitWorkspace ? 'Unstaged — your edits are unchanged.' : 'Snapshot removed — your edits are unchanged.')
    } catch (err) {
      toast.error(`Network error while unstaging: ${err instanceof Error ? err.message : 'Unknown error'}`)
    } finally {
      setIsUnstaging(false)
    }
  }, [currentFilePath, isGitWorkspace])

  const handleOpenDiff = useCallback(async (targetPath?: string, sourceOverride?: 'head' | 'index' | 'branch', refOverride?: string) => {
    // Read fresh state: after a file switch the closure still names the old
    // file, but the store already holds the newly selected one.
    const store = useEditorStore.getState()
    const path = targetPath ?? store.currentFilePath
    if (!path) return
    // Diff mode is git-only: non-git workspaces have shadow snapshots for
    // restore, but no real baseline to review against.
    if (!store.isGitWorkspace) return
    // Never render one file's baseline against another file's text: swap the
    // stale diff for this file before the async probe below, but keep the
    // chosen baseline (source/ref) so the baseline dropdown doesn't unmount
    // and pop back in on every file switch. The loading state below
    // overwrites baseContent in the same tick.
    setDiffState((prev) => (prev && prev.filePath !== path ? { ...prev, filePath: path } : prev))
    const docContent = path === store.currentFilePath ? store.content : ''
    const pending = store.aiPendingEdit && store.aiPendingEdit.filePath === path
      ? store.aiPendingEdit.previousContent
      : null

    const fetchBase = async (source: 'head' | 'index' | 'branch', ref?: string): Promise<string | null> => {
      try {
        const refParam = source === 'branch' && ref ? `&ref=${encodeURIComponent(ref)}` : ''
        const res = await fetch(
          `${API_BASE}/api/workspace/diff-base?path=${encodeURIComponent(path)}&source=${source}${refParam}`,
          { signal: AbortSignal.timeout(8000) }
        )
        if (!res.ok) return null
        const data = await res.json()
        return data.has_base && data.base_content != null ? (data.base_content as string) : null
      } catch {
        return null
      }
    }

    if (pending) {
      setDiffState({ filePath: path, baseContent: pending, label: 'Before AI edit', source: null })
      return
    }

    // Mount the pane for this file immediately (plain text while loading) so
    // switching files in diff mode never flashes back to the editor surface.
    // Keep the previous baseline selection visible during the probe (or show
    // the usual 'index' default optimistically on first toggle) so the
    // baseline dropdown stays mounted instead of flickering out and back.
    setDiffState((prev) => ({
      filePath: path,
      baseContent: docContent,
      label: 'Loading…',
      source: prev?.source ?? (isGitWorkspace ? 'index' : null),
      ref: prev?.ref ?? null,
      loading: true,
    }))
    const clearLoading = () =>
      setDiffState((prev) => (prev?.loading && prev.filePath === path ? null : prev))

    let base: string | null
    let source: 'head' | 'index' | 'branch' | null = sourceOverride ?? 'index'
    let label = !isGitWorkspace
      ? 'Snapshot baseline'
      : source === 'head'
        ? 'Git HEAD'
        : source === 'branch'
          ? `Branch ${refOverride ?? ''}`
          : 'Staged baseline'

    if (sourceOverride) {
      base = await fetchBase(sourceOverride, refOverride)
      if (base === null) {
        toast.info(sourceOverride === 'head'
          ? 'No committed version yet — nothing to compare against HEAD.'
          : sourceOverride === 'branch'
            ? `No version of this file in ${refOverride ?? 'that branch'} yet.`
            : 'Nothing staged yet for this file.')
        clearLoading()
        return
      }
    } else {
      base = path === store.currentFilePath ? store.diffBaseContent : null
      // A file switch resets the cached base to null; fetch the index
      // baseline directly instead of trusting the (just-cleared) cache.
      if (base === null) {
        base = await fetchBase('index')
      }
      // After staging, the snapshot base equals the document. Compare with the
      // committed version instead so the user can still see what they changed.
      if (base === null || normalizeMarkdownText(base) === normalizeMarkdownText(docContent)) {
        const headBase = await fetchBase('head')
        if (headBase !== null) {
          base = headBase
          source = 'head'
          label = isGitWorkspace ? 'Git HEAD' : 'Snapshot baseline'
        } else if (base === null) {
          // No staged snapshot and no committed version (never-staged new
          // file): diff against empty, so the file shows as all additions.
          // A staged new file instead keeps its index base (even when it
          // equals the document): rejecting there restores the staged text,
          // never the synthetic empty base.
          base = ''
          source = null
          label = 'New file'
        }
      }
    }

    if (base === null) {
      toast.info('No baseline yet — stage or snapshot a version first.')
      clearLoading()
      return
    }
    // The file may have switched again while probing; only open for `path`
    // if it is still the open file (or no file switch happened).
    if (useEditorStore.getState().currentFilePath !== path) {
      clearLoading()
      return
    }
    setDiffState({ filePath: path, baseContent: base, label, source, ref: source === 'branch' ? refOverride ?? null : null })
    // Diff mode IS review mode: decisions are available inline immediately,
    // with any previously persisted decisions for this baseline restored.
    const review = openReviewFor(path, base, docContent, 'manual')
    if (review) {
      useReviewStore.getState().openReview(review)
    }
  }, [isGitWorkspace])

  const handleToggleDiffMode = useCallback(() => {
    if (!isGitWorkspace) return
    if (diffMode) {
      setDiffMode(false)
      setDiffState(null)
    } else {
      setDiffMode(true)
      void handleOpenDiff()
    }
  }, [diffMode, handleOpenDiff, isGitWorkspace, setDiffMode])

  // A workspace switch can leave diff mode active while the new folder has no
  // git baseline. Drop out instead of showing a shadow-snapshot diff.
  useEffect(() => {
    if (diffMode && !isGitWorkspace) setDiffMode(false)
  }, [diffMode, isGitWorkspace, setDiffMode])

  // Esc exits diff mode (the commit popup consumes the first Esc).
  useEffect(() => {
    if (!diffMode) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if ((e.target as HTMLElement | null)?.closest?.('input[aria-label="Commit message"]')) return
      setDiffMode(false)
      setDiffState(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [diffMode, setDiffMode])

  const activeReviewKey = useReviewStore((s) => s.activeKey)
  const reviewsMap = useReviewStore((s) => s.reviews)
  const activeReviewRaw = activeReviewKey ? reviewsMap[activeReviewKey] : null
  const activeReview = activeReviewRaw && activeReviewRaw.filePath === currentFilePath ? activeReviewRaw : null
  const reviewCounts = diffMode && activeReview ? countReview(activeReview.hunks, activeReview.decisions) : null

  const handleStageAll = useCallback(async () => {
    if (!currentFilePath || refuseWhileAiBusy()) return
    const saveOk = await handleSave()
    if (saveOk === false) {
      toast.error('Could not save the file — stage all cancelled.')
      return
    }
    try {
      const res = await fetch(`${API_BASE}/api/workspace/stage-all`, {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        toast.error(`Failed to stage all changes: ${err?.detail || res.statusText}`)
        return
      }
      toast.success('Staged all changes')
      await refreshDiffBase(currentFilePath)
      refreshWorkspaceStatus(true)
    } catch (err) {
      toast.error(`Network error while staging all: ${err instanceof Error ? err.message : 'Unknown error'}`)
    }
  }, [currentFilePath, handleSave])

  const handleOpenRestore = async () => {
    if (refuseWhileAiBusy()) return
    if (isDirty) {
      await handleSave()
    }
    setShowRestoreModal(true)
  }

  const stageDisabled = !currentFilePath || !hasDiffChanges || isStaging || isDeleted || isAiBusy
  const unstageDisabled = !currentFilePath || !isStaged || isUnstaging || isAiBusy
  const handleCommitConfirm = async (
    title: string,
    comment: string,
    selectedPaths: string[],
    autoStagePaths: string[]
  ) => {
    if (!currentFilePath || selectedPaths.length === 0) return
    const selected = new Set(selectedPaths)
    const includesActive = selected.has(currentFilePath)
    setIsCommitting(true)
    try {
      const saveOk = await handleSave()
      if (!saveOk) {
        console.error('Commit aborted because save operation failed.')
        setIsCommitting(false)
        return
      }

      if (includesActive && !isStaged) {
        const stageRes = await fetch(`${API_BASE}/api/workspace/stage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: currentFilePath, content }),
          signal: AbortSignal.timeout(10000),
        })
        if (!stageRes.ok) {
          const err = await stageRes.json().catch(() => null)
          toast.error(`Failed to stage file before commit: ${err?.detail || 'Unknown error'}`)
          setIsCommitting(false)
          return
        }
      }

      // Stage the manifest only when the dialog offered it for auto-staging
      // (already-staged manifests commit their staged content as-is).
      if (
        associatedManifestPath &&
        selected.has(associatedManifestPath) &&
        isAssociatedManifestModified &&
        !fileStatusMap[associatedManifestPath]?.startsWith('staged')
      ) {
        const manifestContent = manifestStageContent(openedFiles, associatedManifestPath)
        const manifestRes = await fetch(`${API_BASE}/api/workspace/stage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: associatedManifestPath, content: manifestContent }),
          signal: AbortSignal.timeout(10000),
        })
        if (!manifestRes.ok) {
          const err = await manifestRes.json().catch(() => null)
          toast.error(`Failed to stage manifest before commit: ${err?.detail || 'Unknown error'}`)
          return
        }
      }

      // The backend commits exactly `paths`; other staged files stay staged.
      const res = await fetch(`${API_BASE}/api/workspace/commit-selected`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: includesActive ? currentFilePath : undefined,
          paths: selectedPaths,
          auto_stage_paths: autoStagePaths,
          title,
          comment,
        }),
        signal: AbortSignal.timeout(15000),
      })

      if (res.ok) {
        const data = await res.json()
        if (includesActive) {
          if (typeof data.base_content === 'string') {
            setDiffBaseContent(data.base_content)
          }
          updateFileContent(currentFilePath, content)
          markFileClean(currentFilePath)
        }
        const committedPaths: string[] = Array.isArray(data.committed_paths) ? data.committed_paths : selectedPaths
        for (const p of committedPaths) {
          if (p === currentFilePath) continue
          const entry = openedFiles.find((f) => f.path === p)
          if (entry?.content) {
            updateFileContent(p, entry.content)
          }
          markFileClean(p)
        }
        setShowCommitDialog(false)
        refreshWorkspaceStatus(true)
      } else {
        const err = await res.json().catch(() => null)
        toast.error(`Git commit failed: ${err?.detail || 'Unknown error'}`)
      }
    } catch (err: unknown) {
      console.error('Failed to commit:', err)
      toast.error('Network error while committing changes')
    } finally {
      setIsCommitting(false)
    }
  }

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleSave()
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [handleSave])

  // Drag-to-resize handler for sidebar panels
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (filesDraggingRef.current) {
        const newWidth = Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, e.clientX))
        setFilesPanelWidth(newWidth)
      } else if (aiDraggingRef.current) {
        const newWidth = Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, window.innerWidth - e.clientX))
        setPanelWidth(newWidth)
      }
    }
    const handleMouseUp = () => {
      if (filesDraggingRef.current) {
        filesDraggingRef.current = false
        localStorage.setItem('simple-files-panel-width', String(filesPanelWidthRef.current))
      }
      if (aiDraggingRef.current) {
        aiDraggingRef.current = false
        localStorage.setItem('simple-ai-panel-width', String(panelWidthRef.current))
      }
      setIsResizing(false)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  return (
    <div className="h-screen flex bg-[var(--bg-editor)] p-2 overflow-hidden select-none">
      {/* Left Sidebar (FileSidebar) with Slide/Fade Transition */}
      <div
        className="shrink-0 overflow-hidden flex"
        style={{
          width: filesPanelOpen ? filesPanelWidth + 8 : 0,
          opacity: filesPanelOpen ? 1 : 0,
          transform: filesPanelOpen ? 'translateX(0)' : 'translateX(-16px)',
          transition: isResizing ? 'none' : 'width 350ms cubic-bezier(0.16, 1, 0.3, 1), transform 350ms cubic-bezier(0.16, 1, 0.3, 1), opacity 350ms cubic-bezier(0.16, 1, 0.3, 1)',
        }}
      >
        <div style={{ width: filesPanelWidth }} className="h-full bg-transparent overflow-y-auto min-w-0">
          <FileSidebar
            onSaveCurrentFile={handleSave}
            filesPanelOpen={filesPanelOpen}
            setFilesPanelOpen={setFilesPanelOpen}
            aiPanelOpen={panelOpen}
            setAiPanelOpen={setPanelOpen}
            onStage={handleStageOrSnapshot}
            onUnstage={handleUnstage}
            onStageAll={handleStageAll}
            onChooseCommitFiles={isGitWorkspace && !aiPendingEdit ? () => setShowCommitDialog(true) : undefined}
            onToggleDiff={handleToggleDiffMode}
            onOpenDiffForFile={(path) => {
              // Keep a branch baseline across file switches in diff mode.
              if (diffState?.source === 'branch' && diffState.ref) void handleOpenDiff(path, 'branch', diffState.ref)
              else void handleOpenDiff(path)
            }}
            onCloseDiffView={() => setDiffState(null)}
            diffMode={diffMode}
            diffBaseSource={diffState?.source ?? null}
            diffBaseRef={diffState?.source === 'branch' ? diffState.ref ?? null : null}
            onChangeDiffBase={(src, ref) => { if (diffState) void handleOpenDiff(diffState.filePath, src, ref) }}
            onRestore={handleOpenRestore}
            stageDisabled={stageDisabled}
            unstageDisabled={unstageDisabled}
            restoreDisabled={!canRestore}
            stageLabel={isGitWorkspace ? 'Stage' : 'Snapshot'}
            isStaging={isStaging}
            isUnstaging={isUnstaging}
            isRestoring={isRestoring}
          />
        </div>
        <div
          onMouseDown={(e) => {
            e.preventDefault()
            filesDraggingRef.current = true
            setIsResizing(true)
            document.body.style.cursor = 'col-resize'
            document.body.style.userSelect = 'none'
          }}
          className="w-2 cursor-col-resize flex-shrink-0 relative group transition-all"
        >
          <div className="absolute top-1/2 -translate-y-1/2 left-1/2 -translate-x-1/2 w-[4px] h-8 rounded-full bg-[var(--border)] opacity-0 group-hover:opacity-100 group-hover:bg-[var(--text-muted)] transition-all duration-200" />
        </div>
      </div>

      {/* Floating Manuscript Editor Card */}
      <div className="editor-card flex-1 bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[14px] shadow-[0_2px_8px_rgba(0,0,0,0.03),0_16px_48px_rgba(0,0,0,0.06)] flex flex-col overflow-hidden min-w-0 select-text animate-scale-in relative">
        {/* Peek zone: hovering the editor's left edge reveals the panel
            toggle while the files sidebar is collapsed; it fades after a
            couple of seconds away from the edge. */}
        {!filesPanelOpen && (
          <div
            className="absolute left-0 top-0 bottom-0 w-6 z-10"
            onMouseEnter={showPeek}
            onMouseLeave={scheduleHidePeek}
          />
        )}
        {!filesPanelOpen && (
          <div
            className="absolute top-4 left-4 z-20 transition-opacity duration-200"
            style={{
              opacity: peekVisible ? 1 : 0,
              pointerEvents: peekVisible ? 'auto' : 'none',
            }}
            onMouseEnter={showPeek}
            onMouseLeave={scheduleHidePeek}
          >
            <PanelsControl
              variant="editor"
              filesOpen={filesPanelOpen}
              onToggleFiles={() => setFilesPanelOpen(true)}
            />
          </div>
        )}

        {/* Deleted File Warning Banner */}
        {isDeleted && (
          <div className="bg-[var(--danger-bg)] border-b border-[var(--danger-muted)] px-6 py-2.5 flex items-center gap-2 text-xs text-[var(--danger)] select-none shrink-0">
            <span className="w-2 h-2 rounded-full bg-[var(--danger)] animate-pulse shrink-0" />
            <span>
              {isGitWorkspace
                ? `This file was deleted in Git (${currentStatus === 'staged_deleted' ? 'staged' : 'unstaged'}). Viewing in read-only mode.`
                : 'This file was deleted. Viewing snapshot in read-only mode.'}
            </span>
          </div>
        )}

        {/* Scrolling Editor area */}
        <div ref={editorContainerRef} className="editor-scroll-container flex-1 p-8 overflow-y-auto min-w-0 relative">
          <NovelEditor showInlinePopup={true} onSave={handleSave} />
        </div>

        {/* Bottom bar: Summarize (when a manifest covers the document) and the stats
            pill. Version actions live in the sidebar footer. */}
        {Boolean(currentFilePath) && (showSummarize || showStats) && (
          <div className="editor-bottom-bar shrink-0 px-4 py-2 flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] bg-[var(--bg)]/90 backdrop-blur-[2px] z-10 select-none">
            {showSummarize ? (
              <button
                onClick={() => setShowManifestDialog(true)}
                disabled={!canSummarize}
                aria-label="Summarize"
                className={`flex items-center gap-1.5 h-6 px-2 rounded-[6px] text-[10px] font-medium transition-colors ${
                  canSummarize
                    ? 'text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--border-sidebar)]/60 cursor-pointer active:scale-[0.98]'
                    : 'text-[var(--text-muted)] opacity-60 cursor-not-allowed'
                }`}
                title={summarizeTooltip}
              >
                <FileText className="w-3.5 h-3.5" strokeWidth={1.75} />
                {settings?.show_file_action_labels && <span>Summarize</span>}
              </button>
            ) : <span />}
            {showStats && (
              <div className="px-2.5 py-1 bg-[var(--bg)]/80 backdrop-blur-[2px] border border-[var(--border-subtle)] rounded-[6px] text-[10px] text-[var(--text-secondary)] font-medium shadow-sm select-none animate-fade-in">
                {settings?.editor_stats === 'words' && `${wordCount} words`}
                {settings?.editor_stats === 'characters' && `${charCount} characters`}
                {settings?.editor_stats === 'both' && `${wordCount} words · ${charCount} chars`}
              </div>
            )}
          </div>
        )}

        {/* Review counter: subtle, bottom-left (stats pill owns bottom-right). */}
        {diffMode && reviewCounts && reviewCounts.total > 0 && (
          <div className="absolute bottom-4 left-4 z-10 px-2.5 py-1 bg-[var(--bg)]/80 backdrop-blur-[2px] border border-[var(--border-subtle)] rounded-[6px] text-[10px] text-[var(--text-secondary)] font-medium shadow-sm select-none animate-fade-in">
            {[
              reviewCounts.accepted > 0 ? `${reviewCounts.accepted} accepted` : null,
              reviewCounts.remaining > 0 ? `${reviewCounts.remaining} pending` : null,
              `${reviewCounts.total} changes`,
            ].filter(Boolean).join(' · ')}
          </div>
        )}
      </div>

      {/* Right Sidebar (SimpleAssist) with Slide/Fade Transition */}
      <div
        className="shrink-0 overflow-hidden flex"
        style={{
          width: panelOpen ? panelWidth + 8 : 0,
          opacity: panelOpen ? 1 : 0,
          transform: panelOpen ? 'translateX(0)' : 'translateX(16px)',
          transition: isResizing ? 'none' : 'width 350ms cubic-bezier(0.16, 1, 0.3, 1), transform 350ms cubic-bezier(0.16, 1, 0.3, 1), opacity 350ms cubic-bezier(0.16, 1, 0.3, 1)',
        }}
      >
        <div
          onMouseDown={(e) => {
            e.preventDefault()
            aiDraggingRef.current = true
            setIsResizing(true)
            document.body.style.cursor = 'col-resize'
            document.body.style.userSelect = 'none'
          }}
          className="w-2 cursor-col-resize flex-shrink-0 relative group transition-all"
        >
          <div className="absolute top-1/2 -translate-y-1/2 left-1/2 -translate-x-1/2 w-[4px] h-8 rounded-full bg-[var(--border)] opacity-0 group-hover:opacity-100 group-hover:bg-[var(--text-muted)] transition-all duration-200" />
        </div>
        <div style={{ width: panelWidth }} className="h-full bg-transparent overflow-y-auto min-w-0">
          <SimpleAssist />
        </div>
      </div>

      {showSettings && (
        <SettingsModal onClose={() => setShowSettings(false)} />
      )}

      {showRestoreModal && currentFilePath && (
        <RestoreConfirmModal
          isOpen={showRestoreModal}
          onClose={() => setShowRestoreModal(false)}
          onConfirm={handleRestoreConfirm}
          fileName={currentFilePath.split('/').pop() || currentFilePath}
          filePath={currentFilePath}
          isGitWorkspace={Boolean(isGitWorkspace)}
          isDeleted={isDeleted}
          isRestoring={isRestoring}
          fileStatus={currentStatus}
          hasCommittedVersion={hasCommittedVersion}
          hasUnstagedChanges={Boolean(
            (diffBaseContent !== null && normalizedContent !== normalizedDiffBase) || isDirty
          )}
        />
      )}

      <HoverTooltip />
      {isExportOpen && (
        <ExportModal start={exportStart} onClose={closeExport} onBeforeExport={flushBeforeExport} />
      )}
      {/* Manifest Summary Dialog */}
      {showManifestDialog && !isManifest && manifestInfo?.manifest_exists && manifestInfo?.filename === currentFilePath?.split('/').pop() && currentFilePath && (
        <ManifestSummaryDialog
          key={currentFilePath}
          isOpen={showManifestDialog}
          onClose={() => setShowManifestDialog(false)}
          filePath={currentFilePath}
          manifestPath={manifestInfo.manifest_path}
          currentSummary={manifestInfo.current_summary}
          initialTitle={manifestInfo.current_title}
          initialSummary={manifestInfo.current_summary_text}
          documentContent={content}
          onSummaryUpdated={(newSummary) => {
            const parsed = parseManifestEntry(newSummary)
            setManifestInfo((prev) => (prev ? {
              ...prev,
              current_summary: newSummary,
              current_title: parsed.title,
              current_summary_text: parsed.summary,
            } : null))
          }}
        />
      )}

      {/* Commit Dialog */}
      {showCommitDialog && currentFilePath && isGitWorkspace && (
        <CommitDialog
          isOpen={showCommitDialog}
          onClose={() => setShowCommitDialog(false)}
          onCommit={handleCommitConfirm}
          filePath={currentFilePath}
          baseContent={diffBaseContent}
          currentContent={content}
          isCommitting={isCommitting}
        />
      )}
    </div>
  )
}
