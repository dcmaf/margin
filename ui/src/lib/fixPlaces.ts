import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { ReviewIssue } from '../stores/reviewIssueStore'
import { currentParagraphLines } from '../components/Editor/ParagraphNumbersExtension'
import { rangeHoldsQuote, resolveIssueAnchor, stripMarkdownFormatting } from './anchorResolver'
import { findSaid, type ChapterBlock, type PlacedFix, type TextPoint } from './fixContext'
import { docUnits } from './paragraphLines'
import { isCut, pathsMatch } from './reviewIssueMigration'

/** Reads the open chapter for `fixContext.ts`, unsaved edits included. */

type Range = { from: number; to: number }

interface BlockPlace {
  /** Positions of the block's text */
  from: number
  to: number
}

export interface Chapter {
  doc: ProseMirrorNode
  blocks: ChapterBlock[]
  places: BlockPlace[]
}

/** One character for a line break or an inline image, so that offsets and text agree. */
const textIn = (doc: ProseMirrorNode, from: number, to: number) => doc.textBetween(from, to, '\n', '\n')

export function readChapter(editor: Editor): Chapter {
  const { doc } = editor.state
  const lines = currentParagraphLines(editor)
  const units = docUnits(doc)
  const numbered = lines?.length === units.length ? lines : null
  const lineAt = (pos: number): number | null => {
    const i = units.findIndex(u => u.pos <= pos && pos < u.pos + u.node.nodeSize)
    return i >= 0 && numbered ? numbered[i] : null
  }
  const chapter: Chapter = { doc, blocks: [], places: [] }
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    const place = { from: pos + 1, to: pos + 1 + node.content.size }
    chapter.places.push(place)
    chapter.blocks.push({ text: textIn(doc, place.from, place.to), group: doc.resolve(pos).index(0), line: lineAt(pos) })
    return false
  })
  return chapter
}

/** Where an issue's words are in the open chapter: its tracked range while it still holds them. */
export function rangeOfFix(editor: Editor, issue: ReviewIssue): Range | null {
  const { range } = issue
  if (range && range.from < range.to && rangeHoldsQuote(editor, range, issue.exact_quote)) return range
  return resolveIssueAnchor(editor, issue.prefix, issue.exact_quote, issue.suffix)
}

/** Characters sent from either side of a passage (`passage_place.py`). */
const BESIDE_CHARS = 400

/** The text around a passage, across paragraphs: it tells the passage from others with the same words. */
export function textBeside({ doc }: Pick<Chapter, 'doc'>, { from, to }: Range): { before: string; after: string } {
  return { before: textIn(doc, 0, from).slice(-BESIDE_CHARS), after: textIn(doc, to, doc.content.size).slice(0, BESIDE_CHARS) }
}

function pointAt({ doc, places }: Chapter, pos: number): TextPoint | null {
  const block = places.findIndex(p => p.from <= pos && pos <= p.to)
  return block < 0 ? null : { block, offset: textIn(doc, places[block].from, pos).length }
}

/** The fix in its place, or null when its passage isn't in the chapter any more. */
export function placeFix(editor: Editor, chapter: Chapter, issue: ReviewIssue): PlacedFix | null {
  const found = rangeOfFix(editor, issue)
  const from = found && pointAt(chapter, found.from)
  const to = found && pointAt(chapter, found.to)
  if (!from || !to) return null
  const range = { from, to }
  const { restates } = issue
  const quote = restates && (!restates.file || pathsMatch(restates.file, issue.chapter)) ? restates.exactQuote : ''
  return {
    id: issue.id,
    range,
    replacement: isCut(issue) ? '' : stripMarkdownFormatting(issue.suggested_replacement),
    said: quote ? findSaid(chapter.blocks, stripMarkdownFormatting(quote), range) : null,
  }
}
