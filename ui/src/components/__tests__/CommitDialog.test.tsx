import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CommitDialog } from '../CommitDialog'
import { useEditorStore } from '../../stores/editorStore'
import { cleanGeneratedMessage, type AssetCandidate, type UnstagedCandidate } from '../../lib/commitFiles'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const fetchMock = vi.fn()
globalThis.fetch = fetchMock

let assetCandidates: AssetCandidate[] = []
let unstagedCandidates: UnstagedCandidate[] = []

const jsonResponse = (body: unknown) => ({ ok: true, json: async () => body })

function routeFetch(url: string) {
  if (url.includes('/commit-candidates')) {
    return Promise.resolve(jsonResponse({ assets: assetCandidates, changes: unstagedCandidates }))
  }
  if (url.includes('/generate-commit-message')) {
    return Promise.resolve(jsonResponse({
      title: 'feat(ch01): introduce character',
      comment: 'Added character dialogue and backstory',
    }))
  }
  return Promise.reject(new Error(`unexpected fetch ${url}`))
}

const generateCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/generate-commit-message'))

describe('CommitDialog', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.clearAllMocks()
    assetCandidates = []
    unstagedCandidates = []
    fetchMock.mockImplementation((url: string) => routeFetch(url))
    useEditorStore.setState({ fileStatusMap: {}, openedFiles: [] })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  const renderDialog = async (onCommit = vi.fn().mockResolvedValue(undefined)) => {
    await act(async () => {
      root.render(
        <CommitDialog
          isOpen={true}
          onClose={() => {}}
          onCommit={onCommit}
          filePath="chapters/chapter-1.md"
          baseContent=""
          currentContent="Hello world"
        />
      )
    })
    return onCommit
  }

  const typeTitle = (value: string) => {
    const titleInput = container.querySelector('#commit-title') as HTMLInputElement
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(titleInput, value)
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  const submit = async () => {
    const form = container.querySelector('form') as HTMLFormElement
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
  }

  const checkbox = (path: string) =>
    container.querySelector(`[data-commit-file="${path}"] input[type="checkbox"]`) as HTMLInputElement

  const clickButton = async (label: string) => {
    const btn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)
    expect(btn, `button ${label}`).toBeTruthy()
    await act(async () => {
      btn!.click()
    })
  }

  it('renders null when isOpen is false', () => {
    act(() => {
      root.render(
        <CommitDialog
          isOpen={false}
          onClose={() => {}}
          onCommit={async () => {}}
          filePath="chapters/chapter-1.md"
          baseContent=""
          currentContent="Hello world"
        />
      )
    })
    expect(container.innerHTML).toBe('')
  })

  it('shows the active file for auto-staging and does not generate a message on open', async () => {
    await renderDialog()
    expect(container.textContent).toContain('Commit Changes')
    expect(container.textContent).toContain('Auto-Stage & Commit')
    expect(checkbox('chapters/chapter-1.md').checked).toBe(true)
    expect(generateCalls()).toHaveLength(0)
    expect((container.querySelector('#commit-title') as HTMLInputElement).value).toBe('')
  })

  it('displays staged files and alerts when selected files have unstaged modifications', async () => {
    useEditorStore.setState({
      fileStatusMap: { 'chapters/chapter-2.md': 'staged_modified', 'characters/elara.md': 'staged' },
      openedFiles: [],
    })
    await renderDialog()
    expect(container.textContent).toContain('chapters/chapter-2.md')
    expect(container.textContent).toContain('characters/elara.md')
    expect(container.textContent).toContain('1 file has unstaged edits')
    expect(container.textContent).toContain('Unstaged modifications in chapter-2.md will not be included')

    await act(async () => {
      checkbox('chapters/chapter-2.md').click()
    })
    expect(container.textContent).not.toContain('unstaged edits')
  })

  it('commits every listed file by default', async () => {
    useEditorStore.setState({
      fileStatusMap: { 'chapters/chapter-1.md': 'staged', 'chapters/CHAPTERS.md': 'staged' },
      openedFiles: [],
    })
    const onCommit = await renderDialog()
    typeTitle('feat(ch01): manual title')
    await submit()
    expect(onCommit).toHaveBeenCalledWith(
      'feat(ch01): manual title',
      '',
      ['chapters/chapter-1.md', 'chapters/CHAPTERS.md'],
      []
    )
  })

  it('commits only the files left checked', async () => {
    useEditorStore.setState({ fileStatusMap: { 'characters/elara.md': 'staged' }, openedFiles: [] })
    const onCommit = await renderDialog()
    await act(async () => {
      checkbox('characters/elara.md').click()
    })
    expect(container.querySelector('[data-testid="commit-file-count"]')?.textContent).toContain('1 of 2')
    typeTitle('edit(ch01): only chapter one')
    await submit()
    expect(onCommit).toHaveBeenCalledWith('edit(ch01): only chapter one', '', ['chapters/chapter-1.md'], [])
  })

  it('disables committing when no file is selected', async () => {
    const onCommit = await renderDialog()
    await act(async () => {
      checkbox('chapters/chapter-1.md').click()
    })
    typeTitle('anything')
    expect(container.textContent).toContain('Select at least one file to commit.')
    const commitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement
    expect(commitBtn.disabled).toBe(true)
    await submit()
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('lists untracked assets and the image-group JSON and auto-stages them', async () => {
    assetCandidates = [
      { path: 'assets/generated/new.png', status: 'untracked', referenced_by: ['notes/scene.md'] },
      { path: 'assets/generated/variants.json', status: 'modified' },
    ]
    const onCommit = await renderDialog()
    expect(container.textContent).toContain('assets/generated/new.png')
    expect(container.textContent).toContain('New asset')
    expect(checkbox('assets/generated/variants.json').checked).toBe(true)

    await act(async () => {
      checkbox('assets/generated/new.png').click()
    })
    typeTitle('feat(art): regroup images')
    await submit()
    expect(onCommit).toHaveBeenCalledWith(
      'feat(art): regroup images',
      '',
      ['chapters/chapter-1.md', 'assets/generated/variants.json'],
      ['assets/generated/variants.json']
    )
  })

  const groupBox = (label: string) =>
    container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement

  it('offers new and modified files unselected, and selects them as a group', async () => {
    useEditorStore.setState({ fileStatusMap: { 'characters/elara.md': 'staged' }, openedFiles: [] })
    unstagedCandidates = [
      { path: 'notes/idea.md', change: 'new' },
      { path: 'chapters/chapter-3.md', change: 'modified' },
    ]
    const onCommit = await renderDialog()
    expect(container.textContent).toContain('New and modified — not staged')
    expect(checkbox('characters/elara.md').checked).toBe(true)
    expect(checkbox('notes/idea.md').checked).toBe(false)
    expect(checkbox('chapters/chapter-3.md').checked).toBe(false)
    const group = groupBox('Select all new and modified files')
    expect(group.checked).toBe(false)
    expect(group.indeterminate).toBe(false)

    await act(async () => {
      checkbox('notes/idea.md').click()
    })
    expect(group.indeterminate).toBe(true)
    await act(async () => {
      group.click()
    })
    expect(group.checked).toBe(true)
    expect(checkbox('chapters/chapter-3.md').checked).toBe(true)

    typeTitle('edit: notes')
    await submit()
    expect(onCommit).toHaveBeenCalledWith(
      'edit: notes', '',
      ['characters/elara.md', 'chapters/chapter-1.md', 'notes/idea.md', 'chapters/chapter-3.md'],
      ['notes/idea.md', 'chapters/chapter-3.md'],
    )

    await act(async () => {
      group.click()
    })
    expect(checkbox('notes/idea.md').checked).toBe(false)
    expect(checkbox('chapters/chapter-3.md').checked).toBe(false)
  })

  it('pre-selects only images a document uses, and selects unused ones on request', async () => {
    assetCandidates = [
      { path: 'assets/generated/used.png', status: 'untracked', referenced_by: ['notes/scene.md', 'notes/other.md'] },
      { path: 'assets/generated/spare-1.png', status: 'untracked', referenced_by: [] },
      { path: 'assets/generated/spare-2.png', status: 'untracked', referenced_by: [] },
    ]
    const onCommit = await renderDialog()
    expect(container.textContent).toContain('Images used in documents')
    expect(container.textContent).toContain('Images not used in any document')
    expect(checkbox('assets/generated/used.png').checked).toBe(true)
    expect(checkbox('assets/generated/spare-1.png').checked).toBe(false)

    const tags = Array.from(container.querySelectorAll('[data-testid="commit-file-reference"]'))
    expect(tags.map((t) => t.textContent)).toEqual(['used in scene +1', 'not used', 'not used'])
    expect(tags[0].getAttribute('title')).toBe('Used in:\nnotes/scene.md\nnotes/other.md')

    await act(async () => {
      groupBox('Select all unused images').click()
    })
    expect(checkbox('assets/generated/spare-1.png').checked).toBe(true)
    expect(checkbox('assets/generated/spare-2.png').checked).toBe(true)

    typeTitle('feat(art): all images')
    await submit()
    expect(onCommit.mock.calls[0][3]).toEqual([
      'assets/generated/used.png', 'assets/generated/spare-1.png', 'assets/generated/spare-2.png',
    ])
  })

  it('counts an image the open chapter uses before it is saved', async () => {
    assetCandidates = [{ path: 'assets/generated/fresh.png', status: 'untracked', referenced_by: [] }]
    await act(async () => {
      root.render(
        <CommitDialog
          isOpen={true}
          onClose={() => {}}
          onCommit={vi.fn()}
          filePath="chapters/chapter-1.md"
          baseContent=""
          currentContent="New scene ![x](assets/generated/fresh.png)"
        />
      )
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(checkbox('assets/generated/fresh.png').checked).toBe(true)
    expect(container.textContent).toContain('used in chapter-1')
  })

  it('generates a message on request, scoped to the selected files', async () => {
    useEditorStore.setState({ fileStatusMap: { 'characters/elara.md': 'staged' }, openedFiles: [] })
    await renderDialog()
    await act(async () => {
      checkbox('chapters/chapter-1.md').click()
    })
    await clickButton('Generate')

    const calls = generateCalls()
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0][1].body).paths).toEqual(['characters/elara.md'])
    expect((container.querySelector('#commit-title') as HTMLInputElement).value).toBe('feat(ch01): introduce character')
    expect(container.textContent).toContain('Regenerate')
  })

  it('shows a telemetry badge after generating and opens the telemetry viewer', async () => {
    const telemetry = {
      model: 'gpt-4o-mini',
      usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
      duration_s: 0.95,
      system_prompt: 'You are a git commit assistant',
      user_prompt: 'Diff to summarize',
      raw_output: '{"title": "feat(ch01): introduce character"}',
    }
    fetchMock.mockImplementation((url: string) =>
      String(url).includes('/generate-commit-message')
        ? Promise.resolve(jsonResponse({ title: 'feat(ch01): introduce character', comment: 'Added dialogue', telemetry }))
        : routeFetch(url)
    )
    const onClose = vi.fn()
    await act(async () => {
      root.render(
        <CommitDialog
          isOpen={true}
          onClose={onClose}
          onCommit={async () => {}}
          filePath="chapters/chapter-1.md"
          baseContent=""
          currentContent="Content"
        />
      )
    })

    // No telemetry before a generation has run
    expect(container.textContent).not.toContain('Telemetry')
    await clickButton('Generate')
    expect(container.textContent).toContain('Telemetry')
    expect(container.textContent).toContain('(125t)')

    const telemetryBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Telemetry'))
    act(() => {
      telemetryBtn?.click()
    })
    expect(document.body.textContent).toContain('Telemetry — Git Commit (chapter-1.md)')
    expect(document.body.textContent).toContain('Prompt: 100')
    expect(document.body.textContent).toContain('Output: 25')
    expect(document.body.textContent).toContain('Total: 125')

    // Escape closes the viewer only, not the commit dialog
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(document.body.textContent).not.toContain('Telemetry — Git Commit')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('disables generation when nothing is selected', async () => {
    await renderDialog()
    await act(async () => {
      checkbox('chapters/chapter-1.md').click()
    })
    const genBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Generate')
    expect(genBtn?.disabled).toBe(true)
  })

  describe('image previews', () => {
    const row = (path: string) => container.querySelector(`[data-commit-file="${path}"]`) as HTMLElement
    const popover = () => document.body.querySelector('[data-testid="commit-thumbnail"]') as HTMLElement | null
    const imgSrcs = () => Array.from(popover()?.querySelectorAll('img') ?? []).map((i) => i.getAttribute('src') || '')
    const hover = (el: HTMLElement) => el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }))
    const unhover = (el: HTMLElement) => el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))

    beforeEach(() => {
      assetCandidates = [
        { path: 'assets/generated/new.png', status: 'untracked', change: 'added' },
        { path: 'assets/generated/swap.png', status: 'modified', change: 'modified' },
        { path: 'assets/gone.png', status: 'deleted', change: 'deleted' },
        { path: 'assets/generated/variants.json', status: 'modified', change: 'modified' },
      ]
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('shows the new image after a short hover delay and hides it on leave', async () => {
      await renderDialog()
      vi.useFakeTimers()
      act(() => hover(row('assets/generated/new.png')))
      expect(popover()).toBeNull()
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(popover()?.dataset.path).toBe('assets/generated/new.png')
      expect(popover()?.textContent).toContain('New')
      expect(imgSrcs()).toHaveLength(1)
      expect(imgSrcs()[0]).toContain('/api/workspace/media/assets/generated/new.png?v=')

      act(() => unhover(row('assets/generated/new.png')))
      expect(popover()).toBeNull()
    })

    it('shows before (HEAD) and after for a replaced image on keyboard focus', async () => {
      await renderDialog()
      act(() => {
        checkbox('assets/generated/swap.png').focus()
      })
      const srcs = imgSrcs()
      expect(popover()?.textContent).toContain('Before')
      expect(popover()?.textContent).toContain('After')
      expect(srcs[0]).toContain('/api/workspace/commit-candidates/snapshot?path=assets%2Fgenerated%2Fswap.png&rev=head')
      expect(srcs[1]).toContain('/api/workspace/media/assets/generated/swap.png')
    })

    it('shows the last committed version of a deleted image', async () => {
      await renderDialog()
      act(() => {
        checkbox('assets/gone.png').focus()
      })
      expect(popover()?.textContent).toContain('Deleted (last committed)')
      expect(imgSrcs()).toEqual([expect.stringContaining('rev=head')])
    })

    it('falls back to a note when an image fails to load', async () => {
      await renderDialog()
      act(() => {
        checkbox('assets/gone.png').focus()
      })
      act(() => {
        popover()!.querySelector('img')!.dispatchEvent(new Event('error'))
      })
      expect(popover()?.textContent).toContain('Preview unavailable')
      expect(popover()?.querySelector('img')).toBeNull()
    })

    it('offers no preview for documents or the image-group file', async () => {
      await renderDialog()
      for (const path of ['chapters/chapter-1.md', 'assets/generated/variants.json']) {
        act(() => {
          checkbox(path).focus()
        })
        expect(popover()).toBeNull()
      }
    })
  })
})

describe('cleanGeneratedMessage', () => {
  it('passes plain titles through', () => {
    expect(cleanGeneratedMessage('feat: x', 'body')).toEqual({ title: 'feat: x', comment: 'body' })
  })
  it('unwraps JSON left in the title', () => {
    expect(cleanGeneratedMessage('{"title": "edit: y", "comment": "z"}', '')).toEqual({ title: 'edit: y', comment: 'z' })
  })
})
