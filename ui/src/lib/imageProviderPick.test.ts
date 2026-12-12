import { describe, expect, it } from 'vitest'
import { editModelLabel, generationModelLabel } from './imageProviderPick'

describe('provider model labels', () => {
  it('edits use the edit model, else fall back to the generation model', () => {
    expect(editModelLabel({ provider: 'openai-compatible', model: 'gen', edit_model: 'ed' })).toBe('ed')
    expect(editModelLabel({ provider: 'openai-compatible', model: 'gen' })).toBe('gen (generation model)')
    expect(editModelLabel({ provider: 'openai-compatible' })).toBe('No model set')
  })

  it('ComfyUI models come from the workflows', () => {
    expect(editModelLabel({ provider: 'comfyui' })).toMatch(/edit workflow/)
    expect(generationModelLabel({ provider: 'ComfyUI' })).toMatch(/text-to-image workflow/)
  })

  it('no entry means no provider', () => {
    expect(editModelLabel(undefined)).toBe('No provider configured')
    expect(generationModelLabel(undefined)).toBe('No provider configured')
  })
})
