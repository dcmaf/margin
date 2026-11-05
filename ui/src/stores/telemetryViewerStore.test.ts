import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createElement } from 'react'
import { ImagineRequestError } from '../lib/media'
import { useTelemetryViewerStore, viewTelemetryAction } from './telemetryViewerStore'
import { toast, useToastStore } from './toastStore'
import { Toaster } from '../components/Toaster'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const telemetry = { kind: 'image_generation', details: { Status: 'error' } }

describe('viewTelemetryAction', () => {
  beforeEach(() => useTelemetryViewerStore.getState().close())

  it('is undefined for errors without telemetry', () => {
    expect(viewTelemetryAction(new Error('x'), 'T')).toBeUndefined()
    expect(viewTelemetryAction(new ImagineRequestError('x', null), 'T')).toBeUndefined()
  })

  it('opens the failed request’s telemetry in the app-wide viewer', () => {
    const action = viewTelemetryAction(new ImagineRequestError('bad key', telemetry), 'Imagine again (failed)')!
    expect(action.label).toBe('View telemetry')
    action.run()
    expect(useTelemetryViewerStore.getState().viewing).toEqual({ title: 'Imagine again (failed)', data: telemetry })
  })
})

describe('toast actions', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    useToastStore.setState({ toasts: [] })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
  })

  it('renders the action, runs it, and dismisses the toast', () => {
    const run = vi.fn()
    act(() => toast.error('Image provider error (422): size must be 512x512', { label: 'View telemetry', run }))
    act(() => root.render(createElement(Toaster)))
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'View telemetry')!
    act(() => button.click())
    expect(run).toHaveBeenCalledOnce()
    expect(useToastStore.getState().toasts).toEqual([])
  })

  it('keeps toasts with an action longer than plain ones', () => {
    act(() => {
      toast.error('plain')
      toast.error('with action', { label: 'View telemetry', run: () => {} })
    })
    act(() => vi.advanceTimersByTime(5000))
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(['with action'])
    act(() => vi.advanceTimersByTime(8000))
    expect(useToastStore.getState().toasts).toEqual([])
  })
})
