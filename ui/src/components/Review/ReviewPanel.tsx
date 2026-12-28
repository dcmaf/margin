import { useState, useMemo, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity,
  Check,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Loader2,
  RotateCcw,
  Scissors,
  Sparkles,
  Trash2,
  Search,
  ExternalLink,
  MessagesSquare,
} from 'lucide-react'
import { useReviewIssueStore, type RiskLevel, type ReviewIssue, type ReviewSourceRef } from '../../stores/reviewIssueStore'
import { useEditorStore, type FileEntry } from '../../stores/editorStore'
import { caretPosition } from '../../lib/reviewCut'
import { isClosedIssue, visibleQueueIssues } from '../../lib/queueView'
import { useFoldedIssues, useHideClosedIssues } from '../../lib/useQueueView'
import { IssueFoldButton, QueueViewControls } from './QueueViewControls'
import { openWorkspaceFile } from '../../lib/openFile'
import { compareChapterPaths } from '../../lib/sessionRestoration'
import { toast } from '../../stores/toastStore'
import type { AssistLogEntry } from '../AssistTelemetryModal'
import { API_BASE } from '../../lib/api'
import { ClearQueueModal } from './ClearQueueModal'
import { ThinkingDropdown } from '../ThinkingDropdown'
import { CitationPreviewModal, parseSourceRef } from './CitationPreviewModal'
import { CapabilityChip } from './CapabilityChip'
import { ReviewLetter } from './ReviewLetter'
import { ReviewHeldList } from './ReviewHeldList'
import { ReviewRunPicker } from './ReviewRunPicker'
import { groupQueueIssues, hasNamedGroups, sortQueueIssues } from '../../lib/reviewQueue'
import { canAcceptIssue, hasSuggestedReplacement, hasSuggestion, isCut } from '../../lib/reviewIssueMigration'
import { canContinueRun } from '../../lib/reviewQueue'
import { QUEUE_VIEW, useThreadStore } from '../../stores/threadStore'
import { ReviewThreadTabs } from './ReviewThreadTabs'
import { useSettingsStore } from '../../stores/settingsStore'
import { countPendingChangesets } from '../../lib/reviewChangesetApi'
import { promoteToKnownTic, recheckRun } from '../../lib/reviewThreadApi'
import { ChangesetDiffModal } from './ChangesetDiffModal'
import { ReviewThreadView } from './ReviewThreadView'
import { ReviewSelectionRouter } from './ReviewSelectionRouter'
import { QueueCardLocations } from './IssueLocations'
import { replaceWithMarkdown } from '../../lib/insertMarkdown'
import { isMultiLocation, issueLocations } from '../../lib/issueLocations'
import { goToIssueLocation, resolvePrimaryRange } from '../../lib/issueNavigation'
import { SuggestionReason, SuggestionStatus } from './SuggestionStatus'
import { RiskFilter, RiskLabel } from './RiskLabel'
import { countRisks, withRisk } from '../../lib/reviewRisk'
import { ReviewFixesButton } from './ReviewFixesButton'
import { AppliedFixesCard } from './AppliedFixes'
import { undoAppliedFix } from '../../lib/undoAppliedFix'
import { batchFixOf } from '../../stores/reviewFixesStore'

export interface ReviewPanelProps {
  latestReviewLog?: AssistLogEntry | null
  onOpenTelemetry?: (log: AssistLogEntry) => void
  /** Opens the Telemetry Inspector's Run view for the open review run (design 11.2). */
  onOpenRunTelemetry?: (runId: string, log: AssistLogEntry | null) => void
  thinkingText?: string
  isWorking?: boolean
  elapsedSeconds?: number
}

/** `original` is text a suggestion replaces (struck through); `quote` is a quote with no suggestion. */
type SnippetType = 'original' | 'quote' | 'replacement' | 'description'

interface HoveredSnippet {
  type: SnippetType
  text: string
  rect: { top: number; bottom: number; left: number }
}

export function getReviewLogSummaryText(log?: AssistLogEntry | null): string {
  if (!log || log.success === false) return ''
  if (log.thinking_output) return log.thinking_output
  if (log.planner_output) {
    try {
      const p = JSON.parse(log.planner_output)
      if (p.reasoning) return String(p.reasoning)
    } catch {}
  }
  if (log.output) {
    const jsonStartIdx = log.output.search(/```|\{|\[/)
    if (jsonStartIdx > 0) {
      return log.output.slice(0, jsonStartIdx).trim()
    }
    if (jsonStartIdx === 0) {
      return ''
    }
    const trimmed = log.output.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('```') || trimmed.startsWith('"')) {
      return ''
    }
    return trimmed
  }
  return ''
}

const SEVERITY_CLASS: Record<string, string> = {
  critical: 'text-[var(--danger)]',
  major: 'text-[var(--accent-brown)]',
  minor: 'text-[var(--text-muted)]',
}

