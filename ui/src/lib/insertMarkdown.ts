import type { Editor } from '@tiptap/core'
import type { Transaction } from '@tiptap/pm/state'
import { closeEmphasis, hasEmphasis } from './markdownEmphasis'
import { sliceFromQuote, type Range } from './reviewCut'

/**
 * Replaces a passage with a review's wording and returns the wording's range. Italics and bold go in
 * as formatting: typed in as they are, their markers would be saved as literal asterisks.
 */
export function replaceWithMarkdown(editor: Editor, tr: Transaction, { from, to }: Range, text: string): Range {
  if (!hasEmphasis(text)) {
    tr.insertText(text, from, to)
    return { from, to: from + text.length }
  }
  const sizeAfter = tr.doc.content.size - to
  tr.replace(from, to, sliceFromQuote(editor, closeEmphasis(text), false))
  return { from, to: tr.doc.content.size - sizeAfter }
}
