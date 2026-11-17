import { describe, expect, it } from 'vitest'
import {
  charCount, lookText, overLimitMessage, promptBudget, promptCharLimit, promptStats, wordCount,
} from './promptBudget'
import type { KnownLimits } from './promptLimits'

// Same shape as GET /api/images/provider-defaults.
const TABLE: KnownLimits = {
  limits: [
    { provider: 'openai-compatible', model_contains: 'dall-e-2', limit: 1000 },
    { provider: 'stability', model_contains: '', limit: 10000 },
  ],
  aliases: { openai: 'openai-compatible' },
  timeouts: { defaults: {}, min: 30, max: 3600 },
  builtin_styles: { Cinematic: 'cinematic lighting' },
  look_separator: '\nStyle: ',
}

describe('counts', () => {
  it('counts words across any whitespace', () => {
    expect(wordCount('')).toBe(0)
    expect(wordCount('   ')).toBe(0)
    expect(wordCount(' a  cabin\n\tin snow ')).toBe(4)
  })

  it('counts characters as code points, like the backend', () => {
    expect(charCount('abc')).toBe(3)
    expect(charCount('🌲a')).toBe(2)
  })
})

describe('promptCharLimit', () => {
  it('prefers an explicit limit, then the known one', () => {
    expect(promptCharLimit({ provider: 'openai', model: 'dall-e-2', max_prompt_chars: 500 }, false, TABLE)).toBe(500)
    expect(promptCharLimit({ provider: 'openai', model: 'dall-e-2' }, false, TABLE)).toBe(1000)
    expect(promptCharLimit({ provider: 'gemini', model: 'x' }, false, TABLE)).toBeNull()
    expect(promptCharLimit(undefined, false, TABLE)).toBeNull()
  })

  it('holds an edit to the edit model only when one is set', () => {
    const entry = { provider: 'openai', model: 'dall-e-2', edit_model: 'gpt-image-1', edit_max_prompt_chars: 2000 }
    expect(promptCharLimit(entry, true, TABLE)).toBe(2000)
    expect(promptCharLimit({ ...entry, edit_max_prompt_chars: null }, true, TABLE)).toBeNull()
    // No edit model: edits use the generation model and its limit.
    expect(promptCharLimit({ provider: 'openai', model: 'dall-e-2', edit_max_prompt_chars: 5 }, true, TABLE)).toBe(1000)
  })
})

describe('lookText', () => {
  it('resolves custom, then override, then built-in, case-insensitively', () => {
    expect(lookText('None', {}, TABLE)).toBeNull()
    expect(lookText(null, {}, TABLE)).toBeNull()
    expect(lookText('cinematic', {}, TABLE)).toBe('cinematic lighting')
    expect(lookText('Cinematic', { image_style_overrides: { Cinematic: 'noir' } }, TABLE)).toBe('noir')
    expect(lookText('cinematic', { image_custom_styles: [{ name: 'Cinematic', prompt: ' mine ' }] }, TABLE)).toBe('mine')
    expect(lookText('Unknown', {}, TABLE)).toBeNull()
  })
})

describe('promptBudget and stats', () => {
  it('takes the look and its separator out of the limit', () => {
    const b = promptBudget(100, 'cinematic lighting', '\nStyle: ')
    expect(b).toEqual({ limit: 100, lookChars: 8 + 18, max: 74 })
    expect(promptBudget(100, null)).toEqual({ limit: 100, lookChars: 0, max: 100 })
    expect(promptBudget(null, 'x').max).toBeNull()
  })

  it('measures the trimmed prompt against the budget', () => {
    const b = promptBudget(10, null)
    expect(promptStats('  0123456789  ', b)).toEqual({ words: 1, chars: 10, over: 0 })
    const over = promptStats('0123456789ab', b)
    expect(over.over).toBe(2)
    expect(overLimitMessage(over, b)).toMatch(/^2 characters over/)
    expect(overLimitMessage(promptStats('short', b), b)).toBeNull()
  })

  it('never reports over when the model has no limit', () => {
    const b = promptBudget(null, null)
    expect(promptStats('x'.repeat(100000), b).over).toBe(0)
  })

  it('mentions the look when it takes part of the limit', () => {
    const b = promptBudget(30, 'cinematic lighting', '\nStyle: ')
    expect(overLimitMessage(promptStats('a'.repeat(5), b), b)).toMatch(/look takes 26 of the model's 30/)
  })
})
