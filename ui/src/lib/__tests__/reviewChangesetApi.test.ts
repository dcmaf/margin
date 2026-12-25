import { isActiveFileDirty, openFileForTurn } from '../aiRunGuard'
import { describe, it, expect, beforeEach } from 'vitest'
import {
  changesetManifestFromApi,
  acceptAllCopy,
  editChangesetHunk,
  changesetTitle,
  changesetDecisions,
  countPendingChangesets,
} from '../reviewChangesetApi'
import { threadEventFromSSE } from '../reviewThreadApi'
import { applyChangesetToOpenFile } from '../applyHarnessResult'
import { useEditorStore } from '../../stores/editorStore'

describe('reviewChangesetApi & 3c open-file merge', () => {
  beforeEach(() => {
    useEditorStore.setState({
      currentFilePath: 'chapters/01.md',
      content: 'Alpha.\n\nBravo.\n\nCharlie.',
      openedFiles: [
        {
          name: '01.md',
          path: 'chapters/01.md',
          content: 'Alpha.\n\nBravo.\n\nCharlie.',
          originalContent: 'Alpha.\n\nBravo.\n\nCharlie.',
        },
      ],
      editor: null,
    })
  })

  it('parses changeset manifests and counts pending/partial ones', () => {
    const m1 = changesetManifestFromApi({
      id: 'cs_1',
      run_id: 'rev_1',
      issue_id: 'iss_1',
      turn: 2,
      mode: 'propose',
      created_at: '2026-12-08T00:00:00Z',
      status: 'pending',
      files: [
        {
          path: 'chapters/01.md',
          kind: 'modified',
          status: 'pending',
          summary: '¶2 replaced',
          hunks: [
            {
              id: 'h1',
              op: 'replace',
              before_start: 1,
              before_end: 2,
              after_start: 1,
              after_end: 2,
              before_text: 'Bravo.',
              after_text: 'Bravo revised.',
              status: 'pending',
            },
          ],
        },
      ],
    })
    const m2 = changesetManifestFromApi({ ...m1, id: 'cs_2', status: 'accepted' })
    expect(m1.files[0].hunks[0].id).toBe('h1')
    expect(countPendingChangesets({ cs_1: m1, cs_2: m2 })).toBe(1)
  })

  it('reads superseded changes and does not count them as awaiting review', () => {
    const m = changesetManifestFromApi({
      id: 'cs_s', run_id: 'rev_1', issue_id: 'iss_1', turn: 1, mode: 'propose',
      created_at: '2026-12-08T00:00:00Z', status: 'superseded',
      files: [{
        path: 'chapters/01.md', kind: 'modified', status: 'superseded', summary: '¶2 replaced',
        hunks: [{ id: 'h1', op: 'replace', before_start: 1, before_end: 2, after_start: 1, after_end: 2,
          before_text: 'Bravo.', after_text: 'Bravo revised.', status: 'superseded' }],
      }],
    })
    expect(m.status).toBe('superseded')
    expect(m.files[0].hunks[0].status).toBe('superseded')
    expect(countPendingChangesets({ cs_s: m })).toBe(0)
    expect(changesetDecisions(m.files)).toEqual({ pending: 0, rejected: 0 })
  })

  it('parses waiting_lease and changeset SSE events', () => {
    const leaseEv = threadEventFromSSE('waiting_lease', {
      holder: 'Line of sight',
      position: 1,
      message: 'Waiting for Line of sight to finish...',
    })
    expect(leaseEv).toEqual({
      kind: 'waiting_lease',
      holder: 'Line of sight',
      position: 1,
      message: 'Waiting for Line of sight to finish...',
    })

    const csEv = threadEventFromSSE('changeset', {
      changeset: { id: 'cs_abc', run_id: 'rev_1', issue_id: 'iss_1', turn: 1, mode: 'apply', status: 'pending', files: [] },
    })
    expect(csEv?.kind).toBe('changeset')
  })

  it('applyChangesetToOpenFile merges changeset edits with concurrent unsaved typing', () => {
    // User edited Charlie while the changeset revised Bravo
    useEditorStore.setState({ content: 'Alpha.\n\nBravo.\n\nCharlie user edit.' })
    const res = applyChangesetToOpenFile([
      {
        path: 'chapters/01.md',
        before: 'Alpha.\n\nBravo.\n\nCharlie.',
        after: 'Alpha.\n\nBravo revised.\n\nCharlie.',
      },
    ])
    expect(res.updatedOpenFile).toBe(true)
    expect(res.conflicts).toBe(0)
    expect(useEditorStore.getState().content).toBe('Alpha.\n\nBravo revised.\n\nCharlie user edit.')
    // Concurrent user typing merged in -> file must remain dirty (originalContent !== content)
    const openFile = useEditorStore.getState().openedFiles[0]
    expect(openFile.originalContent).toBe('Alpha.\n\nBravo revised.\n\nCharlie.')
    expect(openFile.content).toBe('Alpha.\n\nBravo revised.\n\nCharlie user edit.')
  })

  it('an older copy without edits takes the new text whole, so saving it cannot undo the change', () => {
    const old = 'Alpha.\n\nBravo.\n\nCharlie.'
    useEditorStore.setState(s => ({ content: old, openedFiles: s.openedFiles.map(f => ({ ...f, content: old, originalContent: old + '\n' })) }))
    // Charlie was changed elsewhere before this turn; the editor never saw it
    applyChangesetToOpenFile([
      { path: 'chapters/01.md', before: 'Alpha.\n\nBravo.\n\nCharlie changed.', after: 'Alpha.\n\nBravo revised.\n\nCharlie changed.' },
    ])
    expect(useEditorStore.getState().content).toBe('Alpha.\n\nBravo revised.\n\nCharlie changed.')
    expect(isActiveFileDirty()).toBe(false)
  })

  it('forgets the cached text of a changed file that differs only in formatting from the saved one', () => {
    const other = { name: '02', path: 'chapters/02.md', content: 'Old text.', originalContent: 'Old text.\n' }
    useEditorStore.setState(s => ({ openedFiles: [...s.openedFiles, other] }))
    applyChangesetToOpenFile([{ path: 'chapters/02.md', before: 'Old text.\n', after: 'New text.\n' }])
    expect(useEditorStore.getState().openedFiles.find(f => f.path === other.path)?.content).toBe('')
  })

  it('sends the open text with a turn only when it has unsaved edits', () => {
    const saved = 'Alpha.\n'
    useEditorStore.setState(s => ({ content: 'Alpha.', openedFiles: s.openedFiles.map(f => ({ ...f, originalContent: saved })) }))
    expect(openFileForTurn()).toEqual({ activeFile: 'chapters/01.md', content: undefined })
    useEditorStore.setState({ content: 'Alpha edited.' })
    expect(openFileForTurn()).toEqual({ activeFile: 'chapters/01.md', content: 'Alpha edited.' })
  })

  it('throws ReviewApiError with message=detail and numeric status on HTTP failure (C6)', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      ({ ok: false, status: 422, json: async () => ({ detail: 'Region unchanged' }) }) as Response) as typeof fetch
    try {
      const { getChangeset } = await import('../reviewChangesetApi')
      const { ReviewApiError } = await import('../reviewApi')
      await expect(getChangeset('cs_bad')).rejects.toMatchObject({
        name: 'ReviewApiError',
        message: 'Region unchanged',
        status: 422,
      })
      try {
        await getChangeset('cs_bad')
      } catch (e) {
        expect(e).toBeInstanceOf(ReviewApiError)
      }
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe('changesetDecisions / acceptAllCopy', () => {
  it('counts hunk statuses, and the file status for a file without hunks', () => {
    const d = changesetDecisions([
      { status: 'partial', hunks: [{ status: 'rejected' }, { status: 'pending' }, { status: 'accepted' }] },
      { status: 'pending', hunks: [] },
      { status: 'rejected', hunks: [] },
    ] as Parameters<typeof changesetDecisions>[0])
    expect(d).toEqual({ pending: 2, rejected: 2 })
  })

  it('says "Accept all" while nothing is rejected', () => {
    expect(acceptAllCopy({ pending: 3, rejected: 0 }).label).toBe('Accept all')
  })

  it('says "Accept remaining" and that rejected changes stay rejected', () => {
    const copy = acceptAllCopy({ pending: 2, rejected: 1 })
    expect(copy.label).toBe('Accept remaining')
    expect(copy.title).toMatch(/2 undecided/)
    expect(copy.title).toMatch(/1 rejected change stays rejected$/)
  })

  it('tells the user nothing is left when everything undecided is gone', () => {
    expect(acceptAllCopy({ pending: 0, rejected: 2 }).title).toMatch(/^Nothing left to accept/)
  })
})

describe('changesetTitle', () => {
  it('names the issue and the turn that wrote the changeset', () => {
    expect(changesetTitle({ issueId: 'iss-3', turn: 2 }, "#3 Lena's eyes")).toBe("Changes for #3 Lena's eyes · turn 2")
    expect(changesetTitle({ issueId: 'iss-3', turn: 0 }, 'Flat glance')).toBe('Changes for Flat glance')
    expect(changesetTitle({ issueId: 'gone', turn: 4 }, null)).toBe('Changes · turn 4')
  })
})

describe('editChangesetHunk', () => {
  it('posts the path, hunk and text, and reads the updated manifest and files', async () => {
    const origFetch = globalThis.fetch
    let url = ''
    let body: Record<string, unknown> = {}
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      url = String(input)
      body = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({
        run_id: 'rev_1',
        manifest: { id: 'cs_1', run_id: 'rev_1', issue_id: 'iss', turn: 1, mode: 'propose', status: 'pending', files: [] },
        updated_files: [{ path: 'chapters/01.md', before: 'old', after: 'new' }],
      }), { status: 200 })
    }) as typeof fetch
    try {
      const res = await editChangesetHunk('cs_1', { path: 'chapters/01.md', hunkId: 'h2', text: 'Mine.' }, 'rev_1')
      expect(url).toContain('/api/assist/review/changesets/cs_1/edit?run_id=rev_1')
      expect(body).toEqual({ path: 'chapters/01.md', hunk_id: 'h2', text: 'Mine.' })
      expect(res.manifest.id).toBe('cs_1')
      expect(res.updatedFiles).toEqual([{ path: 'chapters/01.md', before: 'old', after: 'new' }])
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
