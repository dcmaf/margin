import type { Editor } from '@tiptap/core'
import type { ReviewIssue } from '../../stores/reviewIssueStore'
import type { FileEntry } from '../../stores/editorStore'
import { resolveIssueAnchor } from '../../lib/anchorResolver'

/**
 * Tokenizes text into sentence or paragraph chunks, preserving line breaks.
 */
export function tokenizeSentences(text: string): Array<{ start: number; end: number; text: string }> {
  // Regex matches sentences ending with [.!?]['"”’)}\]]? followed by whitespace/end,
  // or paragraph breaks \r?\n\s*\r?\n, or trailing text.
  const regex = /(?:[^\r\n.!?]|[.!?](?!\s|$)|(?:\r?\n(?!\r?\n)))+?(?:[.!?]['"”’)}\]]?(?=\s|$)|(?:\r?\n\s*\r?\n)|$)/g
  const tokens: Array<{ start: number; end: number; text: string }> = []
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    if (match[0].trim().length > 0) {
      tokens.push({
        start: match.index,
        end: match.index + match[0].length,
        text: match[0],
      })
    }
  }
  return tokens
}

/**
 * Extracts the last full sentence before the original text, including any line breaks up to the original text.
 */
export function extractLastSentenceBefore(textBefore: string): string {
  if (!textBefore) return ''

  const tokens = tokenizeSentences(textBefore)
  if (tokens.length === 0) {
    return textBefore
  }

  // Check if textBefore ends with a sentence terminator right before the quote
  const trimmedEnd = textBefore.trimEnd()
  const endsWithPunctuation = /[.!?]['"”’)}\]]?$/.test(trimmedEnd)

  if (endsWithPunctuation) {
    // textBefore ends with a completed sentence right before the quote.
    const lastToken = tokens[tokens.length - 1]
    return textBefore.slice(lastToken.start).replace(/^[\r\n\s]+/, '')
  }

  // textBefore ends mid-sentence.
  // tokens[tokens.length - 1] is the incomplete sentence leading up to the quote.
  // The last full sentence *before* that is tokens[tokens.length - 2].
  if (tokens.length >= 2) {
    const prevToken = tokens[tokens.length - 2]
    return textBefore.slice(prevToken.start).replace(/^[\r\n\s]+/, '')
  }

  // Only 1 token exists (e.g. quote is in the first sentence of the file)
  return textBefore.replace(/^[\r\n\s]+/, '')
}

/**
 * Extracts the full sentence after the original text, including any line breaks.
 */
export function extractFirstSentenceAfter(textAfter: string, exactQuote: string): string {
  if (!textAfter) return ''

  const tokens = tokenizeSentences(textAfter)
  if (tokens.length === 0) {
    return textAfter
  }

  const quoteTrimmed = exactQuote.trim()
  const quoteEndsSentence = /[.!?]['"”’)}\]]?$/.test(quoteTrimmed)

  if (quoteEndsSentence) {
    // The quote completed its sentence. The next sentence is tokens[0].
    return textAfter.slice(0, tokens[0].end)
  }

  // The quote was mid-sentence.
  // tokens[0] finishes the sentence containing the quote.
  // tokens[1] (if present) is the full sentence *after* that.
  if (tokens.length >= 2) {
    return textAfter.slice(0, tokens[1].end)
  }

  return textAfter.slice(0, tokens[0].end)
}

/**
 * Resolves the surrounding sentence context (before and after, including line breaks)
 * around an active review issue.
 */
export function getSurroundingSnippet(
  activeIssue: ReviewIssue,
  editor: Editor | null,
  openedFiles: FileEntry[],
  currentFilePath: string | null
): { beforeText: string; afterText: string } {
  let rawBefore = ''
  let rawAfter = ''

  // 1. Try editor doc if available and issue has range
  if (editor && !editor.isDestroyed && editor.state?.doc) {
    try {
      const doc = editor.state.doc
      const docSize = doc.content.size
      let range = activeIssue.range
      if (!range) {
        range = resolveIssueAnchor(editor, activeIssue.prefix, activeIssue.exact_quote, activeIssue.suffix)
      }
      if (range) {
        const { from, to } = range
        rawBefore = doc.textBetween(0, from, '\n\n', '\n')
        rawAfter = doc.textBetween(to, docSize, '\n\n', '\n')
      }
    } catch (e) {
      console.warn('Could not extract surrounding text from editor doc:', e)
    }
  }

  // 2. Try openedFiles if editor doc did not provide both
  if (!rawBefore && !rawAfter) {
    const activeFileNorm = (activeIssue.chapter || currentFilePath || '').replace(/\\/g, '/')
    const opened = openedFiles.find(f => {
      const fNorm = f.path.replace(/\\/g, '/')
      return fNorm === activeFileNorm || fNorm.endsWith(activeFileNorm) || activeFileNorm.endsWith(fNorm)
    })
    if (opened && activeIssue.exact_quote) {
      let idx = -1
      if (activeIssue.prefix) {
        const combined = activeIssue.prefix + activeIssue.exact_quote
        const cIdx = opened.content.indexOf(combined)
        if (cIdx !== -1) {
          idx = cIdx + activeIssue.prefix.length
        }
      }
      if (idx === -1) {
        idx = opened.content.indexOf(activeIssue.exact_quote)
      }
      if (idx !== -1) {
        rawBefore = opened.content.slice(0, idx)
        rawAfter = opened.content.slice(idx + activeIssue.exact_quote.length)
      }
    }
  }

  // 3. Fallback to activeIssue.prefix / activeIssue.suffix
  if (!rawBefore && !rawAfter) {
    rawBefore = activeIssue.prefix || ''
    rawAfter = activeIssue.suffix || ''
  }

  const beforeText = extractLastSentenceBefore(rawBefore).replace(/^[ \t]+/, '')
  const afterText = extractFirstSentenceAfter(rawAfter, activeIssue.exact_quote).replace(/[ \t]+$/, '')

  return { beforeText, afterText }
}
