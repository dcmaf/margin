import React, { useState, useEffect, useEffectEvent, useRef, useCallback, useMemo } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity,
  AlertTriangle,
  AtSign,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Eye,
  MessageSquare,
  MousePointer2,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { useEditorStore } from '../stores/editorStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useReviewIssueStore } from '../stores/reviewIssueStore'
import { toast } from '../stores/toastStore'
import { API_BASE } from '../lib/api'
import { streamSSE } from '../lib/stream-sse'
import { applyHarnessResult } from '../lib/applyHarnessResult'
import { beginAiRun, endAiRun, isOnRunFile } from '../lib/aiRunGuard'
import { scheduleFileRefresh } from '../lib/refreshFiles'
import { HarnessIcon } from './HarnessIcon'
import { saveCurrentFile } from '../lib/saveFile'
import { ImageDetailPopup, type ImageLogEntry } from './ImageDetailPopup'
import { AssistTelemetryModal, type AssistLogEntry } from './AssistTelemetryModal'
import { ReviewPanel } from './Review/ReviewPanel'
import { PlansPanel } from './Plans/PlansPanel'
import { ChatPlansTabs } from './Plans/ChatPlansTabs'
import { TurnIntoPlanButton } from './Plans/TurnIntoPlanButton'
import { ApplyInEditButton } from './ApplyInEditButton'
import { usePlanThreadStore } from '../stores/planThreadStore'
import { StartReviewConfirmModal } from './Review/StartReviewConfirmModal'
import { ReviewSetupBar } from './Review/ReviewSetupBar'
import { ReviewRunSummary } from './Review/ReviewRunSummary'
import { renderMarkdown } from './markdownNodes'
import { buildReviewRequestFields, editorSelectionText, scopeProblem } from '../lib/reviewScope'
import { adoptFinalRunId, applyReviewRunEvent, confirmRunSaved, currentReviewSetup, reviewIssuesFromEvent } from '../lib/reviewRunEvents'
import { ThinkingDropdown } from './ThinkingDropdown'
import { ComposerToggle } from './ComposerToggle'
import { useComposerCollapsed } from '../lib/useComposerCollapsed'
import type { AssistMode, FileEntry } from '../stores/editorStore'
import { getStoredCurrentMode } from '../lib/sessionRestoration'
import { useInputHeight } from '../hooks/useInputHeight'
import { InputResizeHandle } from './InputResizeHandle'
import { ReviewRunList } from './Review/ReviewRunList'

type HistoryView = 'chats' | 'reviews' | 'images'
const HISTORY_TABS: Array<{ view: HistoryView; label: string }> = [
  { view: 'chats', label: 'Chats' },
  { view: 'reviews', label: 'Reviews' },
  { view: 'images', label: 'Imagine' },
]

const ASSIST_INPUT_HEIGHT_KEY = 'margin-assist-input-height'

interface SimpleLogEntry {
  id: string
  timestamp: string
  mode: 'chat' | 'edit_plan' | 'edit_write' | 'review' | 'review_harness' | 'review_computed' | 'review_thread' | 'plan_thread'
  session_id?: string
  system_prompt: string
  user_prompt: string
  output: string
  instruction?: string
  selected_text?: string
  text_before?: string
  text_after?: string
  ref_files?: Array<{ name: string, path: string }>
  success?: boolean
  thinking_output?: string
  planner_system_prompt?: string
  planner_user_prompt?: string
  planner_output?: string
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  tool_calls?: Array<{ tool: string; detail: string }>
}


interface MarkdownStorage {
  markdown: { getMarkdown: () => string }
}


const APPLY_AGREED_TEXT = 'Apply the change we agreed in chat.'

function cleanUserPrompt(log: SimpleLogEntry): string {
  let text = log.instruction?.trim()
    ? log.instruction.trim()
    : log.mode === 'chat' ? 'AI Assistant Query' : 'Edit text'

  const hasAt = text.includes('@')
  if (!hasAt) {
    // Prepend ref files + selection before the text so chips lead the bubble
    let prefix = ''
    if (log.ref_files && log.ref_files.length > 0) {
      prefix += log.ref_files.map(f => `@${f.name}`).join(' ') + ' '
    }
    if (log.mode !== 'chat' && log.selected_text) {
      prefix += `@selection(${formatCharacterCount(log.selected_text.length)}) `
    }
    text = prefix + text
  }
  return text
}

function renderUserPrompt(text: string) {
  const regex = /@([\w.-]+(?:\([^)]+\))?)/g
  const parts: React.ReactNode[] = []
  let lastIndex = 0
  let match

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index))
    }
    const name = match[1]
    const isSelection = name.startsWith('selection(')
    const label = isSelection ? name.replace(/^selection\((.*)\)$/, '$1') : name

    // File tags get the neutral pill style; only cursor-selection gets the green accent
    parts.push(
      <span key={match.index} className={`inline-chip${isSelection ? ' inline-chip-selection' : ''} align-middle mx-0.5`}>
        <span className="chip-glyph flex items-center">
          {isSelection ? (
            <svg className="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="m4 4 7.07 16.97 2.51-7.39 7.39-2.51L4 4Z" />
              <path d="m13 13 6 6" />
            </svg>
          ) : (
            <svg className="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11.688 3.063a3.5 3.5 0 0 1 1.027.712l5.968 5.97c.3.3.54.647.711 1.026m-7.706-7.708a3.5 3.5 0 0 0-1.448-.313H7.792a3.5 3.5 0 0 0-3.5 3.5v11.5a3.5 3.5 0 0 0 3.5 3.5h8.416a3.5 3.5 0 0 0 3.5-3.5v-5.53c0-.505-.109-.999-.314-1.45m-7.706-7.707V8.77a2 2 0 0 0 2 2h5.706" />
            </svg>
          )}
        </span>
        <span className="chip-divider" />
        <span className="chip-label">{label}</span>
      </span>
    )
    lastIndex = regex.lastIndex
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex))
  }

  return parts
}

function formatCharacterCount(length: number): string {
  return `${length.toLocaleString()} ch`
}

function appendChipText(chip: HTMLElement, label: string, removeDataset: Record<string, string>) {
  const glyphEl = document.createElement('span')
  glyphEl.className = 'chip-glyph flex items-center'
  glyphEl.innerHTML = `<svg class="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    <path d="M11.688 3.063a3.5 3.5 0 0 1 1.027.712l5.968 5.97c.3.3.54.647.711 1.026m-7.706-7.708a3.5 3.5 0 0 0-1.448-.313H7.792a3.5 3.5 0 0 0-3.5 3.5v11.5a3.5 3.5 0 0 0 3.5 3.5h8.416a3.5 3.5 0 0 0 3.5-3.5v-5.53c0-.505-.109-.999-.314-1.45m-7.706-7.707V8.77a2 2 0 0 0 2 2h5.706"/>
  </svg>`

  const divider = document.createElement('span')
  divider.className = 'chip-divider'

  const labelEl = document.createElement('span')
  labelEl.className = 'chip-label'
  labelEl.textContent = label

  const removeButton = document.createElement('button')
  removeButton.className = 'chip-remove'
  removeButton.type = 'button'
  removeButton.textContent = '×'
  Object.entries(removeDataset).forEach(([key, value]) => {
    removeButton.dataset[key] = value
  })

  chip.appendChild(glyphEl)
  chip.appendChild(divider)
  chip.appendChild(labelEl)
  chip.appendChild(removeButton)
}

function appendSelectionChipText(chip: HTMLElement, length: number) {
  const glyphEl = document.createElement('span')
  glyphEl.className = 'chip-glyph flex items-center'
  glyphEl.innerHTML = `<svg class="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="m4 4 7.07 16.97 2.51-7.39 7.39-2.51L4 4Z" />
    <path d="m13 13 6 6" />
  </svg>`

  const divider = document.createElement('span')
  divider.className = 'chip-divider'

  const labelEl = document.createElement('span')
  labelEl.className = 'chip-label'
  labelEl.textContent = formatCharacterCount(length)

  const removeButton = document.createElement('button')
  removeButton.className = 'chip-remove'
  removeButton.type = 'button'
  removeButton.dataset.role = 'selection-remove'
  removeButton.textContent = '×'

  chip.appendChild(glyphEl)
  chip.appendChild(divider)
  chip.appendChild(labelEl)
  chip.appendChild(removeButton)
}

function removeChipWithTrailingSpace(chip: HTMLElement) {
  const next = chip.nextSibling
  if (next && next.nodeType === Node.TEXT_NODE && next.textContent) {
    next.textContent = next.textContent.replace(/^[\u200B\s]+/, '')
    if (next.textContent.length === 0) {
      next.remove()
    }
  }
  chip.remove()
}

function PlanModeIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path fill="currentColor" d="M2 2h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm4.655 8.595a.75.75 0 0 1 0 1.06L4.03 14.28a.75.75 0 0 1-1.06 0l-1.5-1.5a.749.749 0 0 1 .326-1.275a.749.749 0 0 1 .734.215l.97.97l2.095-2.095a.75.75 0 0 1 1.06 0ZM9.75 2.5h5.5a.75.75 0 0 1 0 1.5h-5.5a.75.75 0 0 1 0-1.5Zm0 5h5.5a.75.75 0 0 1 0 1.5h-5.5a.75.75 0 0 1 0-1.5Zm0 5h5.5a.75.75 0 0 1 0 1.5h-5.5a.75.75 0 0 1 0-1.5Zm-7.25-9v3h3v-3Z" />
    </svg>
  )
}

