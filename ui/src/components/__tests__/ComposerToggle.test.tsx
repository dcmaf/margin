import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ComposerToggle } from '../ComposerToggle'
import { useComposerCollapsed } from '../../lib/useComposerCollapsed'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

function Harness({ routed = false, draft = '' }: { routed?: boolean; draft?: string }) {
  const [collapsed, setCollapsed] = useComposerCollapsed(routed)
  return (
    <div>
      <ComposerToggle collapsed={collapsed} onToggle={() => setCollapsed(!collapsed)} hasDraft={!!draft} />
      <div data-testid="card" hidden={collapsed}>input</div>
    </div>
  )
}

function Routed() {
  const [routed, setRouted] = useState(false)
  return (
    <>
      <button data-testid="route" onClick={() => setRouted(true)} />
      <Harness routed={routed} />
    </>
  )
}

describe('ComposerToggle', () => {
  let host: HTMLDivElement
  let root: Root

  const mount = (node: React.ReactNode) => act(() => root.render(node))
  const get = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!
  const click = (id: string) => act(() => get(id).click())

  beforeEach(() => {
    localStorage.clear()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('hides and shows the input box, and remembers the choice', () => {
    mount(<Harness />)
    expect(get('card').hidden).toBe(false)
    click('composer-collapse')
    expect(get('card').hidden).toBe(true)
    expect(localStorage.getItem('margin-assist-input-collapsed')).toBe('1')

    act(() => root.unmount())
    root = createRoot(host)
    mount(<Harness />)
    expect(get('card').hidden).toBe(true)
    click('composer-expand')
    expect(get('card').hidden).toBe(false)
    expect(localStorage.getItem('margin-assist-input-collapsed')).toBeNull()
  })

  it('says a draft is waiting in the hidden box', () => {
    localStorage.setItem('margin-assist-input-collapsed', '1')
    mount(<Harness draft="Check the timeline" />)
    expect(get('composer-expand').textContent).toContain('draft kept')
  })

  it('opens by itself when text is routed to the input', () => {
    localStorage.setItem('margin-assist-input-collapsed', '1')
    mount(<Routed />)
    expect(get('card').hidden).toBe(true)
    click('route')
    expect(get('card').hidden).toBe(false)
  })
})
