import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PromptCount, PromptEditorModal } from './PromptEditor'
import { promptBudget } from '../../lib/promptBudget'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: { root: Root; host: HTMLElement }[] = []
afterEach(() => {
  while (mounted.length) {
    const m = mounted.pop()!
    act(() => m.root.unmount())
    m.host.remove()
  }
})

function render(node: React.ReactNode) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(node))
  mounted.push({ root, host })
}

/** Set a React-controlled textarea's value the way typing would. */
function type(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  act(() => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label)!

describe('PromptCount', () => {
  it('shows words and characters against the budget, red when over', () => {
    render(<PromptCount prompt="a snowy cabin" budget={promptBudget(10, null)} />)
    const el = document.querySelector('[data-testid="prompt-count"]')!
    expect(el.textContent).toBe('3 words · 13/10 chars')
    expect(el.className).toContain('--danger')
  })

  it('shows plain counts when the model has no limit', () => {
    render(<PromptCount prompt="cabin" budget={promptBudget(null, null)} />)
    expect(document.querySelector('[data-testid="prompt-count"]')!.textContent).toBe('1 word · 5 chars')
  })
})

describe('PromptEditorModal', () => {
  it('edits a copy and hands it back on "Use prompt"', () => {
    const onApply = vi.fn()
    const onClose = vi.fn()
    render(<PromptEditorModal title="Imagine prompt" initialValue="cabin" budget={promptBudget(100, null)} onApply={onApply} onClose={onClose} />)
    const area = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
    expect(area.value).toBe('cabin')
    type(area, 'a long cabin prompt')
    expect(document.querySelector('[data-testid="prompt-count"]')!.textContent).toBe('4 words · 19/100 chars')
    act(() => button('Use prompt').click())
    expect(onApply).toHaveBeenCalledWith('a long cabin prompt')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('applies with Ctrl+Enter and closes with Escape', () => {
    const onApply = vi.fn()
    const onClose = vi.fn()
    render(<PromptEditorModal title="t" initialValue="x" budget={promptBudget(null, null)} onApply={onApply} onClose={onClose} />)
    const area = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
    act(() => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })) })
    expect(onApply).toHaveBeenCalledWith('x')
    act(() => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onClose).toHaveBeenCalled()
  })

  it('warns when the prompt is over the limit', () => {
    render(<PromptEditorModal title="t" initialValue={'x'.repeat(12)} budget={promptBudget(10, null)} onApply={() => {}} onClose={() => {}} />)
    expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/2 characters over/)
  })
})
