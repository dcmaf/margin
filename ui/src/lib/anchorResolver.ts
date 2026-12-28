import type { Editor } from '@tiptap/core'
import { blockCharOffsetToDocPos, extractTextBlocks } from './docBlocks'
import { dropLoneMarkers } from './markdownEmphasis'

export interface AnchorMatch {
  from: number
  to: number
}

function normalizeNewlines(str: string): string {
  return str.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

// Normalize quotes, apostrophes, spaces, and dashes to single characters preserving 1:1 offsets
function normalizeQuotesAndDashes(str: string): string {
  return str
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035`]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036«»]/g, '"')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
    .replace(/[\u2013\u2014\u2015]/g, '-')
}

/**
 * Strips Markdown formatting delimiters (italics, bold, code, strikethrough, links)
 * that may be present in review prompt quotes extracted from raw Markdown on disk,
 * allowing them to match against ProseMirror text content which renders without raw delimiters.
 */
export function stripMarkdownFormatting(str: string): string {
  if (!str) return ''
  let res = str

  // 1. Markdown links: [text](url) -> text
  res = res.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')

  // 2. Bold italic: ***text*** or ___text___ -> text
  res = res.replace(/(\*{3}|_{3})(.*?)\1/g, '$2')

  // 3. Bold: **text** or __text__ -> text
  res = res.replace(/(\*{2}|_{2})(.*?)\1/g, '$2')

  // 4. Italic: *text* or _text_ -> text
  res = res.replace(/(\*|_)(.*?)\1/g, '$2')

  // 5. Strikethrough: ~~text~~ -> text
  res = res.replace(/~~(.*?)~~/g, '$1')

  // 6. Inline code: `text` -> text
  res = res.replace(/`([^`]+)`/g, '$1')

  // 7. Strip leading or trailing unpaired markdown boundary markers (*, _, ~, `)
  res = res.replace(/^[*_~`]+/, '').replace(/[*_~`]+$/, '')

  // 8. A passage can also stop partway through italics, which leaves a lone marker inside it
  return dropLoneMarkers(res)
}

function findAnchorMatch(
  editor: Editor,
  blocks: ReturnType<typeof extractTextBlocks>,
  pCanon: string,
  qCanon: string,
  sCanon: string
): AnchorMatch | null {
  if (!qCanon.trim()) return null

  // -------------------------------------------------------------
  // Tier 1: In-Block Exact Compound Match (prefix + quote + suffix)
  // Evaluated directly inside block.text — zero cross-block drift
  // -------------------------------------------------------------
  if (pCanon && sCanon) {
    const compound = `${pCanon}${qCanon}${sCanon}`
    for (const block of blocks) {
      const bCanon = normalizeQuotesAndDashes(normalizeNewlines(block.text))
      const idx = bCanon.indexOf(compound)
      if (idx !== -1) {
        const localStart = idx + pCanon.length
        const from = blockCharOffsetToDocPos(block.node, block.pos, localStart)
        const to = blockCharOffsetToDocPos(block.node, block.pos, localStart + qCanon.length)
        return { from, to }
      }
    }
  }

  // -------------------------------------------------------------
  // Tier 2: In-Block Prefix + Quote Match (when suffix differs or is truncated)
  // -------------------------------------------------------------
  if (pCanon && pCanon.trim().length >= 4) {
    const pTrim = pCanon.trimEnd()
    for (const block of blocks) {
      const bCanon = normalizeQuotesAndDashes(normalizeNewlines(block.text))
      let idx = bCanon.indexOf(`${pCanon}${qCanon}`)
      let prefixLen = pCanon.length
      if (idx === -1 && pTrim !== pCanon) {
        idx = bCanon.indexOf(`${pTrim} ${qCanon}`)
        prefixLen = pTrim.length + 1
      }
      if (idx !== -1) {
        const localStart = idx + prefixLen
        const from = blockCharOffsetToDocPos(block.node, block.pos, localStart)
        const to = blockCharOffsetToDocPos(block.node, block.pos, localStart + qCanon.length)
        return { from, to }
      }
    }
  }

  // -------------------------------------------------------------
  // Tier 3: In-Block Quote + Suffix Match (when prefix differs or is truncated)
  // -------------------------------------------------------------
  if (sCanon && sCanon.trim().length >= 4) {
    const sTrim = sCanon.trimStart()
    for (const block of blocks) {
      const bCanon = normalizeQuotesAndDashes(normalizeNewlines(block.text))
      let idx = bCanon.indexOf(`${qCanon}${sCanon}`)
      if (idx === -1 && sTrim !== sCanon) {
        idx = bCanon.indexOf(`${qCanon} ${sTrim}`)
      }
      if (idx !== -1) {
        const localStart = idx
        const from = blockCharOffsetToDocPos(block.node, block.pos, localStart)
        const to = blockCharOffsetToDocPos(block.node, block.pos, localStart + qCanon.length)
        return { from, to }
      }
    }
  }

  // -------------------------------------------------------------
  // Tier 4: Unique Quote Match across All Blocks
  // -------------------------------------------------------------
  const quoteMatches: { block: typeof blocks[0]; offset: number }[] = []
  for (const block of blocks) {
    const bCanon = normalizeQuotesAndDashes(normalizeNewlines(block.text))
    let idx = bCanon.indexOf(qCanon)
    while (idx !== -1) {
      quoteMatches.push({ block, offset: idx })
      idx = bCanon.indexOf(qCanon, idx + 1)
    }
  }

  if (quoteMatches.length === 1) {
    const { block, offset } = quoteMatches[0]
    const from = blockCharOffsetToDocPos(block.node, block.pos, offset)
    const to = blockCharOffsetToDocPos(block.node, block.pos, offset + qCanon.length)
    return { from, to }
  }

  // -------------------------------------------------------------
  // Tier 5: Ambiguous Quote Disambiguation via Prefix or Suffix
  // -------------------------------------------------------------
  if (quoteMatches.length > 1) {
    let bestMatch: typeof quoteMatches[0] | null = null
    let bestScore = 0

    for (const m of quoteMatches) {
      const bCanon = normalizeQuotesAndDashes(normalizeNewlines(m.block.text))
      let score = 0
      if (pCanon) {
        const before = bCanon.substring(0, m.offset)
        if (before.endsWith(pCanon)) score += 10
        else if (pCanon.length >= 6 && before.includes(pCanon.slice(-6))) score += 5
      }
      if (sCanon) {
        const after = bCanon.substring(m.offset + qCanon.length)
        if (after.startsWith(sCanon)) score += 10
        else if (sCanon.length >= 6 && after.includes(sCanon.slice(0, 6))) score += 5
      }
      if (score > bestScore) {
        bestScore = score
        bestMatch = m
      }
    }

    if (bestMatch && bestScore > 0) {
      const from = blockCharOffsetToDocPos(bestMatch.block.node, bestMatch.block.pos, bestMatch.offset)
      const to = blockCharOffsetToDocPos(bestMatch.block.node, bestMatch.block.pos, bestMatch.offset + qCanon.length)
      return { from, to }
    }
  }

  // -------------------------------------------------------------
  // Tier 6: Multi-Block Span Fallback (constructed directly from blocks)
  // -------------------------------------------------------------
  const fullDocText = blocks.map(b => normalizeQuotesAndDashes(normalizeNewlines(b.text))).join('\n\n')
  const compoundFull = pCanon && sCanon ? `${pCanon}${qCanon}${sCanon}` : qCanon
  const fullIdx = fullDocText.indexOf(compoundFull)
  if (fullIdx !== -1) {
    const targetOffset = pCanon && sCanon ? fullIdx + pCanon.length : fullIdx
    return mapCharOffsetToDocRange(editor, targetOffset, qCanon.length)
  }

  return null
}

export function resolveIssueAnchor(
  editor: Editor,
  prefix: string,
  quote: string,
  suffix: string
): AnchorMatch | null {
  if (!editor || !editor.state || !editor.state.doc) return null

  const normPrefix = normalizeNewlines(prefix || '')
  const normQuote = normalizeNewlines(quote || '')
  const normSuffix = normalizeNewlines(suffix || '')

  if (!normQuote.trim()) return null

  const blocks = extractTextBlocks(editor.state.doc)
  if (blocks.length === 0) return null

  const qCanon = normalizeQuotesAndDashes(normQuote)
  const pCanon = normalizeQuotesAndDashes(normPrefix)
  const sCanon = normalizeQuotesAndDashes(normSuffix)

  // 1. First attempt: exact match with verbatim canonical inputs
  const directMatch = findAnchorMatch(editor, blocks, pCanon, qCanon, sCanon)
  if (directMatch) return directMatch

  // 2. Second attempt: strip Markdown formatting delimiters (*, _, **, __, ~~, `, links)
  // Markdown documents render into ProseMirror without raw syntax asterisks/delimiters
  const qClean = stripMarkdownFormatting(normQuote)
  const pClean = stripMarkdownFormatting(normPrefix)
  const sClean = stripMarkdownFormatting(normSuffix)

  if (qClean.trim() && (qClean !== normQuote || pClean !== normPrefix || sClean !== normSuffix)) {
    const qCleanCanon = normalizeQuotesAndDashes(qClean)
    const pCleanCanon = normalizeQuotesAndDashes(pClean)
    const sCleanCanon = normalizeQuotesAndDashes(sClean)
    const cleanMatch = findAnchorMatch(editor, blocks, pCleanCanon, qCleanCanon, sCleanCanon)
    if (cleanMatch) return cleanMatch
  }

  return null
}

export function mapCharOffsetToDocRange(
  editor: Editor,
  charOffset: number,
  quoteLength: number
): AnchorMatch | null {
  const blocks = extractTextBlocks(editor.state.doc)
  let accumulated = 0

  for (const block of blocks) {
    const blockLen = block.text.length
    const separatorLen = 2 // '\n\n'

    if (charOffset >= accumulated && charOffset < accumulated + blockLen) {
      const localCharOffset = charOffset - accumulated
      const from = blockCharOffsetToDocPos(block.node, block.pos, localCharOffset)
      const to = blockCharOffsetToDocPos(block.node, block.pos, localCharOffset + quoteLength)
      return { from, to }
    }
    accumulated += blockLen + separatorLen
  }
  return null
}

/** Characters of an anchor's prefix or suffix that must still sit next to the quote. */
const CONTEXT_CHECK_CHARS = 6

/** Text with Markdown marks, quote styles, dashes and runs of spaces made comparable. */
export function canonicalText(str: string): string {
  return normalizeQuotesAndDashes(stripMarkdownFormatting(normalizeNewlines(str))).replace(/\s+/g, ' ')
}

/** `context` if it holds a letter or digit, else '' (it tells one occurrence from another only then). */
function wordy(context: string): string {
  return /[\p{L}\p{N}]/u.test(context) ? context : ''
}

/**
 * Whether the text at `range` is still `quote` (quote marks, dashes, Markdown delimiters and
 * whitespace aside). An anchor that can no longer be re-found keeps its range only if so.
 */
export function rangeHoldsQuote(editor: Editor, range: { from: number; to: number }, quote: string): boolean {
  const doc = editor.state.doc
  if (range.from < 0 || range.from > range.to || range.to > doc.content.size) return false
  return canonicalText(doc.textBetween(range.from, range.to, ' ')).trim() === canonicalText(quote).trim()
}

/**
 * Like `resolveIssueAnchor`, but only where the anchor's own surroundings still match: the end
 * of its prefix or the start of its suffix must sit beside the quote. A repeated word's
 * occurrences share one quote, so the "the quote appears once" fallback would move an edited
 * occurrence onto another one; this refuses that.
 */
export function resolveAnchorInContext(
  editor: Editor,
  prefix: string,
  quote: string,
  suffix: string
): AnchorMatch | null {
  const match = resolveIssueAnchor(editor, prefix, quote, suffix)
  if (!match) return null
  // Context with no letter or digit (a lone quote mark, a space) sits beside many occurrences
  const pTail = wordy(canonicalText(prefix).trimStart().slice(-CONTEXT_CHECK_CHARS))
  const sHead = wordy(canonicalText(suffix).trimEnd().slice(0, CONTEXT_CHECK_CHARS))
  if (!pTail.trim() && !sHead.trim()) return match
  const doc = editor.state.doc
  const reach = CONTEXT_CHECK_CHARS * 4
  const before = canonicalText(doc.textBetween(Math.max(0, match.from - reach), match.from, '\n'))
  const after = canonicalText(doc.textBetween(match.to, Math.min(doc.content.size, match.to + reach), '\n'))
  if (pTail.trim() && before.endsWith(pTail)) return match
  if (sHead.trim() && after.startsWith(sHead)) return match
  return null
}
