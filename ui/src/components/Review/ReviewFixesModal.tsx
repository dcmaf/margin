import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from '@tiptap/core'
import { Check, Loader2, X } from 'lucide-react'
import { fixContext, heldBackBy, initialTicks, rowSegments, type PlacedFix } from '../../lib/fixContext'
import { placeFix, rangeOfFix, readChapter, type Chapter } from '../../lib/fixPlaces'
import { scrollRangeIntoView } from '../../lib/issueNavigation'
import type { SkippedFix } from '../../lib/reviewFixesApi'
import { countHighRisk, fixKind, startsTicked } from '../../lib/reviewFixes'
import { sortQueueIssues } from '../../lib/reviewQueue'
import { RISK_NAMES, riskExplanation, riskOf } from '../../lib/reviewRisk'
import { useEditorStore } from '../../stores/editorStore'
import { undoneIssues, useReviewFixesStore } from '../../stores/reviewFixesStore'
import { useReviewIssueStore, type ReviewIssue } from '../../stores/reviewIssueStore'
import { useThreadStore } from '../../stores/threadStore'
import { toast } from '../../stores/toastStore'
import { AppliedFixRow } from './AppliedFixes'
import { FixContextPopup } from './FixContextPopup'
import { FixText } from './FixText'

const OPEN_DELAY_MS = 250
const LEAVE_DELAY_MS = 300
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The chapter as the editor holds it, read again whenever its text changes. */
function useChapter(editor: Editor | null): Chapter | null {
  const [chapter, setChapter] = useState<Chapter | null>(null)
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const read = () => setChapter(prev => (prev?.doc === editor.state.doc ? prev : readChapter(editor)))
    read()
    editor.on('transaction', read)
    return () => {
      editor.off('transaction', read)
    }
  }, [editor])
  return chapter
}

interface Row {
  issue: ReviewIssue
  /** Null when the passage isn't in the chapter any more */
  place: PlacedFix | null
}

interface FixRowProps {
  row: Row
  chapter: Chapter
  ticked: boolean
  /** Why it can't be ticked now */
  heldBack: string | null
  onToggle: () => void
  onShow: () => void
  onDiscuss: () => void
  onPoint: (row: HTMLElement) => void
  onLeave: () => void
}

function FixRow({ row, chapter, ticked, heldBack, onToggle, onShow, onDiscuss, onPoint, onLeave }: FixRowProps) {
  const { issue, place } = row
  const level = riskOf(issue)
  const line = place ? chapter.blocks[place.range.from.block].line : null
  const said = issue.restates?.exactQuote
  return (
    <div
      data-testid={`fix-row-${issue.id}`}
      onMouseEnter={e => onPoint(e.currentTarget)}
      onMouseLeave={onLeave}
      onFocus={e => onPoint(e.currentTarget)}
      onBlur={onLeave}
      onClick={onShow}
      className="shrink-0 grid grid-cols-[18px_minmax(0,1fr)] gap-2.5 px-4 py-3 border-t border-[var(--border-subtle)] first:border-t-0 hover:bg-[var(--bg-hover)] cursor-pointer"
    >
      <input
        type="checkbox"
        data-testid={`fix-tick-${issue.id}`}
        aria-label={`Apply this fix: ${issue.title || issue.exact_quote}`}
        checked={ticked}
        disabled={!place || heldBack !== null}
        onClick={e => e.stopPropagation()}
        onChange={onToggle}
        className="mt-0.5 w-3.5 h-3.5 accent-[var(--accent-brown)] cursor-pointer disabled:cursor-not-allowed"
      />
      <div className="min-w-0 flex flex-col gap-1">
        <div className="flex items-baseline gap-2 text-[10.5px] text-[var(--text-muted)]">
          {line !== null && <span title="Paragraph" className="tabular-nums">¶ {line}</span>}
          <span className="font-medium text-[var(--text-heading)]">{fixKind(issue)}</span>
          <span
            data-testid={`fix-risk-${issue.id}`}
            title={riskExplanation(issue)}
            className={level === 'low' ? 'text-[var(--accent-green)]' : 'text-[var(--text-secondary)]'}
          >
            {level === 'low' ? RISK_NAMES.low : riskExplanation(issue)}
          </span>
          <button
            type="button"
            data-testid={`fix-discuss-${issue.id}`}
            onClick={e => {
              e.stopPropagation()
              onDiscuss()
            }}
            className="ml-auto shrink-0 px-1.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-elevated)] cursor-pointer"
          >
            Discuss ›
          </button>
        </div>
        <p data-testid={`fix-change-${issue.id}`} className="font-serif text-[13px] leading-relaxed text-[var(--text)] whitespace-pre-wrap break-words">
          <FixText segments={place ? rowSegments(chapter.blocks, place) : [{ text: issue.exact_quote, mark: 'same' }]} />
        </p>
        <p className="text-[11px] leading-relaxed text-[var(--text-secondary)] line-clamp-2" title={issue.diagnosis}>{issue.diagnosis || issue.title}</p>
        {said && <p className="text-[11px] leading-relaxed text-[var(--text-secondary)] line-clamp-2">Already said: “{said}”</p>}
        {(!place || heldBack) && (
          <p data-testid={`fix-note-${issue.id}`} className="text-[11px] text-[var(--text-muted)]">
            {place ? heldBack : "This passage isn't in the chapter any more, so it can't be applied here."}
          </p>
        )}
      </div>
    </div>
  )
}

