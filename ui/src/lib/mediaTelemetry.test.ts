import { describe, it, expect, vi, afterEach } from 'vitest'
import { ImagineRequestError, draftImagePrompt, generateImage, getImageTelemetry } from './media'

const fetchMock = vi.fn()

afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

const respond = (status: number, body: unknown) => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })
}

const telemetry = { kind: 'image_generation', details: { Status: 'error' }, sections: [] }

describe('Imagine requests carry telemetry', () => {
  it('returns generation telemetry on success', async () => {
    respond(200, { path: 'assets/generated/a.png', seed: 7, variants: null, telemetry: { ...telemetry, details: { Status: 'ok' } } })
    const result = await generateImage({ prompt: 'a cabin' })
    expect(result.telemetry?.details).toEqual({ Status: 'ok' })
  })

  it('throws ImagineRequestError with the server telemetry on failure', async () => {
    respond(400, { detail: 'Image provider rejected the API key (401/403)', telemetry })
    const err = await generateImage({ prompt: 'a cabin' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ImagineRequestError)
    expect((err as ImagineRequestError).message).toBe('Image provider rejected the API key (401/403)')
    expect((err as ImagineRequestError).telemetry).toEqual(telemetry)
  })

  it('falls back cleanly when the error body is not JSON', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue({ ok: false, status: 502, json: async () => { throw new SyntaxError('html') } })
    const err = await generateImage({ prompt: 'a cabin' }).catch((e: unknown) => e)
    expect((err as ImagineRequestError).message).toBe('Image generation failed')
    expect((err as ImagineRequestError).telemetry).toBeNull()
  })

  it('sends the draft telemetry with the generation', async () => {
    respond(200, { path: 'assets/generated/a.png', seed: null, variants: null })
    const draftTelemetry = { kind: 'image_prompt_draft', stages: [{ id: 'prompt', label: 'Building the prompt' }] }
    await generateImage({ prompt: 'a cabin', draftTelemetry })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.draft_telemetry).toEqual(draftTelemetry)
    await generateImage({ prompt: 'a cabin' })
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).draft_telemetry).toBeNull()
  })

  it('looks up the telemetry recorded for an image', async () => {
    respond(200, { found: true, telemetry, timestamp: 't' })
    expect(await getImageTelemetry('assets/generated/a b.png')).toEqual(telemetry)
    expect(fetchMock.mock.calls[0][0]).toContain('/api/images/telemetry?path=assets%2Fgenerated%2Fa%20b.png')
    respond(200, { found: false, telemetry: null })
    expect(await getImageTelemetry('assets/x.png')).toBeNull()
  })

  it('returns draft telemetry with the drafted prompt', async () => {
    const draftTelemetry = { kind: 'image_prompt_draft', usage: { total_tokens: 320 }, system_prompt: 'S' }
    respond(200, { prompt: 'a woman at a pool', limit: 1000, budget: 900, trimmed: false, context_files: [], telemetry: draftTelemetry })
    const result = await draftImagePrompt({ textBefore: 'Elara swam.' })
    expect(result.prompt).toBe('a woman at a pool')
    expect(result.telemetry).toEqual(draftTelemetry)
  })
})