function HarnessOption({ id, label, hint, disabled, selected, onSelect }: {
  id: string; label: string; hint?: string; disabled?: boolean; selected: boolean; onSelect: () => void
}) {
  return (
    <button
      onClick={onSelect}
      disabled={disabled}
      className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-left transition-colors ${disabled
        ? 'opacity-40 cursor-default'
        : 'cursor-pointer hover:bg-[var(--border-sidebar)]/40'
        } ${selected ? 'text-[var(--text-heading)]' : 'text-[var(--text-secondary)]'}`}
    >
      <HarnessIcon id={id} className="w-3.5 h-3.5" />
      <span className="text-[11px] truncate flex-1">{label}</span>
      {hint && <span className="text-[9px] text-[var(--text-muted)] shrink-0">{hint}</span>}
      <Check size={14} className={`shrink-0 ${selected ? 'text-[var(--accent-brown)]' : 'invisible'}`} />
    </button>
  )
}

function getTextBeforeCaret(el: HTMLElement): string {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount) return ''
  const range = sel.getRangeAt(0)
  if (!el.contains(range.startContainer)) return ''

  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let parent = node.parentElement
      while (parent && parent !== el) {
        if (parent.contentEditable === 'false') return NodeFilter.FILTER_REJECT
        parent = parent.parentElement
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })

  let result = ''
  const endContainer = range.startContainer
  const endOffset = range.startOffset

  while (walker.nextNode()) {
    const textNode = walker.currentNode as Text
    if (textNode === endContainer) {
      result += (textNode.textContent ?? '').slice(0, endOffset)
      break
    }
    result += textNode.textContent ?? ''
  }
  return result
}

function getInputData(el: HTMLElement): {
  text: string
  rawText: string
  refPaths: string[]
  selection: { text: string; from: number; to: number } | null
} {
  const refPaths: string[] = []
  el.querySelectorAll<HTMLElement>('[data-path]').forEach((chip) => {
    refPaths.push(chip.dataset.path ?? '')
  })

  let selection: { text: string; from: number; to: number } | null = null
  const selectionChip = el.querySelector<HTMLElement>('[data-role="selection"]')
  if (selectionChip) {
    selection = {
      text: selectionChip.dataset.text ?? '',
      from: Number(selectionChip.dataset.from ?? '0'),
      to: Number(selectionChip.dataset.to ?? '0'),
    }
  }

  // Clone to extract typed plain text without chips
  const rawClone = el.cloneNode(true) as HTMLElement
  rawClone.querySelectorAll<HTMLElement>('.inline-chip').forEach((chip) => {
    chip.remove()
  })
  const rawText = rawClone.textContent?.replace(/\u200B/g, '').trim() ?? ''

  const clone = el.cloneNode(true) as HTMLElement
  clone.querySelectorAll<HTMLElement>('.inline-chip').forEach((chip) => {
    if (chip.dataset.role === 'selection') {
      const len = selection?.text.length || 0
      const textNode = document.createTextNode(`@selection(${formatCharacterCount(len)})`)
      chip.replaceWith(textNode)
    } else if (chip.dataset.name) {
      const textNode = document.createTextNode(`@${chip.dataset.name}`)
      chip.replaceWith(textNode)
    } else {
      chip.remove()
    }
  })
  return { text: clone.textContent?.trim() ?? '', rawText, refPaths, selection }
}

export function SimpleAssist() {
  const {
    content, setContent, editor,
    anchorPosition, selectedText,
    pendingEditSelection, setPendingEditSelection,
  } = useEditorStore()

  const openedFiles = useEditorStore((s) => s.openedFiles)
  const currentFilePath = useEditorStore((s) => s.currentFilePath)
  const updateFileContent = useEditorStore((s) => s.updateFileContent)
  const [isWorking, setIsWorking] = useState(false)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    if (isWorking) {
      setElapsedSeconds(0)
      elapsedTimerRef.current = setInterval(() => {
        setElapsedSeconds(prev => prev + 1)
      }, 1000)
    } else {
      if (elapsedTimerRef.current) {
        clearInterval(elapsedTimerRef.current)
        elapsedTimerRef.current = null
      }
    }
    return () => {
      if (elapsedTimerRef.current) {
        clearInterval(elapsedTimerRef.current)
        elapsedTimerRef.current = null
      }
    }
  }, [isWorking])

  const formatElapsed = (seconds: number): string => {
    const mins = Math.floor(seconds / 60)
    const secs = seconds % 60
    return `${mins}:${secs.toString().padStart(2, '0')}`
  }
  const [isPlanning, setIsPlanning] = useState(false)
  const [isGenerating, setIsGenerating] = useState(false)
  const [plannerContextFiles, setPlannerContextFiles] = useState<string[]>([])
  const [streamingThinkingText, setStreamingThinkingState] = useState('')
  // Updates are computed here, from a ref, instead of in a React updater function. The
  // callers mirror the text into the review store, and React runs updater functions
  // during render, where a store update triggers "Cannot update a component while
  // rendering a different component".
  const streamingThinkingRef = useRef('')
  const setStreamingThinkingText = useCallback((next: string | ((prev: string) => string)) => {
    const value = typeof next === 'function' ? next(streamingThinkingRef.current) : next
    streamingThinkingRef.current = value
    setStreamingThinkingState(value)
  }, [])
  const [streamingChatText, setStreamingChatText] = useState('')
  const [instructionText, setInstructionText] = useState('')
  const [rawInstructionText, setRawInstructionText] = useState('')
  const [historyLogs, setHistoryLogs] = useState<SimpleLogEntry[]>([])
  const [selectedTelemetryLog, setSelectedTelemetryLog] = useState<AssistLogEntry | null>(null)
  const [telemetryRunId, setTelemetryRunId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const handleCopyPrompt = async (log: SimpleLogEntry) => {
    const textToCopy = log.instruction || log.user_prompt || cleanUserPrompt(log)
    try {
      await navigator.clipboard.writeText(textToCopy)
      setCopiedId(log.id)
      setTimeout(() => setCopiedId(null), 2000)
    } catch (err) {
      console.error('Failed to copy prompt text:', err)
      toast.error('Could not copy to clipboard.')
    }
  }

  const [activeInstruction, setActiveInstruction] = useState('')
  const [activeRefFiles, setActiveRefFiles] = useState<FileEntry[]>([])
  const [errorText, setErrorText] = useState('')
  const [activeSessionId, setActiveSessionId] = useState<string>(() => crypto.randomUUID())
  const [showHistoryDropdown, setShowHistoryDropdown] = useState(false)
  const [sessionLoadCount, setSessionLoadCount] = useState(3)
  const [historyView, setHistoryView] = useState<HistoryView>('chats')
  const [imageLogs, setImageLogs] = useState<ImageLogEntry[] | null>(null)
  const [imageLoadCount, setImageLoadCount] = useState(10)
  const [selectedImage, setSelectedImage] = useState<ImageLogEntry | null>(null)
  const reviewRunMeta = useReviewIssueStore(s => s.runMeta)
  const [composerCollapsed, setComposerCollapsed] = useComposerCollapsed(!!pendingEditSelection)
  const mode = useEditorStore((s) => s.mode)
  const setMode = useEditorStore((s) => s.setMode)
  const [activeHarness, setActiveHarness] = useState('none')
  const [harnessList, setHarnessList] = useState<Array<{ id: string; name: string; installed: boolean; version: string | null }>>([])
  const [noticeText, setNoticeText] = useState('')
  const [showHarnessDropdown, setShowHarnessDropdown] = useState(false)
  const harnessDropdownRef = useRef<HTMLDivElement>(null)
  const [showModeDropdown, setShowModeDropdown] = useState(false)
  const modeDropdownRef = useRef<HTMLDivElement>(null)

  const {
    issues: reviewIssues,
    isReviewing,
    reviewProgress,
    reviewError,
    maxIssues,
    addIssues: addReviewIssues,
    clearAllIssues,
    setIsReviewing,
    setReviewProgress,
    setReviewError,
    reviewThinkingText,
    setReviewThinkingText,
    reviewPrompt,
    setReviewPrompt,
    reviewLogId,
    setReviewLogId,
    lastReviewTelemetryLog,
    setLastReviewTelemetryLog,
    reviewSessionId,
    setReviewSessionId,
    setReviewAuthorGoal,
    setReviewContextFiles,
    setReviewReferenceChapters,
    reanchorActiveIssues,
  } = useReviewIssueStore()

  const thinkingBufferRef = useRef<string>('')
  const thinkingFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reviewStageHeadersRef = useRef<Set<string>>(new Set())

  const flushThinkingBuffer = useCallback((isReview = false) => {
    if (thinkingFlushTimerRef.current) {
      clearTimeout(thinkingFlushTimerRef.current)
      thinkingFlushTimerRef.current = null
    }
    const pending = thinkingBufferRef.current
    if (!pending) return
    thinkingBufferRef.current = ''

    setStreamingThinkingText(prev => {
      const updated = prev ? prev + pending : pending
      if (isReview) {
        setReviewThinkingText(updated)
      }
      return updated
    })
  }, [setReviewThinkingText, setStreamingThinkingText])

  const appendThinkingChunk = useCallback((chunk: string, isReview = false) => {
    if (!chunk) return
    thinkingBufferRef.current += chunk

    if (!thinkingFlushTimerRef.current) {
      thinkingFlushTimerRef.current = setTimeout(() => {
        thinkingFlushTimerRef.current = null
        flushThinkingBuffer(isReview)
      }, 50)
    }
  }, [flushThinkingBuffer])

  useEffect(() => {
    return () => {
      if (thinkingFlushTimerRef.current) {
        clearTimeout(thinkingFlushTimerRef.current)
      }
    }
  }, [])

  // Endpoint flyout: nested beside the harness menu, positioned left/right
  // by measured space. Selection funnels through the same settings fields
  // the Settings → Endpoints tab writes — one selection model, not two.
  const [showEndpointFlyout, setShowEndpointFlyout] = useState(false)
  // Portaled to body: the assist panel clips absolutely-positioned children.
  const [endpointFlyoutPos, setEndpointFlyoutPos] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null)
  const endpointFlyoutRef = useRef<HTMLDivElement>(null)
  const [showStartReviewModal, setShowStartReviewModal] = useState(false)
  const [suggestionProgress, setSuggestionProgress] = useState<{ ready: number; total: number } | null>(null)
  const harnessMenuRef = useRef<HTMLDivElement>(null)
  interface ActiveToolRow {
    tool: string
    detail: string
    action?: string
    state?: 'running' | 'done' | 'error'
    duration_s?: number
    error?: string
    path?: string
    start_time?: string
    end_time?: string
  }
  interface HoveredToolInfo {
    tool: ActiveToolRow
    rect: DOMRect
  }
  const [activeToolRows, setActiveToolRows] = useState<Array<ActiveToolRow>>([])
  const [hoveredTool, setHoveredTool] = useState<HoveredToolInfo | null>(null)
  const [copiedDetail, setCopiedDetail] = useState(false)
  const hoverTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const handleToolMouseEnter = useCallback((tool: ActiveToolRow, el: HTMLElement) => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current)
      hoverTimeoutRef.current = null
    }
    const rect = el.getBoundingClientRect()
    setHoveredTool({ tool, rect })
  }, [])

  const handleToolMouseLeave = useCallback(() => {
    if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current)
    hoverTimeoutRef.current = setTimeout(() => {
      setHoveredTool(null)
    }, 150)
  }, [])

  const cancelLeaveTimer = useCallback(() => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current)
      hoverTimeoutRef.current = null
    }
  }, [])

  const handleCopyDetail = useCallback((detail: string) => {
    navigator.clipboard.writeText(detail).then(() => {
      setCopiedDetail(true)
      setTimeout(() => setCopiedDetail(false), 1500)
    }).catch(() => {})
  }, [])

  useEffect(() => {
    return () => {
      if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current)
    }
  }, [])

  const hoverPosition = useMemo(() => {
    if (!hoveredTool) return { top: 0, left: 0, width: 380 }
    const cardWidth = Math.min(420, window.innerWidth - 32)
    let left = hoveredTool.rect.left - cardWidth - 10
    if (left < 10) {
      if (hoveredTool.rect.right + cardWidth + 10 <= window.innerWidth) {
        left = hoveredTool.rect.right + 10
      } else {
        left = Math.max(10, window.innerWidth - cardWidth - 16)
      }
    }
    let top = hoveredTool.rect.top
    if (top + 280 > window.innerHeight) {
      top = Math.max(10, window.innerHeight - 290)
    }
    return { top, left, width: cardWidth }
  }, [hoveredTool])

  const handleIncomingToolCall = useCallback((data: any) => {
    const toolName = String(data.tool || 'tool')
    const detail = String(data.detail || '')
    const action = data.action ? String(data.action) : ''
    const state = (data.state as 'running' | 'done' | 'error') || 'done'
    const dur = data.duration_s != null && !isNaN(data.duration_s) ? Number(data.duration_s) : undefined
    const err = data.error ? String(data.error) : undefined
    const path = data.path ? String(data.path) : undefined
    const startTime = data.start_time ? String(data.start_time) : undefined
    const endTime = data.end_time ? String(data.end_time) : undefined

    setActiveToolRows(prev => {
      const revIdx = [...prev].reverse().findIndex(r => r.tool === toolName && r.state === 'running')
      if (revIdx !== -1) {
        const actualIdx = prev.length - 1 - revIdx
        const updated = [...prev]
        updated[actualIdx] = {
          ...updated[actualIdx],
          detail: detail || updated[actualIdx].detail,
          action: action || updated[actualIdx].action,
          state,
          duration_s: dur ?? updated[actualIdx].duration_s,
          error: err ?? updated[actualIdx].error,
          path: path ?? updated[actualIdx].path,
          start_time: startTime ?? updated[actualIdx].start_time,
          end_time: endTime ?? updated[actualIdx].end_time,
        }
        return updated
      }
      return [
        ...prev,
        {
          tool: toolName,
          detail,
          action,
          state,
          duration_s: dur,
          error: err,
          path,
          start_time: startTime,
          end_time: endTime,
        },
      ]
    })
  }, [])
  const harnessBaseRef = useRef('')
  const harnessLabel = (id: string) => harnessList.find(h => h.id === id)?.name ?? id
  const hasSelection = !!pendingEditSelection
  const { settings, fetchSettings, setShowSettings, setSettingsTab, updateSettings } = useSettingsStore()
  // Apply the configured default mode when it loads or changes, unless the user already
  // picked a mode. An effect, not a render-time reset: setMode updates the editor store
  // (and localStorage), which must not happen while a component renders.
  const defaultMode = settings?.default_mode
  useEffect(() => {
    if (defaultMode && !getStoredCurrentMode()) setMode(defaultMode as AssistMode)
  }, [defaultMode, setMode])
  // Active endpoint display name (same `id.replace('_', ' ')` convention as
  // EndpointsTab). Empty when unset — there is no .env concept anymore.
  const activeEndpointName = settings?.active_endpoint
    ? settings.active_endpoint.replace('_', ' ')
    : ''
  const endpointEntries = Object.entries(settings?.endpoints || {})

  // Click opens the flyout only — mode flips on pick, never on browse, so a
  // dismissed flyout leaves the harness untouched.
  const handleEndpointRowClick = () => {
    if (!showEndpointFlyout) {
      const rect = harnessMenuRef.current?.getBoundingClientRect()
      if (rect) {
        const width = rect.width || 180
        const opensRight = rect.right + width + 8 <= window.innerWidth
        setEndpointFlyoutPos({
          left: opensRight ? rect.right + 8 : Math.max(8, rect.left - width - 8),
          top: rect.top,
          width,
          maxHeight: Math.max(160, window.innerHeight - rect.top - 16),
        })
      }
    }
    setShowEndpointFlyout(v => !v)
  }

  // Picking an endpoint means "use this endpoint instead of the harness":
  // same two fields the Endpoints tab writes, then close both levels.
  const handlePickEndpoint = (id: string) => {
    updateSettings({ active_endpoint: id, default_harness: 'none' })
    setShowEndpointFlyout(false)
    setShowHarnessDropdown(false)
  }

  const handleManageEndpoints = () => {
    setSettingsTab('endpoints')
    setShowSettings(true)
    setShowEndpointFlyout(false)
    setShowHarnessDropdown(false)
  }
  // Single source of truth: the panel, SettingsModal, and bubble menu all
  // read/write settings.default_harness, so they can never disagree.
  const harness = settings?.default_harness || 'none'



  useEffect(() => {
    fetchSettings()
  }, [fetchSettings])

  const [showFileDropdown, setShowFileDropdown] = useState(false)
  const [fileQuery, setFileQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const inputRef = useRef<HTMLDivElement>(null)
  // Height the author dragged the input to (null: it fits its text)
  const measurePromptInput = useCallback(() => inputRef.current?.offsetHeight ?? 44, [])
  const inputSize = useInputHeight(ASSIST_INPUT_HEIGHT_KEY, measurePromptInput)
  const outputRef = useRef<HTMLDivElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const wasAbortedRef = useRef(false)

  const handleStop = async () => {
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
    const currentReviewSid = reviewSessionId
    if (isReviewing) {
      setIsReviewing(false)
      setIsWorking(false)
      setIsPlanning(false)
      setIsGenerating(false)
      setReviewProgress(null)
    }
    if (currentReviewSid) {
      try {
        await fetch(`${API_BASE}/api/assist/review/stop/${currentReviewSid}`, {
          method: 'POST',
          signal: AbortSignal.timeout(10000),
        })
      } catch (err) {
        console.error('Failed to call review stop endpoint', err)
      }
    }
    if (activeSessionId) {
      try {
        await fetch(`${API_BASE}/api/assist/simple/stop/${activeSessionId}`, {
          method: 'POST',
          signal: AbortSignal.timeout(10000),
        })
      } catch (err) {
        console.error('Failed to call stop endpoint', err)
      }
    }
  }

  const containerRef = useRef<HTMLDivElement>(null)

  const fetchLogs = async () => {
    try {
      const res = await fetch(`${API_BASE}/api/assist/simple/logs?include_computed=false`)
      if (res.ok) {
        const data = await res.json()
        setHistoryLogs(data)
      }
    } catch (err) {
      console.error('Failed to fetch simple logs:', err)
      toast.error('Could not load chat history.')
    }
  }

  const imageLogsFetchingRef = useRef(false)

  const fetchImageLogs = useCallback(async () => {
    // Dedup: rapid open/tab-switch sequences share one in-flight request.
    if (imageLogsFetchingRef.current) return
    imageLogsFetchingRef.current = true
    try {
      const res = await fetch(`${API_BASE}/api/images/logs`)
      if (res.ok) {
        const data = await res.json()
        setImageLogs([...(data.logs || [])].reverse())
      } else {
        setImageLogs([])
      }
    } catch (err) {
      console.error('Failed to fetch image logs:', err)
      toast.error('Could not load image history.')
      setImageLogs([])
    } finally {
      imageLogsFetchingRef.current = false
    }
  }, [])

  const handleDeleteImageLog = async (e: React.MouseEvent, log: ImageLogEntry, i: number) => {
    e.stopPropagation()
    try {
      const res = await fetch(
        `${API_BASE}/api/images/logs/${encodeURIComponent(imageKey(log, i))}`,
        { method: 'DELETE' },
      )
      if (!res.ok) {
        console.warn('DELETE image log returned', res.status)
        toast.error('Could not delete that history entry.')
      }
    } catch (err) {
      console.error('Failed to delete image log:', err)
      toast.error('Could not delete that history entry.')
    }
    // Don't leave the detail popup open on a deleted entry.
    if (selectedImage != null) {
      const same = selectedImage.id
        ? selectedImage.id === log.id
        : !log.id && selectedImage.timestamp === log.timestamp
          && selectedImage.path === log.path
      if (same) setSelectedImage(null)
    }
    await fetchImageLogs()
  }

  const handleHistoryOpen = () => {
    const opening = !showHistoryDropdown
    setShowHistoryDropdown(opening)
    if (!opening) return
    // Start on what the current mode shows: saved reviews in Review mode, never reviews elsewhere
    const view = mode === 'review' ? 'reviews' : historyView === 'reviews' ? 'chats' : historyView
    handleHistoryViewChange(view)
  }

  const handleHistoryViewChange = (view: HistoryView) => {
    setHistoryView(view)
    // Always refetch on tab switch — never show a stale cached list.
    if (view === 'images') {
      void fetchImageLogs()
    } else if (view === 'chats') {
      // Switching workspace empties the list, so the one read at startup is not enough
      void fetchLogs()
    }
  }

  const handleSessionOpen = (session: { id: string; mode: 'chat' | 'edit' }) => {
    setActiveSessionId(session.id)
    setShowHistoryDropdown(false)
    usePlanThreadStore.getState().setPlansOpen(false)
    // Review mode never shows a conversation, so go to the mode this one was held in
    if (mode === 'review') setMode(session.mode)
  }

  const handleReviewOpen = () => {
    setShowHistoryDropdown(false)
    setMode('review')
  }

  const imageKey = (log: ImageLogEntry, i: number) => log.id || `img-${i}`
  const sessions = useMemo(() => {
    const map = new Map<string, { name: string; logCount: number; timestamp: string; mode: 'chat' | 'edit' }>()
    const sessionLogs = new Map<string, SimpleLogEntry[]>()
    for (const log of historyLogs) {
      const sid = log.session_id || ''
      if (!sid) continue
      // Review entries belong to a run (listed under Reviews) and plan threads to a plan, not to a chat
      if (log.mode?.startsWith('review') || log.mode === 'plan_thread') continue
      if (!sessionLogs.has(sid)) sessionLogs.set(sid, [])
      sessionLogs.get(sid)!.push(log)
    }
    for (const [sid, logs] of sessionLogs) {
      const first = logs.reduce((a, b) => (a.timestamp || '') < (b.timestamp || '') ? a : b)
      const raw = first.instruction || ''
      const name = raw.slice(0, 35) + (raw.length > 35 ? '...' : '') || 'Assist'
      const latest = logs.reduce((a, b) => (a.timestamp || '') > (b.timestamp || '') ? a : b)
      map.set(sid, { name, logCount: logs.length, timestamp: latest.timestamp || '', mode: latest.mode === 'chat' ? 'chat' : 'edit' })
    }
    return Array.from(map.entries())
      .map(([id, data]) => ({ id, ...data }))
      .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''))
  }, [historyLogs])

  const filteredLogs = useMemo(() =>
    historyLogs.filter(l => l.session_id === activeSessionId),
    [historyLogs, activeSessionId]
  )

  const displayLogs = useMemo(() =>
    filteredLogs.filter(l => {
      if (l.mode === 'edit_plan') return false
      if (l.mode === 'review' || l.mode === 'review_harness' || l.mode === 'review_thread' || l.mode === 'plan_thread') return false
      if (mode === 'chat') {
        return l.mode === 'chat'
      }
      if (mode === 'edit') {
        return l.mode === 'edit_write' || !l.mode
      }
      return false
    }),
    [filteredLogs, mode]
  )

  // The chat reply "Apply in Edit mode" would send
  const lastLog = displayLogs[displayLogs.length - 1]
  const agreedText = mode === 'chat' && lastLog?.success !== false ? lastLog?.output?.trim() ?? '' : ''

  const activeContextWindow = useMemo(() => {
    if (!settings) return undefined
    if (harness !== 'none') {
      // Harness ring only when the user set a window; otherwise hidden.
      return settings.harnesses?.[harness]?.context_window || undefined
    }
    if (settings.active_endpoint && settings.endpoints[settings.active_endpoint]) {
      return settings.endpoints[settings.active_endpoint].context_window || 8192
    }
    return settings.default_context_window || 8192
  }, [settings, harness])

  const sessionInputTokens = useMemo(() =>
    filteredLogs.reduce((sum, l) => sum + (l.prompt_tokens || 0), 0),
    [filteredLogs])

  const sessionOutputTokens = useMemo(() =>
    filteredLogs.reduce((sum, l) => sum + (l.completion_tokens || 0), 0),
    [filteredLogs])

  // Context = what the model last saw (its prompt), NOT a session sum:
  // harness runs are independent conversations and endpoint prompts carry
  // their own history, so summing across requests overstates the window.
  const contextUsedTokens = useMemo(() => {
    for (let i = filteredLogs.length - 1; i >= 0; i--) {
      const t = filteredLogs[i]?.prompt_tokens || 0
      if (t > 0) return t
    }
    return 0
  }, [filteredLogs])

  const percentUsed = useMemo(() => {
    if (!activeContextWindow) return 0
    return (contextUsedTokens / activeContextWindow) * 100
  }, [contextUsedTokens, activeContextWindow])

  const percentLeft = useMemo(() => {
    return Math.max(0, 100 - percentUsed)
  }, [percentUsed])

  const latestReviewLog = useMemo(() => {
    // The previous run's telemetry is not this run's; show none until the new run logs
    if (isReviewing && !reviewLogId) return null
    if (lastReviewTelemetryLog) return lastReviewTelemetryLog
    if (reviewLogId) {
      const match = historyLogs.find(l => l.id === reviewLogId)
      if (match) return match
    }
    if (reviewSessionId) {
      const reviewMatches = historyLogs.filter(l => l.session_id === reviewSessionId)
      const mainReview = reviewMatches.find(l => l.mode === 'review_harness' || l.mode === 'review')
      if (mainReview) return mainReview
    }
    return null
  }, [historyLogs, reviewLogId, reviewSessionId, lastReviewTelemetryLog, isReviewing])

  const loadInitialData = useEffectEvent(() => {
    fetchLogs()
    fetch(`${API_BASE}/api/harnesses`)
      .then(res => res.ok ? res.json() : { harnesses: [] })
      .then(data => setHarnessList(data.harnesses || []))
      .catch(err => {
        console.error('Failed to fetch harnesses:', err)
        toast.error('Could not load agent harnesses.')
      })
  })

  useEffect(() => {
    queueMicrotask(() => {
      loadInitialData()
    })
  }, [])

  // Reset all session state when the active workspace changes.
  // Keyed on the linked path itself: workspaceDir is only a custom/sample
  // flag, so custom → custom switches would never refire this effect.
  const linkedWorkspaceDir = settings?.linked_workspace_dir ?? null
  const [previousLinkedWorkspaceDir, setPreviousLinkedWorkspaceDir] = useState(linkedWorkspaceDir)
  if (previousLinkedWorkspaceDir !== linkedWorkspaceDir) {
    setPreviousLinkedWorkspaceDir(linkedWorkspaceDir)
    setHistoryLogs([])
    setImageLogs(null)
    setHistoryView('chats')
    setActiveSessionId(crypto.randomUUID())
    setPlannerContextFiles([])
    // The state setter, not setStreamingThinkingText: this runs during render, where the
    // ref must not be written. The effect below resets the ref.
    setStreamingThinkingState('')
    setStreamingChatText('')
    setActiveToolRows([])
    setActiveHarness('none')
    setNoticeText('')
  }
  useEffect(() => {
    streamingThinkingRef.current = ''
  }, [linkedWorkspaceDir])

  useEffect(() => {
    if (historyLogs.length > 0 || isWorking || errorText) {
      outputRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [historyLogs.length, isWorking, errorText])

  // Close dropdowns on click outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowFileDropdown(false)
      }
      if (harnessDropdownRef.current && !harnessDropdownRef.current.contains(e.target as Node)) {
        if (!endpointFlyoutRef.current || !endpointFlyoutRef.current.contains(e.target as Node)) {
          setShowHarnessDropdown(false)
          setShowEndpointFlyout(false)
        }
      }
      if (modeDropdownRef.current && !modeDropdownRef.current.contains(e.target as Node)) {
        setShowModeDropdown(false)
      }
    }
    if (showFileDropdown || showHarnessDropdown || showEndpointFlyout || showModeDropdown) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [showFileDropdown, showHarnessDropdown, showEndpointFlyout, showModeDropdown])

  // Portaled menus are position snapshots — dismiss on scroll/resize.
  useEffect(() => {
    if (!showEndpointFlyout) return
    const close = () => setShowEndpointFlyout(false)
    document.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [showEndpointFlyout])



  const filteredFiles = openedFiles.filter((f) =>
    fileQuery === '' || f.name.toLowerCase().includes(fileQuery.toLowerCase())
  )


  const handleInput = useCallback(() => {
    const el = inputRef.current
    if (!el) return

    const textBefore = getTextBeforeCaret(el)
    const { text, rawText, selection: domSelection } = getInputData(el)
    setInstructionText(text)
    setRawInstructionText(rawText)

    if (!domSelection && pendingEditSelection) {
      setPendingEditSelection(null)
    }

    const atIndex = textBefore.lastIndexOf('@')
    if (atIndex === -1 || (atIndex > 0 && textBefore[atIndex - 1] !== ' ' && textBefore[atIndex - 1] !== '\n')) {
      setShowFileDropdown(false)
      return
    }

    const afterAt = textBefore.slice(atIndex + 1)
    const spaceIndex = afterAt.search(/[\s\n]/)
    const query = spaceIndex === -1 ? afterAt : afterAt.slice(0, spaceIndex)

    setFileQuery(query)
    setHighlightedIndex(0)
    setShowFileDropdown(true)
  }, [pendingEditSelection, setPendingEditSelection])

  const handleSelectFile = useCallback((file: FileEntry) => {
    const div = inputRef.current
    const sel = window.getSelection()
    if (!sel || !sel.rangeCount || !div) return

    const range = sel.getRangeAt(0)
    const textNode = range.startContainer
    if (textNode.nodeType !== Node.TEXT_NODE || !div.contains(textNode)) return

    const text = textNode.textContent ?? ''
    const caretOffset = range.startOffset
    const textBeforeCaret = text.slice(0, caretOffset)
    const atIndex = textBeforeCaret.lastIndexOf('@')
    if (atIndex === -1) return

    const afterAt = text.slice(atIndex + 1)
    const spaceIndex = afterAt.search(/[\s\n]/)
    const mentionEnd = spaceIndex === -1 ? text.length : atIndex + 1 + spaceIndex

    range.setStart(textNode, atIndex)
    range.setEnd(textNode, mentionEnd)
    range.deleteContents()

    const chip = document.createElement('span')
    chip.contentEditable = 'false'
    chip.className = 'inline-chip'
    chip.dataset.path = file.path
    chip.dataset.name = file.name
    appendChipText(chip, file.name, { path: file.path })

    const isEditorContent = file.name === 'editorcontent.ts'
    const zwsp = document.createTextNode(isEditorContent ? '\u200B ' : '\u200B')
    const fragment = document.createDocumentFragment()
    fragment.appendChild(chip)
    fragment.appendChild(zwsp)
    range.insertNode(fragment)
    setShowFileDropdown(false)

    setTimeout(() => {
      const currentSel = window.getSelection()
      if (currentSel) {
        const rangeAfter = document.createRange()
        rangeAfter.setStartAfter(zwsp)
        rangeAfter.collapse(true)
        currentSel.removeAllRanges()
        currentSel.addRange(rangeAfter)
      }
      div.focus()
    }, 0)
  }, [inputRef, setShowFileDropdown])

  /** `agreedText`: the chat reply whose change this edit makes; the input box may then be empty. */
  const handleEdit = async (agreedText?: string) => {
    const activeEditor = useEditorStore.getState().editor || editor
    if (!activeEditor || activeEditor.isDestroyed || !activeEditor.view || !activeEditor.state) return
    const inputEl = inputRef.current!
    const { text: typedInstruction, refPaths, selection: domSelection } = getInputData(inputEl)
    const currentInstruction = typedInstruction || (agreedText ? APPLY_AGREED_TEXT : '')
    if (!currentInstruction) return

    // Pre-flight AI query save trigger
    await saveCurrentFile({ force: true })

    const selectionInfo = domSelection
    const localHasSelection = !!selectionInfo
    const selectionText = selectionInfo ? selectionInfo.text : ''
    setIsWorking(true)
    setIsPlanning(true)
    setIsGenerating(false)
    setPlannerContextFiles([])
    setStreamingThinkingText('')
    setStreamingChatText('')
    setActiveToolRows([])
    setActiveInstruction(currentInstruction)
    const currentRefFiles = Array.from(new Set(refPaths))
      .map(path => openedFiles.find(f => f.path === path))
      .filter((f): f is FileEntry => !!f)
    setActiveRefFiles(currentRefFiles)
    setErrorText('')
    setNoticeText('')
    // Snapshot for harness three-way reconciliation (editor stays editable)
    harnessBaseRef.current = useEditorStore.getState().content
    setActiveHarness(harness)
    // Ties the result to this file; file switches are refused until it ends.
    const run = beginAiRun()

    if (inputRef.current) {
      inputRef.current.textContent = ''
      setInstructionText('')
      setRawInstructionText('')
    }

    wasAbortedRef.current = false
    abortRef.current?.abort()
    abortRef.current = new AbortController()

    try {
      // Do NOT append mentionContext to content — the backend injects ref files
      // via ref_files + context_needed resolution. Polluting `content` with file
      // headers breaks cursor paragraph detection in extract_anchor_context().
      const cleanMessage = currentInstruction
        .replace(/\s*@selection\([^)]*\)\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()

      const activeFilename = currentFilePath ? currentFilePath.split('/').pop() : undefined

      const body: Record<string, unknown> = {
        content: content,
        message: cleanMessage,
        mode: 'edit',
        harness: harness,
        session_id: activeSessionId,
        ref_files: currentRefFiles.map(f => ({ name: f.name, path: f.path })),
        available_files: openedFiles.map(f => ({ name: f.name, path: f.path })),
        active_filename: activeFilename,
        active_file_path: currentFilePath || undefined,
      }

      if (agreedText) body.agreed_text = agreedText
      if (localHasSelection) {
        body.selected_text = selectionText
      } else if (!agreedText) { // the reply says where its change goes, so the cursor would only mislead
        const doc = activeEditor.state.doc
        let cursorParagraphText = ''
        doc.forEach((node, offset) => {
          if (node.type.name === 'paragraph' || node.type.name === 'heading') {
            const from = offset
            const to = offset + node.nodeSize
            if (anchorPosition >= from && anchorPosition < to) {
              cursorParagraphText = node.textContent
            }
          }
        })
        if (cursorParagraphText) {
          body.cursor_paragraph_text = cursorParagraphText
        }
      }

      const startPos = localHasSelection && selectionInfo ? selectionInfo.from : anchorPosition
      let currentEndPos = localHasSelection && selectionInfo ? selectionInfo.to : anchorPosition
      let isStreaming = false
      const previousContent = useEditorStore.getState().content

      await streamSSE(
        `${API_BASE}/api/assist/simple`,
        body,
        (status, data) => {
          if (status === 'planning') {
            setIsPlanning(true)
            setIsGenerating(false)
          } else if (status === 'context_resolved') {
            if (Array.isArray(data.context_needed)) {
              setPlannerContextFiles(data.context_needed)
            }
          } else if (status === 'generating') {
            setIsPlanning(false)
            setIsGenerating(true)
          } else if (status === 'thinking_chunk') {
            appendThinkingChunk(data.chunk as string, false)
          } else if (status === 'chunk') {
            flushThinkingBuffer(false)
            setIsPlanning(false)
            setIsGenerating(true)
            if (harness !== 'none') {
              // Harness stdout is progress output — display only, never insert
              setStreamingChatText(prev => prev + (data.chunk as string))
            } else if (!isOnRunFile(run)) {
              // Open file changed mid-stream: these positions belong to another file.
              setNoticeText('Stopped: the open file changed during the AI edit.')
              abortRef.current?.abort()
            } else {
            const chunk = data.chunk as string
            const liveEditor = useEditorStore.getState().editor || activeEditor
            if (liveEditor && liveEditor.view && liveEditor.state && !liveEditor.isDestroyed) {
              let tr
              if (!isStreaming) {
                tr = liveEditor.state.tr.insertText(chunk, startPos, currentEndPos)
                isStreaming = true
              } else {
                tr = liveEditor.state.tr.insertText(chunk, currentEndPos)
              }
              liveEditor.view.dispatch(tr)
              currentEndPos = tr.mapping.map(currentEndPos)
              // No diff highlight on untitled docs (no file identity) —
              // plain insert only. Saved files keep the live highlight.
              if (useEditorStore.getState().currentFilePath) {
                liveEditor.commands.setAiHighlight(startPos, currentEndPos)
              }
              liveEditor.commands.setTextSelection(currentEndPos)
            }
            }
          } else if (status === 'tool' || status === 'tool_call') {
            // All four harnesses stream structured events and emit tool rows.
            setIsPlanning(false)
            setIsGenerating(true)
            handleIncomingToolCall(data)
            // Write/edit tool landed on disk → refresh the sidebar tree
            // (reads/globs are noise; the open document stays on the
            // merge-at-done path, this syncs added and deleted files).
            if (data.path && !['read', 'glob', 'grep'].includes(String(data.tool).toLowerCase())) scheduleFileRefresh()
          } else if (status === 'harness_done') {
            setIsPlanning(false)
            setIsGenerating(false)
            scheduleFileRefresh(0)
            applyHarnessResult(harnessBaseRef.current, harness, run.path)
              .then(({ conflicts, deleted, skipped }) => {
                if (skipped) {
                  setNoticeText(`${harnessLabel(harness)} finished after you switched files. Its changes are saved on disk; reopen the file to see them.`)
                } else if (deleted) {
                  setNoticeText(`The open file was deleted by ${harnessLabel(harness)}.`)
                } else if (conflicts > 0) {
                  setNoticeText(`${conflicts} paragraph${conflicts > 1 ? 's were' : ' was'} changed by both you and ${harnessLabel(harness)} — kept your version.`)
                }
                setPendingEditSelection(null)
              })
              .catch((e) => setErrorText('Error: ' + (e as Error).message))
          } else if (status === 'applied') {
            if (data.model_used) {
              useEditorStore.getState().setActiveModel(data.model_used as string)
            }
            const output = data.output as string
            if (!isOnRunFile(run)) {
              setNoticeText('The AI edit was discarded: the open file changed while it ran.')
              setPendingEditSelection(null)
              return
            }

            const liveEditor = useEditorStore.getState().editor || activeEditor
            if (liveEditor && liveEditor.view && liveEditor.state && !liveEditor.isDestroyed) {
              // File identity decides diff vs plain insert — not content
              // emptiness. An untitled doc (no path) can never be saved, so
              // never create a pending diff/highlight for it. A blank saved
              // file (has path) still gets the normal diff flow.
              const filePathAtApply = useEditorStore.getState().currentFilePath
              if (!filePathAtApply) {
                let chain = liveEditor.chain()
                chain = chain.deleteRange({ from: startPos, to: currentEndPos })
                chain = chain.insertContentAt(startPos, output)
                chain.run()
                liveEditor.commands.setTextSelection(startPos + output.length)
                const storage = liveEditor.storage as unknown as MarkdownStorage
                if (storage.markdown) {
                  setContent(storage.markdown.getMarkdown())
                }
              } else {
                const setAiPendingEdit = useEditorStore.getState().setAiPendingEdit
                const beforeSize = liveEditor.state.doc.content.size

                setAiPendingEdit({
                  filePath: filePathAtApply,
                  previousContent,
                  selectionRange: localHasSelection && selectionInfo ? { from: selectionInfo.from, to: selectionInfo.to } : null,
                  highlightFrom: startPos
                })

                let chain = liveEditor.chain()
                chain = chain.deleteRange({ from: startPos, to: currentEndPos })
                chain = chain.insertContentAt(startPos, output)
                chain.run()

                const afterSize = liveEditor.state.doc.content.size
                const endPos = currentEndPos + (afterSize - beforeSize)

                if (endPos > startPos) {
                  liveEditor.commands.setAiHighlight(startPos, endPos)
                  liveEditor.commands.setTextSelection(endPos)
                }

                const storage = liveEditor.storage as unknown as MarkdownStorage
                if (storage.markdown) {
                  const md = storage.markdown.getMarkdown()
                  setContent(md)
                  updateFileContent(filePathAtApply, md)
                  // Now that the result is in the document: what a reload needs to show the review again.
                  const pending = useEditorStore.getState().aiPendingEdit
                  if (pending && endPos > startPos) {
                    setAiPendingEdit({ ...pending, editorContent: md, highlightTo: endPos })
                  }
                }
              }
            }
            setPendingEditSelection(null)
          }
        },
        abortRef.current.signal
      )
      await fetchLogs()
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        wasAbortedRef.current = true
        // User cancelled — keep partial output visible, don't show error
      } else {
        console.error(err)
        setErrorText('Error: ' + (err as Error).message)
      }
    } finally {
      endAiRun(run)
      flushThinkingBuffer(false)
      setIsWorking(false)
      setIsPlanning(false)
      setIsGenerating(false)
      setPlannerContextFiles([])
      setActiveHarness('none')
      if (!wasAbortedRef.current) {
        setStreamingThinkingText('')
        setStreamingChatText('')
        setActiveInstruction('')
        setActiveRefFiles([])
      }
    }
  }

  const handleChat = async () => {
    if (!editor) return
    const inputEl = inputRef.current!
    const { text: currentInstruction, refPaths, selection: domSelection } = getInputData(inputEl)
    if (!currentInstruction) return

    // Pre-flight AI query save trigger
    await saveCurrentFile({ force: true })

    const selectionInfo = domSelection
    const localHasSelection = !!selectionInfo
    const selectionText = selectionInfo ? selectionInfo.text : ''

    setIsWorking(true)
    setIsPlanning(true)
    setIsGenerating(false)
    setPlannerContextFiles([])
    setStreamingThinkingText('')
    setStreamingChatText('')
    setActiveToolRows([])
    setActiveInstruction(currentInstruction)
    const currentRefFiles = Array.from(new Set(refPaths))
      .map(path => openedFiles.find(f => f.path === path))
      .filter((f): f is FileEntry => !!f)
    setActiveRefFiles(currentRefFiles)
    setErrorText('')
    setNoticeText('')
    harnessBaseRef.current = useEditorStore.getState().content
    setActiveHarness(harness)
    // Only harness chats edit files; tie those to the open file like edit runs.
    const run = harness !== 'none' ? beginAiRun() : null

    if (inputRef.current) {
      inputRef.current.textContent = ''
      setInstructionText('')
      setRawInstructionText('')
    }

    wasAbortedRef.current = false
    abortRef.current?.abort()
    abortRef.current = new AbortController()

    try {
      const cleanMessage = currentInstruction
        .replace(/\s*@selection\([^)]*\)\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()

      const activeFilename = currentFilePath ? currentFilePath.split('/').pop() : undefined

      const body: Record<string, unknown> = {
        content: content,
        message: cleanMessage,
        mode: 'chat',
        harness: harness,
        session_id: activeSessionId,
        ref_files: currentRefFiles.map(f => ({ name: f.name, path: f.path })),
        available_files: openedFiles.map(f => ({ name: f.name, path: f.path })),
        active_filename: activeFilename,
      }

      if (localHasSelection) {
        body.selected_text = selectionText
      }

      await streamSSE(
        `${API_BASE}/api/assist/simple`,
        body,
        (status, data) => {
          if (status === 'planning') {
            setIsPlanning(true)
            setIsGenerating(false)
          } else if (status === 'context_resolved') {
            if (Array.isArray(data.context_needed)) {
              setPlannerContextFiles(data.context_needed)
            }
          } else if (status === 'generating') {
            setIsPlanning(false)
            setIsGenerating(true)
          } else if (status === 'thinking_chunk') {
            appendThinkingChunk(data.chunk as string, false)
          } else if (status === 'chunk') {
            flushThinkingBuffer(false)
            setIsPlanning(false)
            setIsGenerating(true)
            setStreamingChatText(prev => prev + (data.chunk as string))
          } else if (status === 'tool' || status === 'tool_call') {
            flushThinkingBuffer(false)
            // All four harnesses stream structured events and emit tool rows.
            setIsPlanning(false)
            setIsGenerating(true)
            handleIncomingToolCall(data)
            // Write/edit tool landed on disk → refresh the sidebar tree
            // (reads/globs are noise; the open document stays on the
            // merge-at-done path, this syncs added and deleted files).
            if (data.path && !['read', 'glob', 'grep'].includes(String(data.tool).toLowerCase())) scheduleFileRefresh()
          } else if (status === 'chat') {
            flushThinkingBuffer(false)
            if (data.model_used) {
              useEditorStore.getState().setActiveModel(data.model_used as string)
            }
          } else if (status === 'harness_done') {
            flushThinkingBuffer(false)
            setIsPlanning(false)
            setIsGenerating(false)
            scheduleFileRefresh(0)
            applyHarnessResult(harnessBaseRef.current, harness, run ? run.path : null)
              .then(({ conflicts, deleted, skipped }) => {
                if (skipped) {
                  setNoticeText(`${harnessLabel(harness)} finished after you switched files. Its changes are saved on disk; reopen the file to see them.`)
                } else if (deleted) {
                  setNoticeText(`The open file was deleted by ${harnessLabel(harness)}.`)
                } else if (conflicts > 0) {
                  setNoticeText(`${conflicts} paragraph${conflicts > 1 ? 's were' : ' was'} changed by both you and ${harnessLabel(harness)} — kept your version.`)
                }
              })
              .catch((e) => setErrorText('Error: ' + (e as Error).message))
          }
        },
        abortRef.current.signal
      )
      await fetchLogs()
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        wasAbortedRef.current = true
        // User cancelled — keep partial output visible, don't show error
      } else {
        console.error(err)
        setErrorText('Error: ' + (err as Error).message)
      }
    } finally {
      if (run) endAiRun(run)
      flushThinkingBuffer(false)
      setIsWorking(false)
      setIsPlanning(false)
      setIsGenerating(false)
      setPlannerContextFiles([])
      setActiveHarness('none')
      if (!wasAbortedRef.current) {
        setStreamingThinkingText('')
        setStreamingChatText('')
        setActiveInstruction('')
        setActiveRefFiles([])
      }
    }
  }

  const handleReview = async () => {
    if (!currentFilePath) {
      toast.error('No chapter open to review.')
      return
    }

    if (isWorking || isReviewing) {
      handleStop()
      return
    }

    if (reviewScopeProblem()) return

    // A new review replaces the triage queue and its telemetry, so confirm in-app when either exists
    if (reviewIssues.length > 0 || Boolean(lastReviewTelemetryLog) || Boolean(reviewLogId)) {
      setShowStartReviewModal(true)
      return
    }

    await startReviewExecution()
  }

  /** Toasts and returns true when the chosen scope can't run (no selection, no scene). */
  const reviewScopeProblem = (): boolean => {
    const setup = currentReviewSetup()
    const selectionText = editorSelectionText(useEditorStore.getState().editor || editor)
    const problem = scopeProblem(setup.prefs, selectionText, setup.sceneIndexes)
    if (problem) toast.error(problem)
    return Boolean(problem)
  }

  const startReviewExecution = async () => {
    if (!currentFilePath) return
    if (reviewScopeProblem()) return
    const reviewSetup = currentReviewSetup()
    const reviewSelectionText = editorSelectionText(useEditorStore.getState().editor || editor)

    // Start from a clean slate: drop the previous queue, its highlights, analysis text and log link
    clearAllIssues()
    const liveEditor = useEditorStore.getState().editor || editor
    liveEditor?.commands.syncReviewDecorations?.()
    setSelectedTelemetryLog(null)
    setTelemetryRunId(null)
    setSuggestionProgress(null)

    setReviewError(null)
    setIsWorking(true)
    setIsPlanning(true)
    setIsGenerating(false)
    setIsReviewing(true)
    setReviewProgress('Initializing review pipeline...')
    setErrorText('')
    setNoticeText('')
    setStreamingThinkingText('')
    setReviewThinkingText('')
    thinkingBufferRef.current = ''
    reviewStageHeadersRef.current = new Set()
    setStreamingChatText('')
    // The last run's tool calls and file reads belong to that run, not this one
    setActiveToolRows([])
    setActiveRefFiles([])

    abortRef.current = new AbortController()

    // Section header in the analysis pane, written once per stage
    const appendStageHeader = (title: string) => {
      if (reviewStageHeadersRef.current.has(title)) return
      reviewStageHeadersRef.current.add(title)
      flushThinkingBuffer(true)
      setStreamingThinkingText(prev => {
        const updated = `${prev ? prev.replace(/\s*$/, '') + '\n\n---\n\n' : ''}### ${title}\n\n`
        setReviewThinkingText(updated)
        return updated
      })
    }

    try {
      const activeFilename = currentFilePath.split('/').pop() || currentFilePath
      const inputEl = inputRef.current
      let promptText = ''
      if (inputEl) {
        const { text, rawText } = getInputData(inputEl)
        promptText = text.trim() || rawText.trim()
      } else {
        promptText = instructionText.trim() || rawInstructionText.trim()
      }
      const message = promptText || 'Review chapter for continuity, pacing, character voice, and style.'
      // The bubble shows only what the author typed: the default instruction is not theirs
      setActiveInstruction(promptText)
      setReviewPrompt(promptText || null)
      setReviewAuthorGoal(message)
      const reviewRunSessionId = `rev_${crypto.randomUUID()}`
      setReviewSessionId(reviewRunSessionId)
      setPlannerContextFiles([])
      setReviewContextFiles([])
      setReviewReferenceChapters([])
      setActiveHarness(harness)
      const body = {
        active_file: currentFilePath,
        active_filename: activeFilename,
        message,
        max_issues: maxIssues,
        session_id: reviewRunSessionId,
        harness: harness,
        // Phase 3a: template, scope row and author focus (the typed text only, without the default)
        ...buildReviewRequestFields({
          template: reviewSetup.template,
          prefs: reviewSetup.prefs,
          authorFocus: promptText,
          selectionText: reviewSelectionText,
          sceneIndexes: reviewSetup.sceneIndexes,
          promptOverride: reviewSetup.promptOverride,
        }),
      }
      // "Edit for this run" applies to this run only
      useReviewIssueStore.getState().setPromptOverride(null)

      if (inputRef.current) {
        inputRef.current.textContent = ''
        setInstructionText('')
        setRawInstructionText('')
      }

      let issuesReceived = 0
      let streamFinished = false
      let streamErrorMessage: string | null = null
      let reviewNarrativeBuffer = ''

      await streamSSE(
        `${API_BASE}/api/assist/review`,
        body,
        (status, data) => {
          if (applyReviewRunEvent(status, data, currentFilePath)) {
            return
          } else if (status === 'planning') {
            setIsPlanning(true)
            setIsGenerating(false)
            setReviewProgress(data?.harness ? `Autonomous Review: Launching ${harnessLabel(String(data.harness || ''))}...` : 'Stage 1: Analyzing context and manifests...')
            appendStageHeader(data?.harness ? `Autonomous review: ${harnessLabel(String(data.harness))}` : 'Stage 1: Planning')
          } else if (status === 'tool' || status === 'tool_call') {
            handleIncomingToolCall(data)
            const toolName = data.tool || 'tool'
            const action = data.action ? ` - ${data.action}` : ''
            const detail = data.detail ? ` (${data.detail})` : ''
            const dur = data.duration_s ? ` [${data.duration_s}s]` : ''
            if (data.state === 'running') {
              setReviewProgress(`Running tool: ${toolName}${detail}${action}`)
            } else if (data.state === 'error') {
              setReviewProgress(`Tool error: ${toolName}${detail}${dur} (${data.error || 'Failed'})`)
            } else {
              setReviewProgress(`Completed: ${toolName}${detail}${action}${dur}`)
            }
          } else if (status === 'plan_resolved') {
            const chNeeded = Array.isArray(data.chapters_needed) ? data.chapters_needed.length : 1
            const ctxNeeded = Array.isArray(data.context_needed) ? data.context_needed.length : 0
            if (Array.isArray(data.context_needed)) {
              setPlannerContextFiles(data.context_needed)
              setReviewContextFiles(data.context_needed)
            }
            if (Array.isArray(data.chapters_needed)) {
              // The first entry is the chapter under review; the rest are reference chapters
              setReviewReferenceChapters(data.chapters_needed.slice(1))
            }
            if (data.reasoning) {
              const reasonStr = String(data.reasoning)
              // Only fall back to the plan's reasoning if the planner streamed no thinking
              setStreamingThinkingText(prev => {
                if (/^### Stage 1: Planning\s*$/.test(prev)) {
                  const updated = prev + reasonStr
                  setReviewThinkingText(updated)
                  return updated
                }
                return prev
              })
            }
            setReviewProgress(`Stage 2: Reviewing across ${chNeeded} chapters & ${ctxNeeded} ref files...`)
          } else if (status === 'generating') {
            flushThinkingBuffer(true)
            setIsPlanning(false)
            setIsGenerating(true)
            setReviewProgress('Stage 2: Generating structured editorial feedback...')
            appendStageHeader('Stage 2: Finding issues')
          } else if (status === 'progress') {
            if (data?.message) {
              const message = String(data.message)
              setReviewProgress(message)
              if (message.startsWith('Stage 3')) {
                appendStageHeader('Stage 3: Writing suggestions')
              }
            }
          } else if (status === 'findings') {
            const total = Number(data.total || 0)
            setSuggestionProgress(total > 0 ? { ready: issuesReceived, total } : null)
          } else if (status === 'thinking_chunk') {
            const chunk = String(data.chunk || '')
            if (chunk) {
              appendThinkingChunk(chunk, true)
            }
          } else if (status === 'chunk') {
            flushThinkingBuffer(true)
            setIsPlanning(false)
            setIsGenerating(true)
            const chunk = String(data.chunk || '')
            if (chunk) {
              setStreamingChatText(prev => prev + chunk)
              const isEndpointReview = harness === 'none'
              const prevNarrativeLen = reviewNarrativeBuffer.length
              reviewNarrativeBuffer += chunk
              if (!isEndpointReview) {
                const fenceIdx = reviewNarrativeBuffer.indexOf('```')
                const prevFenceIdx = prevNarrativeLen > 0 ? reviewNarrativeBuffer.slice(0, prevNarrativeLen).indexOf('```') : -1
                if (prevFenceIdx === -1) {
                  const delta = fenceIdx !== -1 ? reviewNarrativeBuffer.slice(prevNarrativeLen, fenceIdx) : chunk
                  if (delta) {
                    appendThinkingChunk(delta, true)
                  }
                }
              } else {
                // When running an endpoint review, suppress displaying the JSON output in the streaming response in the review panel
                const jsonStartIdx = reviewNarrativeBuffer.search(/```|\{|\[/)
                const prevSlice = reviewNarrativeBuffer.slice(0, prevNarrativeLen)
                const prevJsonIdx = prevSlice.search(/```|\{|\[/)
                if (prevJsonIdx === -1) {
                  const delta = jsonStartIdx !== -1 ? reviewNarrativeBuffer.slice(prevNarrativeLen, jsonStartIdx) : chunk
                  const trimmed = reviewNarrativeBuffer.trim()
                  if (delta && trimmed && !trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('```') && !trimmed.startsWith('"')) {
                    appendThinkingChunk(delta, true)
                  }
                }
              }
            }
            const approxTokens = Math.round(Number(data.char_count || 0) / 4)
            const hundreds = Math.floor(approxTokens / 100) * 100
            const nextProgress =
              hundreds > 0
                ? `Stage 3: Writing suggestions (~${hundreds.toLocaleString()} tokens)...`
                : 'Stage 3: Writing suggestions...'
            if (useReviewIssueStore.getState().reviewProgress !== nextProgress) {
              setReviewProgress(nextProgress)
            }
          } else if (status === 'issues' && Array.isArray(data.issues)) {
            flushThinkingBuffer(true)
            // Each compose batch lands in the queue as it arrives, so a later failure keeps it
            // The other options the review kept become browsable suggestions, so no regenerate is needed
            // Issues carry their placement: held findings go to the Held list, not the queue
            const batch = reviewIssuesFromEvent(data.issues, currentFilePath)
            issuesReceived += batch.filter(i => i.placement !== 'held').length
            setSuggestionProgress(prev => (prev ? { ...prev, ready: issuesReceived } : prev))
            addReviewIssues(batch)
            const batchEditor = useEditorStore.getState().editor || editor
            if (batchEditor && currentFilePath) {
              reanchorActiveIssues(batchEditor, currentFilePath)
              batchEditor.commands.syncReviewDecorations?.()
            }
          } else if (status === 'complete') {
            streamFinished = true
            flushThinkingBuffer(true)
            adoptFinalRunId(data)
            if (data?.partial === true) {
              const note = 'The review agent exited early; the findings it recorded are kept. Use Continue to resume it.'
              useReviewIssueStore.getState().addRunNote(note)
              toast.info(note)
            }
            if (Array.isArray(data?.notes)) {
              for (const item of data.notes) {
                if (typeof item === 'string' && item.trim()) {
                  useReviewIssueStore.getState().addRunNote(item)
                }
              }
            }
            if (data?.log_id) {
              setReviewLogId(String(data.log_id))
            }
            if (data?.log) {
              setLastReviewTelemetryLog(data.log)
            }
            setReviewProgress(null)
          } else if (status === 'error') {
            streamFinished = true
            flushThinkingBuffer(true)
            adoptFinalRunId(data)
            if (data?.log_id) {
              setReviewLogId(String(data.log_id))
            }
            if (data?.log) {
              setLastReviewTelemetryLog(data.log)
            }
            const detailMsg = String(data.detail || data.message || 'Review failed')
            streamErrorMessage = detailMsg
            throw new Error(detailMsg)
          }
        },
        abortRef.current.signal
      )

      if (streamErrorMessage) {
        throw new Error(streamErrorMessage)
      }
      if (!streamFinished) {
        throw new Error(
          'The review stopped before finishing: the connection to the server closed (it may have restarted).' +
            (issuesReceived > 0 ? ` The ${issuesReceived} suggestion(s) received so far are kept.` : '')
        )
      }

      if (issuesReceived > 0) {
        toast.success(`Review complete: ${issuesReceived} issue(s) identified.`)
      } else {
        toast.info('Review complete: no issues discovered.')
      }

      await fetchLogs()
      await fetchSettings()
    } catch (err: any) {
      flushThinkingBuffer(true)
      if (err.name === 'AbortError') {
        toast.info('Review aborted.')
      } else {
        const errorMsg = err.message || 'Review failed'
        setReviewError(errorMsg)
        setErrorText(errorMsg)
        toast.error(errorMsg)
      }
      try {
        await fetchLogs()
      } catch {
        // ignore fetch logs error
      }
    } finally {
      flushThinkingBuffer(true)
      confirmRunSaved()
      setIsWorking(false)
      setIsPlanning(false)
      setIsGenerating(false)
      setIsReviewing(false)
      setPlannerContextFiles([])
      setActiveHarness('none')
      setActiveInstruction('')
      setStreamingThinkingText('')
      setReviewProgress(null)
      setSuggestionProgress(null)
    }
  }

  const userClearedSelectionRef = useRef(false)

  // Reset userClearedSelectionRef whenever the user changes cursor or selection in the document
  useEffect(() => {
    userClearedSelectionRef.current = false
  }, [anchorPosition, selectedText])

  // Disable active selection auto-targeting in review mode and clear any lingering selection
  useEffect(() => {
    if (mode === 'review' && pendingEditSelection) {
      setPendingEditSelection(null)
      const liveEditor = useEditorStore.getState().editor || editor
      liveEditor?.commands.clearPromptSelectionHighlight()
    }
  }, [mode, pendingEditSelection, setPendingEditSelection, editor])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const rawTyped = inputRef.current ? getInputData(inputRef.current).rawText : rawInstructionText
    if (e.key === 'Backspace' && !rawTyped.trim() && pendingEditSelection) {
      e.preventDefault()
      userClearedSelectionRef.current = true
      setPendingEditSelection(null)
      if (inputRef.current) {
        const existingSelectionChip = inputRef.current.querySelector<HTMLElement>('[data-role="selection"]')
        if (existingSelectionChip) {
          removeChipWithTrailingSpace(existingSelectionChip)
        }
        inputRef.current.innerHTML = ''
      }
      const liveEditor = useEditorStore.getState().editor || editor
      liveEditor?.commands.clearPromptSelectionHighlight()
      handleInput()
      return
    }
    if (showFileDropdown && filteredFiles.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setHighlightedIndex((i) => Math.min(i + 1, filteredFiles.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setHighlightedIndex((i) => Math.max(i - 1, 0))
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        handleSelectFile(filteredFiles[highlightedIndex])
        return
      }
    }
    if (e.key === 'Escape' && showFileDropdown) {
      e.preventDefault()
      setShowFileDropdown(false)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (e.shiftKey) {
        document.execCommand('insertText', false, '\n')
      } else {
        if (!isWorking) {
          if (mode === 'chat') {
            if (instructionText) handleChat()
          } else if (mode === 'review') {
            handleReview()
          } else {
            if (instructionText) handleEdit()
          }
        }
      }
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    e.preventDefault()
    const text = e.clipboardData.getData('text/plain')
    document.execCommand('insertText', false, text)
  }

  const handleContentMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    if (target.classList.contains('chip-remove') || target.closest('.chip-remove')) {
      e.preventDefault()
      e.stopPropagation()
      const chip = target.closest('.inline-chip') as HTMLElement
      if (chip) {
        const isSelection = chip.dataset.role === 'selection'
        removeChipWithTrailingSpace(chip)
        if (isSelection) {
          userClearedSelectionRef.current = true
          setPendingEditSelection(null)
          const liveEditor = useEditorStore.getState().editor || editor
          liveEditor?.commands.clearPromptSelectionHighlight()
        }
        if (!inputRef.current?.textContent?.trim() && !inputRef.current?.querySelector('.inline-chip')) {
          if (inputRef.current) inputRef.current.innerHTML = ''
        }
        handleInput()
      }
    }
  }

  const isPromptEmpty = () => {
    const div = inputRef.current
    if (!div) return true
    return !div.textContent?.replace(/\u200B/g, '').trim() && !div.querySelector('.inline-chip')
  }

  const shouldAutoTargetParagraph = () =>
    harness === 'none' && mode === 'edit' && isPromptEmpty()

  const handlePromptFocus = () => {
    if (mode === 'review') return
    if (userClearedSelectionRef.current) return
    if (useEditorStore.getState().pendingEditSelection) return
    const liveEditor = useEditorStore.getState().editor || editor
    if (!liveEditor || liveEditor.isDestroyed || !liveEditor.state) return

    const { doc, selection } = liveEditor.state
    const { from, to, empty } = selection

    // 1. If an active selection already exists in the document:
    if (!empty) {
      const text = doc.textBetween(from, to, ' ')
      setPendingEditSelection({ from, to, text })
      liveEditor.commands.setPromptSelectionHighlight(from, to)
      return
    }

    // 2. If no active selection, auto-target the cursor's paragraph — but only
    //    in endpoint + Plan mode, and only when the prompt is still empty.
    if (!shouldAutoTargetParagraph()) return
    const pos = from
    if (pos >= 0 && pos <= doc.content.size) {
      const $pos = doc.resolve(pos)
      const parent = $pos.parent
      if (parent.isTextblock) {
        const text = parent.textContent
        const offset = $pos.parentOffset

        const trimmed = text.trim()
        if (trimmed.length === 0) {
          setPendingEditSelection(null)
          liveEditor.commands.clearPromptSelectionHighlight()
          return
        }

        // Check if cursor position is between two whitespace characters
        const isBetweenWhitespace =
          offset > 0 &&
          offset < text.length &&
          /\s/.test(text[offset - 1]) &&
          /\s/.test(text[offset])

        if (!isBetweenWhitespace) {
          const start = $pos.start()
          const end = $pos.end()
          if (end > start) {
            const blockText = doc.textBetween(start, end, ' ')
            // Target paragraph for assist without selecting document text
            setPendingEditSelection({ from: start, to: end, text: blockText })
            liveEditor.commands.setPromptSelectionHighlight(start, end)
          }
        } else {
          setPendingEditSelection(null)
          liveEditor.commands.clearPromptSelectionHighlight()
        }
      }
    }
  }

  // Handle sync of pendingEditSelection into inline tag chips and autofocus
  useEffect(() => {
    const div = inputRef.current
    if (!div) return

    if (pendingEditSelection) {
      // Find and remove any existing selection chip first to avoid duplicates
      const existingSelectionChip = div.querySelector<HTMLElement>('[data-role="selection"]')
      if (existingSelectionChip) {
        removeChipWithTrailingSpace(existingSelectionChip)
      }

      // If the input is empty or only whitespace/zwsp/br, reset it so no phantom space remains
      if (!div.textContent?.trim() && !div.querySelector('.inline-chip')) {
        div.innerHTML = ''
      }

      // Create the new selection tag/chip
      const chip = document.createElement('span')
      chip.contentEditable = 'false'
      chip.className = 'inline-chip inline-chip-selection'
      chip.dataset.role = 'selection'
      chip.dataset.from = String(pendingEditSelection.from)
      chip.dataset.to = String(pendingEditSelection.to)
      chip.dataset.text = pendingEditSelection.text

      const len = pendingEditSelection.text.length
      appendSelectionChipText(chip, len)

      // Add trailing space after the selection tag.
      const zwsp = document.createTextNode('\u200B ')
      const fragment = document.createDocumentFragment()
      fragment.appendChild(chip)
      fragment.appendChild(zwsp)

      // Always insert at the start of the input without any leading spaces
      if (div.firstChild) {
        div.insertBefore(fragment, div.firstChild)
      } else {
        div.appendChild(fragment)
      }

      // Set prompt selection highlight in editor
      const liveEditor = useEditorStore.getState().editor
      liveEditor?.commands.setPromptSelectionHighlight(pendingEditSelection.from, pendingEditSelection.to)

      // Focus and move caret after the space
      setTimeout(() => {
        const currentSel = window.getSelection()
        if (currentSel) {
          const rangeAfter = document.createRange()
          rangeAfter.setStartAfter(zwsp)
          rangeAfter.collapse(true)
          currentSel.removeAllRanges()
          currentSel.addRange(rangeAfter)
        }
        div.focus()
        handleInput()
      }, 0)
    } else {
      // When pendingEditSelection is null, clean up the selection chip if it exists in DOM
      const existingSelectionChip = div.querySelector<HTMLElement>('[data-role="selection"]')
      if (existingSelectionChip) {
        removeChipWithTrailingSpace(existingSelectionChip)
        if (!div.textContent?.trim() && !div.querySelector('.inline-chip')) {
          div.innerHTML = ''
        }
        handleInput()
      }
      const liveEditor = useEditorStore.getState().editor
      liveEditor?.commands.clearPromptSelectionHighlight()
    }
  }, [pendingEditSelection, handleInput, setPendingEditSelection])

  const plansOpen = usePlanThreadStore(s => s.plansOpen)
  const setPlansOpen = usePlanThreadStore(s => s.setPlansOpen)
  const showPlans = mode === 'chat' && plansOpen
  const hasHistory = filteredLogs.length > 0 || isWorking || !!errorText || !!noticeText

  const renderInputCard = () => (
    <div data-testid="assist-input-card" className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] focus-within:border-[var(--text-muted)] shadow-[0_2px_8px_rgba(0,0,0,0.04)] transition-[border-color,box-shadow] duration-200 rounded-[14px] pt-3 px-3 pb-2 flex flex-col relative animate-scale-in">
      {mode === 'review' && (() => {
        const activeEp = settings?.active_endpoint ? settings?.endpoints?.[settings.active_endpoint] : undefined
        const epKey = `${harness}|${settings?.active_endpoint ?? ''}|${activeEp?.context_window ?? ''}|${activeEp?.is_thinking ?? ''}`
        return (
          <ReviewSetupBar
            currentFilePath={currentFilePath}
            fileContent={content ?? ''}
            configKey={epKey}
            harness={harness}
            disabled={isWorking}
            getAuthorFocus={() => (inputRef.current ? getInputData(inputRef.current).text.trim() : instructionText.trim())}
          />
        )
      })()}
      <InputResizeHandle testId="assist-input-resize" onPointerDown={inputSize.startDrag} onReset={inputSize.reset} />
      <div className="flex items-start gap-1.5 w-full">
        <div
          ref={inputRef}
          style={inputSize.height !== null ? { height: inputSize.height } : undefined}
          contentEditable
          role="textbox"
          aria-multiline="true"
          onFocus={handlePromptFocus}
          onInput={handleInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onMouseDown={(e) => {
            const target = e.target as HTMLElement
            if (target.classList.contains('chip-remove') || target.closest('.chip-remove')) {
              handleContentMouseDown(e)
              return
            }
            handleContentMouseDown(e)
            handlePromptFocus()
          }}
          data-placeholder={
            mode === 'chat'
              ? 'Ask a question...'
              : mode === 'review'
              ? 'Audit chapter continuity, character voice, pacing...'
              : 'Describe changes...'
          }
          data-testid={mode === 'review' ? 'review-prompt-textarea' : undefined}
          data-show-placeholder={!rawInstructionText.trim() ? 'true' : undefined}
          className={`prompt-input flex-1 min-w-0 bg-transparent border-0 p-0 text-xs focus:ring-0 focus:outline-none resize-none text-[var(--text)] min-h-[44px] font-sans leading-relaxed whitespace-pre-wrap ${inputSize.height !== null ? 'overflow-y-auto' : ''}`}
        />
      </div>

      {showFileDropdown && (
        <div
          ref={dropdownRef}
          className="absolute left-2.5 right-2.5 bottom-full mb-1 z-50 bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[12px] overflow-hidden shadow-[0_4px_16px_rgba(0,0,0,0.03)]"
        >
          {filteredFiles.length === 0 ? (
            <div className="px-3 py-2 text-[11px] text-[var(--text-secondary)] font-sans text-center">
              No matching files
            </div>
          ) : (
            <div className="max-h-[200px] overflow-y-auto">
              {filteredFiles.map((file, index) => (
                <button
                  key={file.path}
                  onClick={() => handleSelectFile(file)}
                  onMouseEnter={() => setHighlightedIndex(index)}
                  className={`w-full flex items-center gap-2 px-3 py-2 text-left transition-colors cursor-pointer ${index === highlightedIndex
                    ? 'bg-[var(--bg-hover)]'
                    : 'hover:bg-[var(--bg-hover)]'
                    }`}
                >
                  <span className="text-xs text-[var(--text)] font-medium font-sans truncate">
                    {file.name}
                  </span>
                  <span className="text-[10px] text-[var(--text-muted)] font-sans truncate">
                    {file.path}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Input Action Bar */}
      <div className="flex items-center justify-between select-none">
        {/* Left Controls Group */}
        <div className="flex items-center">
          {/* Mode Switcher */}
          <div className="relative flex items-center" ref={modeDropdownRef}>
            <button
              data-testid="mode-switcher-button"
              onClick={() => {
                setMode(m => (m === 'edit' ? 'chat' : m === 'chat' ? 'review' : 'edit'))
              }}
              className="p-1 rounded-full transition-all duration-200 cursor-pointer -ml-1 text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)]"
              title={
                mode === 'edit'
                  ? 'Mode: Edit (click to switch to Chat)'
                  : mode === 'chat'
                  ? 'Mode: Chat (click to switch to Review)'
                  : 'Mode: Review (click to switch to Edit)'
              }
            >
              {mode === 'edit' && <span className="text-[var(--accent-brown)] flex items-center"><PlanModeIcon /></span>}
              {mode === 'chat' && <MessageSquare size={13} className="text-[var(--accent-brown)] shrink-0" />}
              {mode === 'review' && <Sparkles size={13} className="text-[var(--accent-brown)] shrink-0" />}
            </button>
            <button
              onClick={() => setShowModeDropdown(v => !v)}
              className="p-0.5 text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer"
              title="Select mode"
            >
              <ChevronDown className={`w-2.5 h-2.5 opacity-60 shrink-0 transition-transform duration-150 ${showModeDropdown ? 'rotate-180' : ''}`} />
            </button>
            {showModeDropdown && (
              <div className="absolute left-0 bottom-full mb-1 z-50 min-w-[150px] bg-[var(--bg-elevated)] border border-[var(--border-sidebar)]/70 rounded-[12px] p-1 shadow-lg animate-scale-in flex flex-col gap-0.5">
                <button
                  onClick={() => { setMode('edit'); setShowModeDropdown(false) }}
                  className={`flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-left text-[11px] font-sans cursor-pointer transition-colors ${
                    mode === 'edit' ? 'bg-[var(--bg-hover)] text-[var(--text-heading)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--border-sidebar)]/40'
                  }`}
                >
                  <PlanModeIcon />
                  <span className="flex-1">Edit</span>
                  {mode === 'edit' && <Check size={12} className="text-[var(--accent-brown)]" />}
                </button>
                <button
                  onClick={() => { setMode('chat'); setShowModeDropdown(false) }}
                  className={`flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-left text-[11px] font-sans cursor-pointer transition-colors ${
                    mode === 'chat' ? 'bg-[var(--bg-hover)] text-[var(--text-heading)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--border-sidebar)]/40'
                  }`}
                >
                  <MessageSquare size={13} />
                  <span className="flex-1">Chat</span>
                  {mode === 'chat' && <Check size={12} className="text-[var(--accent-brown)]" />}
                </button>
                <button
                  onClick={() => { setMode('review'); setShowModeDropdown(false) }}
                  className={`flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-left text-[11px] font-sans cursor-pointer transition-colors ${
                    mode === 'review' ? 'bg-[var(--bg-hover)] text-[var(--text-heading)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--border-sidebar)]/40'
                  }`}
                >
                  <Sparkles size={13} className="text-[var(--accent-brown)]" />
                  <span className="flex-1">Review</span>
                  {mode === 'review' && <Check size={12} className="text-[var(--accent-brown)]" />}
                </button>
              </div>
            )}
          </div>

          {/* Harness selector: logo only, name in tooltip + dropdown */}
          <div
            className="relative"
            ref={harnessDropdownRef}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return
              // One level back per press: flyout first, then the dropdown.
              e.stopPropagation()
              if (showEndpointFlyout) setShowEndpointFlyout(false)
              else setShowHarnessDropdown(false)
            }}
          >
            <button
              onClick={() => setShowHarnessDropdown(v => !v)}
              aria-label={harness === 'none'
                ? (activeEndpointName ? `Endpoint — ${activeEndpointName}` : 'Endpoint')
                : harnessLabel(harness)}
              className="ml-1 flex items-center gap-0.5 text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer"
            >
              <HarnessIcon id={harness} className="w-3.5 h-3.5" />
              <ChevronDown className={`w-2.5 h-2.5 opacity-60 shrink-0 transition-transform duration-150 ${showHarnessDropdown ? 'rotate-180' : ''}`} />
            </button>
            {showHarnessDropdown && (
              <div ref={harnessMenuRef} className="absolute left-0 bottom-full mb-1 z-50 min-w-[180px] bg-[var(--bg-elevated)] border border-[var(--border-sidebar)]/70 rounded-[12px] p-1 animate-scale-in flex flex-col gap-0.5">
                {/* Endpoint row opens the endpoint flyout — single trailing
                    slot: check when endpoint-mode is live, chevron otherwise. */}
                <button
                  onClick={handleEndpointRowClick}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-left transition-colors cursor-pointer hover:bg-[var(--border-sidebar)]/40 ${harness === 'none' ? 'text-[var(--text-heading)]' : 'text-[var(--text-secondary)]'}`}
                >
                  <HarnessIcon id="none" className="w-3.5 h-3.5" />
                  <span className="text-[11px] truncate flex-1">Endpoint</span>
                  <ChevronRight size={14} className={`shrink-0 opacity-60 transition-transform duration-150 ${showEndpointFlyout ? 'rotate-90' : ''}`} />
                </button>
                {harnessList.map(h => (
                  <HarnessOption
                    key={h.id}
                    id={h.id}
                    label={h.name}
                    disabled={!h.installed}
                    hint={h.installed ? undefined : 'not installed'}
                    selected={harness === h.id}
                    onSelect={() => { updateSettings({ default_harness: h.id }); setShowHarnessDropdown(false); setShowEndpointFlyout(false) }}
                  />
                ))}
                {showEndpointFlyout && endpointFlyoutPos && createPortal(
                  <div
                    ref={endpointFlyoutRef}
                    style={{
                      position: 'fixed',
                      left: endpointFlyoutPos.left,
                      top: endpointFlyoutPos.top,
                      width: endpointFlyoutPos.width,
                      maxHeight: endpointFlyoutPos.maxHeight,
                    }}
                    className="z-[70] overflow-y-auto bg-[var(--bg-elevated)] border border-[var(--border-sidebar)]/70 rounded-[12px] p-1 animate-scale-in flex flex-col gap-0.5"
                  >
                    {endpointEntries.length === 0 ? (
                      <div className="px-2.5 py-1.5 text-[11px] text-[var(--text-muted)]">
                        No endpoints yet
                      </div>
                    ) : (
                      endpointEntries.map(([id, ep]) => {
                        const isActive = harness === 'none' && settings?.active_endpoint === id
                        const displayName = id.replace('_', ' ')
                        return (
                          <button
                            key={id}
                            onClick={() => handlePickEndpoint(id)}
                            className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[8px] text-left transition-colors cursor-pointer hover:bg-[var(--border-sidebar)]/40 ${isActive ? 'bg-[var(--border-sidebar)]/40 text-[var(--text-heading)]' : 'text-[var(--text-secondary)]'}`}
                          >
                            <span className="flex-1 min-w-0">
                              <span className="flex items-center gap-1.5">
                                <span className="text-[11px] truncate min-w-0 capitalize" title={displayName}>{displayName}</span>
                                {ep.supports_vision && (
                                  <span title="Supports image input" className="flex shrink-0 text-[var(--text-muted)]">
                                    <Eye size={11} />
                                  </span>
                                )}
                                {ep.is_thinking !== false ? (
                                  <span title="Thinking enabled" className="flex shrink-0 text-[var(--text-muted)]">
                                    <Brain size={11} />
                                  </span>
                                ) : (
                                  <span title="Thinking disabled" className="flex shrink-0 text-[var(--text-muted)] opacity-50">
                                    <Brain size={11} />
                                  </span>
                                )}
                              </span>
                              {ep.model && (
                                <span className="block text-[10px] leading-tight truncate text-[var(--text-muted)]" title={ep.model}>{ep.model}</span>
                              )}
                            </span>
                            <Check size={14} className={`shrink-0 ${isActive ? 'text-[var(--accent-brown)]' : 'invisible'}`} />
                          </button>
                        )
                      })
                    )}
                    <div className="h-px bg-[var(--border-sidebar)]/60 my-0.5" />
                    <button
                      onClick={handleManageEndpoints}
                      className="w-full flex items-center px-2.5 py-1.5 rounded-[8px] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--border-sidebar)]/40 transition-colors cursor-pointer"
                    >
                      <span className="font-sans font-medium">Manage endpoints</span>
                    </button>
                  </div>,
                  document.body
                )}
              </div>
            )}
          </div>

        </div>

        {/* Context Ring and Action Button Group */}
        <div className="flex items-center gap-2 -mr-1.5">
          {/* Circular Context Ring (hidden when no window is known) */}
          {activeContextWindow ? (
          <div
            className={`group relative flex items-center gap-1.5 ${percentUsed === 0 ? 'opacity-45' : 'opacity-100'} transition-opacity duration-200`}
          >
            <span className="text-[10px] font-mono text-[var(--text-secondary)]">{Math.round(percentUsed)}%</span>
            <div className={`relative w-6 h-6 ${percentUsed >= 90 ? 'animate-pulse' : ''}`}>
              <svg viewBox="0 0 24 24" className="w-full h-full -rotate-90">
                <circle
                  cx="12" cy="12" r="9" strokeWidth="2"
                  className="fill-none stroke-[var(--border-subtle)]"
                />
                <circle
                  cx="12" cy="12" r="9" strokeWidth="2"
                  className="fill-none"
                  style={{
                    strokeDasharray: '56.55',
                    strokeDashoffset: `${56.55 * (1 - Math.min(100, percentUsed) / 100)}`,
                    stroke: percentUsed >= 90 ? '#ef4444' : percentUsed >= 70 ? '#d97706' : 'var(--accent-brown)',
                    transition: 'stroke-dashoffset 0.4s ease, stroke 0.4s ease'
                  }}
                  strokeLinecap="round"
                />
              </svg>
            </div>

            {/* Custom Tooltip */}
            <div className="pointer-events-none absolute bottom-[calc(100%+8px)] right-0 opacity-0 group-hover:opacity-100 invisible group-hover:visible transition-opacity bg-[var(--bg-elevated)] border border-[var(--border)] shadow-[0_4px_16px_rgba(0,0,0,0.06)] rounded-[8px] p-2.5 z-50 whitespace-nowrap text-[10.5px] font-mono text-[var(--text-secondary)] leading-relaxed flex flex-col gap-0.5 animate-fade-in origin-bottom-right">
              <div className="flex justify-between gap-4">
                <span>Context (last request):</span>
                <span className="text-[var(--text)]">{contextUsedTokens.toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span>Session input:</span>
                <span className="text-[var(--text)]">{sessionInputTokens.toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span>Session output:</span>
                <span className="text-[var(--text)]">{sessionOutputTokens.toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span>Context window:</span>
                <span className="text-[var(--text)]">{activeContextWindow.toLocaleString()}</span>
              </div>
              <div className="border-t border-[var(--border)] my-1"></div>
              <div className="flex justify-between gap-4">
                <span className="text-[var(--text)] font-medium">{percentUsed.toFixed(1)}% used</span>
                <span>({percentLeft.toFixed(1)}% left)</span>
              </div>
            </div>
          </div>
          ) : null}

          {/* Action Button: Stop when working, Send/Submit otherwise */}
          <button
            data-testid={mode === 'review' ? 'run-review-button' : undefined}
            onClick={() => {
              if (isWorking) {
                handleStop()
              } else if (mode === 'chat') {
                handleChat()
              } else if (mode === 'review') {
                handleReview()
              } else {
                handleEdit()
              }
            }}
            disabled={!isWorking && mode !== 'review' && !instructionText}
            className={`
              flex items-center justify-center transition-[background-color,transform,opacity] duration-150 cursor-pointer select-none border rounded-full w-6 h-6 shrink-0 active:scale-[0.9] 
              ${isWorking
                ? 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--danger)] hover:bg-[var(--danger-bg)] border-[var(--border-subtle)] hover:border-[var(--danger-muted)]'
                : 'bg-[var(--accent-brown)] hover:bg-[var(--accent-brown-hover)] text-[var(--text-inverse)] disabled:bg-[var(--bg-disabled)] disabled:text-[var(--text-disabled)] disabled:border-transparent border-transparent'
              }
            `}
            title={
              isWorking
                ? 'Stop generation'
                : mode === 'chat'
                ? 'Send Message'
                : mode === 'review'
                ? 'Run Review'
                : hasSelection
                ? 'Replace Selection'
                : 'Insert Content'
            }
          >
            {isWorking ? (
              <svg xmlns="http://www.w3.org/2000/svg" className="w-3 h-3" viewBox="0 0 24 24" fill="currentColor">
                <rect x="4" y="4" width="16" height="16" rx="2" />
              </svg>
            ) : (
              <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="12" y1="19" x2="12" y2="5" />
                <polyline points="5 12 12 5 19 12" />
              </svg>
            )}
          </button>
        </div>
      </div>
    </div>
  )

  return (
    <div ref={containerRef} className="flex flex-col w-full h-full select-none animate-fade-in overflow-hidden">
      {/* Header: tokens on left, actions on right */}
      <div className="flex items-center justify-between gap-1.5 pb-1.5 select-none shrink-0 w-full animate-fade-in">
        {/* Header Title */}
        <div className="text-[12px] font-medium text-[var(--text-heading)] font-serif pl-1">
          {mode === 'chat' && <ChatPlansTabs />}
        </div>
        {/* Action Buttons Group */}
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => {
              const newId = crypto.randomUUID()
              setActiveSessionId(newId)
              setPlansOpen(false)
            }}
            className="flex items-center justify-center w-7 h-7 text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--border-sidebar)]/60 rounded-[6px] transition-all cursor-pointer active:scale-[0.95]"
            title="New Chat"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="w-3.5 h-3.5">
              <path d="M10 3v14M3 10h14" />
            </svg>
          </button>

          <div className="relative">
            <button
              data-testid="assist-history-button"
              onClick={handleHistoryOpen}
              className="flex items-center justify-center w-7 h-7 text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--border-sidebar)]/60 rounded-[6px] transition-all cursor-pointer active:scale-[0.95]"
              title="History"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="var(--text-secondary)"><g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75"><path d="M11.25 7.75v5h3" /><path d="M4.855 7.875a8.25 8.25 0 1 1-.824 6.26m-.176-5.26v-4.75m0 4.75h4.75" /></g></svg>
            </button>

            {showHistoryDropdown && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setShowHistoryDropdown(false)} />
                <div
                  data-testid="assist-history-menu"
                  className={`absolute right-0 top-full mt-1.5 z-50 bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] overflow-hidden ${historyView === 'reviews' ? 'w-[280px]' : 'w-[220px]'} py-1 animate-scale-in`}
                >
                  {/* Chats / Reviews / Imagine toggle */}
                  <div className="flex items-center mx-2 mt-1 mb-1 gap-3">
                    {HISTORY_TABS.map(({ view, label }) => (
                      <button
                        key={view}
                        data-testid={`history-tab-${view}`}
                        onClick={() => handleHistoryViewChange(view)}
                        className={`relative flex h-6 items-center text-[11px] transition-colors cursor-pointer ${historyView === view
                          ? 'text-[var(--text-heading)] font-medium'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
                          }`}
                      >
                        {label}
                        {historyView === view && (
                          <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-[var(--accent-brown)] rounded-full" />
                        )}
                      </button>
                    ))}
                  </div>
                  {historyView === 'reviews' ? (
                    <div className="max-h-[320px] overflow-y-auto px-1">
                      <ReviewRunList onOpen={handleReviewOpen} disabled={isWorking || isReviewing} />
                    </div>
                  ) : historyView === 'chats' ? (
                    sessions.length === 0 ? (
                    <div className="px-3 py-2 text-center text-[11px] text-[var(--text-muted)] font-sans">
                      No logs
                    </div>
                  ) : (
                    <>
                      {sessions.slice(0, sessionLoadCount).map(session => (
                        <div key={session.id} className="group flex items-center gap-1 px-2 py-1 rounded-[4px] mx-1 hover:bg-[var(--bg-hover)] transition-colors">
                          <button
                            onClick={() => handleSessionOpen(session)}
                            className={`flex-1 min-w-0 text-left text-[11px] cursor-pointer ${activeSessionId === session.id ? 'text-[var(--text-heading)]' : 'text-[var(--text-secondary)]'}`}
                          >
                            <span className="truncate block pr-1">{session.name}</span>
                          </button>
                          <button
                            onClick={async (e) => {
                              e.stopPropagation()
                              try {
                                const res = await fetch(`${API_BASE}/api/assist/simple/session/${session.id}`, { method: 'DELETE' })
                                if (!res.ok) {
                                  console.warn('DELETE session returned', res.status)
                                  toast.error('Could not delete that session.')
                                }
                              } catch (e) {
                                console.error('Failed to delete session:', e)
                                toast.error('Could not delete that session.')
                              }
                              if (activeSessionId === session.id) {
                                setActiveSessionId(crypto.randomUUID())
                              }
                              await fetchLogs()
                            }}
                            className="flex items-center justify-center w-5 h-5 text-[var(--text-secondary)]/60 hover:text-red-500 hover:bg-[var(--border-sidebar)]/60 rounded-[4px] transition-all cursor-pointer active:scale-[0.9] opacity-0 group-hover:opacity-100"
                            title="Delete session"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                      {sessions.length > sessionLoadCount && (
                        <button
                          onClick={() => setSessionLoadCount(c => c + 5)}
                          className="w-full px-3 py-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] text-center transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                        >
                          Show {sessions.length - sessionLoadCount} more...
                        </button>
                      )}
                    </>
                  )
                  ) : (
                    /* Images view: thumbnail + light info; details in popup */
                    <div className="max-h-[320px] overflow-y-auto">
                      {imageLogs === null ? (
                        <div className="px-3 py-2 text-center text-[11px] text-[var(--text-muted)] font-sans">
                          Loading…
                        </div>
                      ) : imageLogs.length === 0 ? (
                        <div className="px-3 py-2 text-center font-sans">
                          <div className="text-[11px] text-[var(--text-muted)]">No imagines</div>
                        </div>
                      ) : (
                        <>
                          {imageLogs.slice(0, imageLoadCount).map((log, i) => (
                            <div
                              key={imageKey(log, i)}
                              className="group flex items-center gap-1 px-2 py-1 mx-1 mb-0.5 rounded-[4px] hover:bg-[var(--bg-hover)] transition-colors"
                            >
                              <button
                                onClick={() => { setSelectedImage(log); setShowHistoryDropdown(false) }}
                                className="flex-1 min-w-0 flex items-center gap-2 text-left cursor-pointer"
                              >
                                {log.path ? (
                                  <img
                                    src={`${API_BASE}/api/workspace/media/${log.path}`}
                                    alt=""
                                    className="h-9 w-9 rounded-[4px] border border-[var(--border-subtle)] object-cover shrink-0"
                                  />
                                ) : (
                                  <span className="h-9 w-9 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-hover)] shrink-0" />
                                )}
                                <span className="flex-1 min-w-0">
                                  <span className="truncate block text-[11px] text-[var(--text-secondary)] pr-1">
                                    {(log.prompt || log.final_prompt || 'Untitled').slice(0, 60)}
                                  </span>
                                  <span className="truncate block text-[10px] text-[var(--text-muted)] pr-1">
                                    {log.timestamp ? new Date(log.timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : ''}
                                    {log.timestamp ? ` ${new Date(log.timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` : ''}
                                  </span>
                                </span>
                              </button>
                              <button
                                onClick={(e) => handleDeleteImageLog(e, log, i)}
                                className="flex items-center justify-center w-5 h-5 text-[var(--text-secondary)]/60 hover:text-red-500 hover:bg-[var(--border-sidebar)]/60 rounded-[4px] transition-all cursor-pointer active:scale-[0.9] opacity-0 group-hover:opacity-100 shrink-0"
                                title="Delete log entry"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          ))}
                          {imageLogs.length > imageLoadCount && (
                            <button
                              onClick={() => setImageLoadCount(c => c + 10)}
                              className="w-full px-3 py-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] text-center transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                            >
                              Show {imageLogs.length - imageLoadCount} more...
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Settings Button */}
          <button
            onClick={() => setShowSettings(true)}
            className="flex items-center justify-center w-7 h-7 text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--border-sidebar)]/60 rounded-[6px] transition-all cursor-pointer active:scale-[0.95]"
            title="Settings"
          >
            <Settings size={14} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {mode === 'review' ? (
        <div className="flex-1 overflow-y-auto flex flex-col gap-3 pr-1 pt-2 min-h-0 select-text">
          {/* A finished run: a terse line of its settings instead of the prompt bubble */}
          {reviewRunMeta && !isWorking && <ReviewRunSummary meta={reviewRunMeta} />}
          {(activeInstruction || reviewPrompt || isWorking) && (
            <div className="flex flex-col gap-2.5 animate-fade-in shrink-0">
              {/* The author's typed focus, while the run is under way (or for a run without saved settings) */}
              {(activeInstruction || reviewPrompt) && !(reviewRunMeta && !isWorking) && <div data-testid="review-prompt-bubble" className="self-end max-w-[85%] bg-[var(--bg-bubble)] border border-[var(--border)] rounded-[16px] rounded-tr-[4px] px-3.5 py-2.5 font-sans text-xs text-[var(--text)] shadow-none leading-relaxed select-text flex flex-wrap items-center gap-1 opacity-70">
                <span>{renderUserPrompt(activeInstruction || reviewPrompt || '')}</span>
              </div>}
              {/* Context Readings Logs */}
              {isWorking && activeRefFiles.map((file) => (
                <div key={file.path} className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] font-sans select-none ml-1 min-w-0 overflow-hidden">
                  <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                  <span className="truncate min-w-0 break-all">Reading {file.name}</span>
                </div>
              ))}
              {/* Planner context files */}
              {isWorking && plannerContextFiles
                .filter(filepath => {
                  const name = filepath.split('/').pop() || filepath
                  return !activeRefFiles.some(f => f.name === name)
                })
                .map((filepath) => {
                  const name = filepath.split('/').pop() || filepath
                  return (
                    <div key={filepath} className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] font-sans select-none ml-1 min-w-0 overflow-hidden">
                      <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                      <span className="truncate min-w-0 break-all">Reading {name}</span>
                    </div>
                  )
                })}

              {/* Harness tool calls (structured harnesses) */}
              {isWorking && activeToolRows.map((t, i) => (
                <div
                  key={`review-htool-${i}`}
                  className="group relative flex items-start gap-1.5 text-[11.5px] text-[var(--text-secondary)] font-sans py-0.5 px-1 rounded hover:bg-[var(--bg-elevated)]/60 cursor-pointer transition-colors"
                  title={`${t.tool}${t.action ? ` - ${t.action}` : ''}${t.detail ? ` (${t.detail})` : ''}`}
                  onMouseEnter={(e) => handleToolMouseEnter(t, e.currentTarget)}
                  onMouseLeave={handleToolMouseLeave}
                >
                  <div className="mt-1 shrink-0 flex items-center justify-center">
                    {t.state === 'running' ? (
                      <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
                    ) : t.state === 'error' ? (
                      <span className="w-2 h-2 rounded-full bg-rose-500" />
                    ) : (
                      <span className="w-2 h-2 rounded-full bg-emerald-500" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1 break-words whitespace-normal leading-snug">
                    <span className={`font-mono text-[11px] font-semibold mr-1.5 ${
                      t.state === 'error'
                        ? 'text-rose-600 dark:text-rose-400'
                        : t.state === 'running'
                          ? 'text-blue-600 dark:text-blue-400'
                          : 'text-[var(--text-heading)]'
                    }`}>
                      {t.state === 'running' ? '▶' : t.state === 'error' ? '✗' : '✓'} {t.tool}
                    </span>
                    {t.action && (
                      <span className="text-[var(--text)] text-[11px] mr-1">
                        {t.action}
                      </span>
                    )}
                    {t.detail && (
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)] break-all">
                        ({t.detail})
                      </span>
                    )}
                    {t.duration_s !== undefined && (
                      <span className="text-[10px] text-[var(--text-muted)] ml-1 font-mono shrink-0">
                        [{t.duration_s}s]
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Phase-aware review status indicator */}
          {isWorking && (
            <div className="flex items-center gap-2 text-xs font-serif italic py-1 px-1 select-none min-w-0">
              <div className={`status-indicator-square shrink-0 mt-0.5 ${isPlanning ? 'animate-planning' : isGenerating ? 'animate-generating-pulse' : ''}`}>
                <div className={`status-indicator-inner ${isGenerating ? 'animate-orbit' : ''}`} />
              </div>
              <span
                className="animate-shimmer break-words whitespace-normal leading-snug flex-1 min-w-0"
                title={reviewProgress || (isPlanning ? 'Planning review context...' : isGenerating ? 'Generating editorial feedback...' : 'Reviewing chapter...')}
              >
                {reviewProgress || (isPlanning ? 'Planning review context...' : isGenerating ? 'Generating editorial feedback...' : 'Reviewing chapter...')}
              </span>
              <div className="flex items-center gap-1.5 shrink-0 ml-auto not-italic">
                <span className="font-mono text-[10.5px] text-[var(--accent-brown)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-1.5 py-0.5 rounded-[4px] tabular-nums flex items-center gap-1 shadow-2xs">
                  <Clock className="w-3 h-3 text-[var(--accent-brown)]" />
                  <span>{formatElapsed(elapsedSeconds)}</span>
                </span>
                <button
                  data-testid="cancel-active-review-button"
                  onClick={() => handleStop()}
                  className="px-2 py-0.5 rounded-[4px] bg-[var(--bg-elevated)] hover:bg-[var(--danger-bg)] border border-[var(--border-subtle)] hover:border-[var(--danger-muted)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--danger)] transition-colors cursor-pointer shadow-2xs flex items-center gap-1"
                  title="Cancel review"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  <span>Cancel</span>
                </button>
              </div>
            </div>
          )}

          {reviewError && (
            <div className="flex items-start gap-2 p-2.5 bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 rounded-[8px] text-[11.5px] leading-relaxed">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
              <div className="flex-1 min-w-0">
                <span className="font-semibold block mb-0.5">Review Failed:</span>
                <span className="block mb-2">{reviewError}</span>
                {latestReviewLog && (
                  <button
                    data-testid="inspect-review-failure-telemetry-btn"
                    onClick={() => setSelectedTelemetryLog(latestReviewLog as AssistLogEntry)}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-[4px] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer shadow-2xs"
                    title="Inspect failure context, prompts, and thinking trace"
                  >
                    <Activity className="w-3 h-3 text-[var(--accent-brown)]" />
                    <span>Inspect Failure Telemetry</span>
                  </button>
                )}
              </div>
              <button
                onClick={() => setReviewError(null)}
                className="text-red-500 hover:text-red-700 p-0.5 rounded cursor-pointer"
                title="Dismiss error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <ReviewPanel
            latestReviewLog={latestReviewLog}
            onOpenTelemetry={log => setSelectedTelemetryLog(log as AssistLogEntry)}
            onOpenRunTelemetry={(runId, log) => {
              setTelemetryRunId(runId)
              setSelectedTelemetryLog(log)
            }}
            thinkingText={streamingThinkingText || reviewThinkingText}
            isWorking={isWorking}
            elapsedSeconds={elapsedSeconds}
            suggestionProgress={suggestionProgress}
          />
        </div>
      ) : showPlans ? (
        <PlansPanel onOpenTelemetry={setSelectedTelemetryLog} />
      ) : (
        <>
          {/* History area (scrollable). Hunk decisions live in the editor's diff
              pane now, so this panel stays purely a chat. */}
      {hasHistory && (
        <>
          <div className="flex-1 overflow-y-auto flex flex-col gap-4 pr-1 pt-2 min-h-0 select-text">
            {displayLogs.map((log) => {
              const plannerContextFiles: string[] = (() => {
                if (!log.planner_output) return []
                try {
                  const start = log.planner_output.indexOf('{')
                  const end = log.planner_output.lastIndexOf('}') + 1
                  if (start !== -1 && end > start) {
                    const data = JSON.parse(log.planner_output.slice(start, end))
                    if (Array.isArray(data.context_needed)) {
                      return data.context_needed
                    }
                  }
                } catch {
                  // Malformed planner output has no context entries.
                }
                return []
              })()

              return (
                <div key={log.id} className="flex flex-col gap-3">
                  {/* User Speech Capsule Bubble */}
                  <div className="self-end max-w-[85%] bg-[var(--bg-bubble)] border border-[var(--border)] rounded-[16px] rounded-tr-[4px] px-3.5 py-2.5 font-sans text-xs text-[var(--text)] shadow-none leading-relaxed select-text flex flex-wrap items-center gap-1 animate-scale-in relative group pr-8">
                    <span>{renderUserPrompt(cleanUserPrompt(log))}</span>
                    <button
                      onClick={() => handleCopyPrompt(log)}
                      className="absolute bottom-1.5 right-1.5 p-1 rounded-md text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] transition-all cursor-pointer opacity-0 group-hover:opacity-100 duration-200"
                      title="Copy prompt"
                    >
                      {copiedId === log.id ? (
                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-green-600 dark:text-green-400">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      ) : (
                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                        </svg>
                      )}
                    </button>
                  </div>

                  {/* AI Assistant Plain Text Response */}
                  <div className="flex flex-col gap-1.5 self-start w-full select-text max-w-full py-1 animate-scale-in">
                    <div className="flex items-center gap-2 select-none text-[var(--text-muted)]">
                      <button
                        onClick={() => setSelectedTelemetryLog(log as AssistLogEntry)}
                        className="flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer shadow-2xs"
                        title="Open detailed telemetry and context breakdown"
                      >
                        <Activity className="w-3 h-3 text-[var(--accent-brown)]" />
                        <span>Telemetry</span>
                        {(log.total_tokens || log.prompt_tokens) ? (
                          <span className="font-mono text-[9px] text-[var(--text-muted)]">
                            · {(log.total_tokens || ((log.prompt_tokens || 0) + (log.completion_tokens || 0))).toLocaleString()} toks
                          </span>
                        ) : null}
                      </button>
                    </div>
                    {/* Thinking dropdown — visible when thinking output exists */}
                    {log.thinking_output && (
                      <div className="mt-0.5">
                        <ThinkingDropdown text={log.thinking_output} defaultOpen={false} />
                      </div>
                    )}

                    {/* Always-visible context rows — ref files + planner context + selection */}
                    {((log.ref_files && log.ref_files.length > 0) || log.selected_text || plannerContextFiles.length > 0) && (() => {
                      const uniqueFiles = new Map<string, string>()
                      log.ref_files?.forEach(f => uniqueFiles.set(f.name, f.name))
                      // Only add planner files not already shown as user-tagged chips
                      const refFileNames = new Set((log.ref_files || []).map(f => f.name))
                      plannerContextFiles.forEach(f => {
                        const name = f.split('/').pop() || f
                        if (!refFileNames.has(name)) uniqueFiles.set(name, name)
                      })

                      return (
                        <div className="flex flex-col gap-1 mt-1 select-none">
                          {Array.from(uniqueFiles.values()).map((name, i) => (
                            <div key={i} className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)] font-sans">
                              <svg xmlns="http://www.w3.org/2000/svg" className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0z" />
                                <circle cx="12" cy="12" r="3" />
                              </svg>
                              <span>Read {name}</span>
                            </div>
                          ))}
                          {log.selected_text && (
                            <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)] font-sans">
                              <svg xmlns="http://www.w3.org/2000/svg" className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0z" />
                                <circle cx="12" cy="12" r="3" />
                              </svg>
                              <span>Read editor selection ({log.selected_text.length} ch)</span>
                            </div>
                          )}
                        </div>
                      )
                    })()}

                    <div className={`text-xs font-sans leading-relaxed select-text mt-1 ${log.success === false ? 'text-[var(--danger)] font-medium whitespace-pre-wrap' : 'text-[var(--text)]'}`}>
                      {log.success === false ? log.output : renderMarkdown(log.output)}
                    </div>
                  </div>
                </div>
              )
            })}

            {isWorking && activeInstruction && (
              <div className="flex flex-col gap-2.5 animate-fade-in">
                {/* User Prompt */}
                <div className="self-end max-w-[85%] bg-[var(--bg-bubble)] border border-[var(--border)] rounded-[16px] rounded-tr-[4px] px-3.5 py-2.5 font-sans text-xs text-[var(--text)] shadow-none leading-relaxed select-text flex flex-wrap items-center gap-1 opacity-70">
                  <span>{renderUserPrompt(activeInstruction)}</span>
                </div>
                {/* Context Readings Logs */}
                {activeRefFiles.map((file) => (
                  <div key={file.path} className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] font-sans select-none ml-1 min-w-0 overflow-hidden">
                    <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                    <span className="truncate min-w-0 break-all">Reading {file.name}</span>
                  </div>
                ))}
                {/* Planner context files — only show ones the user didn't already tag */}
                {plannerContextFiles
                  .filter(filepath => {
                    const name = filepath.split('/').pop() || filepath
                    return !activeRefFiles.some(f => f.name === name)
                  })
                  .map((filepath) => {
                    const name = filepath.split('/').pop() || filepath
                    return (
                      <div key={filepath} className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] font-sans select-none ml-1 min-w-0 overflow-hidden">
                        <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                        <span className="truncate min-w-0 break-all">Reading {name}</span>
                      </div>
                    )
                  })}

                {/* Harness tool calls (structured harnesses) */}
                {activeToolRows.map((t, i) => (
                  <div
                    key={`htool-${i}`}
                    className="group relative flex items-start gap-1.5 text-[11.5px] text-[var(--text-secondary)] font-sans py-0.5 px-1 rounded hover:bg-[var(--bg-elevated)]/60 cursor-pointer transition-colors"
                    title={`${t.tool}${t.action ? ` - ${t.action}` : ''}${t.detail ? ` (${t.detail})` : ''}`}
                    onMouseEnter={(e) => handleToolMouseEnter(t, e.currentTarget)}
                    onMouseLeave={handleToolMouseLeave}
                  >
                    <div className="mt-1 shrink-0 flex items-center justify-center">
                      {t.state === 'running' ? (
                        <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
                      ) : t.state === 'error' ? (
                        <span className="w-2 h-2 rounded-full bg-rose-500" />
                      ) : (
                        <span className="w-2 h-2 rounded-full bg-emerald-500" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 break-words whitespace-normal leading-snug">
                      <span className={`font-mono text-[11px] font-semibold mr-1.5 ${
                        t.state === 'error'
                          ? 'text-rose-600 dark:text-rose-400'
                          : t.state === 'running'
                            ? 'text-blue-600 dark:text-blue-400'
                            : 'text-[var(--text-heading)]'
                      }`}>
                        {t.state === 'running' ? '▶' : t.state === 'error' ? '✗' : '✓'} {t.tool}
                      </span>
                      {t.action && (
                        <span className="text-[var(--text)] text-[11px] mr-1">
                          {t.action}
                        </span>
                      )}
                      {t.detail && (
                        <span className="font-mono text-[10.5px] text-[var(--text-muted)] break-all">
                          ({t.detail})
                        </span>
                      )}
                      {t.duration_s !== undefined && (
                        <span className="text-[10px] text-[var(--text-muted)] ml-1 font-mono shrink-0">
                          [{t.duration_s}s]
                        </span>
                      )}
                    </div>
                  </div>
                ))}

                {streamingThinkingText && (
                  <div className="self-start w-full">
                    <ThinkingDropdown
                      text={streamingThinkingText}
                      defaultOpen={true}
                      isStreaming={isWorking}
                      elapsedSeconds={elapsedSeconds}
                    />
                  </div>
                )}

                {/* Live chat stream render (also harness progress output) */}
                {(mode === 'chat' || activeHarness !== 'none') && streamingChatText && (
                  <div className="flex flex-col gap-1.5 self-start w-full select-text max-w-full py-1 animate-scale-in">
                    <div className="text-xs font-sans leading-relaxed select-text text-[var(--text)]">
                      {renderMarkdown(streamingChatText)}
                    </div>
                  </div>
                )}

                {/* Phase-aware status indicator */}
                <div className="flex items-center gap-2 text-xs font-serif italic py-1 select-none" ref={outputRef}>
                  <div className={`status-indicator-square ${isPlanning ? 'animate-planning' : isGenerating ? 'animate-generating-pulse' : ''}`}>
                    <div className={`status-indicator-inner ${isGenerating ? 'animate-orbit' : ''}`} />
                  </div>
                  <span className="animate-shimmer">
                    {activeHarness !== 'none' && isWorking ? `${harnessLabel(activeHarness)} working…` : isPlanning ? 'Planning...' : isGenerating ? 'Generating...' : 'Thinking about the edit...'}
                  </span>
                  <span className="font-mono text-[10.5px] not-italic text-[var(--accent-brown)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-1.5 py-0.5 rounded-[4px] ml-auto tabular-nums flex items-center gap-1 shadow-2xs">
                    <Clock className="w-3 h-3 text-[var(--accent-brown)]" />
                    <span>{formatElapsed(elapsedSeconds)}</span>
                  </span>
                </div>
              </div>
            )}

            {errorText && (
              <div className="flex items-center gap-1.5 text-xs text-[var(--danger)] bg-[var(--danger-bg)] border border-[var(--danger-muted)] rounded-[8px] px-2.5 py-2 font-sans self-start select-none animate-fade-in" ref={outputRef}>
                <span>{errorText}</span>
              </div>
            )}

            {noticeText && (
              <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[8px] px-2.5 py-2 font-sans self-start select-none animate-fade-in">
                <span>{noticeText}</span>
              </div>
            )}

            {mode === 'chat' && !isWorking && displayLogs.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                {harness !== 'none' && agreedText && (
                  <ApplyInEditButton onApply={() => {
                    setMode('edit')
                    void handleEdit(agreedText)
                  }} />
                )}
                <TurnIntoPlanButton chatText={() => displayLogs.map(l => `AUTHOR: ${cleanUserPrompt(l)}\n\nASSISTANT: ${l.output}`).join('\n\n')} />
              </div>
            )}
          </div>
        </>
      )}

      {!hasHistory && (
        <div className="flex-1 flex flex-col justify-center px-5 py-10 animate-fade-in max-w-[300px] mx-auto select-none font-sans text-left">
          <div className="text-center mb-6">
            <div className="mt-3 text-[18px] font-medium text-[var(--text-heading)] font-serif">
              M<em>a</em>rg<em>i</em>n
            </div>
            <p className="mt-1 text-[10.5px] leading-relaxed text-[var(--text-muted)] font-sans">
              Edit, ask, and pull context into the draft.
            </p>
          </div>

          <div className="flex flex-col gap-2.5 text-[11px] text-[var(--text-secondary)]">
            <div className="flex gap-2.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
              <AtSign size={14} className="mt-0.5 shrink-0 text-[var(--text-muted)]" />
              <p className="leading-normal text-[var(--text)]">Type <code className="font-mono text-[9.5px] bg-[var(--bg-hover)] px-1 py-0.5 rounded border border-[var(--border-subtle)] text-[var(--text)]">@</code> to add markdown files.</p>
            </div>

            <div className="flex gap-2.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
              <Code2 size={14} className="mt-0.5 shrink-0 text-[var(--text-muted)]" />
              <p className="leading-normal text-[var(--text)]"><strong className="font-medium">Edit</strong> changes text, <strong className="font-medium">Chat</strong> answers questions.</p>
            </div>

            <div className="flex gap-2.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
              <MousePointer2 size={14} className="mt-0.5 shrink-0 text-[var(--text-muted)]" />
              <p className="leading-normal text-[var(--text)]">Place the cursor or highlight text to guide the edit.</p>
            </div>
          </div>
        </div>
      )}

        </>
      )}

      {/* Input Card always anchored cleanly at the bottom */}
      <div className={showPlans ? 'hidden' : 'shrink-0 mt-auto pt-2'} data-testid="assist-composer">
        <ComposerToggle
          collapsed={composerCollapsed}
          onToggle={() => setComposerCollapsed(!composerCollapsed)}
          hasDraft={!!rawInstructionText.trim()}
        />
        {/* Hidden, not unmounted: the draft and its chips survive */}
        <div className={composerCollapsed ? 'hidden' : undefined}>{renderInputCard()}</div>
      </div>

      {selectedImage && (
        <ImageDetailPopup log={selectedImage} onClose={() => setSelectedImage(null)} />
      )}

      {/* Assist Telemetry & Context Inspector Dialog */}
      <AssistTelemetryModal
        // a fresh modal, on its first tab, per log or run
        key={`${selectedTelemetryLog?.id ?? ''}:${telemetryRunId ?? ''}`}
        isOpen={Boolean(selectedTelemetryLog) || Boolean(telemetryRunId)}
        onClose={() => {
          setSelectedTelemetryLog(null)
          setTelemetryRunId(null)
        }}
        log={selectedTelemetryLog}
        runId={telemetryRunId}
      />

      {/* Start Review Confirmation Modal */}
      <StartReviewConfirmModal
        isOpen={showStartReviewModal}
        onClose={() => setShowStartReviewModal(false)}
        onConfirm={() => {
          setShowStartReviewModal(false)
          void startReviewExecution()
        }}
        pendingCount={reviewIssues.filter(i => i.status === 'pending').length}
        totalCount={reviewIssues.length}
      />

      {/* Floating Hover Card for Active Tool Calls */}
      {hoveredTool && createPortal(
        <div
          style={{
            position: 'fixed',
            top: `${hoverPosition.top}px`,
            left: `${hoverPosition.left}px`,
            width: `${hoverPosition.width}px`,
            zIndex: 9999,
          }}
          className="rounded-lg shadow-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 text-xs font-sans animate-in fade-in zoom-in-95 duration-100 select-text"
          onMouseEnter={cancelLeaveTimer}
          onMouseLeave={handleToolMouseLeave}
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-[var(--border-subtle)]">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium ${
                hoveredTool.tool.state === 'running'
                  ? 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20'
                  : hoveredTool.tool.state === 'error'
                    ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20'
                    : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20'
              }`}>
                {hoveredTool.tool.state === 'running' ? (
                  <>
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
                    Running
                  </>
                ) : hoveredTool.tool.state === 'error' ? (
                  <>✗ Failed</>
                ) : (
                  <>✓ Completed</>
                )}
              </span>
              <span className="font-mono font-bold text-[12px] text-[var(--text-heading)] truncate">
                {hoveredTool.tool.tool}
              </span>
            </div>

            <div className="flex items-center gap-1 shrink-0 text-[10px] text-[var(--text-muted)] font-mono">
              {hoveredTool.tool.duration_s !== undefined && (
                <span className="flex items-center gap-0.5">
                  <Clock size={11} />
                  {hoveredTool.tool.duration_s}s
                </span>
              )}
            </div>
          </div>

          {/* Timestamps if present */}
          {(hoveredTool.tool.start_time || hoveredTool.tool.end_time) && (
            <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)] mb-2 font-mono">
              <span>{hoveredTool.tool.start_time ?? '—'}</span>
              <span>→</span>
              <span>{hoveredTool.tool.end_time ?? '—'}</span>
            </div>
          )}

          {/* Action summary if present */}
          {hoveredTool.tool.action && (
            <div className="mb-2 text-[11.5px] text-[var(--text)] font-medium leading-relaxed">
              {hoveredTool.tool.action}
            </div>
          )}

          {/* Path if present */}
          {hoveredTool.tool.path && (
            <div className="mb-2 flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] font-mono bg-[var(--bg-editor)] px-2 py-1 rounded border border-[var(--border-subtle)] break-all">
              <span className="text-[var(--text-muted)] shrink-0">Path:</span>
              <span>{hoveredTool.tool.path}</span>
            </div>
          )}

          {/* Detail / Full command / Arguments */}
          {hoveredTool.tool.detail && (
            <div className="mt-2">
              <div className="flex items-center justify-between mb-1 text-[10.5px] text-[var(--text-muted)] font-medium">
                <span>Command / Parameters:</span>
                <button
                  type="button"
                  onClick={() => handleCopyDetail(hoveredTool.tool.detail)}
                  className="flex items-center gap-1 hover:text-[var(--text-heading)] transition-colors px-1 py-0.5 rounded cursor-pointer"
                  title="Copy command"
                >
                  {copiedDetail ? (
                    <>
                      <Check size={11} className="text-emerald-500" />
                      <span className="text-emerald-500">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy size={11} />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
              <div className="p-2 rounded bg-[var(--bg-editor)] border border-[var(--border-subtle)] font-mono text-[10.5px] text-[var(--text)] max-h-40 overflow-y-auto break-words whitespace-pre-wrap select-text leading-relaxed">
                {hoveredTool.tool.detail}
              </div>
            </div>
          )}

          {/* Error Diagnostics if failed */}
          {hoveredTool.tool.error && (
            <div className="mt-2 p-2 rounded bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-400 text-[11px]">
              <div className="flex items-center gap-1 font-semibold mb-1">
                <AlertTriangle size={12} className="shrink-0" />
                <span>Error Diagnostics:</span>
              </div>
              <div className="font-mono text-[10.5px] whitespace-pre-wrap break-words leading-relaxed select-text">
                {hoveredTool.tool.error}
              </div>
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  )
}