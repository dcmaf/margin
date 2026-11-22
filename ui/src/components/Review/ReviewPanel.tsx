import { useState, useMemo, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  RotateCcw,
  Sparkles,
  Trash2,
  Search,
  ExternalLink,
} from 'lucide-react'
import { useReviewIssueStore, type ReviewIssue, type ReviewSourceRef } from '../../stores/reviewIssueStore'
import { useEditorStore, type FileEntry } from '../../stores/editorStore'
import { resolveIssueAnchor } from '../../lib/anchorResolver'
import { openWorkspaceFile } from '../../lib/openFile'
import { compareChapterPaths } from '../../lib/sessionRestoration'
import { toast } from '../../stores/toastStore'
import type { AssistLogEntry } from '../AssistTelemetryModal'
import { API_BASE } from '../../lib/api'
import { ClearQueueModal } from './ClearQueueModal'
import { ThinkingDropdown } from '../ThinkingDropdown'
import { CitationPreviewModal, parseSourceRef } from './CitationPreviewModal'

export interface ReviewPanelProps {
  latestReviewLog?: AssistLogEntry | null
  onOpenTelemetry?: (log: AssistLogEntry) => void
  thinkingText?: string
  isWorking?: boolean
  elapsedSeconds?: number
  /** While a review is still writing suggestions: how many have arrived out of those identified */
  suggestionProgress?: { ready: number; total: number } | null
}

