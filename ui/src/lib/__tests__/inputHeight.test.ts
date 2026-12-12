import { describe, expect, it } from 'vitest'
import { INPUT_MAX_HEIGHT, INPUT_MIN_HEIGHT, clampInputHeight, dragHeight, maxInputHeight, readInputHeight, writeInputHeight } from '../inputHeight'

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  }
}

describe('inputHeight', () => {
  it('dragging the top edge up makes the input taller, down makes it shorter', () => {
    expect(dragHeight(60, 500, 400, 1000)).toBe(160)
    expect(dragHeight(160, 400, 450, 1000)).toBe(110)
  })

  it('never goes below the minimum or above 70% of the window (and the hard cap)', () => {
    expect(dragHeight(60, 500, 900, 1000)).toBe(INPUT_MIN_HEIGHT)
    expect(maxInputHeight(500)).toBe(350)
    expect(clampInputHeight(2000, 500)).toBe(350)
    expect(clampInputHeight(2000, 5000)).toBe(INPUT_MAX_HEIGHT)
    expect(clampInputHeight(Number.NaN, 1000)).toBe(INPUT_MIN_HEIGHT)
    expect(maxInputHeight(0)).toBe(INPUT_MAX_HEIGHT)
  })

  it('remembers a height, forgets it on reset, and ignores junk', () => {
    const store = memoryStorage()
    expect(readInputHeight(store, 'k')).toBeNull()
    writeInputHeight(store, 'k', 180.4)
    expect(readInputHeight(store, 'k')).toBe(180)
    writeInputHeight(store, 'k', null)
    expect(readInputHeight(store, 'k')).toBeNull()
    expect(readInputHeight(memoryStorage({ k: 'tall' }), 'k')).toBeNull()
    expect(readInputHeight(memoryStorage({ k: '5' }), 'k')).toBeNull()
    expect(readInputHeight(null, 'k')).toBeNull()
  })
})
