import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CitationPreviewModal, parseSourceRef } from '../CitationPreviewModal'
import { useReviewIssueStore, type ReviewIssue } from '../../../stores/reviewIssueStore'
import { useEditorStore } from '../../../stores/editorStore'
import { ReviewPopover } from '../ReviewPopover'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('parseSourceRef utility', () => {
  it('parses string format with line number', () => {
    const res = parseSourceRef('characters/elena.md:24')
    expect(res.filePath).toBe('characters/elena.md')
    expect(res.lineHint).toBe(24)
  })

  it('parses string format without line number', () => {
    const res = parseSourceRef('lore/magic_system.md')
    expect(res.filePath).toBe('lore/magic_system.md')
    expect(res.lineHint).toBeUndefined()
  })

  it('parses object format with excerpt and line_hint', () => {
    const res = parseSourceRef({
      file: 'characters/marcus.md',
      excerpt: 'Signature dark brown eyes.',
      line_hint: 15,
    })
    expect(res.filePath).toBe('characters/marcus.md')
    expect(res.excerpt).toBe('Signature dark brown eyes.')
    expect(res.lineHint).toBe(15)
  })

  it('handles null gracefully', () => {
    expect(parseSourceRef(null).filePath).toBe('')
  })
})

describe('CitationPreviewModal component', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('fetches and renders file content with line numbers', async () => {
    const mockContent = 'First line\nSecond line with cited excerpt\nThird line'
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ content: mockContent }),
    } as any)

    const onClose = vi.fn()
    await act(async () => {
      root.render(
        <CitationPreviewModal
          isOpen={true}
          onClose={onClose}
          sourceRef={{
            file: 'characters/marcus.md',
            excerpt: 'cited excerpt',
            line_hint: 2,
          }}
        />
      )
    })

    // Give fetch microtask a chance to complete
    await act(async () => {
      await Promise.resolve()
    })

    const sheet = document.querySelector('[data-testid="citation-preview-sheet"]')
    expect(sheet).not.toBeNull()
    expect(sheet?.textContent).toContain('marcus.md')
    expect(sheet?.textContent).toContain('cited excerpt')
    expect(sheet?.textContent).toContain('Second line with cited excerpt')

    // Test ESC closes modal
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('handles network error gracefully', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('File not found'))
    await act(async () => {
      root.render(
        <CitationPreviewModal
          isOpen={true}
          onClose={vi.fn()}
          sourceRef="characters/missing.md"
        />
      )
    })

    await act(async () => {
      await Promise.resolve()
    })

    const sheet = document.querySelector('[data-testid="citation-preview-sheet"]')
    expect(sheet).not.toBeNull()
    expect(sheet?.textContent).toContain('File not found')
  })
})

describe('ReviewPopover citation badge', () => {
  let container: HTMLDivElement
  let root: Root

  const mockIssue: ReviewIssue = {
    id: 'issue-cite-1',
    chapter: 'chapters/01.md',
    category: 'continuity',
    diagnosis: 'Eye color mismatch with character dossier.',
    prefix: 'Before ',
    exact_quote: 'His vivid green eyes glowed.',
    suffix: ' After',
    suggested_replacement: 'His dark brown eyes glowed.',
    status: 'pending',
    range: { from: 10, to: 38 },
    source_ref: {
      file: 'characters/marcus.md',
      excerpt: 'Dark brown eyes',
      line_hint: 24,
    },
  }

  const mockEditor: any = {
    isDestroyed: false,
    state: {
      doc: {
        content: { size: 100 },
        textBetween: () => 'His vivid green eyes glowed.',
      },
    },
    view: {
      dom: document.createElement('div'),
      coordsAtPos: () => ({ top: 150, bottom: 170, left: 200, right: 250 }),
    },
    commands: {
      applyReviewIssue: vi.fn(),
      dismissReviewIssue: vi.fn(),
      syncReviewDecorations: vi.fn(),
    },
  }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    useEditorStore.setState({
      mode: 'review',
    })

    useReviewIssueStore.setState({
      issues: [mockIssue],
      selectedIssueId: 'issue-cite-1',
    })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('renders citation badge and opens preview modal on click', async () => {
    await act(async () => {
      root.render(<ReviewPopover editor={mockEditor} />)
    })

    const badgeBtn = document.querySelector('[data-testid="citation-badge-btn"]')
    expect(badgeBtn).not.toBeNull()
    expect(badgeBtn?.textContent).toContain('Ref: [marcus.md:24]')

    // Click badge to open preview
    await act(async () => {
      badgeBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const sheet = document.querySelector('[data-testid="citation-preview-sheet"]')
    expect(sheet).not.toBeNull()
  })
})
