import { create } from 'zustand'
import type { TelemetryData } from '../lib/telemetry'
import { ImagineRequestError } from '../lib/media'
import type { ToastAction } from './toastStore'

/** App-wide telemetry viewer, for places that cannot host a modal well
 *  (e.g. the image pill inside a TipTap node view, or a toast). */
interface TelemetryViewerState {
  viewing: { title: string; data: TelemetryData } | null
  open: (title: string, data: TelemetryData) => void
  close: () => void
}

export const useTelemetryViewerStore = create<TelemetryViewerState>((set) => ({
  viewing: null,
  open: (title, data) => set({ viewing: { title, data } }),
  close: () => set({ viewing: null }),
}))

/** A "View telemetry" toast action for a failed Imagine request that carried
 *  telemetry; undefined when it did not. */
export function viewTelemetryAction(err: unknown, title: string): ToastAction | undefined {
  if (!(err instanceof ImagineRequestError) || !err.telemetry) return undefined
  const telemetry = err.telemetry
  return { label: 'View telemetry', run: () => useTelemetryViewerStore.getState().open(title, telemetry) }
}
