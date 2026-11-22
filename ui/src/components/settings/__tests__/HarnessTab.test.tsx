import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { HarnessesSettings } from '../HarnessTab'
import type { AppSettings } from '../../../stores/settingsStore'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('HarnessTab NSFW Endpoint Settings', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ harnesses: [] }),
    }))
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    vi.unstubAllGlobals()
  })

  const baseSettings: AppSettings = {
    default_mode: 'edit',
    default_verbosity: 'concise',
    show_thinking_by_default: false,
    pinned_ref_files: [],
    endpoints: {},
    active_endpoint: null,
    image_endpoints: {},
    active_image_endpoint: null,
  }

  it('disables NSFW toggle when no endpoint is configured', async () => {
    const updateSettings = vi.fn()

    await act(async () => {
      root.render(
        <HarnessesSettings
          settings={baseSettings}
          updateSettings={updateSettings}
          query=""
        />
      )
    })

    const toggle = container.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.disabled).toBe(true)
    expect(container.textContent).toContain('Disabled — no endpoint configured')
  })

  it('enables NSFW toggle and displays endpoint settings when active endpoint exists', async () => {
    const updateSettings = vi.fn()
    const settingsWithEndpoint: AppSettings = {
      ...baseSettings,
      endpoints: {
        'local-lm': {
          url: 'http://localhost:1234/v1',
          api_key: '',
          model: 'hermes-3-llama-3.1',
          context_window: 16384,
        },
      },
      active_endpoint: 'local-lm',
      nsfw_mcp_enabled: true,
    }

    await act(async () => {
      root.render(
        <HarnessesSettings
          settings={settingsWithEndpoint}
          updateSettings={updateSettings}
          query=""
        />
      )
    })

    const toggle = container.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.disabled).toBe(false)
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    // Verifies endpoint configuration details are indicated
    expect(container.textContent).toContain('Active Endpoint: local-lm')
    expect(container.textContent).toContain('http://localhost:1234/v1')
    expect(container.textContent).toContain('hermes-3-llama-3.1')
    expect(container.textContent).toContain('16,384 tokens')

    // Toggling calls updateSettings
    act(() => {
      toggle.click()
    })
    expect(updateSettings).toHaveBeenCalledWith({ nsfw_mcp_enabled: false })
  })
})
