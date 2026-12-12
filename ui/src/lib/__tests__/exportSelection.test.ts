import { describe, expect, it } from 'vitest'
import {
  allChapters, appendixGroups, appendixLetter, applyManifestOrder, chaptersOnly, defaultTitle, exportableFiles,
  formatBytes, initialSelection, orderFolderByManifest, peersIn, splitSelection, visibleFiles,
  manifestPathFor, moveFile, parseManifestOrder, selectFolder, titleFromName, toggleFile,
} from '../exportSelection'

const files = exportableFiles([
  { path: 'chapters/chapter-2.md', name: 'chapter-2.md' },
  { path: 'chapters/chapter-1.md', name: 'chapter-1.md' },
  { path: 'chapters/CHAPTERS.md', name: 'CHAPTERS.md' },
  { path: 'notes/idea.md', name: 'idea.md' },
  { path: 'notes/gone.md', name: 'gone.md', deleted: true },
  { path: 'prompts/system.md', name: 'system.md' },
  { path: 'assets/a.png', name: 'a.png' },
])

describe('exportableFiles', () => {
  it('keeps live workspace Markdown, sorted by folder with manifests last', () => {
    expect(files.map((f) => f.path)).toEqual([
      'chapters/chapter-1.md', 'chapters/chapter-2.md', 'chapters/CHAPTERS.md', 'notes/idea.md',
    ])
    expect(files[2].isManifest).toBe(true)
    expect(files[0]).toMatchObject({ folder: 'chapters', name: 'chapter-1.md', isManifest: false })
  })

  it('counts chapters in subfolders, but not their manifests', () => {
    const nested = exportableFiles([
      { path: 'chapters/prologue.md' }, { path: 'chapters/part-1/one.md' },
      { path: 'chapters/part-1/PART-1.md' }, { path: 'chapters-old/draft.md' },
    ])
    expect(allChapters(nested)).toEqual(['chapters/prologue.md', 'chapters/part-1/one.md'])
    expect(splitSelection(nested.map((f) => f.path), nested).appendix)
      .toEqual(['chapters-old/draft.md', 'chapters/part-1/PART-1.md'])
  })

  it('names a folder manifest', () => {
    expect(manifestPathFor('chapters')).toBe('chapters/CHAPTERS.md')
    expect(manifestPathFor('')).toBeNull()
  })
})

describe('selection editing', () => {
  it('preselects only exportable files', () => {
    expect(initialSelection(files, 'notes/idea.md')).toEqual(['notes/idea.md'])
    expect(initialSelection(files, 'prompts/system.md')).toEqual([])
    expect(initialSelection(files, null)).toEqual([])
  })

  it('toggles and moves', () => {
    let sel = toggleFile([], 'a')
    sel = toggleFile(sel, 'b')
    sel = toggleFile(sel, 'c')
    expect(moveFile(sel, 'c', -1)).toEqual(['a', 'c', 'b'])
    expect(moveFile(sel, 'a', -1)).toBe(sel)
    expect(moveFile(sel, 'c', 1)).toBe(sel)
    expect(toggleFile(sel, 'b')).toEqual(['a', 'c'])
  })

  it('selects a folder without manifests or duplicates', () => {
    expect(selectFolder(['chapters/chapter-2.md'], files, 'chapters'))
      .toEqual(['chapters/chapter-2.md', 'chapters/chapter-1.md'])
  })
})

describe('manifest order', () => {
  it('parses list rows', () => {
    const text = '- chapter-2.md — Two. Things.\r\n* `chapter-1.md` - One\n\nnot a row chapter-9.md\n- chapter-2.md — dup\n'
    expect(parseManifestOrder(text)).toEqual(['chapter-2.md', 'chapter-1.md'])
  })

  it('reorders only the folder, in the slots it occupies', () => {
    const sel = ['chapters/a.md', 'notes/idea.md', 'chapters/c.md', 'chapters/b.md']
    expect(applyManifestOrder(sel, 'chapters', ['b.md', 'a.md']))
      .toEqual(['chapters/b.md', 'notes/idea.md', 'chapters/a.md', 'chapters/c.md'])
  })
})

