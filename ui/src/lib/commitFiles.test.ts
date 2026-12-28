import { describe, it, expect } from 'vitest'
import {
  buildCommitFiles,
  groupSelection,
  isTopLevelPath,
  isImageAssetPath,
  manifestPathFor,
  manifestStageContent,
  referencingDocuments,
  selectCommitFiles,
  setGroupSelected,
  thumbnailSourcesFor,
  type CommitFile,
  type CommitFileInputs,
} from './commitFiles'
import type { FileEntry } from '../stores/editorStore'

const inputs = (over: Partial<CommitFileInputs> = {}): CommitFileInputs => ({
  fileStatusMap: {},
  openedFiles: [],
  filePath: 'chapters/chapter-1.md',
  manifestPath: 'chapters/CHAPTERS.md',
  assetCandidates: [],
  ...over,
})

const entry = (path: string, content: string, originalContent: string): FileEntry => ({
  name: path.split('/').pop() || path,
  path,
  content,
  originalContent,
})

describe('manifestStageContent', () => {
  const M = 'chapters/CHAPTERS.md'
  it('omits text for a manifest the editor never loaded, so the saved file is staged', () => {
    // Regression: the unloaded sidebar entry ('' / '') was sent as the content
    // and overwrote the manifest on disk with an empty file.
    expect(manifestStageContent([entry(M, '', '')], M)).toBeUndefined()
  })
  it('omits text when the manifest is not in the list at all', () => {
    expect(manifestStageContent([], M)).toBeUndefined()
  })
  it('omits text for a loaded manifest without unsaved edits (disk may be newer)', () => {
    expect(manifestStageContent([entry(M, '| a |', '| a |')], M)).toBeUndefined()
  })
  it('sends the unsaved edits of a loaded manifest', () => {
    expect(manifestStageContent([entry(M, '| new |', '| old |')], M)).toBe('| new |')
  })
})

describe('manifestPathFor', () => {
  it('maps a folder document to its manifest', () => {
    expect(manifestPathFor('chapters/chapter-1.md')).toBe('chapters/CHAPTERS.md')
    expect(manifestPathFor('characters\\elara.md')).toBe('characters/CHARACTERS.md')
  })
  it('returns null for top-level or empty paths', () => {
    expect(manifestPathFor('notes.md')).toBeNull()
    expect(manifestPathFor('')).toBeNull()
  })
})

