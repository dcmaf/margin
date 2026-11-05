import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImageDetailPopup, type ImageLogEntry } from '../ImageDetailPopup'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const baseLog: ImageLogEntry = {
  timestamp: '2026-11-05T10:00:00Z',
  prompt: 'a cabin',
  final_prompt: 'a cabin. Style: cinematic',
  provider: 'local',
  path: 'assets/generated/abc.png',
}

describe('ImageDetailPopup telemetry', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  const telemetryButton = () =>
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Telemetry')

  it('offers no telemetry for runs recorded without it', () => {
    act(() => root.render(<ImageDetailPopup log={baseLog} onClose={() => {}} />))
    expect(telemetryButton()).toBeUndefined()
  })

  it('opens the invocation telemetry for a recorded run', () => {
    const log: ImageLogEntry = {
      ...baseLog,
      telemetry: {
        kind: 'image_generation',
        model: 'flux-dev',
        details: { Provider: 'local', Mode: 'edit' },
        sections: [{ id: 'invocation', label: 'Invocation', content: '{"mode": "edit"}' }],
      },
    }
    act(() => root.render(<ImageDetailPopup log={log} onClose={() => {}} />))
    act(() => telemetryButton()!.click())
    const text = document.body.textContent || ''
    expect(text).toContain('Telemetry — Image generation')
    expect(text).toContain('{"mode": "edit"}')
    expect(text).toContain('Mode:edit')
  })
})
