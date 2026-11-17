import { describe, expect, it } from 'vitest'
import { blockCharOffsetToDocPos } from '../docBlocks'

describe('docBlocks', () => {
  it('blockCharOffsetToDocPos correctly maps character offsets within block nodes', () => {
    // Mock a ProseMirror block node with multiple inline text children (e.g. styled/marked text)
    const mockBlockNode = {
      childCount: 2,
      child(i: number) {
        if (i === 0) {
          return { isText: true, text: 'Hello ', nodeSize: 6, textContent: 'Hello ' }
        }
        return { isText: true, text: 'World!', nodeSize: 6, textContent: 'World!' }
      },
    } as any

    const blockPos = 10
    // Character offset 0 -> inside opening block (+1) -> pos 11
    expect(blockCharOffsetToDocPos(mockBlockNode, blockPos, 0)).toBe(11)
    // Character offset 5 (' ') -> pos 16
    expect(blockCharOffsetToDocPos(mockBlockNode, blockPos, 5)).toBe(16)
    // Character offset 6 ('W' in second child) -> pos 17
    expect(blockCharOffsetToDocPos(mockBlockNode, blockPos, 6)).toBe(17)
    // Character offset 11 ('!') -> pos 22
    expect(blockCharOffsetToDocPos(mockBlockNode, blockPos, 11)).toBe(22)
  })

  it('blockCharOffsetToDocPos correctly accounts for non-text inline nodes', () => {
    // Mock a block with text, followed by an inline leaf node (e.g. image/break of size 1), followed by text
    const mockBlockNode = {
      childCount: 3,
      child(i: number) {
        if (i === 0) {
          return { isText: true, text: 'Start ', nodeSize: 6, textContent: 'Start ' }
        }
        if (i === 1) {
          return { isText: false, text: null, nodeSize: 1, textContent: '' }
        }
        return { isText: true, text: 'End', nodeSize: 3, textContent: 'End' }
      },
    } as any

    const blockPos = 0
    // Character 0..5 in first child -> pos 1..6
    expect(blockCharOffsetToDocPos(mockBlockNode, blockPos, 0)).toBe(1)
    expect(blockCharOffsetToDocPos(mockBlockNode, blockPos, 5)).toBe(6)
    // Character 6 (first char of third child 'End') is after the 1-pos non-text node -> pos 8
    expect(blockCharOffsetToDocPos(mockBlockNode, blockPos, 6)).toBe(8)
    // Character 9 (end of block content) -> pos 11
    expect(blockCharOffsetToDocPos(mockBlockNode, blockPos, 9)).toBe(11)
  })
})
