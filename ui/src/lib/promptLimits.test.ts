import { describe, expect, it } from 'vitest'
import { defaultGenerationTimeout, knownPromptLimit } from './promptLimits'
import type { KnownLimits } from './promptLimits'

// Same shape as GET /api/images/provider-defaults.
const TABLE: KnownLimits = {
  limits: [
    { provider: 'openai-compatible', model_contains: 'dall-e-2', limit: 1000 },
    { provider: 'openai-compatible', model_contains: 'gpt-image', limit: 32000 },
    { provider: 'stability', model_contains: '', limit: 10000 },
  ],
  aliases: { openai: 'openai-compatible', lmstudio: 'openai-compatible', local: 'openai-compatible' },
  timeouts: { defaults: { comfyui: 600, 'openai-compatible': 300 }, min: 30, max: 3600 },
}

describe('knownPromptLimit', () => {
  it('matches provider and model substring, case-insensitively', () => {
    expect(knownPromptLimit(TABLE, 'openai-compatible', ' DALL-E-2 ')).toBe(1000)
    expect(knownPromptLimit(TABLE, 'openai-compatible', 'gpt-image-1')).toBe(32000)
  })

  it('applies provider aliases the backend accepts', () => {
    expect(knownPromptLimit(TABLE, 'openai', 'gpt-image-1')).toBe(32000)
    expect(knownPromptLimit(TABLE, 'lmstudio', 'dall-e-2')).toBe(1000)
  })

  it('treats an empty model needle as any model', () => {
    expect(knownPromptLimit(TABLE, 'stability', 'sd3.5-large')).toBe(10000)
  })

  it('returns null when nothing matches or the table is not loaded', () => {
    expect(knownPromptLimit(TABLE, 'gemini', 'gemini-image')).toBeNull()
    expect(knownPromptLimit({ ...TABLE, limits: [] }, 'stability', 'x')).toBeNull()
  })
})

describe('defaultGenerationTimeout', () => {
  it('returns the provider default, through aliases', () => {
    expect(defaultGenerationTimeout(TABLE, 'comfyui')).toBe(600)
    expect(defaultGenerationTimeout(TABLE, 'lmstudio')).toBe(300)
  })

  it('is null for hosted providers without a configurable timeout', () => {
    expect(defaultGenerationTimeout(TABLE, 'gemini')).toBeNull()
  })
})
