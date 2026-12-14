import { describe, expect, it } from 'vitest'
import { inlineEdits, locateHunk, proposedHunks, sourceUnits, undecidedChangesets, unitKey, type ProposedHunk } from '../proposedChanges'
import type { ChangesetDetail, ChangesetHunk, ChangesetStatus } from '../reviewChangesetApi'

const BEFORE = 'One.\n\nSame line.\n\nTwo.\n\nSame line.\n\nThree.'
const AFTER = 'One.\n\nNew line.\n\nTwo.\n\nNew line.\n\nThree.'

function hunk(id: string, at: number, beforeText: string, afterText: string, status: ChangesetStatus = 'pending'): ChangesetHunk {
  return {
    id, status, beforeText, afterText, op: afterText ? 'replace' : 'delete',
    beforeStart: at, beforeEnd: at + 1, afterStart: at, afterEnd: at + (afterText ? 1 : 0),
  }
}

function detail(hunks: ChangesetHunk[], before = BEFORE, after = AFTER): ChangesetDetail {
  const file = { path: 'ch/a.md', kind: 'modified' as const, status: 'pending' as const, summary: '', hunks }
  return {
    runId: 'r',
    manifest: { id: 'cs', runId: 'r', issueId: 'i', turn: 1, mode: 'propose', createdAt: '', status: 'pending', files: [file] },
    files: [{ ...file, before, after, current: after }],
  }
}

const keysOf = (md: string) => sourceUnits(md).map(u => u.key)
const place = (h: ProposedHunk, md: string) => locateHunk(keysOf(md), h)

describe('sourceUnits', () => {
  it('splits Markdown into the blocks the editor shows', () => {
    const md = '## Dawn\nText under it\nwrapped.\n\n- one\n- two\n  more\n\n> quoted\n>\n> again\n\n---\n\n```\na\n\nb\n```'
    expect(sourceUnits(md).map(u => u.key).slice(0, 6)).toEqual(['Dawn', 'Text under it wrapped.', 'one', 'two more', 'quoted', 'again'])
  })

  it('compares the same with and without emphasis marks', () => {
    expect(sourceUnits('“*No*,” she said—**never**.')[0].key).toBe(unitKey('“No,” she said—never.'))
  })
})

describe('finding a change in the document', () => {
  it('tells repeated wording apart by its neighbours, also after text was added above', () => {
    const [first, second] = proposedHunks(detail([hunk('h1', 1, 'Same line.', 'New line.'), hunk('h2', 3, 'Same line.', 'New line.')]), 'ch/a.md')
    expect(place(first, AFTER)).toEqual({ from: 1, to: 2 })
    expect(place(second, AFTER)).toEqual({ from: 3, to: 4 })
    expect(place(second, `Typed.\n\nTyped more.\n\n${AFTER}`)).toEqual({ from: 5, to: 6 })
  })

  it('places a deletion between its neighbours, and nowhere when both are gone', () => {
    const [h] = proposedHunks(detail([hunk('h1', 2, 'Two.', '')], 'One.\n\nMid.\n\nTwo.\n\nEnd.', 'One.\n\nMid.\n\nEnd.'), 'ch/a.md')
    expect(place(h, 'One.\n\nMid.\n\nEnd.')).toEqual({ from: 2, to: 2 })
    expect(place(h, 'Other.\n\nText.')).toBeNull()
  })

  it('finds nothing once the author rewrote the wording', () => {
    const [h] = proposedHunks(detail([hunk('h1', 1, 'Same line.', 'New line.')]), 'ch/a.md')
    expect(place(h, 'One.\n\nMy own line.\n\nTwo.')).toBeNull()
  })

  it('takes only undecided changes to the open file', () => {
    const d = detail([hunk('h1', 1, 'Same line.', 'New line.', 'accepted'), hunk('h2', 3, 'Same line.', 'New line.')])
    expect(proposedHunks(d, 'ch/a.md').map(h => h.hunkId)).toEqual(['h2'])
    expect(undecidedChangesets([d.manifest], 'ch/a.md')).toHaveLength(1)
    expect(undecidedChangesets([d.manifest], 'other/a.md')).toEqual([])
    expect(undecidedChangesets([detail([hunk('h1', 1, 'a', 'b', 'rejected')]).manifest], 'ch/a.md')).toEqual([])
  })
})

describe('inlineEdits', () => {
  const apply = (before: string, after: string) =>
    inlineEdits(before, after)?.map(e => [e.removed, after.slice(e.from, e.to)])

  it('gives the old and new words, joining neighbours', () => {
    expect(apply('The lights flickered as Mara counted the boats.', 'The lights guttered low as Mara counted the boats.'))
      .toEqual([['flickered', 'guttered low']])
    expect(apply('She saw a big red boat on the quay that day.', 'She saw a small blue boat on the quay that day.'))
      .toEqual([['big red', 'small blue']])
  })

  it('handles words only added or only removed', () => {
    expect(apply('She ran home.', 'She ran all the way home.')?.map(p => p.map(t => t.trim()))).toEqual([['', 'all the way']])
    expect(apply('She very quickly ran all the way home.', 'She quickly ran all the way home.')?.map(p => p.map(t => t.trim()))).toEqual([['very', '']])
  })

  it('gives up on a paragraph that was mostly rewritten', () => {
    expect(inlineEdits('The market opens at dawn.', 'Nobody trades here before first light.')).toBeNull()
  })
})
