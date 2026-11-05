import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { TelemetryViewerModal, type TelemetryData } from '../TelemetryViewerModal'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('TelemetryViewerModal', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.clearAllMocks()
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    // Clean up any portals added to document.body
    document.querySelectorAll('.animate-scale-in').forEach((el) => {
      el.closest('.fixed')?.remove()
    })
  })

  const sampleTelemetry: TelemetryData = {
    model: 'gpt-4o-mini',
    usage: {
      prompt_tokens: 120,
      completion_tokens: 45,
      total_tokens: 165,
    },
    duration_s: 1.42,
    system_prompt: 'System prompt instructions here',
    user_prompt: 'User prompt content here',
    raw_output: '{"title": "feat: test", "comment": "test comment"}',
  }

  it('renders null when isOpen is false or telemetry is null', () => {
    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={false}
          onClose={() => {}}
          title="Git Commit"
          telemetry={sampleTelemetry}
        />
      )
    })
    expect(document.body.textContent).not.toContain('Telemetry — Git Commit')

    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={true}
          onClose={() => {}}
          title="Git Commit"
          telemetry={null}
        />
      )
    })
    expect(document.body.textContent).not.toContain('Telemetry — Git Commit')
  })

  it('renders title, model, token metrics, and elapsed time', () => {
    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={true}
          onClose={() => {}}
          title="Git Commit (chapter-1.md)"
          telemetry={sampleTelemetry}
        />
      )
    })

    expect(document.body.textContent).toContain('Telemetry — Git Commit (chapter-1.md)')
    expect(document.body.textContent).toContain('gpt-4o-mini')
    expect(document.body.textContent).toContain('Prompt: 120')
    expect(document.body.textContent).toContain('Output: 45')
    expect(document.body.textContent).toContain('Total: 165')
    expect(document.body.textContent).toContain('1.42s')
  })

  it('defaults to System Prompt tab and switches to User Prompt and Raw AI Output tabs', () => {
    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={true}
          onClose={() => {}}
          title="Test Modal"
          telemetry={sampleTelemetry}
        />
      )
    })

    // Initially active tab is System Prompt
    expect(document.body.textContent).toContain('System prompt instructions here')
    expect(document.body.textContent).not.toContain('User prompt content here')

    // Find User Prompt button and click it
    const buttons = Array.from(document.body.querySelectorAll('button'))
    const userTabBtn = buttons.find((b) => b.textContent?.includes('User Prompt'))
    expect(userTabBtn).toBeDefined()

    act(() => {
      userTabBtn?.click()
    })
    expect(document.body.textContent).toContain('User prompt content here')

    // Find Raw AI Output button and click it
    const outputTabBtn = buttons.find((b) => b.textContent?.includes('Raw AI Output'))
    expect(outputTabBtn).toBeDefined()

    act(() => {
      outputTabBtn?.click()
    })
    expect(document.body.textContent).toContain('{"title": "feat: test", "comment": "test comment"}')
  })

  it('re-selects system tab when reopened', () => {
    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={true}
          onClose={() => {}}
          title="Test Modal"
          telemetry={sampleTelemetry}
        />
      )
    })

    // Switch to output tab
    const buttons = Array.from(document.body.querySelectorAll('button'))
    const outputTabBtn = buttons.find((b) => b.textContent?.includes('Raw AI Output'))
    act(() => {
      outputTabBtn?.click()
    })
    expect(document.body.textContent).toContain('{"title": "feat: test", "comment": "test comment"}')

    // Close and reopen
    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={false}
          onClose={() => {}}
          title="Test Modal"
          telemetry={sampleTelemetry}
        />
      )
    })

    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={true}
          onClose={() => {}}
          title="Test Modal"
          telemetry={sampleTelemetry}
        />
      )
    })

    // Should be reset to system prompt
    expect(document.body.textContent).toContain('System prompt instructions here')
  })

  it('copies active tab content to clipboard', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, {
      clipboard: {
        writeText: writeTextMock,
      },
    })

    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={true}
          onClose={() => {}}
          title="Test Modal"
          telemetry={sampleTelemetry}
        />
      )
    })

    const buttons = Array.from(document.body.querySelectorAll('button'))
    const copyBtn = buttons.find((b) => b.textContent?.includes('Copy'))
    expect(copyBtn).toBeDefined()

    await act(async () => {
      copyBtn?.click()
    })

    expect(writeTextMock).toHaveBeenCalledWith('System prompt instructions here')
  })

  it('calls onClose when close button or backdrop is clicked', () => {
    const onClose = vi.fn()
    act(() => {
      root.render(
        <TelemetryViewerModal
          isOpen={true}
          onClose={onClose}
          title="Test Modal"
          telemetry={sampleTelemetry}
        />
      )
    })

    const buttons = Array.from(document.body.querySelectorAll('button'))
    const closeBtn = buttons.find((b) => b.textContent?.trim() === 'Close')
    expect(closeBtn).toBeDefined()

    act(() => {
      closeBtn?.click()
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    // Backdrop click
    const backdrop = document.body.querySelector('.fixed.inset-0') as HTMLElement
    expect(backdrop).toBeDefined()
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  describe('image generation telemetry (sections and details, no tokens)', () => {
    const imageTelemetry: TelemetryData = {
      kind: 'image_generation',
      model: 'flux-dev',
      duration_s: 12.5,
      details: { Provider: 'local', Type: 'comfyui', Mode: 'generate', Seed: 1234, Status: 'ok' },
      sections: [
        { id: 'final_prompt', label: 'Final prompt', content: 'a cabin at dusk. Style: cinematic' },
        { id: 'requests', label: 'HTTP requests', content: '{"calls": [{"method": "POST"}]}' },
      ],
    }

    const tabButton = (label: string) =>
      Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)

    it('shows detail chips, no token row, and the sections as tabs', () => {
      act(() => {
        root.render(<TelemetryViewerModal isOpen onClose={() => {}} title="Image generation" telemetry={imageTelemetry} />)
      })
      const text = document.body.textContent || ''
      expect(text).toContain('Telemetry — Image generation')
      expect(text).toContain('flux-dev')
      expect(text).not.toContain('Tokens:')
      expect(text).toContain('12.50s')
      const chips = Array.from(document.body.querySelectorAll('[data-testid="telemetry-detail"]')).map((c) => c.textContent)
      expect(chips).toEqual(['Provider:local', 'Type:comfyui', 'Mode:generate', 'Seed:1234', 'Status:ok'])
      expect(tabButton('System Prompt')).toBeUndefined()
      // First section is shown by default
      expect(text).toContain('a cabin at dusk. Style: cinematic')

      act(() => {
        tabButton('HTTP requests')!.click()
      })
      expect(document.body.textContent).toContain('{"calls": [{"method": "POST"}]}')
    })

    it('copies the active section', async () => {
      const writeTextMock = vi.fn().mockResolvedValue(undefined)
      Object.assign(navigator, { clipboard: { writeText: writeTextMock } })
      act(() => {
        root.render(<TelemetryViewerModal isOpen onClose={() => {}} title="Image generation" telemetry={imageTelemetry} />)
      })
      act(() => {
        tabButton('HTTP requests')!.click()
      })
      act(() => {
        tabButton('Copy')!.click()
      })
      expect(writeTextMock).toHaveBeenCalledWith('{"calls": [{"method": "POST"}]}')
    })
  })

  describe('staged telemetry (Imagine: context → prompt → image)', () => {
    const staged: TelemetryData = {
      kind: 'image_generation',
      model: 'img-1',
      usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 },
      duration_s: 9.5,
      details: { Status: 'ok', Prompt: 'drafted, then edited' },
      stages: [
        {
          id: 'context', label: 'Building the context', status: 'ok', model: 'llm-x', duration_s: 1.2,
          usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
          system_prompt: 'pick files', user_prompt: 'scene', raw_output: '["lore/harbor.md"]',
          details: { 'Files used': 2 },
          sections: [{ id: 'files', label: 'Files', content: 'Sent with the draft:\n  lore/harbor.md' }],
        },
        {
          id: 'prompt', label: 'Building the prompt', status: 'ok', model: 'llm-x', duration_s: 2.3,
          usage: { prompt_tokens: 200, completion_tokens: 15, total_tokens: 215 },
          system_prompt: 'DRAFT SYSTEM', user_prompt: 'DRAFT USER', raw_output: 'Prompt: a harbor',
          sections: [{ id: 'drafted', label: 'Drafted prompt', content: 'a harbor at dusk' }],
        },
        {
          id: 'image', label: 'Creating the image', status: 'error', error: 'ConnectionError', model: 'img-1', duration_s: 6,
          details: { Provider: 'main' },
          sections: [
            { id: 'final_prompt', label: 'Final prompt', content: 'a red harbor at dusk' },
            { id: 'requests', label: 'HTTP requests', content: '{"calls": []}' },
          ],
        },
      ],
    }

    const stageTabs = () => Array.from(document.body.querySelectorAll('[data-testid="telemetry-stage-tab"]')) as HTMLButtonElement[]
    const button = (label: string) =>
      Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)

    it('opens on a summary of every stage, in pipeline order', () => {
      act(() => {
        root.render(<TelemetryViewerModal isOpen onClose={() => {}} title="Image generation" telemetry={staged} />)
      })
      expect(stageTabs().map((b) => b.textContent)).toEqual([
        'Summary',
        '1. Building the context1.20s · 105 toks',
        '2. Building the prompt2.30s · 215 toks',
        '3. Creating the image6.00s',
      ])
      const summary = document.body.querySelector('[data-testid="telemetry-summary"]')!
      const cards = Array.from(summary.querySelectorAll('[data-testid="telemetry-stage-card"]'))
      expect(cards).toHaveLength(3)
      expect(cards[2].textContent).toContain('error')
      expect(cards[2].textContent).toContain('ConnectionError')
      expect(summary.textContent).toContain('a harbor at dusk')
      expect(summary.textContent).toContain('a red harbor at dusk')
      expect(document.body.textContent).toContain('Total: 320')
      expect(document.body.textContent).toContain('Prompt:drafted, then edited')
    })

    it('shows a stage’s own tabs and metrics, and stage cards open their stage', () => {
      act(() => {
        root.render(<TelemetryViewerModal isOpen onClose={() => {}} title="Image generation" telemetry={staged} />)
      })
      const isActive = (b: HTMLButtonElement) => b.className.includes('bg-[var(--accent-brown)]')
      expect(stageTabs().map(isActive)).toEqual([true, false, false, false])
      act(() => stageTabs()[1].click())
      expect(stageTabs().map(isActive)).toEqual([false, true, false, false])
      expect(document.body.textContent).toContain('pick files')
      expect(document.body.textContent).toContain('Total: 105')
      act(() => button('Files')!.click())
      expect(document.body.textContent).toContain('lore/harbor.md')

      act(() => stageTabs()[0].click())
      const cards = document.body.querySelectorAll('[data-testid="telemetry-stage-card"]')
      act(() => (cards[2] as HTMLButtonElement).click())
      expect(document.body.textContent).not.toContain('Tokens:')
      expect(document.body.textContent).toContain('a red harbor at dusk')
      act(() => button('HTTP requests')!.click())
      expect(document.body.textContent).toContain('{"calls": []}')
    })

    it('copies the whole telemetry as JSON from the summary', () => {
      const writeTextMock = vi.fn().mockResolvedValue(undefined)
      Object.assign(navigator, { clipboard: { writeText: writeTextMock } })
      act(() => {
        root.render(<TelemetryViewerModal isOpen onClose={() => {}} title="Image generation" telemetry={staged} />)
      })
      act(() => button('Copy JSON')!.click())
      expect(JSON.parse(writeTextMock.mock.calls[0][0])).toEqual(staged)
    })
  })
})
