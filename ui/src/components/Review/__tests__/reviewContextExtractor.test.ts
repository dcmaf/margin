import { describe, it, expect } from 'vitest'
import {
  tokenizeSentences,
  extractLastSentenceBefore,
  extractFirstSentenceAfter,
  getSurroundingSnippet,
} from '../reviewContextExtractor'
import type { ReviewIssue } from '../../../stores/reviewIssueStore'

describe('reviewContextExtractor', () => {
  describe('tokenizeSentences', () => {
    it('splits standard sentences ending in punctuation', () => {
      const tokens = tokenizeSentences('First sentence. Second sentence! Third sentence?')
      expect(tokens).toHaveLength(3)
      expect(tokens[0].text.trim()).toBe('First sentence.')
      expect(tokens[1].text.trim()).toBe('Second sentence!')
      expect(tokens[2].text.trim()).toBe('Third sentence?')
    })

    it('splits on paragraph breaks with newlines', () => {
      const tokens = tokenizeSentences('Paragraph 1.\n\nParagraph 2.\n\nParagraph 3.')
      expect(tokens).toHaveLength(3)
      expect(tokens[0].text.trim()).toBe('Paragraph 1.')
      expect(tokens[1].text.trim()).toBe('Paragraph 2.')
      expect(tokens[2].text.trim()).toBe('Paragraph 3.')
    })
  })

  describe('extractLastSentenceBefore', () => {
    it('extracts the last full sentence when quote begins a new paragraph with line breaks', () => {
      const textBefore = 'First paragraph was here.\n\nSecond paragraph was complete.\n\n'
      const result = extractLastSentenceBefore(textBefore)
      expect(result).toBe('Second paragraph was complete.\n\n')
    })

    it('extracts the last full sentence before a mid-sentence quote', () => {
      const textBefore = 'First sentence. Second sentence was full. Third sentence started and '
      const result = extractLastSentenceBefore(textBefore)
      expect(result).toBe('Second sentence was full. Third sentence started and ')
    })

    it('returns the entire text if only one sentence exists before quote', () => {
      const textBefore = 'Third sentence started and '
      const result = extractLastSentenceBefore(textBefore)
      expect(result).toBe('Third sentence started and ')
    })

    it('returns empty string if textBefore is empty', () => {
      expect(extractLastSentenceBefore('')).toBe('')
    })
  })

  describe('extractFirstSentenceAfter', () => {
    it('extracts the full sentence following a quote that ended with punctuation, preserving leading line breaks', () => {
      const textAfter = '\n\nNext paragraph was following.\n\nLater still.'
      const result = extractFirstSentenceAfter(textAfter, 'Previous sentence ended.')
      expect(result).toBe('\n\nNext paragraph was following.')
    })

    it('completes the mid-sentence quote and appends the following full sentence', () => {
      const textAfter = ' completed the thought. Next sentence followed cleanly. Another one.'
      const result = extractFirstSentenceAfter(textAfter, 'quoted words')
      expect(result).toBe(' completed the thought. Next sentence followed cleanly.')
    })

    it('handles text without subsequent sentence boundaries', () => {
      const textAfter = ' completed the thought without period'
      const result = extractFirstSentenceAfter(textAfter, 'quoted words')
      expect(result).toBe(' completed the thought without period')
    })
  })

  describe('getSurroundingSnippet', () => {
    const baseIssue: ReviewIssue = {
      id: 'issue-1',
      chapter: 'chapters/chapter-1.md',
      category: 'style',
      diagnosis: 'Needs tightening',
      prefix: '',
      exact_quote: 'The old clock ticked.',
      suffix: '',
      suggested_replacement: 'The pendulum swung.',
      status: 'pending',
    }

    it('extracts context with paragraph line breaks from openedFiles', () => {
      const openedFiles = [
        {
          name: 'chapter-1.md',
          path: 'chapters/chapter-1.md',
          content: 'Earlier text.\n\nThe room fell silent.\n\nThe old clock ticked.\n\nShadows deepened.\n\nEnd.',
          originalContent: '',
        },
      ]

      const { beforeText, afterText } = getSurroundingSnippet(baseIssue, null, openedFiles, 'chapters/chapter-1.md')
      expect(beforeText).toBe('The room fell silent.\n\n')
      expect(afterText).toBe('\n\nShadows deepened.')
    })

    it('falls back to prefix and suffix if neither editor nor openedFiles matches', () => {
      const issueWithPrefix: ReviewIssue = {
        ...baseIssue,
        prefix: 'Before text. ',
        suffix: ' After text.',
      }

      const { beforeText, afterText } = getSurroundingSnippet(issueWithPrefix, null, [], null)
      expect(beforeText).toBe('Before text. ')
      expect(afterText).toBe(' After text.')
    })
  })
})
