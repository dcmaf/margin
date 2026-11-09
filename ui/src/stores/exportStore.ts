import { create } from 'zustand'

/**
 * What the Export dialog opens with: one file (sidebar right-click), or the
 * whole project — every chapter, in the chapters manifest order.
 */
export type ExportStart = { kind: 'file'; path: string } | { kind: 'project' }

interface ExportState {
  isOpen: boolean
  start: ExportStart
  openExport: (path: string) => void
  openProjectExport: () => void
  closeExport: () => void
}

export const useExportStore = create<ExportState>((set) => ({
  isOpen: false,
  start: { kind: 'project' },
  openExport: (path) => set({ isOpen: true, start: { kind: 'file', path } }),
  openProjectExport: () => set({ isOpen: true, start: { kind: 'project' } }),
  closeExport: () => set({ isOpen: false }),
}))
