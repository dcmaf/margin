import { API_BASE } from './api'
import { useEditorStore } from '../stores/editorStore'
import { refreshWorkspaceStatus, normalizeMarkdownText } from './workspaceStatus'
import { isWritingTurnActive, savableContent } from './aiRunGuard'
import { toast } from '../stores/toastStore'

export interface SaveOptions {
  keepalive?: boolean
  force?: boolean
}

let inFlightPromise: Promise<boolean> | null = null
let inFlightPath: string | null = null
let inFlightContent: string | null = null

/**
 * Saves the current active document to disk.
 * Adheres to the 5-tier race-free save architecture:
 * - Debounced idle typing (2s)
 * - Editor blur
 * - Tab visibility change & window blur
 * - Manual Ctrl+S / Mod+S
 * - Pre-flight AI assist query saves
 * - Unload safety net (keepalive beacon requests on pagehide / beforeunload)
 *
 * Returns true if saved or already clean, false if an error occurred.
 */
export async function saveCurrentFile(options?: SaveOptions): Promise<boolean> {
  const store = useEditorStore.getState()
  const path = store.currentFilePath
  if (!path) return true

  // Nothing of ours to save while the document is loading, or for a path restored
  // before the file list arrived (no entry: the editor never loaded its text). Saving
  // then would write the empty editor over the file — even when forced.
  if (store.isDocumentLoading) return true
  const file = store.openedFiles.find((f) => f.path === path)
  if (!file) return true

  // Avoid saving deleted files
  const currentStatus = store.fileStatusMap[path]
  if (currentStatus === 'staged_deleted' || currentStatus === 'unstaged_deleted') {
    return true
  }

  // The editor text, or the pre-AI text of this file's unaccepted endpoint preview.
  // Null while a harness review is pending: the agent's version is already on disk,
  // and saving the pre-run text (even when forced) would silently undo it.
  const fileContent = savableContent(path)
  if (fileContent === null) return true

  const isDirty = normalizeMarkdownText(file.originalContent || '') !== normalizeMarkdownText(fileContent || '')
  // The user emptied a file the editor had loaded; the backend refuses blank text otherwise.
  const clearsLoadedFile = !fileContent.trim() && Boolean((file.originalContent || '').trim())

  // Skip-If-Clean Guard: Check isDirty before issuing network requests
  if (!isDirty && !options?.force) {
    return true
  }

  // A review-thread writing turn is capturing disk changes: hold the save (the editor
  // keeps the text; the turn's end saves it). Only the unload safety net goes through,
  // so closing the tab mid-turn doesn't lose typing.
  if (isWritingTurnActive() && !options?.keepalive) {
    if (options?.force) toast.info('Saving waits until the review thread finishes editing.')
    return false
  }

  // Deduplicate overlapping in-flight saves for identical path and content
  if (inFlightPromise && inFlightPath === path && inFlightContent === fileContent && !options?.force) {
    return inFlightPromise
  }

  const performSave = async (): Promise<boolean> => {
    try {
      store.setIsSaving(true)

      if (path.startsWith('prompts/')) {
        const filename = path.replace('prompts/', '')
        const res = await fetch(`${API_BASE}/api/assist/prompts/${encodeURIComponent(filename)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: fileContent }),
          keepalive: options?.keepalive ?? false,
          signal: AbortSignal.timeout(10000),
        })
        if (res.ok) {
          store.markFileClean(path, fileContent)
          return true
        }
        return false
      }

      const res = await fetch(`${API_BASE}/api/workspace/files/${encodeURIComponent(path)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clearsLoadedFile ? { content: fileContent, allow_empty: true } : { content: fileContent }),
        keepalive: options?.keepalive ?? false,
        signal: AbortSignal.timeout(10000),
      })

      if (res.ok) {
        // Name the text that was saved: anything typed meanwhile is still unsaved.
        store.markFileClean(path, fileContent)
        refreshWorkspaceStatus(true)
        return true
      }
      return false
    } catch (err) {
      console.error('Failed to save file:', err)
      if (!options?.keepalive) toast.error('Could not save file — your changes are still in the editor.')
      return false
    } finally {
      store.setIsSaving(false)
    }
  }

  // One write at a time, in order: two overlapping requests could reach the disk newest
  // first. An unload save can't wait, since the page is going away.
  const previous = options?.keepalive ? null : inFlightPromise
  const current = previous ? previous.then(performSave) : performSave()
  inFlightPath = path
  inFlightContent = fileContent
  inFlightPromise = current
  void current.finally(() => {
    if (inFlightPromise !== current) return
    inFlightPromise = null
    inFlightPath = null
    inFlightContent = null
  })
  return current
}

/**
 * Background flush (editor blur, idle debounce, file-switch flush). Never forced, so the
 * skip-if-clean guard holds: forcing would rewrite whatever text the editor holds into the
 * active path on every blur, over newer changes on disk (an agent's, or a restored file).
 * Mod+S calls saveCurrentFile({ force: true }) directly.
 *
 * `path` is the file the caller was editing. If it is no longer active, the switch that
 * changed it already flushed it, and saving here would write the new file's text instead.
 */
export function flushActiveFile(path?: string): Promise<boolean> {
  if (path && path !== useEditorStore.getState().currentFilePath) return Promise.resolve(true)
  return saveCurrentFile()
}
