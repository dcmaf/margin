import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  getStoredCurrentFilePath,
  setStoredCurrentFilePath,
  getStoredCurrentMode,
  setStoredCurrentMode,
  getStoredScrollPositions,
  getStoredScrollPosition,
  setStoredScrollPosition,
  getStoredAiPendingEdit,
  setStoredAiPendingEdit,
  restoreScrollPosition,
  normalizeWorkspaceKey,
  findFirstChapter,
  compareChapterPaths,
} from '../sessionRestoration'

describe('sessionRestoration', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  describe('normalizeWorkspaceKey', () => {
    it('normalizes empty, null, undefined, sample and default to default', () => {
      expect(normalizeWorkspaceKey(null)).toBe('default')
      expect(normalizeWorkspaceKey(undefined)).toBe('default')
      expect(normalizeWorkspaceKey('')).toBe('default')
      expect(normalizeWorkspaceKey('sample')).toBe('default')
      expect(normalizeWorkspaceKey('default')).toBe('default')
    })

    it('normalizes windows backslashes and lowercases paths', () => {
      expect(normalizeWorkspaceKey('C:\\Users\\Author\\Novel\\')).toBe('c:/users/author/novel')
      expect(normalizeWorkspaceKey('/home/author/MyNovel/')).toBe('/home/author/mynovel')
    })
  })

  describe('active file path restoration', () => {
    it('returns null when no active path is stored', () => {
      expect(getStoredCurrentFilePath()).toBeNull()
    })

    it('stores and retrieves the active file path', () => {
      setStoredCurrentFilePath('manuscript/chapter-01.md')
      expect(getStoredCurrentFilePath()).toBe('manuscript/chapter-01.md')
    })

    it('removes stored path when null is passed', () => {
      setStoredCurrentFilePath('manuscript/chapter-01.md')
      expect(getStoredCurrentFilePath()).toBe('manuscript/chapter-01.md')

      setStoredCurrentFilePath(null)
      expect(getStoredCurrentFilePath()).toBeNull()
    })

    it('stores and retrieves active file paths per workspace independently', () => {
      const wsA = 'C:/Workspaces/NovelA'
      const wsB = 'C:/Workspaces/NovelB'

      setStoredCurrentFilePath('chapters/chapter-1.md', wsA)
      setStoredCurrentFilePath('chapters/chapter-5.md', wsB)

      expect(getStoredCurrentFilePath(wsA)).toBe('chapters/chapter-1.md')
      expect(getStoredCurrentFilePath(wsB)).toBe('chapters/chapter-5.md')
      expect(getStoredCurrentFilePath('C:/Workspaces/Unvisited')).toBeNull()
    })
  })

  describe('active mode restoration', () => {
    it('returns null when no active mode is stored', () => {
      expect(getStoredCurrentMode()).toBeNull()
    })

    it('stores and retrieves active mode globally including review mode', () => {
      setStoredCurrentMode('chat')
      expect(getStoredCurrentMode()).toBe('chat')

      setStoredCurrentMode('edit')
      expect(getStoredCurrentMode()).toBe('edit')

      setStoredCurrentMode('review')
      expect(getStoredCurrentMode()).toBe('review')
    })

    it('removes stored mode when null is passed', () => {
      setStoredCurrentMode('review')
      expect(getStoredCurrentMode()).toBe('review')

      setStoredCurrentMode(null)
      expect(getStoredCurrentMode()).toBeNull()
    })

    it('stores and retrieves active mode per workspace independently including review mode', () => {
      const wsA = 'C:/Workspaces/NovelA'
      const wsB = 'C:/Workspaces/NovelB'
      const wsC = 'C:/Workspaces/NovelC'

      setStoredCurrentMode('chat', wsA)
      setStoredCurrentMode('edit', wsB)
      setStoredCurrentMode('review', wsC)

      expect(getStoredCurrentMode(wsA)).toBe('chat')
      expect(getStoredCurrentMode(wsB)).toBe('edit')
      expect(getStoredCurrentMode(wsC)).toBe('review')
      expect(getStoredCurrentMode('C:/Workspaces/Unvisited')).toBeNull()
    })
  })

  describe('scroll position restoration', () => {
    it('returns null when no scroll position exists for document', () => {
      expect(getStoredScrollPosition('chapter-1.md')).toBeNull()
    })

    it('stores and retrieves per-document scroll positions independently', () => {
      setStoredScrollPosition('chapter-1.md', 350)
      setStoredScrollPosition('chapter-2.md', 1200)

      expect(getStoredScrollPosition('chapter-1.md')).toBe(350)
      expect(getStoredScrollPosition('chapter-2.md')).toBe(1200)

      const all = getStoredScrollPositions()
      expect(all['chapter-1.md']).toBe(350)
      expect(all['chapter-2.md']).toBe(1200)
    })

    it('stores and retrieves scroll positions per workspace independently for the same document path', () => {
      const wsA = 'C:/Workspaces/NovelA'
      const wsB = 'C:/Workspaces/NovelB'

      setStoredScrollPosition('chapters/chapter-1.md', 500, wsA)
      setStoredScrollPosition('chapters/chapter-1.md', 0, wsB)

      expect(getStoredScrollPosition('chapters/chapter-1.md', wsA)).toBe(500)
      expect(getStoredScrollPosition('chapters/chapter-1.md', wsB)).toBe(0)
    })

    it('restores scroll position onto DOM element via requestAnimationFrame', async () => {
      setStoredScrollPosition('chapter-1.md', 450)

      const element = { scrollTop: 0 } as HTMLElement

      // Mock requestAnimationFrame to run callback synchronously
      let rafCallCount = 0
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallCount++
        cb(0)
        return rafCallCount
      })

      restoreScrollPosition(element, 'chapter-1.md')

      expect(window.requestAnimationFrame).toHaveBeenCalled()
      expect(element.scrollTop).toBe(450)
    })

    it('retries until layout can reach the saved position, then calls onSettled', () => {
      setStoredScrollPosition('chapter-1.md', 800)

      // Simulate content that is only tall enough after a few frames
      let maxScroll = 100
      let value = 0
      const element = {
        get scrollTop() { return value },
        set scrollTop(v: number) { value = Math.min(v, maxScroll) },
      } as unknown as HTMLElement

      const frames: FrameRequestCallback[] = []
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        frames.push(cb)
        return frames.length
      })
      const runFrame = () => frames.shift()?.(0)

      const onSettled = vi.fn()
      restoreScrollPosition(element, 'chapter-1.md', undefined, null, onSettled)

      runFrame()
      runFrame()
      expect(element.scrollTop).toBe(100)
      expect(onSettled).not.toHaveBeenCalled()

      maxScroll = 5000
      runFrame()
      expect(element.scrollTop).toBe(800)
      expect(onSettled).toHaveBeenCalledTimes(1)
    })

    it('synchronously sets scrollTop to 0 without scheduling requestAnimationFrame when targetPos is 0', () => {
      const element = { scrollTop: 500 } as HTMLElement
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame')

      restoreScrollPosition(element, 'chapter-1.md')

      expect(element.scrollTop).toBe(0)
      expect(rafSpy).not.toHaveBeenCalled()
    })
  })

  describe('findFirstChapter', () => {
    it('returns null for empty or non-markdown file lists', () => {
      expect(findFirstChapter([])).toBeNull()
      expect(findFirstChapter([{ path: 'cover.png' }, { path: 'notes.txt' }])).toBeNull()
    })

    it('ignores manifest and prompt files', () => {
      const files = [
        { path: 'chapters/CHAPTERS.md' },
        { path: 'characters/CHARACTERS.md' },
        { path: 'styles/STYLES.md' },
        { path: 'prompts/outline.md' },
      ]
      expect(findFirstChapter(files)).toBeNull()
    })

    it('ignores deleted files', () => {
      const files = [
        { path: 'chapters/chapter-1.md', deleted: true },
        { path: 'chapters/chapter-2.md', deleted: false },
      ]
      expect(findFirstChapter(files)).toBe('chapters/chapter-2.md')
    })

    it('sorts chapters numerically (natural sort)', () => {
      const files = [
        { path: 'chapters/chapter-10.md' },
        { path: 'chapters/chapter-2.md' },
        { path: 'chapters/chapter-1.md' },
      ]
      expect(findFirstChapter(files)).toBe('chapters/chapter-1.md')
    })

    it('sorts padded chapter numbers correctly', () => {
      const files = [
        { path: 'chapters/chapter-10.md' },
        { path: 'chapters/chapter-02.md' },
        { path: 'chapters/chapter-01.md' },
      ]
      expect(findFirstChapter(files)).toBe('chapters/chapter-01.md')
    })

    it('prioritizes prologue over chapter 1', () => {
      const files = [
        { path: 'chapters/chapter-1.md' },
        { path: 'chapters/prologue.md' },
      ]
      expect(findFirstChapter(files)).toBe('chapters/prologue.md')
    })

    it('finds chapter at root when chapters/ folder does not exist', () => {
      const files = [
        { path: 'notes.md' },
        { path: 'chapter-1.md' },
        { path: 'chapter-2.md' },
      ]
      expect(findFirstChapter(files)).toBe('chapter-1.md')
    })

    it('finds chapter in manuscript/ folder', () => {
      const files = [
        { path: 'manuscript/ch02.md' },
        { path: 'manuscript/ch01.md' },
      ]
      expect(findFirstChapter(files)).toBe('manuscript/ch01.md')
    })

    it('falls back to non-character/style markdown if no explicit chapter naming exists', () => {
      const files = [
        { path: 'characters/elara.md' },
        { path: 'draft.md' },
      ]
      expect(findFirstChapter(files)).toBe('draft.md')
    })
  })

  describe('AI pending edit review restoration across reloads', () => {
    it('returns null when no AI pending edit is stored', () => {
      expect(getStoredAiPendingEdit()).toBeNull()
    })

    it('stores and restores in-progress AI diff review state', () => {
      const pendingEdit = {
        filePath: 'chapter-03.md',
        previousContent: '# Chapter 3\n\nOriginal draft text.',
        editorContent: '# Chapter 3\n\nPolished draft text with AI rewrites.',
        selectionRange: { from: 15, to: 45 },
        highlightFrom: 15,
        originalSelectedText: 'Original draft text.',
        replacementText: 'Polished draft text with AI rewrites.',
      }

      setStoredAiPendingEdit(pendingEdit)
      const restored = getStoredAiPendingEdit()

      expect(restored).toEqual(pendingEdit)
    })

    it('removes pending AI review from storage when resolved or dismissed', () => {
      setStoredAiPendingEdit({
        filePath: 'chapter-1.md',
        previousContent: 'text',
        editorContent: 'new text',
      })
      expect(getStoredAiPendingEdit()).not.toBeNull()

      setStoredAiPendingEdit(null)
      expect(getStoredAiPendingEdit()).toBeNull()
    })
  })

  describe('compareChapterPaths', () => {
    it('orders prologue before chapter 1 and numeric order for chapters', () => {
      const paths = [
        'chapters/chapter-10.md',
        'chapters/chapter-2.md',
        'chapters/prologue.md',
        'chapters/chapter-1.md',
      ]
      paths.sort(compareChapterPaths)
      expect(paths).toEqual([
        'chapters/prologue.md',
        'chapters/chapter-1.md',
        'chapters/chapter-2.md',
        'chapters/chapter-10.md',
      ])
    })

    it('prioritizes chapters/ directory over secondary folders', () => {
      const paths = [
        'characters/alice.md',
        'chapters/chapter-1.md',
      ]
      paths.sort(compareChapterPaths)
      expect(paths[0]).toBe('chapters/chapter-1.md')
    })
  })
})
