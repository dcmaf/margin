import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { useEditorStore } from '../../stores/editorStore'
import { useReviewIssueStore, type IssueAnchor, type ReviewIssue } from '../../stores/reviewIssueStore'
import { acceptLocationSuggestion, locationDiagnosis, locationRequestBody, suggestForLocation } from '../locationSuggest'
import { anchorToApi, issueFromApi } from '../reviewIssueMigration'

vi.mock('../saveFile', () => ({ flushActiveFile: vi.fn().mockResolvedValue(true) }))

const CH = 'chapters/01.md'
const TEXT = 'She slept until four and woke. Later she said she never slept at all.'

function conflict(anchors: IssueAnchor[]): ReviewIssue {
  return {
    id: 'c', chapter: CH, category: 'continuity', diagnosis: 'Slept or not?', prefix: '', exact_quote: anchors[0].exactQuote,
    suffix: anchors[0].suffix, suggested_replacement: '', status: 'pending', kind: 'span', anchors,
  }
}

const PRIMARY: IssueAnchor = { file: CH, prefix: '', exactQuote: 'She slept until four', suffix: ' and woke', role: 'primary' }
const OTHER: IssueAnchor = { file: CH, prefix: 'Later she said ', exactQuote: 'she never slept at all', suffix: '.', role: 'evidence' }

describe('location suggestions', () => {
  let editor: Editor

  beforeEach(() => {
    useEditorStore.setState({ currentFilePath: CH })
    editor = new Editor({ extensions: [StarterKit], content: `<p>${TEXT}</p>` })
  })

  afterEach(() => {
    editor.destroy()
    useEditorStore.setState({ currentFilePath: null })
    useReviewIssueStore.setState({ issues: [] })
    vi.restoreAllMocks()
  })

  it('tells the model which side is right, or to change one use of a repeated word', () => {
    expect(locationDiagnosis(conflict([{ ...PRIMARY, right: true, kept: true }, OTHER]), 1)).toContain('this passage is right: “She slept until four”')
    expect(locationDiagnosis(conflict([PRIMARY, OTHER]), 1)).toBe('Slept or not? Change only the passage under review.')
    const repetition = { ...conflict([PRIMARY, { ...OTHER, exactQuote: 'slept', role: 'occurrence' as const }]), category: 'repetition', diagnosis: '' }
    expect(locationDiagnosis(repetition, 1)).toBe('Change only this use of “slept”: vary it or cut it, and leave the other uses alone.')
  })

  it('sends the location’s own quote and context', () => {
    const body = locationRequestBody(conflict([PRIMARY, OTHER]), 1, { preceding: 'before', following: 'after' })
    expect(body).toMatchObject({ active_file: CH, quote: 'she never slept at all', prefix: 'Later she said ', suffix: '.', preceding_context: 'before', following_context: 'after' })
  })

  it('stores the suggestion on the anchor, then accepting it changes only that passage', async () => {
    useReviewIssueStore.setState({ issues: [conflict([{ ...PRIMARY, right: true, kept: true }, OTHER])] })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ suggested_replacement: 'she had barely slept' }), { status: 200 }))
    globalThis.fetch = fetchMock

    await suggestForLocation(editor, useReviewIssueStore.getState().issues[0], 1)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.quote).toBe('she never slept at all')
    expect(body.preceding_context).toContain('Later she said')
    const stored = useReviewIssueStore.getState().issues[0].anchors![1].suggestion
    expect(stored).toEqual({ replacement: 'she had barely slept', prefix: 'Later she said ', exactQuote: 'she never slept at all', suffix: '.' })

    expect(acceptLocationSuggestion(editor, useReviewIssueStore.getState().issues[0], 1)).toBe(true)
    expect(editor.state.doc.textContent).toBe('She slept until four and woke. Later she said she had barely slept.')
    expect(useReviewIssueStore.getState().issues[0].anchors![1].suggestion).toBeUndefined()
    expect(useReviewIssueStore.getState().issues[0].status).toBe('pending')
  })

  it('applies a suggestion that took in neighbouring words at its own span', () => {
    const suggestion = { replacement: 'Later she admitted she had slept', prefix: 'woke. ', exactQuote: 'Later she said she never slept at all', suffix: '.' }
    useReviewIssueStore.setState({ issues: [conflict([PRIMARY, { ...OTHER, suggestion }])] })
    expect(acceptLocationSuggestion(editor, useReviewIssueStore.getState().issues[0], 1)).toBe(true)
    expect(editor.state.doc.textContent).toBe('She slept until four and woke. Later she admitted she had slept.')
  })

  it('refuses when the passage has changed', () => {
    const suggestion = { replacement: 'x', prefix: 'nowhere ', exactQuote: 'gone words', suffix: '' }
    useReviewIssueStore.setState({ issues: [conflict([PRIMARY, { ...OTHER, suggestion }])] })
    expect(acceptLocationSuggestion(editor, useReviewIssueStore.getState().issues[0], 1)).toBe(false)
    expect(editor.state.doc.textContent).toBe(TEXT)
  })

  it('saves and reads the suggestion with the run', () => {
    const suggestion = { replacement: 'she had barely slept', prefix: 'said ', exactQuote: 'she never slept at all', suffix: '.' }
    const api = anchorToApi({ ...OTHER, suggestion })
    expect(api.suggestion).toEqual({ suggested_replacement: 'she had barely slept', prefix: 'said ', exact_quote: 'she never slept at all', suffix: '.' })
    const parsed = issueFromApi({ id: 'c', chapter: CH, category: 'continuity', diagnosis: '', status: 'pending', exact_quote: 'x', anchors: [anchorToApi(PRIMARY), api] })
    expect(parsed?.anchors?.[1].suggestion).toEqual(suggestion)
  })
})