interface HoveredSnippet {
  type: 'original' | 'replacement' | 'description'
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

export function ReviewPanel({ latestReviewLog, onOpenTelemetry, thinkingText: propThinkingText, isWorking = false, elapsedSeconds, suggestionProgress }: ReviewPanelProps) {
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

  const [fetchedLog, setFetchedLog] = useState<AssistLogEntry | null>(null)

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
    type: 'original' | 'replacement' | 'description',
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
  const categories = useMemo(() => {
    const counts: Record<string, number> = {}
    issues.forEach(i => {
      const cat = i.category ? i.category.toLowerCase() : 'other'
      counts[cat] = (counts[cat] || 0) + 1
    })
    return counts
  }, [issues])

  // Filter issues by selected category
  const filteredIssues = useMemo(() => {
    if (!selectedCategory || selectedCategory === 'all') return issues
    return issues.filter(
      i => (i.category ? i.category.toLowerCase() : 'other') === selectedCategory.toLowerCase()
    )
  }, [issues, selectedCategory])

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

    return sortedEntries.map(([chapter, chIssues]) => {
      const sortedIssues = [...chIssues].sort((a, b) => {
        const posA = getIssueDocOffset(a, openedFiles)
        const posB = getIssueDocOffset(b, openedFiles)
        if (posA !== posB) return posA - posB
        return 0
      })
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
    const isSameChapter = normCurrent === normIssue || normCurrent.endsWith(normIssue) || normIssue.endsWith(normCurrent)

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
      const liveEditor = editor || (typeof window !== 'undefined' ? (window as any).__marginEditor : null)
      let range = issue.range
      if (!range && liveEditor) {
        const targetQuote = issue.status === 'applied' ? issue.suggested_replacement : issue.exact_quote
        range = resolveIssueAnchor(liveEditor, issue.prefix, targetQuote, issue.suffix)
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
        liveEditor.commands.setTextSelection({ from: range.from, to: range.to })
        liveEditor.commands.syncReviewDecorations?.()
      }
    }
  }

  const handleAcceptIssue = (issue: ReviewIssue) => {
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
      toast.info(`Switched to ${issue.chapter.split('/').pop()}. Click Accept to apply.`)
      return
    }

    let range = issue.range
    if (!range) {
      const targetQuote = issue.status === 'applied' ? issue.suggested_replacement : issue.exact_quote
      range = resolveIssueAnchor(liveEditor, issue.prefix, targetQuote, issue.suffix)
      if (range) updateIssueRange(issue.id, range)
    }
    if (!range) {
      toast.error('Could not locate targeted quote in manuscript to replace.')
      return
    }

    const applied = liveEditor.commands.applyReviewIssue(issue.id)
    if (applied) {
      toast.success(issue.status === 'applied' ? 'Replacement updated.' : 'Suggestion applied.')
      if (selectedIssueId === issue.id) setSelectedIssueId(null)
      liveEditor.commands.syncReviewDecorations?.()
    } else {
      try {
        const { from, to } = range
        liveEditor.view.dispatch(liveEditor.state.tr.insertText(issue.suggested_replacement, from, to))
        updateIssueRange(issue.id, { from, to: from + issue.suggested_replacement.length })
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

  const pendingCount = issues.filter(i => i.status === 'pending').length

  return (
    <div className="flex-1 min-h-0 flex flex-col w-full h-full overflow-hidden gap-3 text-xs font-sans select-none">
      {/* Empty State when no review has been performed */}
      {issues.length === 0 && !isWorking && !activeThinkingText && (!effectiveReviewLog || effectiveReviewLog.success === false) && !reviewLogId && (
        <div className="flex flex-col items-center justify-center p-8 text-center text-[var(--text-muted)] gap-2 my-auto select-none">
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
      {(issues.length > 0 || activeThinkingText || (effectiveReviewLog && effectiveReviewLog.success !== false) || reviewLogId) && (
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

          <div className="flex items-center justify-between gap-2 px-1">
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

            <div className="flex items-center gap-2">
              {!isWorking && (effectiveReviewLog || reviewLogId) && onOpenTelemetry && (
                <button
                  data-testid="open-telemetry-button"
                  onClick={async () => {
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

          {/* Partial queue: the review is still writing suggestions for issues it has identified */}
          {isWorking && suggestionProgress && suggestionProgress.ready < suggestionProgress.total && (
            <div
              data-testid="review-partial-queue-indicator"
              className="flex items-center gap-1.5 mx-1 px-2 py-1 rounded-[6px] bg-[var(--bg-hover)] text-[11px] text-[var(--text-secondary)]"
            >
              <Loader2 className="w-3 h-3 animate-spin text-[var(--accent-brown)] shrink-0" />
              <span>
                {suggestionProgress.ready} of {suggestionProgress.total} suggestions ready ·{' '}
                {suggestionProgress.total - suggestionProgress.ready} still being written
              </span>
            </div>
          )}


          {issues.length === 0 && !isWorking && (
            <div className="flex flex-col items-center justify-center p-6 text-center text-[var(--text-muted)] gap-1.5 select-none border border-[var(--border-subtle)] rounded-[8px] bg-[var(--bg-elevated)]/40 my-2 animate-fade-in">
              <Check className="w-5 h-5 text-[var(--accent-brown)] opacity-70" />
              <p className="text-[11.5px] font-medium text-[var(--text-heading)]">Review complete: no issues discovered.</p>
              <p className="text-[10.5px] text-[var(--text-secondary)]">The chapter satisfies all verified continuity and style guidelines.</p>
            </div>
          )}

          {issues.length > 0 && (
            <>
              {/* Dynamic Filter Pills */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 px-1 scrollbar-none">
            <button
              onClick={() => setSelectedCategory('all')}
              className={`px-2 py-0.5 rounded-full text-[10.5px] font-medium transition-colors shrink-0 cursor-pointer ${
                !selectedCategory || selectedCategory === 'all'
                  ? 'bg-[var(--accent-brown)] text-[var(--text-inverse)]'
                  : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
              }`}
            >
              All ({issues.length})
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
          </div>
            </>
          )}
        </div>
      )}

      {/* Chapter Accordions & Issue Cards (Scrollable area) */}
      {issues.length > 0 && (
        <div
          onScroll={() => {
            if (hoveredSnippet) setHoveredSnippet(null)
          }}
          className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-3 pr-1"
        >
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

                {/* Chapter Issue Cards */}
                {!isCollapsed && (
                  <div className="flex flex-col p-2 gap-2">
                    {chapterIssues.map(issue => {
                      const isSelected = issue.id === selectedIssueId
                      const isPending = issue.status === 'pending'

                      return (
                        <div
                          key={issue.id}
                          data-testid={`review-issue-card-${issue.id}`}
                          onClick={() => handleCardClick(issue)}
                          className={`shrink-0 flex flex-col gap-1.5 p-2 rounded-[6px] border transition-all cursor-pointer ${
                            isSelected
                              ? 'border-[var(--accent-brown)] bg-[var(--bg-selected)]/40 shadow-sm'
                              : 'border-[var(--border-subtle)] hover:border-[var(--border)] bg-[var(--bg-elevated)]'
                          } ${!isPending ? 'opacity-60' : ''}`}
                        >
                          {/* Card Header: Category + Status */}
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-[10px] uppercase tracking-wide font-medium text-[var(--text-secondary)]">
                              {issue.category || 'Issue'}
                            </span>
                            {!isPending && (
                              <span
                                className={`text-[9.5px] px-1.5 py-0.2 rounded capitalize ${
                                  issue.status === 'applied'
                                    ? 'bg-emerald-500/10 text-emerald-600'
                                    : issue.status === 'dismissed'
                                    ? 'bg-stone-500/10 text-stone-600'
                                    : 'bg-amber-500/10 text-amber-600'
                                }`}
                              >
                                {issue.status}
                              </span>
                            )}
                          </div>

                          {/* Quote Snippet (hoverable full text preview) */}
                          <div
                            data-testid={`quote-snippet-${issue.id}`}
                            onMouseEnter={e => {
                              e.stopPropagation()
                              handleSnippetMouseEnter(e, 'original', issue.exact_quote)
                            }}
                            onMouseLeave={handleSnippetMouseLeave}
                            className="font-mono text-[10.5px] text-[var(--danger)] line-through line-clamp-1 opacity-80 hover:opacity-100 transition-opacity cursor-pointer"
                          >
                            {issue.exact_quote}
                          </div>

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

                          {/* Replacement Snippet (hoverable full text preview) */}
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
                              <button
                                data-testid={`accept-issue-${issue.id}`}
                                onClick={e => {
                                  e.stopPropagation()
                                  handleAcceptIssue(issue)
                                }}
                                className="px-2 py-0.5 bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 rounded text-[10.5px] font-medium flex items-center gap-1 cursor-pointer"
                                title="Accept suggestion"
                              >
                                <Check className="w-2.5 h-2.5" />
                                <span>Accept</span>
                              </button>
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
                              <button
                                data-testid={`accept-issue-${issue.id}`}
                                onClick={e => {
                                  e.stopPropagation()
                                  handleAcceptIssue(issue)
                                }}
                                className="px-2 py-0.5 bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90 rounded text-[10.5px] font-medium flex items-center gap-1 cursor-pointer"
                                title="Accept suggestion"
                              >
                                <Check className="w-2.5 h-2.5" />
                                <span>Accept</span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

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