describe('buildCommitFiles', () => {
  it('lists staged files, then the active document for auto-staging', () => {
    const files = buildCommitFiles(inputs({
      fileStatusMap: { 'characters/elara.md': 'staged', 'chapters/chapter-2.md': 'staged_modified' },
    }))
    expect(files.map((f) => [f.path, f.kind])).toEqual([
      ['characters/elara.md', 'staged'],
      ['chapters/chapter-2.md', 'staged_modified'],
      ['chapters/chapter-1.md', 'auto_stage'],
    ])
  })

  it('includes staged renames and deletions but not unstaged or clean files', () => {
    const files = buildCommitFiles(inputs({
      filePath: '',
      manifestPath: null,
      fileStatusMap: {
        'notes/a.md': 'staged_renamed',
        'notes/b.md': 'staged_deleted',
        'notes/c.md': 'staged_renamed_modified',
        'notes/d.md': 'unstaged_modified',
        'notes/e.md': 'clean',
        'notes/f.md': 'untracked',
      },
    }))
    expect(files.map((f) => [f.path, f.kind])).toEqual([
      ['notes/a.md', 'staged'],
      ['notes/b.md', 'staged'],
      ['notes/c.md', 'staged_modified'],
    ])
  })

  it('ignores files at the top level of the workspace', () => {
    const files = buildCommitFiles(inputs({
      filePath: 'README.md',
      manifestPath: null,
      fileStatusMap: { 'MANIFEST.md': 'staged', 'notes/a.md': 'staged' },
      unstagedCandidates: [
        { path: 'todo.md', change: 'new' },
        { path: 'notes/idea.md', change: 'new' },
      ],
    }))
    expect(files.map((f) => f.path)).toEqual(['notes/a.md', 'notes/idea.md'])
  })

  it('does not call a staged file edited when only line breaks or trailing spaces differ', () => {
    // Regression: the editor drops the file's final line break, so a chapter left for a plan
    // was reported as having unstaged edits that no amount of staging could clear.
    const files = buildCommitFiles(inputs({
      filePath: 'plans/0208-plan.md',
      manifestPath: 'plans/PLANS.md',
      fileStatusMap: { 'chapters/chapter-1.md': 'staged' },
      openedFiles: [
        entry('chapters/chapter-1.md', '# One\n\nText.', '# One\n\nText.\n'),
        entry('plans/PLANS.md', '| a |', '| a |\r\n'),
      ],
    }))
    expect(files.map((f) => [f.path, f.kind])).toEqual([
      ['chapters/chapter-1.md', 'staged'],
      ['plans/0208-plan.md', 'auto_stage'],
    ])
  })
  it('treats a staged file with unsaved in-memory edits as staged_modified', () => {
    const files = buildCommitFiles(inputs({
      fileStatusMap: { 'chapters/chapter-1.md': 'staged' },
      openedFiles: [entry('chapters/chapter-1.md', 'new', 'old')],
    }))
    expect(files).toEqual([{
      path: 'chapters/chapter-1.md', name: 'chapter-1.md', kind: 'staged_modified', group: 'staged', defaultSelected: true,
    }])
  })

  it('auto-stages the manifest only when it has changes', () => {
    expect(buildCommitFiles(inputs()).map((f) => f.path)).toEqual(['chapters/chapter-1.md'])
    const modified = buildCommitFiles(inputs({ fileStatusMap: { 'chapters/CHAPTERS.md': 'unstaged_modified' } }))
    expect(modified.map((f) => [f.path, f.kind])).toContainEqual(['chapters/CHAPTERS.md', 'auto_stage'])
    const dirty = buildCommitFiles(inputs({ openedFiles: [entry('chapters/CHAPTERS.md', 'x', 'y')] }))
    expect(dirty.map((f) => f.path)).toContain('chapters/CHAPTERS.md')
  })

  it('appends asset candidates with their kinds, without duplicates', () => {
    const files = buildCommitFiles(inputs({
      fileStatusMap: { 'assets/staged.png': 'staged' },
      assetCandidates: [
        { path: 'assets/generated/new.png', status: 'untracked', referenced_by: ['chapters/chapter-9.md'] },
        { path: 'assets/generated/variants.json', status: 'modified' },
        { path: 'assets/old.png', status: 'deleted' },
        { path: 'assets/staged.png', status: 'staged' },
      ],
    }))
    expect(files.map((f) => [f.path, f.kind, f.group])).toEqual([
      ['assets/staged.png', 'staged', 'staged'],
      ['chapters/chapter-1.md', 'auto_stage', 'staged'],
      ['assets/generated/new.png', 'asset_new', 'images_used'],
      ['assets/generated/variants.json', 'asset_modified', 'images_used'],
      ['assets/old.png', 'asset_deleted', 'images_unused'],
    ])
  })

  it('offers new and modified unstaged files, unselected, after the staged ones', () => {
    const files = buildCommitFiles(inputs({
      fileStatusMap: { 'notes/staged.md': 'staged', 'notes/both.md': 'staged_modified' },
      unstagedCandidates: [
        { path: 'notes/idea.md', change: 'new' },
        { path: 'chapters/chapter-3.md', change: 'modified' },
        { path: 'notes/both.md', change: 'modified' }, // already listed as staged
        { path: 'chapters/chapter-1.md', change: 'modified' }, // the active document
        { path: 'assets/generated/x.png', change: 'new' }, // assets have their own sections
      ],
    }))
    expect(files.map((f) => [f.path, f.kind, f.group, f.defaultSelected])).toEqual([
      ['notes/staged.md', 'staged', 'staged', true],
      ['notes/both.md', 'staged_modified', 'staged', true],
      ['chapters/chapter-1.md', 'auto_stage', 'staged', true],
      ['notes/idea.md', 'unstaged_new', 'changes', false],
      ['chapters/chapter-3.md', 'unstaged_modified', 'changes', false],
    ])
  })
})

describe('isTopLevelPath', () => {
  it('is true only for files directly in the workspace root', () => {
    expect(isTopLevelPath('README.md')).toBe(true)
    expect(isTopLevelPath('/MANIFEST.md')).toBe(true)
    expect(isTopLevelPath('chapters/chapter-1.md')).toBe(false)
    expect(isTopLevelPath('chapters\\chapter-1.md')).toBe(false)
  })
})

