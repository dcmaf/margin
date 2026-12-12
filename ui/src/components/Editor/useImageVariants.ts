import { useEffect, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { removeImageVariants } from '../../lib/media'
import type { ImageVariant, ImageVariantGroup, RemoveVariantsResult } from '../../lib/media'
import { availableVariants, stepVariant, survivingVariant } from '../../lib/imageVariants'
import { useEditorStore } from '../../stores/editorStore'
import { useImageVariantsStore } from '../../stores/imageVariantsStore'
import { toast } from '../../stores/toastStore'

/** A removal waiting for the user's OK in the confirm dialog.
 *  `switchTo`: "Remove shown" first steps the image to this variant. */
export interface PendingRemoval {
  title: string
  message: string
  paths: string[]
  switchTo?: string
}

export interface ImageVariantsState {
  group: ImageVariantGroup | null | undefined
  /** Variants still on disk (plus the shown one), in stepper order. */
  available: ImageVariant[]
  /** When the shown image's file is missing: the newest surviving
   *  variant to switch to (null when there is none). */
  replacement: ImageVariant | null
  hasVariants: boolean
  /** Index of the shown image in `available` (-1 when unknown). */
  position: number
  currentVariant: ImageVariant | undefined
  isStripOpen: boolean
  toggleStrip: () => void
  removing: boolean
  pendingRemoval: PendingRemoval | null
  deleteFiles: boolean
  setDeleteFiles: (v: boolean) => void
  showVariant: (path: string) => void
  stepTo: (dir: 1 | -1) => void
  removeOne: (path: string) => void
  removeShown: () => void
  keepOnly: () => void
  confirmRemoval: () => void
  cancelRemoval: () => void
}

/** Images the open document uses right now (saves lag behind edits). */
function liveImages(editor: Editor): string[] {
  const out: string[] = []
  editor.state.doc.descendants((n) => {
    if (n.type.name === 'image' && typeof n.attrs.src === 'string') out.push(n.attrs.src)
    return true
  })
  return out
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many
}

/** Tell the user about files that stayed on disk. */
function reportKeptFiles(result: RemoveVariantsResult) {
  if (result.inUse.length) {
    const n = result.inUse.length
    toast.info(`${n} ${plural(n, 'file is', 'files are')} still used by a chapter (or a chapter couldn't be checked) and ${plural(n, 'was', 'were')} kept.`)
  }
  if (result.failed.length) {
    const n = result.failed.length
    toast.error(`${n} ${plural(n, 'file', 'files')} could not be deleted — ${plural(n, 'it may be', 'they may be')} open in another program.`)
  }
}

/**
 * Variant group of the image showing `srcPath` (images that replaced each
 * other in this spot) and the actions on it. The group is looked up when
 * the image is selected; stepping swaps only this node's src, so caption,
 * size and alignment stay and Ctrl+Z undoes it.
 */
export function useImageVariants({ editor, srcPath, selected, broken = false, updateAttributes }: {
  editor: Editor
  srcPath: string
  selected: boolean
  /** The shown file failed to load: look the group up to offer a survivor. */
  broken?: boolean
  updateAttributes: (attrs: Record<string, unknown>) => void
}): ImageVariantsState {
  const group = useImageVariantsStore((s) => (srcPath ? s.byPath[srcPath] : undefined))
  // Refetched on every selection (the cached group shows meanwhile): files
  // deleted outside the app drop out of the series server-side.
  useEffect(() => {
    if ((selected || broken) && srcPath.startsWith('assets/') && editor.isEditable) {
      void useImageVariantsStore.getState().load(srcPath, true)
    }
  }, [selected, broken, srcPath, editor.isEditable])

  const [stripOpen, setStripOpen] = useState(false)
  const [deleteFiles, setDeleteFiles] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null)

  const available = availableVariants(group, srcPath)

  const showVariant = (path: string) => {
    if (path && path !== srcPath) updateAttributes({ src: path })
  }
  const stepTo = (dir: 1 | -1) => {
    const next = stepVariant(group, srcPath, dir)
    if (next) showVariant(next.path)
  }

  const askRemoval = (removal: PendingRemoval) => {
    if (removing) return
    setDeleteFiles(false)
    setPendingRemoval(removal)
  }

  // `shown` is the image the document shows once the removal lands.
  const removeVariants = async (paths: string[], shown: string) => {
    if (paths.length === 0) return
    setRemoving(true)
    try {
      const result = await removeImageVariants({
        paths,
        current: shown,
        deleteFiles,
        openFile: useEditorStore.getState().currentFilePath,
        openFileImages: liveImages(editor),
      })
      const store = useImageVariantsStore.getState()
      store.forget(group ? group.variants.map((v) => v.path) : paths)
      store.put(result.group, shown)
      reportKeptFiles(result)
      if (!result.group) setStripOpen(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove variants')
    } finally {
      setRemoving(false)
    }
  }

  const confirmRemoval = () => {
    const r = pendingRemoval
    if (!r) return
    setPendingRemoval(null)
    if (r.switchTo) updateAttributes({ src: r.switchTo })
    void removeVariants(r.paths, r.switchTo ?? srcPath)
  }

  const removeOne = (path: string) => askRemoval({
    title: 'Remove this variant?',
    message: 'It leaves this image\'s series and no longer appears in the stepper.',
    paths: [path],
  })

  // Remove the variant being shown: the image first steps to its
  // neighbour (one undoable edit), then the old one leaves the series.
  const removeShown = () => {
    const next = stepVariant(group, srcPath, -1) ?? stepVariant(group, srcPath, 1)
    if (!next) return
    askRemoval({
      title: 'Remove the shown variant?',
      message: 'The image switches to the neighbouring variant, and this one leaves the series.',
      paths: [srcPath],
      switchTo: next.path,
    })
  }

  const keepOnly = () => {
    if (!group) return
    const others = group.variants.filter((v) => v.path !== srcPath).map((v) => v.path)
    const n = others.length
    askRemoval({
      title: 'Keep only this image?',
      message: `The other ${n} ${plural(n, 'variant leaves', 'variants leave')} the series, and the stepper disappears.`,
      paths: others,
    })
  }

  return {
    group,
    available,
    replacement: broken ? survivingVariant(group, srcPath) : null,
    hasVariants: available.length > 1,
    position: available.findIndex((v) => v.path === srcPath),
    currentVariant: group?.variants.find((v) => v.path === srcPath),
    isStripOpen: selected && stripOpen,
    toggleStrip: () => setStripOpen((o) => !o),
    removing,
    pendingRemoval,
    deleteFiles,
    setDeleteFiles,
    showVariant,
    stepTo,
    removeOne,
    removeShown,
    keepOnly,
    confirmRemoval,
    cancelRemoval: () => setPendingRemoval(null),
  }
}