describe('labels', () => {
  it('defaults to the file name for one file and the project name for several', () => {
    expect(defaultTitle([], 'My Novel')).toBe('')
    expect(defaultTitle(['chapters/the-storm.md'], 'My Novel')).toBe('The storm')
    expect(defaultTitle(['chapters/a.md', 'chapters/b.md'], 'My Novel')).toBe('My Novel')
    expect(defaultTitle(['chapters/Jean-Luc returns.md'], 'My Novel')).toBe('Jean-Luc returns')
    // A workspace folder name gets the same treatment as a file name.
    expect(defaultTitle(['chapters/a.md', 'chapters/b.md'], 'Performance_of_Innocence')).toBe('Performance of Innocence')
    expect(defaultTitle(['chapters/a.md', 'chapters/b.md'], 'sample-workspace')).toBe('Sample workspace')
    expect(defaultTitle(['chapters/a.md', 'chapters/b.md'], 'Jean-Luc saga')).toBe('Jean-Luc saga')
  })

  it('turns hyphens and underscores into spaces only when the name has no whitespace', () => {
    expect(titleFromName('act_one.md')).toBe('Act one')
    expect(titleFromName('the__long--way_home.MD')).toBe('The long way home')
    expect(titleFromName('McGregor_arrives.md')).toBe('McGregor arrives')
    expect(titleFromName('Jean-Luc returns.md')).toBe('Jean-Luc returns')
    expect(titleFromName('my_notes and-more.md')).toBe('My_notes and-more')
    expect(titleFromName('---.md')).toBe('')
  })

  it('starts a project export with every chapter', () => {
    expect(allChapters(files)).toEqual(['chapters/chapter-1.md', 'chapters/chapter-2.md'])
  })

  it('formats sizes', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(25 * 1024 * 1024)).toBe('25.0 MB')
  })
})

describe('chapters and appendices', () => {
  const all = exportableFiles([
    { path: 'chapters/chapter-1.md' }, { path: 'chapters/chapter-2.md' }, { path: 'chapters/CHAPTERS.md' },
    { path: 'characters/hero.md' }, { path: 'characters/villain.md' }, { path: 'styles/tone.md' },
  ])

  it('lists only chapters unless appendices are shown', () => {
    expect(visibleFiles(all, false).map((f) => f.path)).toEqual(['chapters/chapter-1.md', 'chapters/chapter-2.md'])
    expect(visibleFiles(all, true)).toHaveLength(6)
    expect(all.find((f) => f.path === 'chapters/CHAPTERS.md')?.isChapter).toBe(false)
  })

  it('splits the selection and drops appendices on demand', () => {
    const sel = ['styles/tone.md', 'chapters/chapter-2.md', 'characters/hero.md', 'chapters/chapter-1.md']
    expect(splitSelection(sel, all)).toEqual({
      chapters: ['chapters/chapter-2.md', 'chapters/chapter-1.md'],
      appendix: ['styles/tone.md', 'characters/hero.md'],
    })
    expect(chaptersOnly(sel, all)).toEqual(['chapters/chapter-2.md', 'chapters/chapter-1.md'])
  })

  it('groups appendices by folder in first-seen order, lettered like the backend', () => {
    expect(appendixGroups(['styles/tone.md', 'characters/hero.md', 'styles/b.md', 'root.md'])).toEqual([
      { label: 'Appendix A', title: 'Styles', paths: ['styles/tone.md', 'styles/b.md'] },
      { label: 'Appendix B', title: 'Characters', paths: ['characters/hero.md'] },
      { label: 'Appendix C', title: 'Other files', paths: ['root.md'] },
    ])
    expect([0, 25, 26, 27].map(appendixLetter)).toEqual(['A', 'Z', 'AA', 'AB'])
  })

  it('moves only among the files of the same displayed list', () => {
    const sel = ['chapters/chapter-1.md', 'characters/hero.md', 'chapters/chapter-2.md', 'characters/villain.md']
    const chapters = peersIn(['chapters/chapter-1.md', 'chapters/chapter-2.md'])
    expect(moveFile(sel, 'chapters/chapter-2.md', -1, chapters))
      .toEqual(['chapters/chapter-2.md', 'characters/hero.md', 'chapters/chapter-1.md', 'characters/villain.md'])
    const characters = peersIn(['characters/hero.md', 'characters/villain.md'])
    expect(moveFile(sel, 'characters/villain.md', -1, characters))
      .toEqual(['chapters/chapter-1.md', 'characters/villain.md', 'chapters/chapter-2.md', 'characters/hero.md'])
    expect(moveFile(sel, 'chapters/chapter-1.md', -1, chapters)).toBe(sel)
  })

  it('moves across folders in a flat appendix-only list (no silent no-ops)', () => {
    const sel = ['characters/hero.md', 'styles/tone.md']
    expect(moveFile(sel, 'styles/tone.md', -1, peersIn(sel))).toEqual(['styles/tone.md', 'characters/hero.md'])
  })

  it('chapter order sorts without re-adding unticked chapters', () => {
    const order = ['chapter-2.md', 'chapter-1.md']
    expect(orderFolderByManifest(['chapters/chapter-1.md'], all, 'chapters', order)).toEqual(['chapters/chapter-1.md'])
    expect(orderFolderByManifest(['chapters/chapter-1.md', 'chapters/chapter-2.md'], all, 'chapters', order))
      .toEqual(['chapters/chapter-2.md', 'chapters/chapter-1.md'])
    // Nothing from the folder selected yet: tick the folder, in manifest order.
    expect(orderFolderByManifest([], all, 'chapters', order)).toEqual(['chapters/chapter-2.md', 'chapters/chapter-1.md'])
  })

  it('orders root folder files without slicing filename prefix', () => {
    expect(applyManifestOrder(['b.md', 'a.md'], '', ['a.md', 'b.md'])).toEqual(['a.md', 'b.md'])
  })
})