describe('referenced images', () => {
  const assets = (refs: Record<string, string[]>, status: 'untracked' | 'deleted' = 'untracked') =>
    Object.entries(refs).map(([path, referenced_by]) => ({ path, status, referenced_by }))

  it('pre-selects only images a document uses', () => {
    const files = buildCommitFiles(inputs({
      assetCandidates: assets({ 'assets/generated/used.png': ['notes/scene.md'], 'assets/generated/spare.png': [] }),
    }))
    const used = files.find((f) => f.path === 'assets/generated/used.png')!
    const spare = files.find((f) => f.path === 'assets/generated/spare.png')!
    expect([used.group, used.defaultSelected, used.referencedBy]).toEqual(['images_used', true, ['notes/scene.md']])
    expect([spare.group, spare.defaultSelected, spare.referencedBy]).toEqual(['images_unused', false, []])
  })

  it('reads the open documents as they are now, not as saved', () => {
    const files = buildCommitFiles(inputs({
      // Saved chapter-1 uses old.png; the live text swapped it for new.png.
      currentContent: 'Text ![x](assets/generated/new.png)',
      openedFiles: [entry('notes/open.md', 'see ![y](assets/generated/other.png)', '')],
      assetCandidates: assets({
        'assets/generated/old.png': ['chapters/chapter-1.md'],
        'assets/generated/new.png': [],
        'assets/generated/other.png': [],
      }),
    }))
    const group = (p: string) => files.find((f) => f.path === p)!.group
    expect(group('assets/generated/old.png')).toBe('images_unused')
    expect(group('assets/generated/new.png')).toBe('images_used')
    expect(group('assets/generated/other.png')).toBe('images_used')
  })

  it('keeps saved references for listed files that were never loaded or are unchanged', () => {
    const files = buildCommitFiles(inputs({
      openedFiles: [entry('notes/gallery.md', '', ''), entry('notes/clean.md', 'same', 'same')],
      assetCandidates: assets({ 'assets/a.png': ['notes/gallery.md'], 'assets/b.png': ['notes/clean.md'] }),
    }))
    expect(files.filter((f) => f.group === 'images_used').map((f) => f.path)).toEqual(['assets/a.png', 'assets/b.png'])
  })

  it('never pre-selects a deleted image, even one a document still links to', () => {
    const files = buildCommitFiles(inputs({ assetCandidates: assets({ 'assets/gone.png': ['notes/a.md'] }, 'deleted') }))
    const gone = files.find((f) => f.path === 'assets/gone.png')!
    expect([gone.group, gone.defaultSelected, gone.referencedBy]).toEqual(['images_unused', false, ['notes/a.md']])
  })

  it('selects the image-group file only alongside used images', () => {
    const groupsFile = { path: 'assets/generated/variants.json', status: 'modified' as const }
    const withUsed = buildCommitFiles(inputs({
      assetCandidates: [...assets({ 'assets/generated/a.png': ['notes/a.md'] }), groupsFile],
    }))
    expect(withUsed.find((f) => f.path === groupsFile.path)).toMatchObject({ group: 'images_used', defaultSelected: true })
    const unusedOnly = buildCommitFiles(inputs({
      assetCandidates: [...assets({ 'assets/generated/a.png': [] }), groupsFile],
    }))
    expect(unusedOnly.find((f) => f.path === groupsFile.path)).toMatchObject({ group: 'images_unused', defaultSelected: false })
  })

  it('matches URL-encoded links', () => {
    const live = new Map([['a.md', '![x](assets/two%20words.png)']])
    expect(referencingDocuments('assets/two words.png', [], live)).toEqual(['a.md'])
    expect(referencingDocuments('assets/two words.png', ['b.md'], new Map())).toEqual(['b.md'])
  })
})

