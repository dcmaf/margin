import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CreatePlanModal } from '../CreatePlanModal'
import { useEditorStore } from '../../stores/editorStore'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const CREATED = { name: 'chapter-2-plan.md', path: 'plans/chapter-2-plan.md', content: '# Chapter 2\n' }

describe('CreatePlanModal', () => {
  const originalFetch = globalThis.fetch
  let host: HTMLDivElement
  let root: Root
  let posts: unknown[]
  let respond: () => { ok: boolean; body: unknown }
  const onCreated = vi.fn()

  beforeEach(async () => {
    posts = []
    respond = () => ({ ok: true, body: CREATED })
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/plans')) {
        posts.push(JSON.parse(String(init?.body)))
        const { ok, body } = respond()
        return { ok, json: async () => body } as Response
      }
      return { ok: false, json: async () => ({}) } as Response
    }) as typeof fetch
    useEditorStore.setState({
      currentFilePath: 'chapters/chapter-1.md', content: 'One.', aiPendingEdit: null, fileStatusMap: {},
      openedFiles: [{ name: 'chapter-1.md', path: 'chapters/chapter-1.md', content: 'One.', originalContent: 'One.' }],
    })
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await act(async () => root.render(<CreatePlanModal onClose={() => {}} onCreated={onCreated} />))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    onCreated.mockReset()
    globalThis.fetch = originalFetch
  })

  const type = async (id: string, value: string) => {
    const input = document.getElementById(id) as HTMLInputElement
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      setValue?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const pick = (value: string) => act(async () => {
    document.querySelector<HTMLInputElement>(`input[value="${value}"]`)?.click()
  })
  const submitButton = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!
  const submit = () => act(async () => submitButton().click())

  it('creates a chapter plan and opens it', async () => {
    expect(submitButton().disabled).toBe(true)
    await type('plan-title', ' Chapter 2 ')
    await type('plan-chapter', 'chapter-2.md')
    await submit()
    expect(posts).toEqual([{ title: 'Chapter 2', type: 'chapter', chapter: 'chapter-2.md' }])
    expect(onCreated).toHaveBeenCalledWith(CREATED.path)
    const state = useEditorStore.getState()
    expect(state.currentFilePath).toBe(CREATED.path)
    expect(state.content).toBe(CREATED.content)
  })

  it('gives the story arc a default title and no chapter', async () => {
    await type('plan-chapter', 'chapter-2.md')
    await pick('arc')
    expect(document.getElementById('plan-chapter')).toBeNull()
    await submit()
    expect(posts).toEqual([{ title: 'Story arc', type: 'arc', chapter: '' }])
  })

  it('keeps the dialog and the open file when creation fails', async () => {
    respond = () => ({ ok: false, body: { detail: 'That plan already exists.' } })
    await pick('arc')
    await submit()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('That plan already exists.')
    expect(onCreated).not.toHaveBeenCalled()
    expect(useEditorStore.getState().currentFilePath).toBe('chapters/chapter-1.md')
    expect(submitButton().disabled).toBe(false)
  })
})