export function ReviewPanel({ latestReviewLog, onOpenTelemetry, onOpenRunTelemetry, thinkingText: propThinkingText, isWorking = false, elapsedSeconds }: ReviewPanelProps) {
  const {
    issues,
    selectedIssueId,
    selectedCategory,
    reviewThinkingText: storeThinkingText,
    lastReviewTelemetryLog,
    reviewLogId,
    setSelectedCategory,
    setSelectedIssueId,
    resolveIssue,
    updateIssueRange,
    clearAllIssues,
    clearChapterIssues,
  } = useReviewIssueStore()

  const activeRunId = useReviewIssueStore(s => s.activeRunId)
  const revisionStatus = useReviewIssueStore(s => s.revisionStatus)
  const writingCount = Object.values(revisionStatus).filter(status => status === 'write').length
  const heldCount = useReviewIssueStore(s => s.held.length)
  const hasLetter = useReviewIssueStore(s => Boolean(s.summaryMarkdown))
  const isLoadingRun = useReviewIssueStore(s => s.isLoadingRun)
  const unsavedPatches = useReviewIssueStore(s => s.unsavedPatches)
  const continuingRunId = useReviewIssueStore(s => s.continuingRunId)
  const showContinue = useReviewIssueStore(s => canContinueRun(s.runMeta))
  const hasRunContent = Boolean(activeRunId) || heldCount > 0 || hasLetter
  const activeView = useThreadStore(s => s.activeView)
  const selectedAnchorIndex = useReviewIssueStore(s => s.selectedAnchorIndex)
  // A joined string keeps the selector stable while replies stream in
  const runningThreadKey = useThreadStore(s => Object.keys(s.threads).filter(id => s.threads[id].running).join('|'))
  const runningThreads = useMemo(() => new Set(runningThreadKey ? runningThreadKey.split('|') : []), [runningThreadKey])
  const openThread = useThreadStore(s => s.openThread)
  const changesets = useThreadStore(s => s.changesets)
  const openChangesetId = useThreadStore(s => s.openChangesetId)
  const openChangesetHunk = useThreadStore(s => s.openChangesetHunk)
  const setOpenChangesetId = useThreadStore(s => s.setOpenChangesetId)
  const pendingChangesetCount = countPendingChangesets(changesets)
  const firstPendingChangeset = Object.values(changesets).find(c => c.status === 'pending' || c.status === 'partial')
  const onThread = Boolean(activeRunId) && activeView !== QUEUE_VIEW

  const [fetchedLog, setFetchedLog] = useState<AssistLogEntry | null>(null)
  const [isRechecking, setIsRechecking] = useState(false)
  const [promotingTicIds, setPromotingTicIds] = useState<Record<string, boolean>>({})

  const handleRecheckOpen = async () => {
    if (!activeRunId || isRechecking) return
    setIsRechecking(true)
    try {
      let resolvedCount = 0
      let note: string | undefined
      let streamError: string | null = null
      const harness = useSettingsStore.getState().settings?.default_harness || undefined
      await recheckRun(
        activeRunId,
        ev => {
          if (ev.status === 'error') {
            streamError = ev.detail || ev.message || 'Recheck failed.'
          } else if (ev.status === 'complete') {
            resolvedCount = ev.resolved?.length ?? 0
            note = ev.note
          }
        },
        { harness }
      )
      if (streamError) {
        toast.error(streamError)
        return
      }
      await useReviewIssueStore.getState().loadRun(activeRunId)
      if (note) {
        toast.info(note)
      } else {
        toast.success(
          resolvedCount > 0
            ? `Recheck complete: ${resolvedCount} ${resolvedCount === 1 ? 'issue' : 'issues'} resolved.`
            : 'Recheck complete: open issues verified.'
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Recheck failed.')
    } finally {
      setIsRechecking(false)
    }
  }

  const handlePromoteTic = async (issue: ReviewIssue) => {
    if (!activeRunId || promotingTicIds[issue.id]) return
    setPromotingTicIds(prev => ({ ...prev, [issue.id]: true }))
    try {
      const res = await promoteToKnownTic(activeRunId, issue.id)
      toast.success(
        res.status === 'exists'
          ? `"${res.pattern}" is already in known-tics.md.`
          : `Added "${res.pattern}" to ${res.file}.`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not promote to known tic.')
    } finally {
      setPromotingTicIds(prev => {
        const next = { ...prev }
        delete next[issue.id]
        return next
      })
    }
  }

  useEffect(() => {
    if (!latestReviewLog && !lastReviewTelemetryLog && reviewLogId) {
      fetch(`${API_BASE}/api/assist/simple/logs`)
        .then(r => r.ok ? r.json() : [])
        .then((logs: AssistLogEntry[]) => {
          const found = logs.find(l => l.id === reviewLogId)
          if (found) setFetchedLog(found)
        })
        .catch(() => {})
    } else if (!reviewLogId && !latestReviewLog && !lastReviewTelemetryLog) {
      setFetchedLog(null)
    }
  }, [latestReviewLog, lastReviewTelemetryLog, reviewLogId])

  const effectiveReviewLog = latestReviewLog || lastReviewTelemetryLog || fetchedLog || null
  const activeThinkingText = propThinkingText || storeThinkingText || (isWorking ? '' : getReviewLogSummaryText(effectiveReviewLog))

  const currentFilePath = useEditorStore(s => s.currentFilePath)
  const editor = useEditorStore(s => s.editor)
  const openedFiles = useEditorStore(s => s.openedFiles)

  const [collapsedChapters, setCollapsedChapters] = useState<Record<string, boolean>>({})
  const [hideClosed, setHideClosed] = useHideClosedIssues()
  // Kept with its run, so another review opens unfiltered
  const [riskChoice, setRiskChoice] = useState<{ run: string | null; level: RiskLevel | null }>({ run: null, level: null })
  const riskFilter = riskChoice.run === activeRunId ? riskChoice.level : null
  const { folded, toggle: toggleFolded, setAll: setFolded } = useFoldedIssues(activeRunId)
  const [hoveredSnippet, setHoveredSnippet] = useState<HoveredSnippet | null>(null)
  const [showClearModal, setShowClearModal] = useState(false)
  const [activeCitationSourceRef, setActiveCitationSourceRef] = useState<ReviewSourceRef | string | null>(null)
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current) {
        clearTimeout(leaveTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!hoveredSnippet) return
    const handleScroll = (e: Event) => {
      const target = e.target as Node | null
      if (popupRef.current && target && (popupRef.current === target || popupRef.current.contains(target))) {
        return
      }
      setHoveredSnippet(null)
    }
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true })
    return () => window.removeEventListener('scroll', handleScroll, { capture: true })
  }, [hoveredSnippet])

  const handleSnippetMouseEnter = (
    e: React.MouseEvent<HTMLElement>,
    type: SnippetType,
    text: string
  ) => {
    if (!text) return
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = null
    }
    const r = e.currentTarget.getBoundingClientRect()
    setHoveredSnippet({
      type,
      text,
      rect: { top: r.top, bottom: r.bottom, left: r.left },
    })
  }

  const handleSnippetMouseLeave = () => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current)
    }
    leaveTimerRef.current = setTimeout(() => {
      setHoveredSnippet(null)
    }, 300)
  }

  // Compute categories and counts
  // Resolved and dismissed issues drop out of the queue (and its counts) while they are hidden
  const shownIssues = useMemo(() => visibleQueueIssues(issues, hideClosed), [issues, hideClosed])
  const closedCount = useMemo(() => issues.filter(isClosedIssue).length, [issues])

  const categories = useMemo(() => {
    const counts: Record<string, number> = {}
    shownIssues.forEach(i => {
      const cat = i.category ? i.category.toLowerCase() : 'other'
      counts[cat] = (counts[cat] || 0) + 1
    })
    return counts
  }, [shownIssues])

  // Filter issues by selected category
  const categoryIssues = useMemo(() => {
    if (!selectedCategory || selectedCategory === 'all') return shownIssues
    return shownIssues.filter(
      i => (i.category ? i.category.toLowerCase() : 'other') === selectedCategory.toLowerCase()
    )
  }, [shownIssues, selectedCategory])

  // A level with nothing left in it stops filtering, so the queue never looks empty when it isn't
  const activeRisk = riskFilter && countRisks(categoryIssues)[riskFilter] > 0 ? riskFilter : null
  const filteredIssues = useMemo(() => withRisk(categoryIssues, activeRisk), [categoryIssues, activeRisk])