describe('selectCommitFiles', () => {
  const files = buildCommitFiles(inputs({
    fileStatusMap: { 'chapters/chapter-2.md': 'staged', 'assets/staged.png': 'staged' },
    assetCandidates: [
      { path: 'assets/generated/new.png', status: 'untracked', referenced_by: [] },
      { path: 'assets/generated/variants.json', status: 'modified' },
      { path: 'assets/staged.png', status: 'staged' },
    ],
    unstagedCandidates: [{ path: 'notes/idea.md', change: 'new' }, { path: 'notes/other.md', change: 'modified' }],
  }))

  it('selects defaults: staged files, the active document and used images', () => {
    expect(selectCommitFiles(files, new Map())).toEqual({
      paths: ['chapters/chapter-2.md', 'assets/staged.png', 'chapters/chapter-1.md'],
      autoStagePaths: [],
    })
  })

  it('applies the user\'s checks and unchecks over the defaults', () => {
    const sel = selectCommitFiles(files, new Map([
      ['chapters/chapter-2.md', false],
      ['assets/generated/new.png', true],
      ['notes/idea.md', true],
    ]))
    expect(sel.paths).toEqual(['assets/staged.png', 'chapters/chapter-1.md', 'notes/idea.md', 'assets/generated/new.png'])
    expect(sel.autoStagePaths).toEqual(['notes/idea.md', 'assets/generated/new.png'])
  })

  it('selects or clears a whole section, and reports its state', () => {
    expect(groupSelection(files, new Map(), 'staged')).toBe('all')
    expect(groupSelection(files, new Map(), 'changes')).toBe('none')
    const changes = setGroupSelected(new Map(), files, 'changes', true)
    expect(groupSelection(files, changes, 'changes')).toBe('all')
    expect(selectCommitFiles(files, changes).autoStagePaths).toEqual(['notes/idea.md', 'notes/other.md'])
    expect(groupSelection(files, new Map([['notes/idea.md', true]]), 'changes')).toBe('some')

    const unused = setGroupSelected(new Map(), files, 'images_unused', true)
    expect(selectCommitFiles(files, unused).autoStagePaths).toEqual(['assets/generated/new.png', 'assets/generated/variants.json'])
    const none = setGroupSelected(new Map(), files, null, false)
    expect(selectCommitFiles(files, none).paths).toEqual([])
  })
})

describe('asset change info', () => {
  it('carries the change type onto asset rows, including ones already listed as staged', () => {
    const files = buildCommitFiles(inputs({
      fileStatusMap: { 'assets/staged.png': 'staged' },
      assetCandidates: [
        { path: 'assets/staged.png', status: 'staged', change: 'modified' },
        { path: 'assets/new.png', status: 'untracked', change: 'added' },
      ],
    }))
    expect(files.find((f) => f.path === 'assets/staged.png')?.change).toBe('modified')
    expect(files.find((f) => f.path === 'assets/new.png')?.change).toBe('added')
  })
})

describe('isImageAssetPath', () => {
  it('accepts images under assets/ only', () => {
    expect(isImageAssetPath('assets/generated/a.png')).toBe(true)
    expect(isImageAssetPath('assets/b.JPEG')).toBe(true)
    expect(isImageAssetPath('assets/generated/variants.json')).toBe(false)
    expect(isImageAssetPath('chapters/a.png')).toBe(false)
    expect(isImageAssetPath('assets/.hidden/a.png')).toBe(false)
    expect(isImageAssetPath('assets/../a.png')).toBe(false)
  })
})

describe('thumbnailSourcesFor', () => {
  const row = (over: Partial<CommitFile>): CommitFile => ({
    path: 'assets/generated/a.png', name: 'a.png', kind: 'asset_new', group: 'images_used', defaultSelected: true, ...over,
  })
  const params = (url?: string) => Object.fromEntries(new URL(url!).searchParams)

  it('returns null for non-image rows', () => {
    expect(thumbnailSourcesFor(row({ path: 'chapters/chapter-1.md', kind: 'auto_stage' }), 'v1')).toBeNull()
    expect(thumbnailSourcesFor(row({ path: 'assets/generated/variants.json', kind: 'asset_modified' }), 'v1')).toBeNull()
  })

  it('shows only the file on disk for a new image', () => {
    const s = thumbnailSourcesFor(row({ kind: 'asset_new', change: 'added' }), 'v1')!
    expect(s.before).toBeUndefined()
    expect(s.after).toMatch(/\/api\/workspace\/media\/assets\/generated\/a\.png\?v=v1$/)
  })

  it('shows HEAD before and disk after for an auto-staged replacement', () => {
    const s = thumbnailSourcesFor(row({ kind: 'asset_modified', change: 'modified' }), 'v1')!
    expect(params(s.before)).toEqual({ path: 'assets/generated/a.png', rev: 'head', v: 'v1' })
    expect(s.after).toContain('/api/workspace/media/')
  })

  it('shows only the HEAD snapshot for a deletion', () => {
    for (const r of [row({ kind: 'asset_deleted', change: 'deleted' }), row({ kind: 'staged', change: 'deleted' })]) {
      const s = thumbnailSourcesFor(r, 'v1')!
      expect(params(s.before).rev).toBe('head')
      expect(s.after).toBeUndefined()
    }
  })

  it('uses the staged (index) copy as "after" for an already-staged image', () => {
    const s = thumbnailSourcesFor(row({ kind: 'staged', change: 'modified' }), 'v2')!
    expect(params(s.before)).toMatchObject({ rev: 'head', v: 'v2' })
    expect(params(s.after)).toEqual({ path: 'assets/generated/a.png', rev: 'index', v: 'v2' })
  })
})
