import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ClampedText } from '../ClampedText'

function setClamp(el: HTMLElement, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight })
}

describe('ClampedText', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => root.render(<ClampedText text="A long diagnosis that runs well past three lines." testId="diag" label="Issue Description" className="line-clamp-3" />))
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
  })

  const hover = (el: Element, type: 'mouseover' | 'mouseout') => {
    act(() => {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true }))
    })
  }

  it('shows the whole text on hover when the clamp cuts it short', () => {
    const el = container.querySelector('[data-testid="diag"]') as HTMLElement
    setClamp(el, 90, 45)
    hover(el, 'mouseover')
    const popup = document.body.querySelector('[data-testid="diag-popup"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(popup.textContent).toContain('Issue Description')
    expect(popup.textContent).toContain('runs well past three lines')
  })

  it('shows nothing when the text already fits', () => {
    const el = container.querySelector('[data-testid="diag"]') as HTMLElement
    setClamp(el, 45, 45)
    hover(el, 'mouseover')
    expect(document.body.querySelector('[data-testid="diag-popup"]')).toBeNull()
  })

  it('stays open while the pointer moves into the popup, and closes after leaving it', () => {
    vi.useFakeTimers()
    const el = container.querySelector('[data-testid="diag"]') as HTMLElement
    setClamp(el, 90, 45)
    hover(el, 'mouseover')
    hover(el, 'mouseout')
    const popup = document.body.querySelector('[data-testid="diag-popup"]') as HTMLElement
    hover(popup, 'mouseover')
    act(() => { vi.advanceTimersByTime(500) })
    expect(document.body.querySelector('[data-testid="diag-popup"]')).not.toBeNull()
    hover(popup, 'mouseout')
    act(() => { vi.advanceTimersByTime(500) })
    expect(document.body.querySelector('[data-testid="diag-popup"]')).toBeNull()
  })
})
