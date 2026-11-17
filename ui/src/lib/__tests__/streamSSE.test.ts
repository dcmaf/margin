import { describe, it, expect, vi } from 'vitest'
import { streamSSE } from '../stream-sse'

describe('streamSSE', () => {
  it('parses valid SSE data chunks and dispatches onEvent', async () => {
    const ssePayload = 'data: {"status":"thinking_chunk","chunk":"thinking..."}\n\ndata: {"status":"complete","total_issues":0}\n\n'
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload))
        controller.close()
      },
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      body: stream,
    } as any)

    const events: Array<{ type: string; data: any }> = []
    await streamSSE('/test', {}, (type, data) => {
      events.push({ type, data })
    })

    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({
      type: 'thinking_chunk',
      data: { status: 'thinking_chunk', chunk: 'thinking...' },
    })
    expect(events[1]).toEqual({
      type: 'complete',
      data: { status: 'complete', total_issues: 0 },
    })
  })

  it('propagates errors thrown inside onEvent out to the caller', async () => {
    const ssePayload = 'data: {"status":"error","detail":"Review model exhausted token limits"}\n\n'
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload))
        controller.close()
      },
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      body: stream,
    } as any)

    await expect(
      streamSSE('/test', {}, (status, data) => {
        if (status === 'error') {
          throw new Error(String(data.detail))
        }
      })
    ).rejects.toThrow('Review model exhausted token limits')
  })

  it('skips malformed JSON lines without crashing and continues processing', async () => {
    const ssePayload = 'data: not valid json\n\ndata: {"status":"ok","val":1}\n\n'
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload))
        controller.close()
      },
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      body: stream,
    } as any)

    const events: any[] = []
    await streamSSE('/test', {}, (status, data) => {
      events.push({ status, data })
    })

    expect(events).toHaveLength(1)
    expect(events[0].status).toBe('ok')
  })
})
