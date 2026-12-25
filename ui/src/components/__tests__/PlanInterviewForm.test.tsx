import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyThread } from '../../lib/threadState'
import { usePlanThreadStore } from '../../stores/planThreadStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { PlanInterviewForm } from '../Plans/PlanInterviewForm'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const INFO = { id: 'pln_1', title: 'T', docs: ['plans/a.md'], keepUpdated: true, updatedAt: '', turns: 1, running: false }
const QUESTIONS = [{ question: 'Who sent it?', why: '', options: ['Tom', 'Her sister'], passages: [] }]

describe('PlanInterviewForm', () => {
  const originalSend = usePlanThreadStore.getState().sendTurn
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    useSettingsStore.setState({ settings: { default_harness: 'claude-code' } as never })
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useSettingsStore.setState({ settings: null })
    usePlanThreadStore.setState({ sendTurn: originalSend, live: {}, drafts: {} })
    localStorage.clear()
  })

  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
    await act(async () => button?.click())
  }

  it.each([['ok', false], ['stopped', true], ['cut_short', true]])('after a turn that ended %s, answers are kept: %s', async (status, kept) => {
    const sendTurn = vi.fn(async () => {
      usePlanThreadStore.setState({ live: { [INFO.id]: { ...emptyThread(), turns: [{ turn: 2, status } as never] } } })
      return true
    })
    usePlanThreadStore.setState({ sendTurn })
    act(() => root.render(<PlanInterviewForm info={INFO} turn={1} questions={QUESTIONS} />))
    await click('Tom')
    await click('Send answers')
    expect(sendTurn).toHaveBeenCalledWith(INFO.id, '1. Who sent it?\nTom', 'answers')
    expect(Object.keys(usePlanThreadStore.getState().drafts)).toHaveLength(kept ? 1 : 0)
  })

  it('can leave every passage to the AI', async () => {
    const sendTurn = vi.fn(async () => true)
    usePlanThreadStore.setState({ sendTurn })
    const questions = [{ question: 'What stays?', why: '', options: [], passages: ['The bell', 'The gull'] }]
    act(() => root.render(<PlanInterviewForm info={INFO} turn={1} questions={questions} />))
    const send = () => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Send answers')
    expect(send()?.disabled).toBe(true)
    await click('Let the AI decide')
    expect(send()?.disabled).toBe(false)
    await click('Send answers')
    expect(sendTurn).toHaveBeenCalledWith(INFO.id, '1. What stays?\nYou decide:\n- The bell\n- The gull', 'answers')
  })
})
