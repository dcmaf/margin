import { describe, it, expect } from 'vitest'
import {
  detailEntries,
  formatDuration,
  stageBadge,
  telemetryStages,
  telemetryTabs,
  tokenCounts,
  type TelemetryData,
} from './telemetry'

describe('telemetryStages', () => {
  it('is empty for single-step telemetry', () => {
    expect(telemetryStages({ system_prompt: 'S' })).toEqual([])
  })

  it('keeps well-formed stages in order and drops malformed ones', () => {
    const t = {
      stages: [{ id: 'context', label: 'Building the context' }, null, { id: 3 }, { id: 'image', label: 'Creating the image' }],
    } as unknown as TelemetryData
    expect(telemetryStages(t).map((s) => s.id)).toEqual(['context', 'image'])
  })
})

describe('stageBadge', () => {
  it('combines time and tokens when reported', () => {
    expect(stageBadge({ duration_s: 1.2, usage: { total_tokens: 105 } })).toBe('1.20s · 105 toks')
    expect(stageBadge({ duration_s: 0.25 })).toBe('250ms')
    expect(stageBadge({})).toBe('')
  })
})

describe('telemetryTabs', () => {
  it('gives LLM telemetry the three standard tabs', () => {
    const tabs = telemetryTabs({ system_prompt: 'S', user_prompt: 'U', raw_output: 'R' })
    expect(tabs.map((t) => [t.id, t.label, t.content])).toEqual([
      ['system', 'System Prompt', 'S'],
      ['user', 'User Prompt', 'U'],
      ['output', 'Raw AI Output', 'R'],
    ])
  })

  it('keeps standard tabs (with placeholders) when only some prompt fields exist', () => {
    const tabs = telemetryTabs({ raw_output: 'R' })
    expect(tabs.map((t) => t.content)).toEqual(['(No system prompt)', '(No user prompt)', 'R'])
  })

  it('shows only the extra sections for image-generation telemetry', () => {
    const t: TelemetryData = {
      kind: 'image_generation',
      sections: [
        { id: 'final_prompt', label: 'Final prompt', content: 'a cabin' },
        { id: 'requests', label: 'HTTP requests', content: '{}' },
      ],
    }
    expect(telemetryTabs(t).map((x) => [x.id, x.label])).toEqual([
      ['section:final_prompt', 'Final prompt'],
      ['section:requests', 'HTTP requests'],
    ])
  })

  it('appends extra sections after the standard tabs', () => {
    const tabs = telemetryTabs({
      system_prompt: 'S',
      sections: [{ id: 'sel', label: 'Context selection prompt', content: 'X' }],
    })
    expect(tabs.map((t) => t.label)).toEqual(['System Prompt', 'User Prompt', 'Raw AI Output', 'Context selection prompt'])
  })
})

describe('tokenCounts', () => {
  it('is null when no usage was reported', () => {
    expect(tokenCounts({})).toBeNull()
    expect(tokenCounts({ usage: null })).toBeNull()
  })

  it('fills in a missing total', () => {
    expect(tokenCounts({ usage: { prompt_tokens: 7, completion_tokens: 3 } })).toEqual({ prompt: 7, completion: 3, total: 10 })
    expect(tokenCounts({ usage: { total_tokens: 99 } })).toEqual({ prompt: 0, completion: 0, total: 99 })
  })
})

describe('detailEntries / formatDuration', () => {
  it('drops empty values and formats booleans', () => {
    expect(detailEntries({ details: { Provider: 'comfy', Seed: 42, Cached: false, Look: null, Note: '' } })).toEqual([
      ['Provider', 'comfy'],
      ['Seed', '42'],
      ['Cached', 'no'],
    ])
  })

  it('formats sub-second and longer durations', () => {
    expect(formatDuration(0.25)).toBe('250ms')
    expect(formatDuration(12.345)).toBe('12.35s')
  })
})
