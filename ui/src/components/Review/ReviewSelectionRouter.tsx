import { useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import { CornerDownLeft, MessagesSquare, Plus, X } from 'lucide-react'
import { useEditorStore } from '../../stores/editorStore'
import { useReviewIssueStore, type ReviewIssue } from '../../stores/reviewIssueStore'
import { GENERAL_THREAD, QUEUE_VIEW, useThreadStore } from '../../stores/threadStore'
import { createIssueFromSelection } from '../../lib/reviewThreadApi'
import { adhocIssueTitle, findOverlappingIssue, selectionAnchor, threadTabLabel, ANCHOR_CONTEXT_CHARS } from '../../lib/threadRouting'
import { selectedPart } from '../../lib/tableSelection'
import { toast } from '../../stores/toastStore'

/** Selections shorter than this are cursor slips, not passages. */
const MIN_SELECTION_CHARS = 3

interface EditorSelection {
  from: number
  to: number
  text: string
}

function readSelection(editor: Editor): EditorSelection | null {
  if (editor.isDestroyed) return null
  const { from, to, text } = selectedPart(editor.state, '\n')
  if (to - from < MIN_SELECTION_CHARS) return null
  return text.trim().length >= MIN_SELECTION_CHARS ? { from, to, text } : null
}

/** Tracks the editor's text selection; it survives blur, so the panel can be clicked. */
function useEditorSelection(editor: Editor | null): EditorSelection | null {
  const [selection, setSelection] = useState<EditorSelection | null>(null)
  useEffect(() => {
    if (!editor) return
    const update = () => setSelection(readSelection(editor))
    update()
    editor.on('selectionUpdate', update)
    return () => {
      editor.off('selectionUpdate', update)
    }
  }, [editor])
  return editor ? selection : null
}

function anchorFor(editor: Editor, sel: EditorSelection) {
  const doc = editor.state.doc
  const before = doc.textBetween(Math.max(0, sel.from - ANCHOR_CONTEXT_CHARS * 2), sel.from, '\n')
  const after = doc.textBetween(sel.to, Math.min(doc.content.size, sel.to + ANCHOR_CONTEXT_CHARS * 2), '\n')
  return selectionAnchor(before, sel.text, after)
}

interface RouteTarget {
  /** Existing thread to send to; null means "make a new issue first". */
  issueId: string | null
  label: string
}

function primaryRoute(overlapping: ReviewIssue | null, activeView: string, issues: ReviewIssue[]): RouteTarget {
  if (overlapping) return { issueId: overlapping.id, label: `Add to thread ${threadTabLabel(overlapping.id, overlapping)}?` }
  if (activeView !== QUEUE_VIEW) {
    const issue = issues.find(i => i.id === activeView)
    return { issueId: activeView, label: `Add to ${threadTabLabel(activeView, issue)}` }
  }
  return { issueId: null, label: 'New issue from selection' }
}

/**
 * Shown under the review panel while a run is open and manuscript text is selected (design 6.1):
 * "Add to thread X?" when the selection overlaps an open issue (Enter accepts), otherwise
 * "New issue from selection", or send it to General.
 */
export function ReviewSelectionRouter() {
  const editor = useEditorStore(s => s.editor)
  const currentFilePath = useEditorStore(s => s.currentFilePath)
  const runId = useReviewIssueStore(s => s.activeRunId)
  const issues = useReviewIssueStore(s => s.issues)
  const activeView = useThreadStore(s => s.activeView)
  const selection = useEditorSelection(editor)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [dismissedAt, setDismissedAt] = useState<string | null>(null)
  const noteRef = useRef<HTMLInputElement>(null)
  const focusRequest = useReviewIssueStore(s => s.noteFocusRequest)
  const [handledRequest, setHandledRequest] = useState(focusRequest)

  // "+ Note" in the selection menu: show the box again if it was dismissed, then focus the note.
  if (focusRequest !== handledRequest) {
    setHandledRequest(focusRequest)
    setDismissedAt(null)
  }
  // Only requests made while mounted count, so remounting never pulls focus out of the editor.
  const focusedRequest = useRef(focusRequest)
  useEffect(() => {
    if (focusRequest === focusedRequest.current) return
    focusedRequest.current = focusRequest
    noteRef.current?.focus()
  }, [focusRequest])

  if (!runId || !editor || !currentFilePath || !selection) return null
  const selectionKey = `${selection.from}:${selection.to}`
  if (dismissedAt === selectionKey) return null

  const overlapping = findOverlappingIssue(issues, currentFilePath, selection)
  const primary = primaryRoute(overlapping, activeView, issues)

  const routeTo = async (target: RouteTarget) => {
    if (busy) return
    setBusy(true)
    try {
      let issueId = target.issueId
      if (!issueId) {
        const anchor = anchorFor(editor, selection)
        const issue = await createIssueFromSelection(runId, {
          file: currentFilePath,
          ...anchor,
          note: note.trim(),
          title: adhocIssueTitle(note, selection.text),
        })
        const review = useReviewIssueStore.getState()
        review.applyServerIssue(issue)
        review.reanchorActiveIssues(editor, currentFilePath)
        editor.commands.syncReviewDecorations?.()
        issueId = issue.id
      }
      const threads = useThreadStore.getState()
      threads.openThread(issueId, { selectedText: selection.text })
      const trimmedNote = note.trim()
      if (trimmedNote) {
        const started = await threads.sendTurn(issueId, trimmedNote)
        if (!started) {
          toast.info('That thread is already answering; wait for it to finish before sending.')
          return
        }
      }
      setNote('')
      setDismissedAt(selectionKey)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not route the selection.')
    } finally {
      setBusy(false)
    }
  }

  const secondary: RouteTarget[] = [
    ...(primary.issueId !== null ? [{ issueId: null, label: 'New issue' }] : []),
    ...(primary.issueId !== GENERAL_THREAD ? [{ issueId: GENERAL_THREAD, label: 'General' }] : []),
  ]

  return (
    <div data-testid="review-selection-router" className="shrink-0 flex flex-col gap-1 p-1.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
      <div className="flex items-start gap-1">
        <div className="flex-1 min-w-0 border-l-2 border-[var(--accent-brown)] pl-1.5 text-[10.5px] italic text-[var(--text-secondary)] line-clamp-2">
          {selection.text}
        </div>
        <button type="button" aria-label="Ignore this selection" onClick={() => setDismissedAt(selectionKey)} className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
          <X className="w-3 h-3" />
        </button>
      </div>
      <input
        ref={noteRef}
        data-testid="selection-router-note"
        value={note}
        onChange={e => setNote(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void routeTo(primary)
          }
          if (e.key === 'Escape') setDismissedAt(selectionKey)
        }}
        placeholder="Note about this passage (optional)"
        maxLength={2000}
        className="w-full px-1.5 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg)] text-[11px] text-[var(--text-heading)] placeholder:text-[var(--text-muted)] outline-none"
      />
      <div className="flex items-center gap-1 flex-wrap">
        <button
          type="button"
          data-testid="selection-route-primary"
          disabled={busy}
          onClick={() => void routeTo(primary)}
          title="Enter"
          className="flex items-center gap-1 min-w-0 px-2 py-0.5 rounded bg-[var(--text-accent)] text-[var(--text-inverse)] text-[10.5px] font-medium disabled:opacity-50 cursor-pointer"
        >
          {primary.issueId === null ? <Plus className="w-2.5 h-2.5 shrink-0" /> : <CornerDownLeft className="w-2.5 h-2.5 shrink-0" />}
          <span className="truncate">{primary.label}</span>
        </button>
        {secondary.map(target => (
          <button
            key={target.label}
            type="button"
            data-testid={target.issueId === GENERAL_THREAD ? 'selection-route-general' : 'selection-route-new'}
            disabled={busy}
            onClick={() => void routeTo(target)}
            className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
          >
            {target.issueId === GENERAL_THREAD ? <MessagesSquare className="w-2.5 h-2.5" /> : <Plus className="w-2.5 h-2.5" />}
            <span>{target.label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
