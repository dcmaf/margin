import { useState, useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from '@tiptap/core'
import {
  Check,
  RefreshCw,
  X,
  AlertCircle,
  GripHorizontal,
  ArrowUp,
  Activity,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Scissors,
  Search,
  ExternalLink,
} from 'lucide-react'
import { RewriteIcon } from '../Editor/brandIcons'
import { AssistTelemetryModal, type AssistLogEntry } from '../AssistTelemetryModal'
import { immediateIssueLog, pickIssueLog } from '../../lib/issueTelemetry'
import { isConflictIssue, isMultiLocation, issueLocations, locationProgress, progressText, rightAnchorIndex, stepLocation } from '../../lib/issueLocations'
import { editIssueLocation, goToIssueLocation, resolveLocationRange, resolvePrimaryRange, scrollRangeIntoView } from '../../lib/issueNavigation'
import { ConflictChoice, IssueLocationList, LocationNavigator } from './IssueLocations'
import { recountIssue, WRITE_SUGGESTION_TIMEOUT_MS } from '../../lib/reviewApi'
import { flushActiveFile } from '../../lib/saveFile'
import { acceptLocationSuggestion, suggestForLocation } from '../../lib/locationSuggest'
import { CitationPreviewModal, parseSourceRef } from './CitationPreviewModal'
import { useReviewIssueStore, type ReviewIssue, type SuggestionVersion } from '../../stores/reviewIssueStore'
import { useEditorStore, type FileEntry } from '../../stores/editorStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { API_BASE } from '../../lib/api'
import { toast } from '../../stores/toastStore'
import { resolveIssueAnchor } from '../../lib/anchorResolver'
import { canAcceptIssue, hasSuggestedReplacement, hasSuggestion, isCut, issueFromApi } from '../../lib/reviewIssueMigration'
import { SuggestionReason, SuggestionStatus } from './SuggestionStatus'
import { RiskLabel } from './RiskLabel'
import { getSurroundingSnippet } from './reviewContextExtractor'
import { useThreadStore } from '../../stores/threadStore'
import { batchFixOf } from '../../stores/reviewFixesStore'
import { undoAppliedFix } from '../../lib/undoAppliedFix'

// Regenerate/refine weigh up to six options on large windows and may retry once without thinking
const REVISION_TIMEOUT_MS = 330000
// The refine box grows with the instruction up to this height, then scrolls
const REFINE_INPUT_MAX_HEIGHT = 160

function versionLabel(history: SuggestionVersion[], index: number): string {
  const version = history[index]
  const cut = version.action === 'cut' ? ' (a cut)' : ''
  if (version.source === 'refine') return version.guidance ? `Refined: ${version.guidance}` : 'Refined'
  if (version.source === 'regenerate') return 'Regenerated'
  if (version.source === 'alternative') {
    const rank = history.slice(0, index + 1).filter(v => v.source === 'alternative').length + 1
    return `Review's option ${rank}`
  }
  return history.some(v => v.source === 'alternative') ? `Review's pick${cut}` : `Original suggestion${cut}`
}

function getSurroundingContext(
  activeIssue: ReviewIssue,
  editor: Editor | null,
  openedFiles: FileEntry[],
  currentFilePath: string | null
): { precedingContext: string; followingContext: string } {
  let precedingContext = ''
  let followingContext = ''

  if (editor && !editor.isDestroyed && editor.state?.doc && activeIssue.range) {
    try {
      const { from, to } = activeIssue.range
      const doc = editor.state.doc
      const docSize = doc.content.size
      const startPos = Math.max(0, from - 800)
      const endPos = Math.min(docSize, to + 800)
      precedingContext = doc.textBetween(startPos, from, '\n\n')
      followingContext = doc.textBetween(to, endPos, '\n\n')
    } catch (e) {
      console.warn('Could not extract surrounding text from editor doc:', e)
    }
  }

  if (!precedingContext && !followingContext) {
    const activeFileNorm = (activeIssue.chapter || currentFilePath || '').replace(/\\/g, '/')
    const opened = openedFiles.find(f => {
      const fNorm = f.path.replace(/\\/g, '/')
      return fNorm === activeFileNorm || fNorm.endsWith(activeFileNorm) || activeFileNorm.endsWith(fNorm)
    })
    if (opened && activeIssue.exact_quote) {
      const idx = opened.content.indexOf(activeIssue.exact_quote)
      if (idx !== -1) {
        precedingContext = opened.content.slice(Math.max(0, idx - 800), idx)
        followingContext = opened.content.slice(
          idx + activeIssue.exact_quote.length,
          Math.min(opened.content.length, idx + activeIssue.exact_quote.length + 800)
        )
      }
    }
  }

  return { precedingContext, followingContext }
}

export interface ReviewPopoverProps {
  editor: Editor | null
}

export function ReviewPopover({ editor }: ReviewPopoverProps) {
  const selectedIssueId = useReviewIssueStore(s => s.selectedIssueId)
  const selectedAnchorIndex = useReviewIssueStore(s => s.selectedAnchorIndex)
  const setSelectedIssueId = useReviewIssueStore(s => s.setSelectedIssueId)
  const issues = useReviewIssueStore(s => s.issues)
  const reviewAuthorGoal = useReviewIssueStore(s => s.reviewAuthorGoal)
  const reviewContextFiles = useReviewIssueStore(s => s.reviewContextFiles)
  const reviewReferenceChapters = useReviewIssueStore(s => s.reviewReferenceChapters)
  const reviewLogId = useReviewIssueStore(s => s.reviewLogId)
  const reviewSessionId = useReviewIssueStore(s => s.reviewSessionId)
  const lastReviewTelemetryLog = useReviewIssueStore(s => s.lastReviewTelemetryLog)
  const currentFilePath = useEditorStore(s => s.currentFilePath)
  const openedFiles = useEditorStore(s => s.openedFiles)
  const mode = useEditorStore(s => s.mode)

  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null)
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number } | null>(null)
  const isDraggingRef = useRef(false)
  const dragStartRef = useRef<{ mouseX: number; mouseY: number; initialLeft: number; initialTop: number }>({
    mouseX: 0,
    mouseY: 0,
    initialLeft: 0,
    initialTop: 0,
  })

  const [isRefining, setIsRefining] = useState(false)
  const [refineInstruction, setRefineInstruction] = useState('')
  const [isTelemetryModalOpen, setIsTelemetryModalOpen] = useState(false)
  const [isCitationModalOpen, setIsCitationModalOpen] = useState(false)

  const activeIssue = issues.find(i => i.id === selectedIssueId)
  // Regenerate/Refine requests are tracked per issue, so selecting another issue shows its own suggestion
  const revisionStatus = useReviewIssueStore(s => (activeIssue ? s.revisionStatus[activeIssue.id] : undefined))
  const isRegenerating = revisionStatus === 'regenerate'
  const isRefiningLoading = revisionStatus === 'refine'
  // The review is still on its way to this issue's first suggestion
  const isWriting = revisionStatus === 'write'
  const isBusy = isRegenerating || isRefiningLoading || isWriting
  // Read when a request finishes, to tell whether its issue is still the one on screen
  const selectedIssueIdRef = useRef(selectedIssueId)
  selectedIssueIdRef.current = selectedIssueId

  // "Write suggestion" in the panel selects the issue and asks for the same flow as Regenerate
  const writeRequestId = useReviewIssueStore(s => s.writeRequestId)
  const regenerateRef = useRef<(() => Promise<void>) | null>(null)

  const hasCoords = coords !== null
  useEffect(() => {
    if (!writeRequestId || !hasCoords || activeIssue?.id !== writeRequestId) return
    useReviewIssueStore.getState().setWriteRequestId(null)
    void regenerateRef.current?.()
  }, [writeRequestId, hasCoords, activeIssue?.id])

  const setRevisionInFlight = (issueId: string, kind: 'regenerate' | 'refine') =>
    useReviewIssueStore.getState().setRevisionStatus(issueId, kind)

  // A result that lands while its dialog is closed stays marked on the highlight until it is opened
  const finishRevision = (issueId: string, succeeded: boolean) =>
    useReviewIssueStore
      .getState()
      .setRevisionStatus(issueId, succeeded && selectedIssueIdRef.current !== issueId ? 'ready' : null)

  const [currentIssueTelemetryLog, setCurrentIssueTelemetryLog] = useState<AssistLogEntry | null>(
    () => activeIssue?.lastTelemetryLog || null
  )
  const [fallbackTelemetryLog, setFallbackTelemetryLog] = useState<AssistLogEntry | null>(null)
  const [isLoadingTelemetry, setIsLoadingTelemetry] = useState(false)
  const [isRecounting, setIsRecounting] = useState(false)
  const [suggestingLocation, setSuggestingLocation] = useState<{ issueId: string; index: number } | null>(null)
  const refineInputRef = useRef<HTMLTextAreaElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const lastPositionedIssueIdRef = useRef<string | null>(null)
  const scrolledLocationKeyRef = useRef<string | null>(null)

  // Reset manual drag offset, refine state, and telemetry modal whenever the active issue changes
  useEffect(() => {
    setDragOffset(null)
    setIsRefining(false)
    setRefineInstruction('')
    setIsTelemetryModalOpen(false)
    setIsCitationModalOpen(false)
    setCurrentIssueTelemetryLog(activeIssue?.lastTelemetryLog || null)
    setFallbackTelemetryLog(null)
  }, [selectedIssueId])

  // Alt+↓ / Alt+↑ (Option on a Mac) step through a multi-location issue's locations
  useEffect(() => {
    if (mode !== 'review' || !selectedIssueId) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return
      const review = useReviewIssueStore.getState()
      const issue = review.issues.find(i => i.id === review.selectedIssueId)
      if (!issue || !isMultiLocation(issue)) return
      const locations = issueLocations(issue, useEditorStore.getState().currentFilePath)
      const next = stepLocation(locations, review.selectedAnchorIndex, e.key === 'ArrowDown' ? 1 : -1)
      if (!next) return
      e.preventDefault()
      void goToIssueLocation(issue, next.index)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mode, selectedIssueId])

  // Grow the refine box to fit the instruction as it wraps
  useEffect(() => {
    const el = refineInputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, REFINE_INPUT_MAX_HEIGHT)}px`
    el.style.overflowY = el.scrollHeight > REFINE_INPUT_MAX_HEIGHT ? 'auto' : 'hidden'
  }, [refineInstruction, isRefining])

  // Compute position relative to the highlight decoration in the editor DOM
  useEffect(() => {
    if (mode !== 'review' || !editor || !selectedIssueId || !activeIssue) {
      lastPositionedIssueIdRef.current = null
      setCoords(null)
      return
    }

    // A multi-location issue sits at the location the navigator is on
    const locationIndex = isMultiLocation(activeIssue) ? selectedAnchorIndex : 0
    const effectiveRange = isMultiLocation(activeIssue)
      ? resolveLocationRange(editor, activeIssue, locationIndex, currentFilePath)
      : resolvePrimaryRange(editor, activeIssue)

    if (!effectiveRange) {
      // If the user switched to a different unanchored/stale issue, clear stale coords
      // rather than showing it at the previous issue's screen position.
      if (lastPositionedIssueIdRef.current !== activeIssue.id) {
        lastPositionedIssueIdRef.current = null
        setCoords(null)
      }
      return
    }
    lastPositionedIssueIdRef.current = activeIssue.id

    if (locationIndex === 0 && !activeIssue.range && effectiveRange) {
      useReviewIssueStore.getState().updateIssueRange(activeIssue.id, effectiveRange)
    }
    // Moving to another location (or opening its file) brings it on screen once
    const locationKey = `${activeIssue.id}:${locationIndex}:${currentFilePath ?? ''}`
    const previousKey = scrolledLocationKeyRef.current
    if (previousKey !== locationKey) {
      scrolledLocationKeyRef.current = locationKey
      const steppedWithinIssue = Boolean(previousKey?.startsWith(`${activeIssue.id}:`))
      if (steppedWithinIssue || locationIndex > 0) scrollRangeIntoView(editor, effectiveRange)
    }

    const view = editor.view
    if (!view || !view.dom) return

    const updatePosition = () => {
      try {
        const fromPos = effectiveRange.from
        if (fromPos === undefined || fromPos === null) return
        const coordsAtPos = view.coordsAtPos(fromPos)
        if (!coordsAtPos) return

        const toPos = effectiveRange.to ?? fromPos
        let toCoords = coordsAtPos
        if (toPos > fromPos) {
          try {
            const c = view.coordsAtPos(toPos)
            if (c) toCoords = c
          } catch {
            // Keep coordsAtPos fallback
          }
        }

        const popoverEl = popoverRef.current
        const popoverHeight = popoverEl ? popoverEl.offsetHeight : 360
        const popoverWidth = popoverEl ? popoverEl.offsetWidth : 360

        const editorDom = view.dom
        const editorRect = editorDom.getBoundingClientRect()
        const viewportHeight = window.innerHeight
        const viewportWidth = window.innerWidth

        // Bound to visible editor window or viewport bottom
        const maxBottom = Math.min(viewportHeight - 16, editorRect.bottom - 16)
        const minTop = Math.max(16, editorRect.top + 8)

        // When placing below, place below the end of the highlight (toCoords) so the associated text is not obscured
        const anchorBottom = toCoords ? toCoords.bottom : coordsAtPos.bottom
        let top = anchorBottom + 8

        // If bottom overflows below editor window or viewport, flip above the highlight (coordsAtPos.top)
        if (top + popoverHeight > maxBottom) {
          const flippedTop = coordsAtPos.top - popoverHeight - 8
          if (flippedTop >= minTop) {
            top = flippedTop
          } else {
            // If neither fits completely, clamp so it stays inside visible window bounds
            top = Math.max(minTop, maxBottom - popoverHeight)
          }
        }

        // Horizontal positioning: clamp between editor bounds and viewport
        const maxRight = Math.min(viewportWidth - 16, editorRect.right - 16)
        const minLeft = Math.max(16, editorRect.left + 16)
        let left = coordsAtPos.left

        if (left + popoverWidth > maxRight) {
          left = maxRight - popoverWidth
        }
        if (left < minLeft) {
          left = minLeft
        }

        setCoords({ top, left })
      } catch (e) {
        console.warn('Error calculating popover position:', e)
      }
    }

    updatePosition()
    const rafId = requestAnimationFrame(updatePosition)

    window.addEventListener('resize', updatePosition)
    const scrollParent = view.dom.closest('.overflow-y-auto') || window
    scrollParent.addEventListener('scroll', updatePosition, { passive: true })

    return () => {
      cancelAnimationFrame(rafId)
      window.removeEventListener('resize', updatePosition)
      scrollParent.removeEventListener('scroll', updatePosition)
    }
  }, [
    mode,
    editor,
    selectedIssueId,
    activeIssue?.id,
    activeIssue?.range?.from,
    activeIssue?.range?.to,
    activeIssue?.prefix,
    activeIssue?.exact_quote,
    activeIssue?.suffix,
    activeIssue?.anchors,
    selectedAnchorIndex,
    currentFilePath,
  ])

  // Drag listeners
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    // Only drag with left click
    if (e.button !== 0 || !coords) return
    // Prevent drag initiation if clicking interactive elements inside the header
    if ((e.target as HTMLElement).closest('button, input, textarea')) return
    e.preventDefault()

    const currentLeft = dragOffset ? dragOffset.x : coords.left
    const currentTop = dragOffset ? dragOffset.y : coords.top

    isDraggingRef.current = true
    dragStartRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      initialLeft: currentLeft,
      initialTop: currentTop,
    }

    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!isDraggingRef.current) return
      const deltaX = moveEvent.clientX - dragStartRef.current.mouseX
      const deltaY = moveEvent.clientY - dragStartRef.current.mouseY

      const newLeft = Math.max(8, Math.min(window.innerWidth - 370, dragStartRef.current.initialLeft + deltaX))
      const newTop = Math.max(8, Math.min(window.innerHeight - 100, dragStartRef.current.initialTop + deltaY))

      setDragOffset({ x: newLeft, y: newTop })
    }

    const handleMouseUp = () => {
      isDraggingRef.current = false
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
  }, [coords, dragOffset])

  if (mode !== 'review' || !activeIssue || !coords) {
    return null
  }

  const isSpanIssue = (activeIssue.kind ?? 'span') === 'span'
  // A conflict whose first passage the author said is right: nothing to write for that passage
  const conflict = isConflictIssue(activeIssue)
  const rightIndex = conflict ? rightAnchorIndex(activeIssue) : null
  const canWriteSpan = (isSpanIssue || activeIssue.kind === 'passage') && rightIndex !== 0
  // Repetition and continuity point at several places: list them instead of one struck-out quote
  const multiLocation = isMultiLocation(activeIssue)
  const locations = multiLocation ? issueLocations(activeIssue, currentFilePath) : []
  const progress = multiLocation ? locationProgress(activeIssue, locations) : null
  const canMarkResolved = Boolean(progress?.done) && activeIssue.status !== 'resolved'
  // Margin's own counts can be redone exactly, with no model call
  const canRecount = activeIssue.origin === 'mechanical' && Boolean(activeIssue.runId) && activeIssue.status !== 'resolved'
  const handleRecount = async () => {
    const runId = activeIssue.runId
    if (!runId || isRecounting) return
    setIsRecounting(true)
    try {
      // The recount reads the saved chapter, so save the latest edits first
      await flushActiveFile(currentFilePath ?? undefined)
      const result = await recountIssue(runId, activeIssue.id, AbortSignal.timeout(15000))
      const review = useReviewIssueStore.getState()
      if (result.issue) review.applyRecount(result.issue)
      if (result.flagged) {
        toast.info(result.note)
      } else {
        review.resolveIssueWithNote(activeIssue.id, result.note)
        toast.success(`${result.note} Resolved.`)
      }
    } catch (e) {
      toast.error(e instanceof Error ? `Recount failed: ${e.message}` : 'Recount failed.')
    } finally {
      setIsRecounting(false)
    }
  }
  const suggestLocation = async (index: number) => {
    if (!editor || suggestingLocation) return
    const issueId = activeIssue.id
    setSuggestingLocation({ issueId, index })
    try {
      await suggestForLocation(editor, activeIssue, index)
    } catch (e) {
      toast.error(e instanceof Error ? `Suggestion failed: ${e.message}` : 'Suggestion failed.')
    } finally {
      setSuggestingLocation(null)
    }
  }
  const acceptLocation = (index: number) => {
    if (!editor) return
    const fresh = useReviewIssueStore.getState().issues.find(i => i.id === activeIssue.id)
    if (!fresh || !acceptLocationSuggestion(editor, fresh, index)) {
      toast.error('That passage has changed since the suggestion was written. Suggest again.')
    }
  }
  const markLocationsResolved = () => {
    const parts = [progress?.edited ? `${progress.edited} edited` : '', progress?.kept ? `${progress.kept} kept` : ''].filter(Boolean)
    useReviewIssueStore.getState().resolveIssueWithNote(activeIssue.id, `Worked through its locations${parts.length ? `: ${parts.join(', ')}` : ''}.`)
  }
  const stepIssueLocation = (delta: number) => {
    const next = stepLocation(locations, selectedAnchorIndex, delta)
    if (next) void goToIssueLocation(activeIssue, next.index)
  }

  const renderedLeft = dragOffset ? dragOffset.x : coords.left
  const renderedTop = dragOffset ? dragOffset.y : coords.top
  const isStale = activeIssue.status === 'stale'
  // Nothing to accept until a replacement is written; the Regenerate button then reads "Write suggestion"
  const canAccept = canAcceptIssue(activeIssue)
  // Struck through only when a replacement would take its place, or when it is to be cut
  const quoteStruck = hasSuggestion(activeIssue)
  const cut = isCut(activeIssue)
  const mustDecide = activeIssue.suggestionAction === 'discuss'
  const showSuggestion = cut || isBusy || (mustDecide ? false : isSpanIssue || hasSuggestedReplacement(activeIssue))
  const { beforeText: beforeSnippet, afterText: afterSnippet } = getSurroundingSnippet(
    activeIssue,
    editor,
    openedFiles,
    currentFilePath
  )

  const handleAccept = () => {
    if (!editor || !canAccept) return
    const wasApplied = activeIssue.status === 'applied'
    if (!activeIssue.range) {
      const resolved = resolvePrimaryRange(editor, activeIssue)
      if (resolved) {
        useReviewIssueStore.getState().updateIssueRange(activeIssue.id, resolved)
      }
    }
    const applied = editor.commands.applyReviewIssue(activeIssue.id)
    if (applied) {
      toast.success(cut ? 'Passage cut.' : wasApplied ? 'Replacement updated.' : 'Suggestion applied.')
      setSelectedIssueId(null)
      editor.commands.syncReviewDecorations?.()
    } else {
      toast.error('Could not apply suggestion automatically to edited text.')
    }
  }

  const handleRevert = () => {
    if (!editor) return
    const batchFix = batchFixOf(activeIssue.id)
    if (batchFix) {
      setSelectedIssueId(null)
      void undoAppliedFix(batchFix)
      return
    }
    const reverted = editor.commands.revertReviewIssue(activeIssue.id)
    if (reverted) {
      toast.info('Reverted to original text.')
      setSelectedIssueId(null)
      editor.commands.syncReviewDecorations?.()
    } else {
      toast.error('Could not revert suggestion automatically.')
    }
  }

  const handleReopen = () => {
    useReviewIssueStore.getState().resolveIssue(activeIssue.id, 'pending')
    editor?.commands.syncReviewDecorations?.()
    toast.info('Review reopened.')
  }

  // Threads belong to a saved run (design 5.3): span issues get "Discuss ›", the rest lead with it
  const canDiscuss = Boolean(activeIssue.runId)
  const discussFirst = canDiscuss && (mustDecide || (activeIssue.kind ?? 'span') !== 'span')
  const handleDiscuss = () => {
    useThreadStore.getState().openThread(activeIssue.id)
    setSelectedIssueId(null)
  }
  const discussButton = (primary: boolean) => (
    <button
      type="button"
      data-testid="review-discuss-button"
      onMouseDown={e => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onClick={handleDiscuss}
      className={primary
        ? 'flex items-center gap-1 px-2.5 py-1 bg-[var(--text-accent)] hover:opacity-90 text-[var(--text-inverse)] rounded-[5px] font-medium transition-all cursor-pointer active:scale-[0.95]'
        : 'flex items-center gap-1 px-2 py-1 bg-[var(--bg-hover)] hover:bg-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] rounded-[5px] transition-all cursor-pointer'}
      title="Talk this issue through in its own thread"
    >
      <span className="whitespace-nowrap">Discuss ›</span>
    </button>
  )

  const handleDismiss = () => {
    if (!editor) return
    editor.commands.dismissReviewIssue(activeIssue.id)
    setSelectedIssueId(null)
    editor.commands.syncReviewDecorations?.()
  }

  // Only ever this issue's own log: its Regenerate / Refine call, its computed count, or its run
  const activeTelemetryLog: AssistLogEntry | null = activeIssue
    ? immediateIssueLog(activeIssue, currentIssueTelemetryLog || activeIssue.lastTelemetryLog || fallbackTelemetryLog, lastReviewTelemetryLog)
    : null
  const hasTelemetry = Boolean(activeTelemetryLog || reviewLogId || activeIssue?.runId)

  const handleOpenTelemetry = async () => {
    // 1. Direct hit: we already have this issue's log
    if (activeTelemetryLog) {
      setIsTelemetryModalOpen(true)
      return
    }

    // 2. Fetch logs from the backend and find this issue's revision log, else its run's log
    setIsLoadingTelemetry(true)
    try {
      const res = await fetch(`${API_BASE}/api/assist/simple/logs`, {
        signal: AbortSignal.timeout(10000),
      })
      if (res.ok) {
        const logs: AssistLogEntry[] = await res.json()
        const found = pickIssueLog(activeIssue, logs, reviewLogId)
        if (found) {
          setFallbackTelemetryLog(found)
          setIsTelemetryModalOpen(true)
          return
        }
      }
    } catch (e) {
      console.warn('Failed to load telemetry log from backend:', e)
    } finally {
      setIsLoadingTelemetry(false)
    }

    toast.info('No telemetry recorded yet. Run Regenerate or Refine first.')
  }

  // Each suggestion may cover different words, so move the highlight to the current one's span
  const reanchor = () => {
    const issue = useReviewIssueStore.getState().issues.find(i => i.id === activeIssue.id)
    if (!issue || !editor || editor.isDestroyed) return
    useReviewIssueStore
      .getState()
      .updateIssueRange(issue.id, resolveIssueAnchor(editor, issue.prefix, issue.exact_quote, issue.suffix))
    editor.commands.syncReviewDecorations?.()
  }

  const applyRevision = (data: any, source: SuggestionVersion['source'], guidance?: string) => {
    const hasSpan = typeof data.exact_quote === 'string' && data.exact_quote
    useReviewIssueStore.getState().addSuggestionVersion(
      activeIssue.id,
      {
        suggested_replacement: data.suggested_replacement,
        prefix: hasSpan ? data.prefix ?? '' : activeIssue.prefix,
        exact_quote: hasSpan ? data.exact_quote : activeIssue.exact_quote,
        suffix: hasSpan ? data.suffix ?? '' : activeIssue.suffix,
        source,
        ...(guidance ? { guidance } : {}),
      },
      data.log || null
    )
    if (hasSpan) reanchor()
  }

  const history = activeIssue.history ?? []
  const historyIndex = Math.min(activeIssue.historyIndex ?? history.length - 1, history.length - 1)
  // An applied suggestion is already in the text, so switching would lose its anchor
  const canBrowseHistory = history.length > 1 && activeIssue.status !== 'applied'

  const handleSelectVersion = (index: number) => {
    if (index < 0 || index >= history.length || index === historyIndex) return
    useReviewIssueStore.getState().selectSuggestionVersion(activeIssue.id, index)
    reanchor()
  }

  // The request may finish after another issue is selected; its log belongs to the issue it ran for
  const showRevisionLog = (issueId: string, log: AssistLogEntry | null | undefined) => {
    if (!log || selectedIssueIdRef.current !== issueId) return
    setCurrentIssueTelemetryLog(log)
    setFallbackTelemetryLog(log)
  }

  /** Takes the saved issue that came back with its first suggestion, or with why there is none. */
  const takeWritten = (issueId: string, raw: unknown) => {
    const written = raw ? issueFromApi(raw, { fallbackRunId: activeIssue.runId }) : null
    if (written) useReviewIssueStore.getState().finishWriting(issueId, written)
  }

  const handleRegenerate = async () => {
    const issueId = activeIssue.id
    // A saved finding's first suggestion can be a cut or a question. Once it was "discuss", the
    // author asking anyway wants wording.
    const isFirst = Boolean(activeIssue.runId) && !quoteStruck && !mustDecide
    setRevisionInFlight(issueId, 'regenerate')
    let succeeded = false
    const { precedingContext, followingContext } = getSurroundingContext(
      activeIssue,
      editor,
      openedFiles,
      currentFilePath
    )

    try {
      if (isFirst) {
        // It is written from the saved run and the saved chapter
        await flushActiveFile(currentFilePath ?? undefined)
        await useReviewIssueStore.getState().flushIssuePatches()
      }
      const res = await fetch(`${API_BASE}/api/assist/review/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(isFirst ? WRITE_SUGGESTION_TIMEOUT_MS : REVISION_TIMEOUT_MS),
        body: JSON.stringify({
          ...(isFirst ? { run_id: activeIssue.runId, issue_id: issueId } : {}),
          active_file: activeIssue.chapter || currentFilePath,
          quote: activeIssue.exact_quote,
          diagnosis: activeIssue.diagnosis,
          prefix: activeIssue.prefix,
          suffix: activeIssue.suffix,
          previous_replacement: activeIssue.suggested_replacement,
          preceding_context: precedingContext,
          following_context: followingContext,
          author_goal: reviewAuthorGoal || undefined,
          context_files: reviewContextFiles || [],
          reference_chapters: reviewReferenceChapters || [],
          category: activeIssue.category,
          session_id: reviewSessionId || undefined,
          // The selected harness writes the revision unless the MCP bridge sends it to the endpoint
          harness: useSettingsStore.getState().settings?.default_harness || undefined,
        }),
      })

      if (!res.ok) {
        let errDetail = 'Failed to regenerate suggestion'
        try {
          const data = await res.json()
          showRevisionLog(issueId, data?.log)
          takeWritten(issueId, data?.issue)
          if (data?.detail) errDetail = data.detail
        } catch { /* ignore */ }
        throw new Error(errDetail)
      }

      const data = await res.json()
      if (data?.issue) {
        showRevisionLog(issueId, data.log)
        takeWritten(issueId, data.issue)
        toast.success(data.issue.suggestion_action === 'discuss' ? 'This one needs a decision first.' : 'Suggestion written.')
        succeeded = true
      } else if (data?.suggested_replacement) {
        showRevisionLog(issueId, data.log)
        applyRevision(data, 'regenerate')
        toast.success('Alternative generated.')
        succeeded = true
      }
    } catch (err: any) {
      toast.error(err.message || 'Regeneration failed')
    } finally {
      finishRevision(issueId, succeeded)
    }
  }

  // Set during render because handleRegenerate only exists past the early returns above, where a
  // hook (the previous useLayoutEffect) changed the hook count between renders and crashed React.
  // The write-request effect only fires once coords exist, so this line has run by then.
  // TODO: split the popover body into its own component so this can be an ordinary effect.
  // eslint-disable-next-line react-hooks/refs
  regenerateRef.current = handleRegenerate

  const handleRefineSubmit = async () => {
    if (!activeIssue || !refineInstruction.trim() || isRefiningLoading) return
    const issueId = activeIssue.id
    const guidance = refineInstruction.trim()
    setRevisionInFlight(issueId, 'refine')
    let succeeded = false

    const { precedingContext, followingContext } = getSurroundingContext(
      activeIssue,
      editor,
      openedFiles,
      currentFilePath
    )

    try {
      const res = await fetch(`${API_BASE}/api/assist/review/refine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(REVISION_TIMEOUT_MS),
        body: JSON.stringify({
          active_file: activeIssue.chapter || currentFilePath,
          quote: activeIssue.exact_quote,
          diagnosis: activeIssue.diagnosis,
          prefix: activeIssue.prefix,
          suffix: activeIssue.suffix,
          previous_replacement: activeIssue.suggested_replacement,
          user_guidance: guidance,
          preceding_context: precedingContext,
          following_context: followingContext,
          author_goal: reviewAuthorGoal || undefined,
          context_files: reviewContextFiles || [],
          reference_chapters: reviewReferenceChapters || [],
          category: activeIssue.category,
          session_id: reviewSessionId || undefined,
          // The selected harness writes the revision unless the MCP bridge sends it to the endpoint
          harness: useSettingsStore.getState().settings?.default_harness || undefined,
        }),
      })

      if (!res.ok) {
        let errDetail = 'Failed to refine suggestion'
        try {
          const data = await res.json()
          showRevisionLog(issueId, data?.log)
          if (data?.detail) errDetail = data.detail
        } catch { /* ignore */ }
        throw new Error(errDetail)
      }

      const data = await res.json()
      if (data?.suggested_replacement) {
        showRevisionLog(issueId, data.log)
        applyRevision(data, 'refine', guidance)
        toast.success('Suggestion refined.')
        succeeded = true
        // Leave another issue's refine box alone if the user has moved on
        if (selectedIssueIdRef.current === issueId) {
          setIsRefining(false)
          setRefineInstruction('')
        }
      }
    } catch (err: any) {
      toast.error(err.message || 'Refinement failed')
    } finally {
      finishRevision(issueId, succeeded)
    }
  }

  const categoryColorClass = (() => {
    switch (activeIssue.category?.toLowerCase()) {
      case 'continuity':
        return 'bg-blue-500/10 text-blue-600 border-blue-500/20 dark:text-blue-400'
      case 'character':
        return 'bg-purple-500/10 text-purple-600 border-purple-500/20 dark:text-purple-400'
      case 'style':
        return 'bg-amber-500/10 text-amber-600 border-amber-500/20 dark:text-amber-400'
      case 'pacing':
        return 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20 dark:text-emerald-400'
      default:
        return 'bg-stone-500/10 text-stone-600 border-stone-500/20 dark:text-stone-400'
    }
  })()

  const popoverNode = (
    <div
      ref={popoverRef}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      style={{
        position: 'fixed',
        top: `${renderedTop}px`,
        left: `${renderedLeft}px`,
        zIndex: 50,
      }}
      data-testid="review-popover"
      className="w-[360px] max-h-[85vh] bg-[var(--bg-elevated)] border border-[var(--border)] rounded-[10px] shadow-[0_8px_24px_rgba(0,0,0,0.12)] p-3 flex flex-col gap-2.5 animate-scale-in text-xs font-sans select-none"
    >
      {/* Header & Drag Handle */}
      <div
        onMouseDown={handleMouseDown}
        className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2 cursor-grab active:cursor-grabbing select-none"
        title="Drag to reposition popover"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <GripHorizontal className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 opacity-70" />
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-medium tracking-wide uppercase border ${categoryColorClass}`}
          >
            {activeIssue.category || 'Review'}
          </span>
          <RiskLabel issue={activeIssue} />
          {isStale && (
            <span className="px-1.5 py-0.2 rounded text-[9.5px] font-medium bg-[color-mix(in_srgb,var(--accent-brown)_10%,transparent)] text-[var(--accent-brown)] border border-[color-mix(in_srgb,var(--accent-brown)_20%,transparent)]">
              Stale
            </span>
          )}
          {!isStale && activeIssue.status === 'applied' && (
            <span className="px-1.5 py-0.2 rounded text-[9.5px] font-medium bg-[color-mix(in_srgb,var(--accent-green)_10%,transparent)] text-[var(--accent-green)] border border-[color-mix(in_srgb,var(--accent-green)_20%,transparent)]">
              Applied
            </span>
          )}
          {!isStale && activeIssue.status === 'dismissed' && (
            <span className="px-1.5 py-0.2 rounded text-[9.5px] font-medium bg-stone-500/10 text-stone-600 border border-stone-500/20">
              Dismissed
            </span>
          )}
          {!isStale && activeIssue.status === 'resolved' && (
            <span className="px-1.5 py-0.2 rounded text-[9.5px] font-medium bg-[color-mix(in_srgb,var(--accent-green)_10%,transparent)] text-[var(--accent-green)] border border-[color-mix(in_srgb,var(--accent-green)_20%,transparent)]">
              Resolved
            </span>
          )}
          {!isStale && activeIssue.status === 'affected' && (
            <span className="px-1.5 py-0.2 rounded text-[9.5px] font-medium bg-[color-mix(in_srgb,var(--accent-brown)_10%,transparent)] text-[var(--accent-brown)] border border-[color-mix(in_srgb,var(--accent-brown)_20%,transparent)]">
              Affected
            </span>
          )}
          <span className="text-[11px] text-[var(--text-muted)] truncate">
            {activeIssue.chapter ? activeIssue.chapter.split('/').pop() : ''}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="review-telemetry-button"
            onMouseDown={e => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={e => {
              e.stopPropagation()
              handleOpenTelemetry()
            }}
            disabled={!hasTelemetry || isLoadingTelemetry}
            className={`p-1 rounded transition-colors ${
              hasTelemetry
                ? 'text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer'
                : 'text-[var(--text-muted)] opacity-30 cursor-not-allowed'
            }`}
            title={
              activeTelemetryLog?.mode === 'review_computed'
                ? 'View how Margin counted this (no model call)'
                : activeTelemetryLog?.mode === 'review_suggest'
                  ? 'View telemetry for the call that wrote this suggestion'
                : activeTelemetryLog?.mode === 'review_refine' || activeTelemetryLog?.mode === 'review_regenerate'
                  ? 'View telemetry for last regenerate or refine'
                  : hasTelemetry
                    ? 'View telemetry for the review run that found this'
                    : 'No telemetry available yet. Run Regenerate or Refine first.'
            }
            aria-label="View telemetry"
          >
            {isLoadingTelemetry ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Activity className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            onMouseDown={e => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={e => {
              e.stopPropagation()
              setSelectedIssueId(null)
            }}
            className="text-[var(--text-secondary)] hover:text-[var(--text-heading)] p-1 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
            title="Close popover"
            aria-label="Close"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {multiLocation && (
        <div className="flex items-center justify-between gap-2 -mt-1 select-none">
          <span data-testid={`location-progress-${activeIssue.id}`} className="text-[10.5px] text-[var(--text-muted)] min-w-0">
            {progress ? progressText(progress) : `${locations.length} locations`}
            {canMarkResolved && (
              <button
                type="button"
                data-testid={`location-resolve-${activeIssue.id}`}
                onMouseDown={e => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={e => {
                  e.stopPropagation()
                  markLocationsResolved()
                }}
                className="ml-1.5 px-1.5 py-0.5 rounded text-[9.5px] font-medium bg-[color-mix(in_srgb,var(--accent-green)_15%,transparent)] text-[var(--accent-green)] hover:opacity-90 cursor-pointer"
                title="Mark this issue resolved"
              >
                Mark resolved
              </button>
            )}
            {canRecount && (
              <button
                type="button"
                data-testid={`location-recount-${activeIssue.id}`}
                disabled={isRecounting}
                onMouseDown={e => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={e => {
                  e.stopPropagation()
                  void handleRecount()
                }}
                className="ml-1.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9.5px] font-medium border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                title="Count this again in the chapter as it is now (no model call)"
              >
                <RefreshCw className={`w-2.5 h-2.5 ${isRecounting ? 'animate-spin' : ''}`} />
                {isRecounting ? 'Counting…' : 'Recount'}
              </button>
            )}
          </span>
          <LocationNavigator
            issueId={activeIssue.id}
            locations={locations}
            anchorIndex={selectedAnchorIndex}
            onStep={stepIssueLocation}
          />
        </div>
      )}

      {/* Diagnosis */}
      <div className="text-[12px] text-[var(--text)] leading-relaxed flex items-start gap-1.5">
        <AlertCircle className={`w-3.5 h-3.5 shrink-0 ${isStale ? 'text-amber-500' : 'text-amber-500'} mt-0.5`} />
        <div>
          <span>{activeIssue.diagnosis}</span>
          {isStale && (
            <p className="mt-1 text-[10.5px] text-amber-600 dark:text-amber-400 italic">
              Referenced text was edited. Revert edit to restore original anchor, or apply manually.
            </p>
          )}
          {activeIssue.suggestionNote && (
            <p data-testid="review-suggestion-note" className="mt-1 text-[11px] text-[var(--text-accent)] leading-relaxed">
              {activeIssue.suggestionNote}
            </p>
          )}
        </div>
      </div>

      {!isBusy && <SuggestionStatus issue={activeIssue} writing={false} />}

      {/* Source Citation Badge */}
      {activeIssue.source_ref && (() => {
        const { filePath, lineHint } = parseSourceRef(activeIssue.source_ref)
        const label = `${filePath.split('/').pop() || filePath}${lineHint ? `:${lineHint}` : ''}`
        return (
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] select-none">
            <button
              type="button"
              data-testid="citation-badge-btn"
              onClick={e => {
                e.stopPropagation()
                setIsCitationModalOpen(true)
              }}
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] bg-[var(--bg-subtle)] border border-[var(--border-subtle)] hover:border-[var(--accent-brown)] text-[var(--text-accent)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              title="Inspect cited source passage"
            >
              <Search className="w-3 h-3 text-[var(--accent-brown)]" />
              <span className="font-mono text-[10.5px]">Ref: [{label}]</span>
              <ExternalLink className="w-2.5 h-2.5 opacity-60" />
            </button>
          </div>
        )
      })()}

      {multiLocation && conflict && activeIssue.status !== 'resolved' && (
        <ConflictChoice
          issueId={activeIssue.id}
          locations={locations}
          rightIndex={rightIndex}
          hasSuggestion={Boolean(activeIssue.suggested_replacement?.trim())}
          onChoose={index => useReviewIssueStore.getState().chooseRightLocation(activeIssue.id, index)}
        />
      )}

      {multiLocation && (
        <div className="bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[6px] p-1.5 max-h-[220px] overflow-y-auto overscroll-contain">
          <IssueLocationList
            issueId={activeIssue.id}
            locations={locations}
            anchorIndex={selectedAnchorIndex}
            onSelect={index => void goToIssueLocation(activeIssue, index)}
            onEdit={index => void editIssueLocation(activeIssue, index)}
            onKeep={(index, kept) => useReviewIssueStore.getState().setLocationKept(activeIssue.id, index, kept)}
            onSuggest={activeIssue.status === 'resolved' ? undefined : index => void suggestLocation(index)}
            onAcceptSuggestion={acceptLocation}
            onDismissSuggestion={index => useReviewIssueStore.getState().setLocationSuggestion(activeIssue.id, index, null)}
            suggestingIndex={suggestingLocation?.issueId === activeIssue.id ? suggestingLocation.index : null}
          />
        </div>
      )}

      {/* Diff Preview: one span and its replacement (multi-location issues show it only with a replacement) */}
      {(!multiLocation || canAccept) && (
      <div className="flex flex-col gap-2 bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[6px] p-2.5 font-mono text-[11px] leading-relaxed max-h-[220px] overflow-y-auto select-text">
        <div className="flex flex-col gap-1">
          <span className={`text-[9.5px] uppercase font-sans tracking-wide opacity-70 font-semibold select-none ${quoteStruck ? 'text-[var(--danger)]' : 'text-[var(--text-secondary)]'}`}>
            {cut ? (activeIssue.status === 'applied' ? 'Text Cut:' : 'Text to Cut:') : quoteStruck ? 'Original Text:' : 'Quoted Text:'}
          </span>
          <div className="break-words whitespace-pre-wrap leading-relaxed select-text">
            {beforeSnippet && (
              <span className="text-[var(--text-muted)] opacity-70 select-text font-normal font-sans">
                {beforeSnippet}
              </span>
            )}
            <span
              data-testid="review-quote-text"
              data-quote-style={quoteStruck ? 'struck' : 'plain'}
              className={`px-0.5 select-text font-medium ${quoteStruck ? 'text-[var(--danger)] line-through opacity-85' : 'text-[var(--text)]'}`}
            >
              {activeIssue.exact_quote}
            </span>
            {afterSnippet && (
              <span className="text-[var(--text-muted)] opacity-70 select-text font-normal font-sans">
                {afterSnippet}
              </span>
            )}
          </div>
        </div>
        {showSuggestion && (
        <div className="border-t border-[var(--border-subtle)] pt-1.5 flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <span className="text-[9.5px] uppercase font-sans tracking-wide text-[var(--text-accent)] opacity-70 font-semibold select-none">
              {cut ? 'Suggested Cut:' : 'Suggested Replacement:'}
            </span>
            {canBrowseHistory ? (
              <div data-testid="suggestion-history-nav" className="flex items-center gap-0.5 select-none font-sans">
                <button
                  type="button"
                  data-testid="suggestion-history-prev"
                  onMouseDown={e => {
                    e.preventDefault()
                    e.stopPropagation()
                  }}
                  onClick={() => handleSelectVersion(historyIndex - 1)}
                  disabled={historyIndex <= 0 || isBusy}
                  className="p-0.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                  title="Previous suggestion"
                  aria-label="Previous suggestion"
                >
                  <ChevronLeft className="w-3 h-3" />
                </button>
                <span
                  data-testid="suggestion-history-position"
                  className="text-[9.5px] text-[var(--text-muted)] tabular-nums min-w-[28px] text-center"
                >
                  {historyIndex + 1} / {history.length}
                </span>
                <button
                  type="button"
                  data-testid="suggestion-history-next"
                  onMouseDown={e => {
                    e.preventDefault()
                    e.stopPropagation()
                  }}
                  onClick={() => handleSelectVersion(historyIndex + 1)}
                  disabled={historyIndex >= history.length - 1 || isBusy}
                  className="p-0.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                  title="Next suggestion"
                  aria-label="Next suggestion"
                >
                  <ChevronRight className="w-3 h-3" />
                </button>
              </div>
            ) : !cut && !isBusy && (
              <span className="text-[9px] text-[var(--text-muted)] opacity-60 select-none font-sans">
                Editable
              </span>
            )}
          </div>
          {canBrowseHistory && (
            <span
              data-testid="suggestion-history-label"
              className="text-[9.5px] text-[var(--text-muted)] italic font-sans truncate select-none"
              title={versionLabel(history, historyIndex)}
            >
              {versionLabel(history, historyIndex)}
            </span>
          )}
          {isBusy ? (
            <div className="flex items-center gap-2 py-1 text-[var(--text-muted)] italic font-sans text-[11px]">
              <RefreshCw className="w-3.5 h-3.5 animate-spin text-[var(--accent-brown)] shrink-0" />
              <span>{isRefiningLoading ? 'Refining replacement...' : canAccept ? 'Generating alternative...' : 'Writing suggestion…'}</span>
            </div>
          ) : cut ? (
            <p data-testid="review-cut-note" className="font-sans text-[11px] text-[var(--text)]">
              {activeIssue.status === 'applied' ? 'These words were cut. Revert puts them back.' : 'Take these words out, with nothing in their place.'}
            </p>
          ) : (
            <div className="relative">
              <textarea
                data-testid="suggested-replacement-input"
                value={activeIssue.suggested_replacement}
                onChange={e => {
                  useReviewIssueStore.getState().updateIssueReplacement(activeIssue.id, e.target.value)
                }}
                onMouseDown={e => e.stopPropagation()}
                onKeyDown={e => e.stopPropagation()}
                rows={Math.min(5, Math.max(2, (activeIssue.suggested_replacement.match(/\n/g) || []).length + 1))}
                placeholder="Enter suggested replacement..."
                className="w-full bg-[var(--bg-elevated)] text-[var(--text-accent)] font-mono text-[11px] font-medium p-1.5 rounded border border-[var(--border-subtle)] focus:border-[var(--text-accent)] focus:outline-none resize-y min-h-[42px] leading-relaxed select-text transition-colors"
                title="Suggested replacement (manually editable before applying)"
              />
            </div>
          )}
          {!isBusy && <SuggestionReason issue={activeIssue} />}
        </div>
        )}
      </div>
      )}

      {/* Refine Input Bar */}
      {isRefining && (
        <div
          data-testid="refine-input-bar"
          className="flex items-end gap-1.5 p-1 bg-[var(--bg)] border border-[var(--border)] rounded-[6px] transition-all"
        >
          <textarea
            ref={refineInputRef}
            data-testid="refine-instruction-input"
            rows={1}
            onMouseDown={e => e.stopPropagation()}
            value={refineInstruction}
            onChange={e => setRefineInstruction(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                handleRefineSubmit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setIsRefining(false)
              }
            }}
            disabled={isRefiningLoading}
            placeholder={isRefiningLoading ? 'Refining suggestion…' : 'How should this be altered?'}
            className="flex-1 min-w-0 self-center bg-transparent border-none text-[11px] leading-[1.4] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none px-1.5 py-0.5 resize-none overflow-hidden whitespace-pre-wrap break-words select-text"
          />
          <button
            type="button"
            data-testid="refine-submit-button"
            onMouseDown={e => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={handleRefineSubmit}
            disabled={isRefiningLoading || !refineInstruction.trim()}
            className="flex items-center justify-center w-6 h-6 rounded-[5px] bg-[var(--accent-brown)] hover:opacity-90 text-[var(--text-inverse)] transition-colors cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
            title="Apply refinement"
          >
            {isRefiningLoading ? (
              <RefreshCw className="w-3 h-3 animate-spin" />
            ) : (
              <ArrowUp className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            data-testid="refine-cancel-button"
            onMouseDown={e => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={() => {
              setIsRefining(false)
              setRefineInstruction('')
            }}
            disabled={isRefiningLoading}
            className="flex items-center justify-center w-6 h-6 rounded-[5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0"
            title="Cancel refinement"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Action buttons */}
      <div className="flex items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-1.5">
          {activeIssue.status === 'applied' ? (
            <>
              {!cut && <button
                type="button"
                data-testid="review-update-button"
                onMouseDown={e => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={handleAccept}
                className="flex items-center gap-1 px-2.5 py-1 bg-[var(--text-accent)] hover:opacity-90 text-[var(--text-inverse)] rounded-[5px] font-medium transition-all cursor-pointer active:scale-[0.95]"
                title="Update replacement in manuscript"
              >
                <Check className="w-3 h-3" />
                <span>Update</span>
              </button>}
              <button
                type="button"
                data-testid="review-revert-button"
                onMouseDown={e => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={handleRevert}
                className="flex items-center gap-1 px-2 py-1 bg-[var(--bg-hover)] hover:bg-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] rounded-[5px] transition-all cursor-pointer"
                title="Revert back to original manuscript text"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Revert</span>
              </button>
            </>
          ) : activeIssue.status === 'dismissed' || activeIssue.status === 'resolved' ? (
            <>
              {canAccept && activeIssue.status === 'dismissed' && <button
                type="button"
                data-testid="review-accept-button"
                onMouseDown={e => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={handleAccept}
                className="flex items-center gap-1 px-2.5 py-1 bg-[var(--text-accent)] hover:opacity-90 text-[var(--text-inverse)] rounded-[5px] font-medium transition-all cursor-pointer active:scale-[0.95]"
                title={cut ? 'Cut these words (Ctrl+Z to undo)' : 'Accept change (Ctrl+Z to undo)'}
              >
                {cut ? <Scissors className="w-3 h-3" /> : <Check className="w-3 h-3" />}
                <span>{cut ? 'Cut' : 'Accept'}</span>
              </button>}
              <button
                type="button"
                data-testid="review-reopen-button"
                onMouseDown={e => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={handleReopen}
                className="flex items-center gap-1 px-2 py-1 bg-[var(--bg-hover)] hover:bg-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] rounded-[5px] transition-all cursor-pointer"
                title="Reopen review issue"
              >
                <span>Reopen</span>
              </button>
              {canDiscuss && discussButton(false)}
            </>
          ) : (
            <>
              {discussFirst && discussButton(true)}
              {canAccept && <button
                type="button"
                data-testid="review-accept-button"
                onMouseDown={e => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={handleAccept}
                className="flex items-center gap-1 px-2.5 py-1 bg-[var(--text-accent)] hover:opacity-90 text-[var(--text-inverse)] rounded-[5px] font-medium transition-all cursor-pointer active:scale-[0.95]"
                title={cut ? 'Cut these words (Ctrl+Z to undo)' : 'Accept change (Ctrl+Z to undo)'}
              >
                {cut ? <Scissors className="w-3 h-3" /> : <Check className="w-3 h-3" />}
                <span>{cut ? 'Cut' : 'Accept'}</span>
              </button>}
              {canWriteSpan && (
                <>
                  <button
                    type="button"
                    data-testid="review-regenerate-button"
                    onMouseDown={e => {
                      e.preventDefault()
                      e.stopPropagation()
                    }}
                    onClick={handleRegenerate}
                    disabled={isBusy}
                    className="flex items-center gap-1 px-2 py-1 bg-[var(--bg-hover)] hover:bg-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] rounded-[5px] transition-all cursor-pointer disabled:opacity-50"
                    title={canAccept ? 'Generate alternative replacement' : 'Write a replacement for this passage'}
                  >
                    <RefreshCw className={`w-3 h-3 ${isRegenerating || isWriting ? 'animate-spin' : ''}`} />
                    <span>{isRegenerating || isWriting ? (canAccept ? 'Regenerating...' : 'Writing...') : (canAccept ? 'Regenerate' : 'Write suggestion')}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="review-refine-button"
                    onMouseDown={e => {
                      e.preventDefault()
                      e.stopPropagation()
                    }}
                    onClick={() => {
                      setIsRefining(prev => {
                        const next = !prev
                        if (next) {
                          setTimeout(() => refineInputRef.current?.focus(), 30)
                        }
                        return next
                      })
                    }}
                    disabled={isBusy}
                    className={`flex items-center gap-1 px-2 py-1 rounded-[5px] transition-all cursor-pointer disabled:opacity-50 ${
                      isRefining
                        ? 'bg-[var(--accent-brown)] text-[var(--text-inverse)]'
                        : 'bg-[var(--bg-hover)] hover:bg-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
                    }`}
                    title="Refine suggested replacement with custom instructions"
                  >
                    <RewriteIcon className="w-3 h-3" />
                    <span>Refine</span>
                  </button>
                </>
              )}
              {canDiscuss && !discussFirst && discussButton(false)}
            </>
          )}
        </div>

        {activeIssue.status !== 'dismissed' && activeIssue.status !== 'resolved' && (
          <button
            type="button"
            onMouseDown={e => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={handleDismiss}
            className="px-2 py-1 text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] rounded-[5px] transition-colors cursor-pointer"
            title="Dismiss this issue"
          >
            Dismiss
          </button>
        )}
      </div>
    </div>
  )

  return (
    <>
      {typeof document !== 'undefined' ? createPortal(popoverNode, document.body) : null}
      <AssistTelemetryModal
        isOpen={isTelemetryModalOpen}
        onClose={() => setIsTelemetryModalOpen(false)}
        log={activeTelemetryLog}
      />
      <CitationPreviewModal
        isOpen={isCitationModalOpen}
        onClose={() => setIsCitationModalOpen(false)}
        sourceRef={activeIssue?.source_ref || null}
      />
    </>
  )
}