interface PointedRow {
  id: string
  rect: DOMRect
  windowRight: number
}

/** Opens the pop-up after a short pause, and keeps it open while the pointer is in the row or the pop-up. */
function usePointedRow() {
  const [pointed, setPointed] = useState<PointedRow | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const later = useCallback((fn: () => void, ms: number) => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(fn, ms)
  }, [])
  const keep = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
  }, [])
  const close = useCallback(() => {
    keep()
    setPointed(null)
  }, [keep])
  useEffect(() => keep, [keep])
  const point = (id: string, row: HTMLElement) => later(() => {
    const around = row.closest('[role="dialog"]') ?? row
    setPointed({ id, rect: row.getBoundingClientRect(), windowRight: around.getBoundingClientRect().right })
  }, OPEN_DELAY_MS)
  const leave = () => later(() => setPointed(null), LEAVE_DELAY_MS)
  return { pointed, point, leave, keep, close }
}

function Results({ ids, skipped, issues }: { ids: string[]; skipped: SkippedFix[]; issues: ReviewIssue[] }) {
  const changesets = useThreadStore(s => s.changesets)
  const titleOf = (id: string) => {
    const issue = issues.find(i => i.id === id)
    return issue?.exact_quote.trim() || issue?.title || 'A fix'
  }
  return (
    <div data-testid="fix-results" className="flex flex-col gap-3 px-4 py-3">
      {ids.length > 0 && (
        <div>{ids.map(id => changesets[id]).filter(Boolean).map(c => <AppliedFixRow key={c.id} changeset={c} />)}</div>
      )}
      {skipped.length > 0 && (
        <div data-testid="fix-skipped" className="flex flex-col gap-2 text-[11.5px]">
          <span className="font-medium text-[var(--text-heading)]">Not applied, still in the queue</span>
          {skipped.map(s => (
            <div key={s.issueId} className="flex flex-col gap-0.5">
              <span className="font-serif text-[12px] text-[var(--text)] line-clamp-2">{titleOf(s.issueId)}</span>
              <span className="text-[var(--text-secondary)]">{s.reason}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export interface ReviewFixesModalProps {
  runId: string
  chapter: string
  /** The Low and Medium fixes of that chapter that are ready */
  fixes: ReviewIssue[]
  onClose: () => void
}

/** The review's safer fixes in one place: read them, tick the ones to apply, and apply them together. */
export function ReviewFixesModal({ runId, chapter: chapterPath, fixes, onClose: closeWindow }: ReviewFixesModalProps) {
  const editor = useEditorStore(s => s.editor)
  const issues = useReviewIssueStore(s => s.issues)
  const openThread = useThreadStore(s => s.openThread)
  const busy = useReviewFixesStore(s => s.busy)
  const apply = useReviewFixesStore(s => s.apply)
  // Not while a batch is written: the window still has to say what was skipped
  const onClose = useCallback(() => {
    if (!useReviewFixesStore.getState().busy) closeWindow()
  }, [closeWindow])
  const chapter = useChapter(editor)
  const changesets = useThreadStore(s => s.changesets)
  const [choice, setChoice] = useState<string[] | null>(null)
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set())
  const [results, setResults] = useState<{ ids: string[]; skipped: SkippedFix[] } | null>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const { pointed, point, leave, keep, close } = usePointedRow()

  const rows = useMemo<Row[]>(() => {
    if (!editor || editor.isDestroyed || !chapter) return []
    const orderOf = (place: PlacedFix | null) => (place ? place.range.from.block * 1e6 + place.range.from.offset : Infinity)
    return fixes
      .map(issue => ({ issue, place: placeFix(editor, chapter, issue) }))
      .sort((a, b) => (orderOf(a.place) < orderOf(b.place) ? -1 : 1))
  }, [editor, chapter, fixes])

  const placeOf = useMemo(() => new Map(rows.flatMap(r => (r.place ? [[r.issue.id, r.place] as const] : []))), [rows])
  const blocks = useMemo(() => chapter?.blocks ?? [], [chapter])
  const ranked = useMemo(() => sortQueueIssues(rows.map(r => r.issue), i => rows.findIndex(r => r.issue.id === i.id)), [rows])
  // What the author said no to stays unticked when they come back to the list
  const refused = useMemo(() => new Set([...unticked, ...undoneIssues(changesets)]), [unticked, changesets])
  const initial = useMemo(
    () => initialTicks(blocks, ranked.filter(i => startsTicked(i, refused)).flatMap(i => placeOf.get(i.id) ?? [])),
    [blocks, ranked, placeOf, refused],
  )
  // A fix that lost its passage or left the list isn't applied, whatever was ticked before
  const ticked = (choice ?? initial).filter(id => placeOf.has(id))
  const tickedPlaces = ticked.flatMap(id => placeOf.get(id) ?? [])
  const highCount = countHighRisk(issues, chapterPath)

  useEffect(() => dialog.current?.focus(), [])

  const popupOpen = pointed !== null
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      if (popupOpen) close()
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [popupOpen, close, onClose])

  const toggle = (id: string) => {
    const off = ticked.includes(id)
    setChoice(off ? ticked.filter(t => t !== id) : [...ticked, id])
    setUnticked(prev => new Set(off ? [...prev, id] : [...prev].filter(other => other !== id)))
  }

  const showInChapter = (issue: ReviewIssue) => {
    const range = editor && !editor.isDestroyed ? rangeOfFix(editor, issue) : null
    if (editor && range) scrollRangeIntoView(editor, range)
  }

  const handleApply = async () => {
    close()
    try {
      const { applied, skipped } = await apply(runId, ranked.filter(i => ticked.includes(i.id)))
      setResults({ ids: applied.map(c => c.id), skipped })
      setChoice(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not apply these fixes.')
    }
  }

  const pointedPlace = pointed && !results ? placeOf.get(pointed.id) : undefined
  const count = results ? results.ids.length : ticked.length

  return createPortal(
    <div
      className="fixed inset-0 z-[10005] flex items-center justify-center p-6 min-[1180px]:pr-[466px] bg-black/20"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Review fixes"
        tabIndex={-1}
        data-testid="review-fixes-window"
        className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-[10px] border border-[var(--border)] bg-[var(--bg-editor)] shadow-[0_16px_48px_rgba(0,0,0,0.24)] font-sans outline-none"
      >
        <div className="shrink-0 flex items-start justify-between gap-3 px-4 py-3 border-b border-[var(--border-subtle)]">
          <div className="min-w-0">
            <h2 className="text-[13px] font-semibold text-[var(--text-heading)]">
              {results ? `${plural(count, 'fix', 'fixes')} applied` : 'Review fixes'}
            </h2>
            <p className="text-[11px] text-[var(--text-muted)] truncate">
              {chapterPath.split('/').pop()}
              {highCount > 0 && ` · ${plural(highCount, 'high-risk fix is', 'high-risk fixes are')} left in the queue`}
            </p>
          </div>
          <button type="button" aria-label="Close" data-testid="review-fixes-close" onClick={onClose} className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col" onScroll={() => popupOpen && close()}>
          {results ? <Results {...results} issues={issues} /> : chapter && rows.map(row => {
            const id = row.issue.id
            const isTicked = ticked.includes(id)
            return (
              <FixRow
                key={id}
                row={row}
                chapter={chapter}
                ticked={isTicked}
                heldBack={row.place && !isTicked ? heldBackBy(blocks, row.place, tickedPlaces) : null}
                onToggle={() => toggle(id)}
                onShow={() => showInChapter(row.issue)}
                onDiscuss={() => {
                  onClose()
                  openThread(id)
                }}
                onPoint={el => point(id, el)}
                onLeave={leave}
              />
            )
          })}
          {!results && rows.length === 0 && <p className="px-4 py-6 text-[11.5px] text-[var(--text-muted)]">No fixes are ready in this chapter.</p>}
        </div>

        <div className="shrink-0 flex items-center justify-end gap-2 px-4 py-2.5 border-t border-[var(--border-subtle)] text-[11.5px]">
          {results ? (
            <>
              {fixes.length > 0 && (
                <button type="button" data-testid="review-fixes-back" onClick={() => setResults(null)} className="px-2.5 py-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer">
                  Back to the list ({fixes.length})
                </button>
              )}
              <button type="button" data-testid="review-fixes-done" onClick={onClose} className="px-2.5 py-1 rounded font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 cursor-pointer">
                Done
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="review-fixes-apply"
              disabled={busy || ticked.length === 0}
              onClick={() => void handleApply()}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
              <span>{busy ? 'Applying…' : `Apply ${plural(count, 'fix', 'fixes')}`}</span>
            </button>
          )}
        </div>
      </div>
      {pointed && pointedPlace && (
        <FixContextPopup
          context={fixContext(blocks, pointedPlace, tickedPlaces)}
          row={pointed.rect}
          windowRight={pointed.windowRight}
          onMouseEnter={keep}
          onMouseLeave={leave}
        />
      )}
    </div>,
    document.body,
  )
}
