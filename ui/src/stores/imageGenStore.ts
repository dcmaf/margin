import { create } from 'zustand'

export interface ImageGenDialogState {
  /** Initial prompt (empty for the slash entry). */
  initialPrompt: string
  /** Document position anchor for the insert (cursor). When replacing, the
   *  image's own position — "Draft from scene" reads the text before it. */
  anchorPos: number | null
  /** Re-imagine: src of the image to replace instead of inserting a new one. */
  replaceSrc?: string | null
  /** Look to preselect (e.g. the original image's look). */
  initialStyle?: string | null
}

interface ImageGenStore {
  dialog: ImageGenDialogState | null
  openDialog: (dialog: ImageGenDialogState) => void
  closeDialog: () => void
}

export const useImageGenStore = create<ImageGenStore>((set) => ({
  dialog: null,
  openDialog: (dialog) => set({ dialog }),
  closeDialog: () => set({ dialog: null }),
}))