function getIssueDocOffset(issue: ReviewIssue, openedFiles: FileEntry[]): number {
  if (issue.range && typeof issue.range.from === 'number') {
    return issue.range.from
  }
  const normIssue = issue.chapter.replace(/\\/g, '/')
  const file = openedFiles.find(f => {
    const fNorm = f.path.replace(/\\/g, '/')
    return fNorm === normIssue || fNorm.endsWith(normIssue) || normIssue.endsWith(fNorm)
  })
  if (file && issue.exact_quote) {
    const idx = file.content.indexOf(issue.exact_quote)
    if (idx !== -1) return idx
  }
  return Infinity
}

  // Group and sort filtered issues by chapter and document offset
  const sortedChapterGroups = useMemo(() => {
    const groups: Record<string, ReviewIssue[]> = {}
    filteredIssues.forEach(issue => {
      const ch = issue.chapter || (currentFilePath || 'Active Chapter')
      if (!groups[ch]) groups[ch] = []
      groups[ch].push(issue)
    })

    const sortedEntries = Object.entries(groups).sort(([a], [b]) => compareChapterPaths(a, b))

    // Priority, then severity, then document order (design 4.3); legacy issues keep document order
    return sortedEntries.map(([chapter, chIssues]) => {
      const sortedIssues = sortQueueIssues(chIssues, issue => getIssueDocOffset(issue, openedFiles))
      return [chapter, sortedIssues] as const
    })
  }, [filteredIssues, currentFilePath, openedFiles])

  const toggleChapterCollapse = (chapter: string) => {
    setCollapsedChapters(prev => ({
      ...prev,
      [chapter]: !prev[chapter],
    }))
  }

  const handleCardClick = (issue: ReviewIssue) => {
    setHoveredSnippet(null)
    setSelectedIssueId(issue.id)

    const normCurrent = currentFilePath ? currentFilePath.replace(/\\/g, '/') : ''
    const normIssue = issue.chapter.replace(/\\/g, '/')
    const isSameChapter = Boolean(normCurrent) && (normCurrent === normIssue || normCurrent.endsWith(normIssue) || normIssue.endsWith(normCurrent))

    if (!isSameChapter) {
      // Switch through openWorkspaceFile: setting the path alone leaves the previous
      // chapter's text in the editor, and the next save writes it into this chapter.
      const match = openedFiles.find(f => {
        const fNorm = f.path.replace(/\\/g, '/')
        return fNorm === normIssue || fNorm.endsWith(normIssue) || normIssue.endsWith(fNorm)
      })
      if (!match) {
        toast.error(`Could not find "${issue.chapter}" in this workspace.`)
        return
      }
      void openWorkspaceFile(match.path)
    } else {
      // A repetition whose first occurrence was already edited opens on the first one left. It is
      // never re-found by its quote alone: that would land on another occurrence of the word.
      if (isMultiLocation(issue) && !issue.range) {
        const firstOpen = issueLocations(issue, currentFilePath).find(l => l.state === 'open' || l.state === 'kept')
        if (firstOpen) void goToIssueLocation(issue, firstOpen.index)
        return
      }
      const liveEditor = editor || (typeof window !== 'undefined' ? (window as any).__marginEditor : null)
      let range = issue.range
      if (!range && liveEditor) {
        range = resolvePrimaryRange(liveEditor, issue)
        if (range) updateIssueRange(issue.id, range)
      }
      if (liveEditor && range) {
        // Scroll to position in active editor
        try {
          const view = liveEditor.view
          const coords = view.coordsAtPos(range.from)
          const editorDom = view.dom
          const scrollParent = editorDom.closest('.overflow-y-auto') || window
          if (coords && scrollParent) {
            scrollParent.scrollTo({
              top: coords.top + (scrollParent instanceof Window ? window.scrollY : (scrollParent as HTMLElement).scrollTop) - 150,
              behavior: 'smooth',
            })
          }
        } catch (e) {
          console.warn('Could not scroll to issue position:', e)
        }
        // The cursor goes to the passage, which its highlight already marks. Selecting the text
        // would look like the author's own selection and open the selection router.
        liveEditor.commands.setTextSelection(caretPosition(liveEditor.state.doc, range.from))
        liveEditor.commands.syncReviewDecorations?.()
      }
    }
  }

  /** Opens the issue and starts the Regenerate flow, which writes a replacement for its span. */
  const handleWriteSuggestion = (issue: ReviewIssue) => {
    handleCardClick(issue)
    useReviewIssueStore.getState().setWriteRequestId(issue.id)
  }

  const handleAcceptIssue = (issue: ReviewIssue) => {
    if (!canAcceptIssue(issue)) return
    const liveEditor = editor || (typeof window !== 'undefined' ? (window as any).__marginEditor : null)
    if (!liveEditor) {
      toast.error('Editor not available.')
      return
    }
    const normCurrent = currentFilePath ? currentFilePath.replace(/\\/g, '/') : ''
    const normIssue = issue.chapter.replace(/\\/g, '/')
    const isSameChapter = !normIssue || normCurrent === normIssue || normCurrent.endsWith(normIssue) || normIssue.endsWith(normCurrent)

    if (!isSameChapter) {
      handleCardClick(issue)
      toast.info(`Switched to ${issue.chapter.split('/').pop()}. Click ${isCut(issue) ? 'Cut' : 'Accept'} to apply.`)
      return
    }

    let range = issue.range
    if (!range) {
      range = resolvePrimaryRange(liveEditor, issue)
      if (range) updateIssueRange(issue.id, range)
    }
    if (!range) {
      toast.error('Could not locate targeted quote in manuscript to replace.')
      return
    }

    const applied = liveEditor.commands.applyReviewIssue(issue.id)
    if (applied) {
      toast.success(isCut(issue) ? 'Passage cut.' : issue.status === 'applied' ? 'Replacement updated.' : 'Suggestion applied.')
      if (selectedIssueId === issue.id) setSelectedIssueId(null)
      liveEditor.commands.syncReviewDecorations?.()
    } else if (isCut(issue)) {
      toast.error('Could not cut this passage automatically.')
    } else {
      try {
        const { tr } = liveEditor.state
        const written = replaceWithMarkdown(liveEditor, tr, range, issue.suggested_replacement)
        liveEditor.view.dispatch(tr)
        updateIssueRange(issue.id, written)
        resolveIssue(issue.id, 'applied')
        if (selectedIssueId === issue.id) setSelectedIssueId(null)
        liveEditor.commands.syncReviewDecorations?.()
        toast.success(issue.status === 'applied' ? 'Replacement updated.' : 'Suggestion applied.')
      } catch (err: any) {
        toast.error(`Failed to apply suggestion: ${err.message || 'unknown error'}`)
      }
    }
  }

  const handleRevertIssue = (issue: ReviewIssue) => {
    const batchFix = batchFixOf(issue.id)
    if (batchFix) {
      void undoAppliedFix(batchFix)
      return
    }
    const liveEditor = editor || (typeof window !== 'undefined' ? (window as any).__marginEditor : null)
    if (!liveEditor) {
      toast.error('Editor not available.')
      return
    }
    const reverted = liveEditor.commands.revertReviewIssue?.(issue.id)
    if (reverted) {
      toast.info('Reverted to original text.')
      if (selectedIssueId === issue.id) setSelectedIssueId(null)
      liveEditor.commands.syncReviewDecorations?.()
    } else {
      toast.error('Could not revert suggestion automatically.')
    }
  }

  const handleContinue = async (runId: string) => {
    const outcome = await useReviewIssueStore.getState().continueRun(runId)
    if (outcome.status === 'failed') toast.error(outcome.message ?? 'Could not continue the review.')
    else toast.success('Review continued.')
  }

  const pendingCount = issues.filter(i => i.status === 'pending').length

  return (
    <div data-testid="review-panel" className="flex-1 min-h-0 flex flex-col w-full gap-3 text-xs font-sans select-none">
      {/* Empty State when no review has been performed */}
      {issues.length === 0 && !isWorking && !activeThinkingText && !hasRunContent && (!effectiveReviewLog || effectiveReviewLog.success === false) && !reviewLogId && (
        <div className="flex flex-col items-center justify-center p-8 text-center text-[var(--text-muted)] gap-2 my-auto select-none">
          <div className="flex items-center gap-2 mb-1">
            <CapabilityChip />
            <ReviewRunPicker disabled={isWorking} />
          </div>
          <Sparkles className="w-8 h-8 opacity-30 stroke-[1.5]" />
          <p className="text-[12px] font-medium text-[var(--text-heading)]">No active review issues.</p>
          <p className="text-[11px] max-w-[220px] leading-relaxed">
            Type your focus in the prompt box below and click <span className="text-[var(--accent-brown)] font-medium">Run Review</span> to begin.
          </p>
          {latestReviewLog && onOpenTelemetry && (
            <button
              data-testid="empty-review-telemetry-btn"
              onClick={() => onOpenTelemetry(latestReviewLog)}
              className="mt-2.5 flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer shadow-2xs"
              title="Open review telemetry and context breakdown"
            >
              <Activity className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
              <span>{latestReviewLog.success === false ? 'Inspect Failure Telemetry' : 'View Review Telemetry'}</span>
            </button>
          )}
        </div>
      )}

      {/* Triage Queue Header & Category Filters (visible if issues exist, review output exists, or telemetry log exists) */}
      {(issues.length > 0 || hasRunContent || activeThinkingText || (effectiveReviewLog && effectiveReviewLog.success !== false) || reviewLogId) && (
        <div className="flex flex-col gap-2 shrink-0">
          {/* Thinking process / review commentary widget above triage queue header */}
          {activeThinkingText && (
            <div className="self-start w-full px-1">
              <ThinkingDropdown
                text={activeThinkingText}
                title={issues.length === 0 ? 'Review Output & Commentary' : 'Thought Process'}
                defaultOpen={isWorking}
                isStreaming={isWorking}
                elapsedSeconds={elapsedSeconds}
              />
            </div>
          )}

          {/* Wraps in a narrow panel rather than widening it (the panel must never scroll sideways) */}
          <div data-testid="review-panel-header" className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-1">
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-medium text-[var(--text-heading)]">
                {issues.length > 0 ? 'Triage Queue' : 'Review Results'}
              </span>
              {issues.length > 0 && (
                <span className="text-[11px] text-[var(--text-muted)]">
                  ({pendingCount} pending / {issues.length} total)
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 ml-auto">
              {unsavedPatches && (
                <span
                  data-testid="review-unsaved-indicator"
                  className="text-[10px] text-[var(--text-muted)] italic"
                  title="Recent changes to these issues have not reached the server yet; they are kept and will be retried."
                >
                  Not saved yet
                </span>
              )}
              {showContinue && activeRunId && (
                <button
                  type="button"
                  data-testid="review-continue-button"
                  disabled={isWorking || continuingRunId !== null}
                  onClick={() => void handleContinue(activeRunId)}
                  className="flex items-center gap-1 px-2 py-0.5 rounded-[4px] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-wait"
                  title="Resume the stopped review session where it left off"
                >
                  {continuingRunId ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                  <span>{continuingRunId ? 'Continuing...' : 'Continue'}</span>
                </button>
              )}
              <CapabilityChip />
              <ReviewRunPicker disabled={isWorking} />
              {!isWorking && (effectiveReviewLog || reviewLogId || (activeRunId && onOpenRunTelemetry)) && (onOpenTelemetry || onOpenRunTelemetry) && (
                <button
                  data-testid="open-telemetry-button"
                  onClick={async () => {
                    if (activeRunId && onOpenRunTelemetry) {
                      onOpenRunTelemetry(activeRunId, effectiveReviewLog)
                      return
                    }
                    if (!onOpenTelemetry) return
                    if (effectiveReviewLog) {
                      onOpenTelemetry(effectiveReviewLog)
                      return
                    }
                    if (reviewLogId) {
                      try {
                        const res = await fetch(`${API_BASE}/api/assist/simple/logs`)
                        if (res.ok) {
                          const logs = await res.json()
                          const found = logs.find((l: any) => l.id === reviewLogId)
                          if (found) {
                            onOpenTelemetry(found)
                            return
                          }
                        }
                      } catch {}
                    }
                  }}
                  className="flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer shadow-2xs"
                  title="Open detailed review telemetry and context breakdown"
                >
                  <Activity className="w-3 h-3 text-[var(--accent-brown)]" />
                  <span>Telemetry</span>
                  {(() => {
                    const logToks =
                      effectiveReviewLog?.total_tokens && effectiveReviewLog.total_tokens > 0
                        ? effectiveReviewLog.total_tokens
                        : effectiveReviewLog
                          ? Math.round(
                              ((effectiveReviewLog.system_prompt?.length || 0) +
                                (effectiveReviewLog.user_prompt?.length || 0) +
                                (effectiveReviewLog.thinking_output?.length || 0) +
                                (effectiveReviewLog.output?.length || 0)) /
                                3.8
                            )
                          : 0
                    return logToks > 0 ? (
                      <span className="font-mono text-[9px] text-[var(--text-muted)]">
                        · {logToks.toLocaleString()} toks
                      </span>
                    ) : null
                  })()}
                </button>
              )}

              {activeRunId && !isWorking && (
                <button
                  type="button"
                  data-testid="review-recheck-button"
                  disabled={isRechecking}
                  onClick={() => void handleRecheckOpen()}
                  className="flex items-center gap-1 px-2 py-0.5 rounded-[4px] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer disabled:opacity-50"
                  title="Recheck open and held issues against the current manuscript"
                >
                  <RefreshCw className={`w-3 h-3 ${isRechecking ? 'animate-spin' : ''}`} />
                  <span>{isRechecking ? 'Rechecking…' : 'Recheck open'}</span>
                </button>
              )}

              {issues.length > 0 && (
                <button
                  data-testid="clear-all-issues-button"
                  onClick={() => setShowClearModal(true)}
                  className="flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--danger)] transition-colors cursor-pointer"
                  title="Clear all issues"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Clear All</span>
                </button>
              )}
            </div>
          </div>

          {writingCount > 0 && (
            <div
              data-testid="review-writing-indicator"
              className="flex items-center gap-1.5 mx-1 px-2 py-1 rounded-[6px] bg-[var(--bg-hover)] text-[11px] text-[var(--text-secondary)]"
            >
              <Loader2 className="w-3 h-3 animate-spin text-[var(--accent-brown)] shrink-0" />
              <span>Writing suggestions · {writingCount} to go</span>
            </div>
          )}

          {activeRunId && <ReviewThreadTabs />}

          {!onThread && pendingChangesetCount > 0 && (
            <div
              data-testid="review-pending-changesets-banner"
              className="flex items-center justify-between gap-2 mx-1 px-2.5 py-1.5 rounded-[6px] border border-[color-mix(in_srgb,var(--accent-brown)_30%,transparent)] bg-[color-mix(in_srgb,var(--accent-brown)_10%,transparent)] text-[11px] text-[var(--accent-brown)] "
            >
              <span>
                {pendingChangesetCount} {pendingChangesetCount === 1 ? 'change' : 'changes'} awaiting review
              </span>
              {firstPendingChangeset && (
                <button
                  type="button"
                  onClick={() => setOpenChangesetId(firstPendingChangeset.id)}
                  className="px-2 py-0.5 rounded text-[10.5px] font-medium bg-[var(--bg-elevated)] text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  Review diff
                </button>
              )}
            </div>
          )}
          {openChangesetId && (
            <ChangesetDiffModal
              changesetId={openChangesetId}
              initialHunk={openChangesetHunk}
              runId={activeRunId}
              onClose={() => setOpenChangesetId(null)}
            />
          )}

          {isLoadingRun && issues.length === 0 && (
            <div data-testid="review-run-loading" className="flex items-center gap-1.5 mx-1 text-[11px] text-[var(--text-muted)]">
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>Loading review run…</span>
            </div>
          )}

          {issues.length === 0 && !isWorking && !isLoadingRun && heldCount === 0 && !hasLetter && !onThread && (
            <div className="flex flex-col items-center justify-center p-6 text-center text-[var(--text-muted)] gap-1.5 select-none border border-[var(--border-subtle)] rounded-[8px] bg-[var(--bg-elevated)]/40 my-2 animate-fade-in">
              <Check className="w-5 h-5 text-[var(--accent-brown)] opacity-70" />
              <p className="text-[11.5px] font-medium text-[var(--text-heading)]">Review complete: no issues discovered.</p>
              <p className="text-[10.5px] text-[var(--text-secondary)]">The chapter satisfies all verified continuity and style guidelines.</p>
            </div>
          )}

        </div>
      )}

      {/* Chapter Accordions & Issue Cards (Scrollable area) */}
      {onThread && <ReviewThreadView key={activeView} issueId={activeView} onJump={handleCardClick} onOpenTelemetry={onOpenTelemetry} />}

      {/* The letter, filters and queue scroll together, so an open letter never hides the queue.
          The minimum height keeps the queue reachable in a short panel: the panel then overflows
          into the assist panel's own scroll area instead of squeezing the queue to nothing. */}
      {(issues.length > 0 || heldCount > 0 || hasLetter) && !onThread && (
        <div
          data-testid="review-queue-scroll"
          onScroll={() => {
            if (hoveredSnippet) setHoveredSnippet(null)
          }}
          className="flex-1 min-h-[14rem] overflow-y-auto flex flex-col gap-3 pr-1"
        >
          <ReviewLetter />

          {activeRunId && <ReviewFixesButton key={activeRunId} runId={activeRunId} runningThreads={runningThreads} />}
          {activeRunId && <AppliedFixesCard />}

          {issues.length > 0 && (
          <div
            data-testid="review-category-filters"
            className="sticky top-0 z-10 flex flex-wrap items-center gap-1 py-1 px-1 bg-[var(--bg-editor)]"
          >
            <button
              onClick={() => setSelectedCategory('all')}
              className={`px-2 py-0.5 rounded-full text-[10.5px] font-medium transition-colors shrink-0 cursor-pointer ${
                !selectedCategory || selectedCategory === 'all'
                  ? 'bg-[var(--accent-brown)] text-[var(--text-inverse)]'
                  : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
              }`}
            >
              All ({shownIssues.length})
            </button>
            {Object.entries(categories).map(([cat, count]) => {
              const active = selectedCategory?.toLowerCase() === cat
              return (
                <button
                  key={cat}
                  onClick={() => setSelectedCategory(active ? 'all' : cat)}
                  className={`px-2 py-0.5 rounded-full text-[10.5px] font-medium capitalize transition-colors shrink-0 cursor-pointer ${
                    active
                      ? 'bg-[var(--accent-brown)] text-[var(--text-inverse)]'
                      : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
                  }`}
                >
                  {cat} ({count})
                </button>
              )
            })}
            <RiskFilter issues={categoryIssues} selected={activeRisk} onSelect={level => setRiskChoice({ run: activeRunId, level })} />
            <QueueViewControls
              closedCount={closedCount}
              hideClosed={hideClosed}
              onHideClosed={setHideClosed}
              canFold={filteredIssues.length > 0}
              allFolded={filteredIssues.length > 0 && filteredIssues.every(i => folded.has(i.id))}
              onFoldAll={fold => {
                const listed = new Set(filteredIssues.map(i => i.id))
                const others = [...folded].filter(id => !listed.has(id))
                setFolded(fold ? [...others, ...listed] : others)
              }}
            />
          </div>
          )}

          {issues.length > 0 && filteredIssues.length === 0 && hideClosed && closedCount > 0 && (
            <div data-testid="review-all-closed" className="mx-1 text-[11px] text-[var(--text-muted)]">
              {selectedCategory && selectedCategory !== 'all' ? 'Every issue in this category is closed.' : 'Every issue is resolved or dismissed.'}{' '}
              <button
                type="button"
                onClick={() => setHideClosed(false)}
                className="text-[var(--accent-brown)] hover:underline cursor-pointer"
              >
                Show them
              </button>
            </div>
          )}

          {sortedChapterGroups.map(([chapter, chapterIssues]) => {
            const isCollapsed = collapsedChapters[chapter]
            const chapterPending = chapterIssues.filter(i => i.status === 'pending').length
            const chapterName = chapter.split('/').pop() || chapter

            return (
              <div
                key={chapter}
                className="shrink-0 flex flex-col border border-[var(--border-subtle)] rounded-[8px] overflow-hidden bg-[var(--bg)]"
              >
                {/* Chapter Accordion Header */}
                <div
                  onClick={() => toggleChapterCollapse(chapter)}
                  className="shrink-0 flex items-center justify-between gap-2 p-2 bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer select-none border-b border-[var(--border-subtle)]"
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    {isCollapsed ? (
                      <ChevronRight className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                    )}
                    <span className="font-medium text-[11.5px] text-[var(--text-heading)] truncate" title={chapter}>
                      {chapterName}
                    </span>
                    <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-[var(--bg-hover)] text-[var(--text-muted)]">
                      {chapterPending}/{chapterIssues.length}
                    </span>
                  </div>

                  <button
                    onClick={e => {
                      e.stopPropagation()
                      clearChapterIssues(chapter)
                      editor?.commands.syncReviewDecorations()
                    }}
                    className="p-1 text-[var(--text-muted)] hover:text-[var(--danger)] rounded hover:bg-[var(--danger-bg)] transition-colors cursor-pointer"
                    title={`Clear ${chapterName} issues`}
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>

                {/* Chapter Issue Cards, under their letter section when the run has sections */}
                {!isCollapsed && (
                  <div className="flex flex-col p-2 gap-2">
                    {groupQueueIssues(chapterIssues).flatMap(({ group, issues: groupIssues }) => [
                      ...(group && hasNamedGroups(chapterIssues)
                        ? [
                            <div
                              key={`group-${group}`}
                              data-testid="review-issue-group"
                              className="pt-1 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)] select-none"
                            >
                              {group}
                            </div>,
                          ]
                        : []),
                      ...groupIssues.map(issue => {
                      const isSelected = issue.id === selectedIssueId
                      // Open issues (pending, in_discussion, affected) keep their actions
                      const isPending = issue.status === 'pending' || issue.status === 'in_discussion' || issue.status === 'affected'
                      const threadRunning = runningThreads.has(issue.id)
                      const isWriting = revisionStatus[issue.id] === 'write'
                      const cut = isCut(issue)
                      const mustDecide = issue.suggestionAction === 'discuss'
                      const isFolded = folded.has(issue.id)

                      return (
                        <div
                          key={issue.id}
                          data-testid={`review-issue-card-${issue.id}`}
                          data-folded={isFolded ? 'true' : undefined}
                          onClick={() => handleCardClick(issue)}
                          className={`shrink-0 flex flex-col gap-1.5 p-2 rounded-[6px] border transition-all cursor-pointer ${
                            isSelected
                              ? 'border-[var(--accent-brown)] bg-[var(--bg-selected)]/40 shadow-sm'
                              : 'border-[var(--border-subtle)] hover:border-[var(--border)] bg-[var(--bg-elevated)]'
                          } ${!isPending ? 'opacity-60' : ''}`}
                        >
                          {/* Card Header: Category + Status */}
                          <div className="flex items-center justify-between gap-1">
                            <span className="flex items-center gap-1.5 min-w-0 text-[10px] uppercase tracking-wide font-medium text-[var(--text-secondary)]">
                              <IssueFoldButton issueId={issue.id} folded={isFolded} onToggle={() => toggleFolded(issue.id)} />
                              {issue.priority !== undefined && (
                                <span className="normal-case font-mono text-[var(--accent-brown)]" title="Rank among this run's findings">
                                  #{issue.priority}
                                </span>
                              )}
                              {isFolded ? (
                                // Folded to one line: the title stands in for the category
                                <span
                                  data-testid={`issue-folded-title-${issue.id}`}
                                  className="truncate normal-case tracking-normal text-[11px] text-[var(--text-heading)]"
                                  title={issue.title || issue.diagnosis}
                                >
                                  {issue.title || issue.diagnosis || issue.category || 'Issue'}
                                </span>
                              ) : (
                                <span className="truncate">{issue.category || 'Issue'}</span>
                              )}
                              {issue.severity && (
                                <span className={`normal-case font-normal ${SEVERITY_CLASS[issue.severity] ?? ''}`}>· {issue.severity}</span>
                              )}
                              <RiskLabel issue={issue} />
                            </span>
                            {(() => {
                              const issuePendingCs = Object.values(changesets).filter(
                                c => c.issueId === issue.id && (c.status === 'pending' || c.status === 'partial')
                              ).length
                              if (issue.status !== 'in_discussion' && !threadRunning && issuePendingCs === 0) return null
                              return (
                                <button
                                  type="button"
                                  data-testid={`thread-indicator-${issue.id}`}
                                  onClick={e => {
                                    e.stopPropagation()
                                    openThread(issue.id)
                                  }}
                                  className="flex items-center gap-1 shrink-0 text-[9.5px] px-1.5 py-0.2 rounded normal-case bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] cursor-pointer"
                                  title="Open this issue's thread"
                                >
                                  {threadRunning && <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brown)] animate-pulse" />}
                                  <span>
                                    {issuePendingCs > 0
                                      ? `${issuePendingCs} pending`
                                      : 'in discussion'}
                                  </span>
                                </button>
                              )
                            })()}
                            {issue.status === 'affected' && (
                              <span className="flex items-center gap-1 shrink-0">
                                <span
                                  data-testid={`affected-badge-${issue.id}`}
                                  className="text-[9.5px] px-1.5 py-0.2 rounded bg-[color-mix(in_srgb,var(--accent-brown)_10%,transparent)] text-[var(--accent-brown)]"
                                >
                                  Affected
                                </span>
                                {issue.affectedByIssueId && activeRunId && (
                                  <button
                                    type="button"
                                    data-testid={`affected-link-${issue.id}`}
                                    onClick={e => {
                                      e.stopPropagation()
                                      openThread(issue.affectedByIssueId!)
                                    }}
                                    className="text-[9.5px] text-[var(--accent-brown)] hover:underline cursor-pointer"
                                    title="Open the thread whose edit changed this passage"
                                  >
                                    Changed by thread
                                  </button>
                                )}
                              </span>
                            )}
                            {!isPending && (
                              <div className="flex items-center gap-1">
                                <span
                                  className={`text-[9.5px] px-1.5 py-0.2 rounded capitalize ${
                                    issue.status === 'applied'
                                      ? 'bg-[color-mix(in_srgb,var(--accent-green)_10%,transparent)] text-[var(--accent-green)]'
                                      : issue.status === 'dismissed'
                                      ? 'bg-stone-500/10 text-stone-600'
                                      : 'bg-[color-mix(in_srgb,var(--accent-brown)_10%,transparent)] text-[var(--accent-brown)]'
                                  }`}
                                >
                                  {issue.status}
                                </span>
                                {issue.status === 'applied' && (
                                  <button
                                    type="button"
                                    data-testid={`mark-resolved-${issue.id}`}
                                    onClick={e => {
                                      e.stopPropagation()
                                      useReviewIssueStore.getState().resolveIssueWithNote(issue.id, 'Applied via thread')
                                    }}
                                    className="px-1.5 py-0.2 rounded text-[9.5px] bg-[color-mix(in_srgb,var(--accent-green)_15%,transparent)] text-[var(--accent-green)] hover:opacity-90 cursor-pointer"
                                    title="Mark this applied issue resolved"
                                  >
                                    Mark resolved?
                                  </button>
                                )}
                                {issue.status === 'resolved' &&
                                  activeRunId &&
                                  (Boolean(issue.metric) || /rep|tic|echo|style|ai_pattern|word/i.test(issue.category || '')) && (
                                    <button
                                      type="button"
                                      data-testid={`promote-known-tic-${issue.id}`}
                                      disabled={Boolean(promotingTicIds[issue.id])}
                                      onClick={e => {
                                        e.stopPropagation()
                                        void handlePromoteTic(issue)
                                      }}
                                      className="px-1.5 py-0.2 rounded text-[9.5px] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] disabled:opacity-40 cursor-pointer"
                                      title="Add this pattern to prompts/reviews/known-tics.md"
                                    >
                                      + Known tic
                                    </button>
                                  )}
                              </div>
                            )}
                          </div>

                          {/* A folded card is its header line alone */}
                          {!isFolded && (<>
                          {issue.title && (
                            <div className="text-[11px] font-medium text-[var(--text-heading)] line-clamp-1" title={issue.title}>
                              {issue.title}
                            </div>
                          )}

                          {/* Quote Snippet (hoverable full text preview); several locations get a navigator instead */}
                          {isMultiLocation(issue) ? (
                            <QueueCardLocations
                              issue={issue}
                              anchorIndex={issue.id === selectedIssueId ? selectedAnchorIndex : 0}
                              currentFilePath={currentFilePath}
                            />
                          ) : (
                          <div
                            data-testid={`quote-snippet-${issue.id}`}
                            data-quote-style={hasSuggestion(issue) ? 'struck' : 'plain'}
                            onMouseEnter={e => {
                              e.stopPropagation()
                              handleSnippetMouseEnter(e, hasSuggestion(issue) ? 'original' : 'quote', issue.exact_quote)
                            }}
                            onMouseLeave={handleSnippetMouseLeave}
                            className={`font-mono text-[10.5px] line-clamp-1 opacity-80 hover:opacity-100 transition-opacity cursor-pointer ${
                              hasSuggestion(issue) ? 'text-[var(--danger)] line-through' : 'text-[var(--text-secondary)]'
                            }`}
                          >
                            {issue.exact_quote}
                          </div>
                          )}

                          {/* Diagnosis / Description (hoverable full text preview) */}
                          <div
                            data-testid={`description-snippet-${issue.id}`}
                            onMouseEnter={e => {
                              e.stopPropagation()
                              handleSnippetMouseEnter(e, 'description', issue.diagnosis)
                            }}
                            onMouseLeave={handleSnippetMouseLeave}
                            className="text-[11px] text-[var(--text)] line-clamp-2 leading-relaxed hover:text-[var(--text-heading)] transition-colors cursor-pointer"
                          >
                            {issue.diagnosis}
                          </div>

                          {/* Passage / chapter issues describe the fix in prose instead of a replacement */}
                          {!issue.suggested_replacement && issue.suggestionNote && (
                            <div
                              data-testid={`suggestion-note-${issue.id}`}
                              className="text-[10.5px] text-[var(--text-accent)] line-clamp-2 leading-relaxed"
                              title={issue.suggestionNote}
                            >
                              {issue.suggestionNote}
                            </div>
                          )}

                          <SuggestionStatus issue={issue} writing={isWriting} />
                          {cut && <SuggestionReason issue={issue} />}

                          {/* Replacement Snippet (hoverable full text preview) */}
                          {canAcceptIssue(issue) && hasSuggestedReplacement(issue) && (
                          <div
                            data-testid={`replacement-snippet-${issue.id}`}
                            onMouseEnter={e => {
                              e.stopPropagation()
                              handleSnippetMouseEnter(e, 'replacement', issue.suggested_replacement)
                            }}
                            onMouseLeave={handleSnippetMouseLeave}
                            className="font-mono text-[10.5px] text-[var(--text-accent)] line-clamp-1 font-medium hover:opacity-100 transition-opacity cursor-pointer"
                          >
                            &rarr; {issue.suggested_replacement}
                          </div>
                          )}

                          {/* Source Citation Badge if present */}
                          {issue.source_ref && (() => {
                            const { filePath, lineHint } = parseSourceRef(issue.source_ref)
                            const label = `${filePath.split('/').pop() || filePath}${lineHint ? `:${lineHint}` : ''}`
                            return (
                              <div className="pt-0.5">
                                <button
                                  type="button"
                                  data-testid={`citation-badge-${issue.id}`}
                                  onClick={e => {
                                    e.stopPropagation()
                                    setActiveCitationSourceRef(issue.source_ref || null)
                                  }}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg-hover)] border border-[var(--border-subtle)] hover:border-[var(--accent-brown)] text-[var(--text-accent)] text-[10px] transition-colors cursor-pointer"
                                  title="Inspect cited source passage"
                                >
                                  <Search className="w-2.5 h-2.5 text-[var(--accent-brown)]" />
                                  <span className="font-mono truncate max-w-[150px]">Ref: [{label}]</span>
                                  <ExternalLink className="w-2 h-2 opacity-60" />
                                </button>
                              </div>
                            )
                          })()}

                          {/* Quick Actions */}
                          {isPending ? (
                            <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-[var(--border-subtle)]">
                              {canAcceptIssue(issue) ? <button
                                data-testid={`accept-issue-${issue.id}`}
                                onClick={e => {
                                  e.stopPropagation()
                                  handleAcceptIssue(issue)
                                }}
                                className="px-2 py-0.5 bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 rounded text-[10.5px] font-medium flex items-center gap-1 cursor-pointer"
                                title={cut ? 'Cut these words' : 'Accept suggestion'}
                              >
                                {cut ? <Scissors className="w-2.5 h-2.5" /> : <Check className="w-2.5 h-2.5" />}
                                <span>{cut ? 'Cut' : 'Accept'}</span>
                              </button> : (issue.kind ?? 'span') === 'span' && !isWriting && !mustDecide ? <button
                                data-testid={`write-suggestion-${issue.id}`}
                                onClick={e => {
                                  e.stopPropagation()
                                  handleWriteSuggestion(issue)
                                }}
                                className="px-2 py-0.5 bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--border)] rounded text-[10.5px] font-medium flex items-center gap-1 cursor-pointer"
                                title="Write a replacement for this passage"
                              >
                                <RefreshCw className="w-2.5 h-2.5" />
                                <span>Write suggestion</span>
                              </button> : null}
                              {activeRunId && issue.runId === activeRunId && (
                                <button
                                  data-testid={`discuss-issue-${issue.id}`}
                                  onClick={e => {
                                    e.stopPropagation()
                                    openThread(issue.id)
                                  }}
                                  className={mustDecide
                                    ? 'px-2 py-0.5 bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 rounded text-[10.5px] font-medium flex items-center gap-1 cursor-pointer'
                                    : 'px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] rounded text-[10.5px] flex items-center gap-1 cursor-pointer'}
                                  title="Talk this issue through in its own thread"
                                >
                                  <MessagesSquare className="w-2.5 h-2.5" />
                                  <span>Discuss</span>
                                </button>
                              )}
                              <button
                                data-testid={`dismiss-issue-${issue.id}`}
                                onClick={e => {
                                  e.stopPropagation()
                                  resolveIssue(issue.id, 'dismissed')
                                  if (selectedIssueId === issue.id) setSelectedIssueId(null)
                                  const liveEditor = editor || (typeof window !== 'undefined' ? (window as any).__marginEditor : null)
                                  liveEditor?.commands.syncReviewDecorations?.()
                                }}
                                className="px-1.5 py-0.5 text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] rounded text-[10.5px] cursor-pointer"
                                title="Dismiss issue"
                              >
                                Dismiss
                              </button>
                            </div>
                          ) : issue.status === 'applied' ? (
                            <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-[var(--border-subtle)]">
                              <button
                                data-testid={`revert-issue-${issue.id}`}
                                onClick={e => {
                                  e.stopPropagation()
                                  handleRevertIssue(issue)
                                }}
                                className="px-2 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] rounded text-[10.5px] font-medium flex items-center gap-1 cursor-pointer"
                                title="Revert to original text"
                              >
                                <RotateCcw className="w-2.5 h-2.5" />
                                <span>Revert</span>
                              </button>
                            </div>
                          ) : issue.status === 'dismissed' ? (
                            <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-[var(--border-subtle)]">
                              <button
                                data-testid={`reopen-issue-${issue.id}`}
                                onClick={e => {
                                  e.stopPropagation()
                                  resolveIssue(issue.id, 'pending')
                                  if (selectedIssueId === issue.id) setSelectedIssueId(null)
                                  const liveEditor = editor || (typeof window !== 'undefined' ? (window as any).__marginEditor : null)
                                  liveEditor?.commands.syncReviewDecorations?.()
                                  toast.info('Review reopened.')
                                }}
                                className="px-1.5 py-0.5 text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] rounded text-[10.5px] cursor-pointer"
                                title="Reopen review"
                              >
                                Reopen
                              </button>
                              {canAcceptIssue(issue) && <button
                                data-testid={`accept-issue-${issue.id}`}
                                onClick={e => {
                                  e.stopPropagation()
                                  handleAcceptIssue(issue)
                                }}
                                className="px-2 py-0.5 bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 rounded text-[10.5px] font-medium flex items-center gap-1 cursor-pointer"
                                title={cut ? 'Cut these words' : 'Accept suggestion'}
                              >
                                {cut ? <Scissors className="w-2.5 h-2.5" /> : <Check className="w-2.5 h-2.5" />}
                                <span>{cut ? 'Cut' : 'Accept'}</span>
                              </button>}
                            </div>
                          ) : null}
                          </>)}
                        </div>
                      )
                    }),
                    ])}
                  </div>
                )}
              </div>
            )
          })}
          <ReviewHeldList />
        </div>
      )}

      {activeRunId && <ReviewSelectionRouter />}

      {/* Floating Hover Tooltip for Deleted or Replacement Text */}
      {hoveredSnippet && typeof document !== 'undefined' && createPortal(
        <div
          ref={popupRef}
          data-testid="snippet-hover-popup"
          onMouseDown={e => e.stopPropagation()}
          onMouseEnter={() => {
            if (leaveTimerRef.current) {
              clearTimeout(leaveTimerRef.current)
              leaveTimerRef.current = null
            }
          }}
          onMouseLeave={handleSnippetMouseLeave}
          style={(() => {
            const popupWidth = 320
            const hasRoomLeft = typeof window !== 'undefined' ? hoveredSnippet.rect.left >= popupWidth + 24 : true

            if (hasRoomLeft) {
              const left = hoveredSnippet.rect.left - popupWidth - 12
              const top = typeof window !== 'undefined'
                ? Math.max(12, Math.min(hoveredSnippet.rect.top - 6, window.innerHeight - 230))
                : 100
              return {
                position: 'fixed',
                left: `${left}px`,
                top: `${top}px`,
                width: `${popupWidth}px`,
                zIndex: 10000,
              }
            }

            const maxLeft = typeof window !== 'undefined' ? window.innerWidth - popupWidth - 12 : 800
            const left = Math.max(12, Math.min(hoveredSnippet.rect.left, maxLeft))
            const fitsBelow = typeof window !== 'undefined' ? hoveredSnippet.rect.bottom + 210 <= window.innerHeight : true
            const top = fitsBelow ? hoveredSnippet.rect.bottom + 4 : undefined
            const bottom = !fitsBelow && typeof window !== 'undefined' ? window.innerHeight - hoveredSnippet.rect.top + 4 : undefined
            return {
              position: 'fixed',
              left: `${left}px`,
              top: top !== undefined ? `${top}px` : undefined,
              bottom: bottom !== undefined ? `${bottom}px` : undefined,
              width: `${popupWidth}px`,
              zIndex: 10000,
            }
          })()}
          className="bg-[var(--bg-elevated)] border border-[var(--border)] rounded-[8px] shadow-[0_8px_24px_rgba(0,0,0,0.16)] p-2.5 flex flex-col gap-1.5 animate-scale-in text-xs font-sans select-none pointer-events-auto"
        >
          <div className="flex items-center justify-between gap-1 pb-1 border-b border-[var(--border-subtle)]">
            <span
              className={`text-[9.5px] uppercase tracking-wide font-semibold ${
                hoveredSnippet.type === 'original'
                  ? 'text-[var(--danger)]'
                  : hoveredSnippet.type === 'replacement'
                  ? 'text-[var(--text-accent)]'
                  : 'text-[var(--text-heading)]'
              }`}
            >
              {hoveredSnippet.type === 'original'
                ? 'Original Text'
                : hoveredSnippet.type === 'quote'
                ? 'Quoted Text'
                : hoveredSnippet.type === 'replacement'
                ? 'Suggested Replacement'
                : 'Issue Description'}
            </span>
            <span className="text-[10px] text-[var(--text-muted)]">
              {hoveredSnippet.text.length} chars
            </span>
          </div>
          <div
            className={`leading-relaxed p-2 bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[5px] max-h-[180px] overflow-y-auto select-text break-words whitespace-pre-wrap overscroll-contain ${
              hoveredSnippet.type === 'original'
                ? 'font-mono text-[11px] text-[var(--danger)] line-through opacity-90'
                : hoveredSnippet.type === 'quote'
                ? 'font-mono text-[11px] text-[var(--text)]'
                : hoveredSnippet.type === 'replacement'
                ? 'font-mono text-[11px] text-[var(--text-accent)] font-medium'
                : 'font-sans text-[11.5px] text-[var(--text)]'
            }`}
          >
            {hoveredSnippet.text}
          </div>
        </div>,
        document.body
      )}

      {/* Clear Triage Queue Application Modal */}
      <ClearQueueModal
        isOpen={showClearModal}
        onClose={() => setShowClearModal(false)}
        onConfirm={() => {
          clearAllIssues()
          const liveEditor = editor || (typeof window !== 'undefined' ? (window as any).__marginEditor : null)
          liveEditor?.commands.syncReviewDecorations?.()
          setShowClearModal(false)
          toast.success('Triage queue cleared.')
        }}
        totalCount={issues.length}
        pendingCount={pendingCount}
      />

      {/* Source Citation Preview Modal */}
      <CitationPreviewModal
        isOpen={Boolean(activeCitationSourceRef)}
        onClose={() => setActiveCitationSourceRef(null)}
        sourceRef={activeCitationSourceRef}
      />
    </div>
  )
}
