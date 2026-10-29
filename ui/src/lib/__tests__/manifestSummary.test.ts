import { describe, it, expect } from 'vitest'
import {
  parseManifestEntry,
  detectTitle,
  buildFormattedSummary,
} from '../manifestSummary'

describe('ManifestSummaryDialog Utilities', () => {
  describe('parseManifestEntry', () => {
    it('parses formatted summary with period separator', () => {
      const res = parseManifestEntry('Arrival at the Citadel. Lord Joshua peers into the shadowed interior.')
      expect(res.title).toBe('Arrival at the Citadel')
      expect(res.summary).toBe('Lord Joshua peers into the shadowed interior.')
    })

    it('parses chapter format with colon separator', () => {
      const res = parseManifestEntry('Chapter 1: The Weight of the Canvas. Elara enters.')
      expect(res.title).toBe('Chapter 1: The Weight of the Canvas')
      expect(res.summary).toBe('Elara enters.')
    })

    it('parses entry with em-dash separator', () => {
      const res = parseManifestEntry('The Hidden Gate — Elena crosses the threshold.')
      expect(res.title).toBe('The Hidden Gate')
      expect(res.summary).toBe('Elena crosses the threshold.')
    })

    it('returns empty title and full string when no separator exists', () => {
      const res = parseManifestEntry('Just a paragraph with no explicit title prefix')
      expect(res.title).toBe('')
      expect(res.summary).toBe('Just a paragraph with no explicit title prefix')
    })

    it('handles empty input gracefully', () => {
      const res = parseManifestEntry('')
      expect(res.title).toBe('')
      expect(res.summary).toBe('')
    })
  })

  describe('detectTitle', () => {
    it('detects title from markdown top heading', () => {
      const content = '# The Hidden Sanctum\n\nTorches flickered along the corridor.'
      expect(detectTitle(content, 'chapters/chapter-1.md')).toBe('The Hidden Sanctum')
    })

    it('infers clean title from filename when no heading exists', () => {
      const content = 'Torches flickered along the stone corridor without heading.'
      expect(detectTitle(content, 'chapters/0010-College_Locker_Room.md')).toBe('College Locker Room')
      expect(detectTitle(content, 'chapters/chapter-2.md')).toBe('Chapter 2')
    })
  })

  describe('buildFormattedSummary', () => {
    it('combines title and summary cleanly', () => {
      expect(buildFormattedSummary('The Citadel', 'Elena enters.')).toBe('The Citadel. Elena enters.')
    })

    it('handles trailing punctuation in title', () => {
      expect(buildFormattedSummary('The Citadel.', 'Elena enters.')).toBe('The Citadel. Elena enters.')
      expect(buildFormattedSummary('The Citadel —', 'Elena enters.')).toBe('The Citadel. Elena enters.')
    })

    it('handles leading punctuation in summary', () => {
      expect(buildFormattedSummary('The Citadel', '— Elena enters.')).toBe('The Citadel. Elena enters.')
    })
  })
})
