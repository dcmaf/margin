import type { Node as ProsemirrorNode } from '@tiptap/pm/model'
import { serializeImageMarkdown } from './imageMarkdown'

export interface DocBlock {
  node: ProsemirrorNode
  pos: number
  nodeSize: number
  text: string
  type?: 'text' | 'image'
}

/** Document position of a character offset in a block's text, past inline nodes and marks. */
export function blockCharOffsetToDocPos(blockNode: ProsemirrorNode, blockPos: number, charOffset: number): number {
  let targetCharOffset = charOffset
  let currentDocOffset = 1 // Start inside the textblock

  for (let i = 0; i < blockNode.childCount; i++) {
    const child = blockNode.child(i)
    if (child.isText && child.text) {
      const textLen = child.text.length
      if (targetCharOffset < textLen || (targetCharOffset === 0 && i === 0)) {
        return blockPos + currentDocOffset + targetCharOffset
      }
      targetCharOffset -= textLen
      currentDocOffset += child.nodeSize
    } else {
      const childTextLen = child.textContent.length
      if (childTextLen > 0 && targetCharOffset < childTextLen) {
        return blockPos + currentDocOffset + targetCharOffset
      }
      targetCharOffset = Math.max(0, targetCharOffset - childTextLen)
      currentDocOffset += child.nodeSize
    }
  }

  return blockPos + currentDocOffset + targetCharOffset
}

/** Every text block and image of the document, in order. */
export function extractTextBlocks(doc: ProsemirrorNode): DocBlock[] {
  const blocks: DocBlock[] = []
  doc.descendants((child, pos) => {
    if (child.isTextblock) {
      blocks.push({
        node: child,
        pos,
        nodeSize: child.nodeSize,
        text: child.textContent,
        type: 'text',
      })
      return false
    }
    if (child.type.name === 'image') {
      blocks.push({
        node: child,
        pos,
        nodeSize: child.nodeSize,
        text: serializeImageMarkdown(
          child.attrs.alt || '',
          child.attrs.src || '',
          child.attrs.title || null,
          child.attrs.width ?? null,
          child.attrs.height ?? null,
          child.attrs.align ?? null
        ),
        type: 'image',
      })
      return false
    }
    return true
  })
  return blocks
}
