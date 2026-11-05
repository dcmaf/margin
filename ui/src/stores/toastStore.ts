import { create } from 'zustand'

/** A button on a toast, e.g. "View telemetry" for a failed request. */
export interface ToastAction {
  label: string
  run: () => void
}

export interface Toast {
  id: number
  kind: 'success' | 'error' | 'info'
  message: string
  action?: ToastAction
}

let nextId = 1

/** Toasts with an action stay longer, so there is time to use it. */
const DISMISS_MS = 4500
const ACTION_DISMISS_MS = 12000

interface ToastState {
  toasts: Toast[]
  push: (kind: Toast['kind'], message: string, action?: ToastAction) => void
  dismiss: (id: number) => void
}

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (kind, message, action) =>
    set((state) => {
      const id = nextId++
      const toast: Toast = action ? { id, kind, message, action } : { id, kind, message }
      setTimeout(() => {
        useToastStore.getState().dismiss(id)
      }, action ? ACTION_DISMISS_MS : DISMISS_MS)
      return { toasts: [...state.toasts.slice(-3), toast] }
    }),
  dismiss: (id) => set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) })),
}))

export const toast = {
  success: (message: string) => useToastStore.getState().push('success', message),
  error: (message: string, action?: ToastAction) => useToastStore.getState().push('error', message, action),
  info: (message: string) => useToastStore.getState().push('info', message),
}
