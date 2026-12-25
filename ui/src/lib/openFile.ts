import { API_BASE } from './api'
import { useEditorStore } from '../stores/editorStore'
import { useSettingsStore } from '../stores/settingsStore'
import { toast } from '../stores/toastStore'
import { isManifestPath } from './manifestValidator'
import { refreshWorkspaceStatus } from './workspaceStatus'
import { saveCurrentFile } from './saveFile'
import { refuseWhileAiBusy } from './aiRunGuard'

// Bumped on every switch so a slow lazy-load cannot land after a newer switch.
let switchGeneration = 0
// Switches still in progress; while any is, "open the open file" is a real switch back.
let switchesInFlight = 0

/**
 * Drop an unaccepted AI preview before leaving the file. Its pre-AI text is put back
 * only when the preview belongs to the open file; a preview from another file would
 * otherwise be saved into this one. (Harness reviews never get here: refuseWhileAiBusy
 * blocks leaving while one is pending.)
 */
function discardPendingAiPreview(targetPath: string): void {
  const store = useEditorStore.getState()
  if (!store.aiPendingEdit || !store.currentFilePath || store.currentFilePath === targetPath) return
  store.editor?.commands.clearAiHighlight()
  if (store.aiPendingEdit.filePath === store.currentFilePath) {
    store.setContent(store.aiPendingEdit.previousContent)
  }
  store.setAiPendingEdit(null)
}

/**
 * Flush the outgoing file and snapshot its text into openedFiles. Returns false when
 * the save failed: switching then would leave its unsaved text only in a background cache.
 */
async function flushOutgoingFile(targetPath: string): Promise<boolean> {
  const before = useEditorStore.getState()
  if (before.currentFilePath && before.currentFilePath !== targetPath && !(await saveCurrentFile())) {
    const name = before.currentFilePath.split('/').pop() || before.currentFilePath
    toast.error(`Could not save "${name}". Staying on it so your edits are not lost.`)
    return false
  }
  const { currentFilePath, content, updateFileContent } = useEditorStore.getState()
  if (currentFilePath) updateFileContent(currentFilePath, content)
  return true
}

type LoadedText = { text: string } | { problem: string }

const SERVER_DOWN = 'Margin\'s server isn\'t answering. Check that it is running.'
const UNREADABLE = 'It may have been moved or deleted, or it isn\'t plain text.'

async function fetchFileText(path: string): Promise<LoadedText> {
  try {
    const res = await fetch(`${API_BASE}/api/workspace/files/${encodeURIComponent(path)}`, {
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return { problem: res.status >= 500 ? SERVER_DOWN : UNREADABLE }
    const data: { content?: unknown } = await res.json()
    return typeof data.content === 'string' ? { text: data.content } : { problem: UNREADABLE }
  } catch (err) {
    console.error('Failed to fetch file content', err)
    return { problem: SERVER_DOWN }
  }
}

/** The file's text, fetched if it was never loaded (manifests always re-fetch). Null when it is not an opened file. */
async function ensureFileContent(path: string): Promise<LoadedText | null> {
  const file = useEditorStore.getState().openedFiles.find((f) => f.path === path)
  if (!file) return null
  const needsFetch = (!file.content && !file.originalContent) || isManifestPath(path)
  if (!needsFetch) return { text: file.content || '' }

  useEditorStore.getState().setIsDocumentLoading(true)
  const loaded = await fetchFileText(path)
  if ('text' in loaded) useEditorStore.getState().loadFileContent(path, loaded.text)
  return loaded
}

function reportUnopened(path: string, problem: string): void {
  toast.error(`Could not open "${path.split('/').pop()}". ${problem}`, {
    label: 'Try again',
    run: () => void openWorkspaceFile(path),
  })
}

/**
 * Switch the editor to another workspace file. This is the only safe way to change the
 * active document: it flushes the outgoing file, then sets the new path and that file's
 * content together. Setting `currentFilePath` alone leaves the old text in `content`, and
 * the next save writes it into the new file.
 *
 * Returns false when the path is not an opened file, its text could not be loaded, an AI edit
 * blocks leaving, the outgoing save failed, or a newer switch superseded this one.
 */
export async function openWorkspaceFile(path: string): Promise<boolean> {
  // Opening the open file is not a switch: keep its text and any AI preview. (Unless a
  // switch away is still loading: then this click must win and cancel it.)
  if (path === useEditorStore.getState().currentFilePath && switchesInFlight === 0) return true
  // An AI edit tied to this file is running, or its harness review awaits Accept/Reject.
  if (refuseWhileAiBusy()) return false
  switchesInFlight++
  try {
    return await switchTo(path, ++switchGeneration)
  } finally {
    switchesInFlight--
  }
}

async function switchTo(path: string, generation: number): Promise<boolean> {
  discardPendingAiPreview(path)
  if (!(await flushOutgoingFile(path))) return false
  if (generation !== switchGeneration) return false

  const loaded = await ensureFileContent(path)
  if (generation !== switchGeneration) return false
  // Stay on the open file when this one did not load. Showing it empty, or as an old copy, would
  // let the next save write that over the real file.
  if (!loaded || 'problem' in loaded) {
    useEditorStore.getState().setIsDocumentLoading(false)
    if (loaded) reportUnopened(path, loaded.problem)
    return false
  }

  const ws = useSettingsStore.getState().settings?.linked_workspace_dir ?? null
  useEditorStore.getState().setCurrentFilePath(path, ws)
  useEditorStore.setState({ content: loaded.text, isDocumentLoading: false })
  refreshWorkspaceStatus(true)
  return true
}
