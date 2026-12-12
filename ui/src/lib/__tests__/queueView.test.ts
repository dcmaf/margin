import { describe, expect, it } from 'vitest'
import { MAX_REMEMBERED_RUNS, isClosedIssue, parseFolded, toggleId, visibleQueueIssues, withFolded } from '../queueView'
import type { ReviewIssue } from '../../stores/reviewIssueStore'

const issue = (id: string, status: ReviewIssue['status']) => ({ id, status })

describe('queueView', () => {
  it('treats applied, resolved and dismissed issues as closed, and nothing else', () => {
    for (const closed of ['applied', 'resolved', 'dismissed'] as const) {
      expect(isClosedIssue(issue('a', closed))).toBe(true)
    }
    for (const open of ['pending', 'in_discussion', 'affected', 'stale'] as const) {
      expect(isClosedIssue(issue('a', open))).toBe(false)
    }
  })

  it('hides only closed issues, keeping the order', () => {
    const list = [issue('1', 'pending'), issue('2', 'resolved'), issue('3', 'applied'), issue('4', 'dismissed')]
    expect(visibleQueueIssues(list, false)).toBe(list)
    expect(visibleQueueIssues(list, true).map(i => i.id)).toEqual(['1'])
  })

  it('toggles an id in and out', () => {
    expect(toggleId(['a'], 'b')).toEqual(['a', 'b'])
    expect(toggleId(['a', 'b'], 'a')).toEqual(['b'])
  })

  it('reads only well-formed stored folds', () => {
    expect(parseFolded(null)).toEqual({})
    expect(parseFolded('not json')).toEqual({})
    expect(parseFolded('[1,2]')).toEqual({})
    expect(parseFolded('{"r1":["a",3,"b"],"r2":"x"}')).toEqual({ r1: ['a', 'b'] })
  })

  it('drops a run with nothing folded and forgets the oldest runs first', () => {
    expect(withFolded({ r1: ['a'] }, 'r1', [])).toEqual({})
    let map = {}
    for (let i = 0; i <= MAX_REMEMBERED_RUNS; i++) map = withFolded(map, `r${i}`, ['x'])
    expect(Object.keys(map)).toHaveLength(MAX_REMEMBERED_RUNS)
    expect(map).not.toHaveProperty('r0')
    // Updating an old run makes it the newest
    map = withFolded(map, 'r1', ['y'])
    map = withFolded(map, 'new', ['z'])
    expect(map).toHaveProperty('r1')
    expect(map).not.toHaveProperty('r2')
  })
})
