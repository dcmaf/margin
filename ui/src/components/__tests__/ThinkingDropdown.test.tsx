import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ThinkingDropdown } from '../ThinkingDropdown'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('ThinkingDropdown', () => {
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
  })

  it('renders closed by default and toggles open on click', () => {
    act(() => {
      root.render(<ThinkingDropdown text="Analyzing pacing and character arc." />)
    })

    const button = container.querySelector('button')
    expect(button).not.toBeNull()
    expect(button?.textContent).toContain('Thought Process')
    expect(container.textContent).not.toContain('Analyzing pacing and character arc.')

    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(container.textContent).toContain('Analyzing pacing and character arc.')
  })

  it('formats headings, bullet lists, and dividers cleanly', () => {
    const rawThinking = `### Stage 1: Planning Context
Analyzing the following chapters:
- Chapter 1: Introduction
- Chapter 2: Rising action
---
I will now begin reviewing the text.`

    act(() => {
      root.render(<ThinkingDropdown text={rawThinking} defaultOpen={true} />)
    })

    expect(container.textContent).toContain('Stage 1: Planning Context')
    expect(container.textContent).toContain('Chapter 1: Introduction')
    expect(container.textContent).toContain('Chapter 2: Rising action')
    expect(container.textContent).toContain('I will now begin reviewing the text.')

    // Verify list and hr elements
    expect(container.querySelector('ul')).not.toBeNull()
    expect(container.querySelector('hr')).not.toBeNull()
  })

  it('displays streaming indicator and elapsed time during streaming', () => {
    act(() => {
      root.render(
        <ThinkingDropdown
          text="Currently generating editorial observations..."
          defaultOpen={true}
          isStreaming={true}
          elapsedSeconds={75}
        />
      )
    })

    expect(container.textContent).toContain('Thinking…')
    // 75 seconds -> 1:15
    expect(container.textContent).toContain('1:15')
  })

  it('allows toggling between formatted and raw monospace mode', () => {
    const rawThinking = '### Stage 1\nRaw line 1\nRaw line 2'

    act(() => {
      root.render(<ThinkingDropdown text={rawThinking} defaultOpen={true} />)
    })

    // Initially formatted
    expect(container.querySelector('pre')).toBeNull()

    const rawToggleBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === 'Raw'
    )
    expect(rawToggleBtn).toBeDefined()

    act(() => {
      rawToggleBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    // Switched to raw view with <pre>
    expect(container.querySelector('pre')).not.toBeNull()
    expect(container.querySelector('pre')?.textContent).toContain('### Stage 1')
  })

  it('copies cleaned thinking text to clipboard', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, {
      clipboard: {
        writeText: writeTextMock,
      },
    })

    act(() => {
      root.render(
        <ThinkingDropdown
          text="<think>Some private thoughts</think>Final plan formulated."
          defaultOpen={true}
        />
      )
    })

    const copyBtn = container.querySelector('button[title="Copy thinking trace"]')
    expect(copyBtn).not.toBeNull()

    await act(async () => {
      copyBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(writeTextMock).toHaveBeenCalledWith('Some private thoughtsFinal plan formulated.')
  })
})
