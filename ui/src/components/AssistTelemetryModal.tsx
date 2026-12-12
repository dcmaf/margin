import React, { useState } from 'react'
import { useSettingsStore } from '../stores/settingsStore'
import { toast } from '../stores/toastStore'
import { createPortal } from 'react-dom'
import { API_BASE } from '../lib/api'
import { ReviewRunView } from './Review/ReviewRunView'
import {
  X,
  Activity,
  Cpu,
  Database,
  FileCode,
  Check,
  Copy,
  Layers,
  FileText,
  Terminal,
  Brain,
  MessageSquare,
  Wrench,
  Percent,
  Sparkles,
  Bookmark,
  AtSign,
  Clock,
  AlertTriangle,
  ShieldCheck,
  ArrowUpDown,
  Trash2,
  ChevronDown,
  ChevronRight,
  Zap,
} from 'lucide-react'
import { formatLocalTimestamp, getFailureBadgeInfo } from '../lib/telemetry'

export function formatDelegationTierLabel(tier?: string, tool?: string, filePath?: string): {
  title: string
  subtitle?: string
  badgeText: string
  badgeClass: string
} {
  const t = (tier || '').toLowerCase()
  if (t === 'paragraph_sanitization' || t.startsWith('paragraph_sanitization:') || t === 'lore_block_sanitization') {
    return {
      title: t === 'lore_block_sanitization' ? 'Lore Block Sanitization' : 'Paragraph Sanitization (Intimate Scene)',
      subtitle: filePath ? `Rewriting explicit passage in ${filePath}` : 'Rewriting explicit passage into brief summary + dialogue',
      badgeText: 'Block Rewrite',
      badgeClass: 'bg-purple-500/20 text-purple-700 dark:text-purple-300 border-purple-500/30',
    }
  }
  if (t.startsWith('audit_facts') || t === 'extract_chapter_data') {
    const kind = t.includes(':') ? t.split(':')[1] : ''
    const kindLabel = kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : 'Continuity'
    return {
      title: `Audit Fact Extraction (${kindLabel})`,
      subtitle: filePath ? `Extracting chapter facts from ${filePath}` : 'Extracting factual assertions for cross-chapter continuity analysis',
      badgeText: `Fact Extraction · ${kindLabel}`,
      badgeClass: 'bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border-indigo-500/30',
    }
  }
  if (t.endsWith('_synthesis')) {
    const kind = t.replace('_synthesis', '')
    const kindLabel = kind.charAt(0).toUpperCase() + kind.slice(1)
    return {
      title: `${kindLabel} Continuity Synthesis`,
      subtitle: 'Cross-chapter synthesis evaluating continuity and discrepancies',
      badgeText: `Synthesis · ${kindLabel}`,
      badgeClass: 'bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
    }
  }
  if (t === 'extract_character_state') {
    return {
      title: 'Character State Extraction',
      subtitle: filePath ? `Extracting wardrobe and physical condition from ${filePath}` : 'Extracting physical features & wardrobe state',
      badgeText: 'Character State',
      badgeClass: 'bg-blue-500/20 text-blue-700 dark:text-blue-300 border-blue-500/30',
    }
  }
  if (t === 'extract_timeline') {
    return {
      title: 'Chapter Timeline Extraction',
      subtitle: filePath ? `Extracting timeline markers from ${filePath}` : 'Extracting chronological sequence and time anchors',
      badgeText: 'Timeline',
      badgeClass: 'bg-amber-500/20 text-amber-700 dark:text-amber-300 border-amber-500/30',
    }
  }
  if (t === 'ask_document') {
    return {
      title: 'Document Query (Uncensored QA)',
      subtitle: filePath ? `Querying raw manuscript ${filePath}` : 'Direct unmoderated question answered using full document context',
      badgeText: 'Document Query',
      badgeClass: 'bg-teal-500/20 text-teal-700 dark:text-teal-300 border-teal-500/30',
    }
  }
  if (t.includes('edit_scene') || t.includes('draft_scene')) {
    return {
      title: t.includes('edit') ? 'Scene Edit / Rewrite' : 'Scene Draft / Extension',
      subtitle: 'Unmoderated creative scene composition',
      badgeText: 'Scene Composition',
      badgeClass: 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
    }
  }
  if (t === 'tier1_narrative' || t === 'document_sanitization_diff' || t === 'document_sanitization_summary') {
    return {
      title: 'Document Sanitization (Full Chapter Diff)',
      subtitle: filePath ? `Sanitization diff between uncensored ${filePath} and censored response returned` : 'Full-chapter sanitization diff between uncensored manuscript and censored response returned',
      badgeText: 'Document Diff',
      badgeClass: 'bg-violet-500/20 text-violet-700 dark:text-violet-300 border-violet-500/30',
    }
  }
  const cleanTool = (tool || '').replace(/^(?:margin_|audit:)/, '')
  return {
    title: tier ? `Delegation: ${tier}` : (tool || 'Uncensored Model Delegation'),
    subtitle: filePath ? `Target: ${filePath}` : (cleanTool ? `Via tool: ${cleanTool}` : undefined),
    badgeText: tier || 'Delegation',
    badgeClass: 'bg-amber-500/20 text-amber-700 dark:text-amber-300 border-amber-500/30',
  }
}

export const CopyButton: React.FC<{ text: string; label?: string }> = ({ text, label }) => {
  const [copied, setCopied] = useState(false)
  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation()
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  return (
    <button
      onClick={handleCopy}
      className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg-input)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer shrink-0"
      title="Copy to clipboard"
    >
      {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? 'Copied' : label || 'Copy'}</span>
    </button>
  )
}

export const SanitizationDiffViewer: React.FC<{ diffText: string }> = ({ diffText }) => {
  const [wrapLines, setWrapLines] = useState(true)
  const lines = diffText.split('\n')
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-end">
        <button
          onClick={(e) => {
            e.stopPropagation()
            setWrapLines(prev => !prev)
          }}
          className="px-1.5 py-0.5 rounded text-[9px] font-sans bg-[var(--bg-input)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-colors cursor-pointer select-none"
          title="Toggle word wrap"
        >
          {wrapLines ? '↔ Raw Preformatted' : '↩ Word Wrap'}
        </button>
      </div>
      <div className={`font-mono text-[9px] leading-relaxed p-2 bg-black/15 dark:bg-black/40 rounded border border-[var(--border-subtle)] select-text ${wrapLines ? 'overflow-hidden' : 'overflow-x-auto'}`}>
        {lines.map((line, idx) => {
          let lineStyle = 'text-[var(--text-secondary)]'
          let bgStyle = ''
          if (line.startsWith('+++') || line.startsWith('---')) {
            lineStyle = 'text-[var(--text-muted)] font-semibold'
          } else if (line.startsWith('+')) {
            lineStyle = 'text-emerald-700 dark:text-emerald-300 font-semibold'
            bgStyle = 'bg-emerald-500/15'
          } else if (line.startsWith('-')) {
            lineStyle = 'text-rose-700 dark:text-rose-300 font-semibold'
            bgStyle = 'bg-rose-500/15'
          } else if (line.startsWith('@@')) {
            lineStyle = 'text-cyan-700 dark:text-cyan-300 font-bold'
            bgStyle = 'bg-cyan-500/10'
          }
          return (
            <div key={idx} className={`${wrapLines ? 'whitespace-pre-wrap break-words break-all' : 'whitespace-pre'} px-1 py-0.5 rounded-2xs ${lineStyle} ${bgStyle}`}>
              {line}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export interface AssistLogEntry {
  id: string
  timestamp: string
  mode: 'chat' | 'edit_plan' | 'edit_write' | string
  session_id?: string
  system_prompt: string
  user_prompt: string
  output: string
  response?: string
  instruction?: string
  selected_text?: string
  text_before?: string
  text_after?: string
  target_paragraph?: string
  ref_files?: Array<{ name: string; path: string }>
  injected_files?: string[]
  active_filename?: string
  context_window?: number
  harness_command?: string
  workspace_path?: string
  success?: boolean
  thinking_output?: string
  planner_system_prompt?: string
  planner_user_prompt?: string
  planner_output?: string
  planner_tokens?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  } | null
  planner_model?: string
  planner_thinking_output?: string
  duration_s?: number
  planner_duration_s?: number
  writer_duration_s?: number
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  model_used?: string
  tool_calls?: Array<{
    tool: string
    detail: string
    path?: string
    action?: string
    summary?: string
    state?: string
    status?: string
    duration_s?: number
    duration_ms?: number
    error?: string
    result?: string
    parameters?: any
    timestamp?: string
    start_time?: string
    end_time?: string
  }>
}

interface AssistTelemetryModalProps {
  isOpen: boolean
  onClose: () => void
  log: AssistLogEntry | null
  /** A review run to inspect: adds the Run view tab (design 11.2) and opens on it. */
  runId?: string | null
}

/** Run view alone, when the review run has no telemetry log entry loaded in the panel. */
function RunOnlyModal({ runId, onClose }: { runId: string; onClose: () => void }) {
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 md:p-6 bg-black/60 backdrop-blur-[2px] animate-fade-in select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      data-testid="review-run-telemetry-modal"
    >
      <div className="bg-[var(--bg-elevated)] border border-[var(--border)] rounded-[12px] shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3 border-b border-[var(--border-subtle)]">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-heading)]">
            <Activity className="w-4 h-4 text-[var(--accent-brown)]" />
            Review run
          </h2>
          <button onClick={onClose} aria-label="Close" className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 p-5 overflow-y-auto bg-[var(--bg-editor)] select-text">
          <ReviewRunView runId={runId} />
        </div>
      </div>
    </div>,
    document.body
  )
}

export const AssistTelemetryModal: React.FC<AssistTelemetryModalProps> = ({
  isOpen,
  onClose,
  log,
  runId = null,
}) => {
  const isDualAgent = Boolean(log?.planner_system_prompt || log?.planner_output)
  const isHarness = Boolean(log?.mode === 'review_harness') || Boolean(log?.tool_calls && log.tool_calls.length > 0) || Boolean(log?.harness_command) || (log?.model_used?.includes(':') ?? false)

  const endpointContextWindow = useSettingsStore((s) => {
    const { settings } = s
    if (!settings) return null
    if (settings.active_endpoint && settings.endpoints[settings.active_endpoint]) {
      return settings.endpoints[settings.active_endpoint].context_window ?? null
    }
    return settings.default_context_window ?? null
  })

  // Sub-step interaction switcher for multi-step interactions
  type TabType = 'overview' | 'system' | 'user' | 'thinking' | 'output' | 'tools' | 'run'
  type StepType = 'overview' | 'planner' | 'generator'

  const [activeStep, setActiveStep] = useState<StepType>('overview')
  const [activeTab, setActiveTab] = useState<TabType>(runId ? 'run' : 'overview') // a review run opens on its Run view
  const [toolsSortAsc, setToolsSortAsc] = useState<boolean>(true)
  const [pipelineExpanded, setPipelineExpanded] = useState<boolean>(true)
  const [expandAllDetails, setExpandAllDetails] = useState<boolean>(false)
  const [openDetailsMap, setOpenDetailsMap] = useState<Record<string, boolean>>({})
  const [sanitizationLogs, setSanitizationLogs] = useState<any[]>([])
  const [loadingSanitizations, setLoadingSanitizations] = useState<boolean>(false)
  const [stepTabs, setStepTabs] = useState<Record<StepType, TabType>>({
    overview: 'overview',
    planner: 'system',
    generator: 'system',
  })
  const [copied, setCopied] = useState(false)
  const [copiedAll, setCopiedAll] = useState(false)

  const [isClearingCache, setIsClearingCache] = useState(false)
  const [hasCache, setHasCache] = useState<boolean>(false)

  // Fetch uncensored endpoint sanitization & delegation logs strictly scoped to active session
  const fetchLogs = React.useCallback(async () => {
    setLoadingSanitizations(true)
    const reviewBase = API_BASE ? `${API_BASE}/api/review/sanitization-logs` : '/api/review/sanitization-logs'
    const assistBase = API_BASE ? `${API_BASE}/api/assist/sanitization-logs` : '/api/assist/sanitization-logs'

    // Also query sanitization cache status to see if any cached files exist on disk
    const statusAssist = API_BASE ? `${API_BASE}/api/assist/sanitization-cache-status` : '/api/assist/sanitization-cache-status'
    const statusReview = API_BASE ? `${API_BASE}/api/review/sanitization-cache-status` : '/api/review/sanitization-cache-status'
    try {
      let statusRes = await fetch(statusAssist, { signal: AbortSignal.timeout(4000) })
      if (!statusRes.ok) {
        statusRes = await fetch(statusReview, { signal: AbortSignal.timeout(4000) })
      }
      if (statusRes.ok) {
        const statusData = await statusRes.json()
        setHasCache(Boolean(statusData?.has_cache))
      }
    } catch {
      // Ignore status fetch errors
    }

    try {
      const tryFetch = async (base: string, sid?: string) => {
        const url = sid ? `${base}?session_id=${encodeURIComponent(sid)}` : base
        const res = await fetch(url, { signal: AbortSignal.timeout(6000) })
        if (res.ok) {
          const data = await res.json()
          if (Array.isArray(data)) return data
        }
        return null
      }

      if (log?.session_id) {
        // Strictly fetch logs matching this session_id. Never pollute with unrelated past sessions.
        const sessionLogs = await tryFetch(reviewBase, log.session_id) || await tryFetch(assistBase, log.session_id) || []
        setSanitizationLogs(sessionLogs)
      } else if (log?.timestamp) {
        // Fallback for sessions without an explicit session_id: only match delegations within +/- 60 seconds
        const logTime = new Date(log.timestamp).getTime()
        const unfiltered = await tryFetch(reviewBase) || await tryFetch(assistBase) || []
        const matching = unfiltered.filter((u: any) => {
          if (!u.timestamp) return false
          const uTime = new Date(u.timestamp).getTime()
          return Math.abs(uTime - logTime) <= 60000
        })
        setSanitizationLogs(matching)
      } else {
        setSanitizationLogs([])
      }
      setLoadingSanitizations(false)
    } catch {
      setSanitizationLogs([])
      setLoadingSanitizations(false)
    }
  }, [log?.session_id, log?.timestamp])

  React.useEffect(() => {
    if (!isOpen) return
    setSanitizationLogs([])
    fetchLogs()
  }, [isOpen, log?.id, log?.session_id, fetchLogs])

  const dedupedToolCalls = React.useMemo(() => {
    if (!log?.tool_calls) return []
    const result: NonNullable<typeof log.tool_calls> = []
    for (const tc of log.tool_calls) {
      const last = result[result.length - 1]
      if (last && last.tool === tc.tool && (last.detail === tc.detail || !last.detail || !tc.detail)) {
        if (last.state === 'running' || tc.state !== 'running') {
          result[result.length - 1] = {
            ...last,
            ...tc,
            start_time: last.start_time || last.timestamp || tc.start_time || tc.timestamp,
            end_time: tc.end_time || tc.timestamp || last.end_time,
            duration_s: tc.duration_s ?? last.duration_s,
            state: tc.state || last.state,
            result: tc.result || last.result,
            error: tc.error || last.error,
            parameters: tc.parameters || last.parameters,
          }
          continue
        }
      }
      result.push({ ...tc })
    }
    return result
  }, [log?.tool_calls])

  const hasLocalCached = React.useMemo(() => {
    const fromSanitizations = sanitizationLogs.some((s) => Boolean(s.cached) || s.status === 'cached')
    const fromToolCalls = dedupedToolCalls.some(
      (t) => Boolean((t as any).cached) || (typeof t.result === 'string' && t.result.includes('[CACHED]'))
    )
    return fromSanitizations || fromToolCalls
  }, [sanitizationLogs, dedupedToolCalls])

  const hasAnyCache = hasCache || hasLocalCached

  const handleClearCache = async () => {
    if (isClearingCache || !hasAnyCache) return
    setIsClearingCache(true)
    try {
      const clearAssist = API_BASE ? `${API_BASE}/api/assist/clear-sanitization-cache` : '/api/assist/clear-sanitization-cache'
      const clearReview = API_BASE ? `${API_BASE}/api/review/clear-sanitization-cache` : '/api/review/clear-sanitization-cache'
      let res = await fetch(clearAssist, { method: 'POST', signal: AbortSignal.timeout(6000) })
      if (!res.ok) {
        res = await fetch(clearReview, { method: 'POST', signal: AbortSignal.timeout(6000) })
      }
      if (res.ok) {
        const data = await res.json().catch(() => ({}))
        const count = data.cleared_files ?? data.cleared_entries ?? 0
        toast.success(`Cleared ${count} cached delegation ${count === 1 ? 'entry' : 'entries'}`)
        setHasCache(false)
      } else {
        toast.error('Failed to clear delegation cache')
      }
      await fetchLogs()
    } catch (e) {
      console.error('Failed to clear delegation cache', e)
      toast.error('Failed to clear delegation cache')
    } finally {
      setIsClearingCache(false)
    }
  }

  React.useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  if (isOpen && !log && runId) return <RunOnlyModal runId={runId} onClose={onClose} />
  if (!isOpen || !log) return null

  const estTokens = (chars: number) => (chars > 0 ? Math.max(1, Math.round(chars / 3.8)) : 0)

  const promptTokens =
    (log.prompt_tokens && log.prompt_tokens > 0)
      ? log.prompt_tokens
      : estTokens((log.system_prompt?.length || 0) + (log.user_prompt?.length || 0))
  const completionTokens =
    (log.completion_tokens && log.completion_tokens > 0)
      ? log.completion_tokens
      : estTokens((log.thinking_output?.length || 0) + (log.output?.length || 0))
  const totalTokens =
    (log.total_tokens && log.total_tokens > 0)
      ? log.total_tokens
      : (promptTokens + completionTokens)

  const plannerPromptTokens =
    (log.planner_tokens?.prompt_tokens && log.planner_tokens.prompt_tokens > 0)
      ? log.planner_tokens.prompt_tokens
      : estTokens((log.planner_system_prompt?.length || 0) + (log.planner_user_prompt?.length || 0))
  const plannerCompletionTokens =
    (log.planner_tokens?.completion_tokens && log.planner_tokens.completion_tokens > 0)
      ? log.planner_tokens.completion_tokens
      : estTokens((log.planner_thinking_output?.length || 0) + (log.planner_output?.length || 0))
  const plannerTotalTokens =
    (log.planner_tokens?.total_tokens && log.planner_tokens.total_tokens > 0)
      ? log.planner_tokens.total_tokens
      : (plannerPromptTokens + plannerCompletionTokens)

  const combinedTokens = isDualAgent ? (totalTokens + plannerTotalTokens) : totalTokens

  const contextWindow = log.context_window || (isHarness ? (log.model_used?.startsWith('agy') ? 1048576 : 200000) : (endpointContextWindow || 8192))

  // Parse planner context files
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
      // ignore
    }
    return []
  })()

  // Parse planner refined query
  const plannerRefinedQuery: string = (() => {
    if (!log.planner_output) return ''
    try {
      const start = log.planner_output.indexOf('{')
      const end = log.planner_output.lastIndexOf('}') + 1
      if (start !== -1 && end > start) {
        const data = JSON.parse(log.planner_output.slice(start, end))
        return data.refined_query || ''
      }
    } catch {
      // ignore
    }
    return ''
  })()

  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const handleCopyAll = () => {
    navigator.clipboard.writeText(JSON.stringify(log, null, 2))
    setCopiedAll(true)
    setTimeout(() => setCopiedAll(false), 1500)
  }

  const handleStepChange = (step: StepType) => {
    setActiveStep(step)
    let targetTab = stepTabs[step] || (step === 'overview' ? 'overview' : 'system')
    if (step === 'overview') {
      targetTab = 'overview'
    } else if (step === 'planner') {
      const plannerThinking = log?.planner_thinking_output || (log?.mode === 'edit_plan' ? log?.thinking_output : '')
      const hasThinking = Boolean(plannerThinking)
      const hasTools = Boolean(log?.tool_calls && log.tool_calls.length > 0)
      if (targetTab === 'thinking' && !hasThinking) targetTab = 'system'
      if (targetTab === 'tools' && !hasTools) targetTab = 'system'
      if (targetTab === 'overview') targetTab = 'system'
    } else if (step === 'generator') {
      const generatorThinking = log?.thinking_output || ''
      const hasThinking = Boolean(generatorThinking)
      const hasTools = Boolean(log?.tool_calls && log.tool_calls.length > 0)
      if (targetTab === 'thinking' && !hasThinking) targetTab = 'system'
      if (targetTab === 'tools' && !hasTools) targetTab = 'system'
      if (targetTab === 'overview') targetTab = 'system'
    }
    setActiveTab(targetTab)
  }

  const handleTabChange = (tab: TabType) => {
    setActiveTab(tab)
    if (tab === 'overview') {
      setActiveStep('overview')
    } else if (activeStep === 'overview') {
      setActiveStep('generator')
    }
    setStepTabs(prev => ({
      ...prev,
      [activeStep === 'overview' ? 'generator' : activeStep]: tab,
    }))
  }

  // Active step prompt, thinking, & output values
  const currentModel =
    activeStep === 'planner'
      ? log.planner_model || log.model_used || 'Planner'
      : activeStep === 'generator'
      ? log.model_used || 'Default / Active Endpoint'
      : isDualAgent
      ? `${log.planner_model || 'Planner'} → ${log.model_used || 'Writer'}`
      : log.model_used || 'Default'

  const currentStepPromptTokens =
    activeStep === 'planner'
      ? plannerPromptTokens
      : activeStep === 'generator'
      ? promptTokens
      : (plannerPromptTokens + promptTokens)

  const currentStepCompletionTokens =
    activeStep === 'planner'
      ? plannerCompletionTokens
      : activeStep === 'generator'
      ? completionTokens
      : (plannerCompletionTokens + completionTokens)

  const currentStepTotalTokens =
    activeStep === 'planner'
      ? plannerTotalTokens
      : activeStep === 'generator'
      ? totalTokens
      : combinedTokens

  const currentStepDuration =
    activeStep === 'planner'
      ? log.planner_duration_s
      : activeStep === 'generator'
      ? (log.writer_duration_s ?? log.duration_s)
      : log.duration_s

  const percentUsed = Math.min(100, (currentStepPromptTokens / contextWindow) * 100)

  const currentSystemPrompt =
    activeStep === 'planner'
      ? log.planner_system_prompt || '(No planner system prompt)'
      : log.system_prompt || '(No system prompt)'

  const currentUserPrompt =
    activeStep === 'planner'
      ? log.planner_user_prompt || '(No planner user prompt)'
      : log.user_prompt || '(No user prompt)'

  const currentThinking =
    activeStep === 'planner'
      ? log.planner_thinking_output || (log.mode === 'edit_plan' ? log.thinking_output : '')
      : log.thinking_output || ''

  const currentRawOutput =
    activeStep === 'planner'
      ? log.planner_output || '(No planner output)'
      : log.output || '(No output)'

  const currentTextForCopy =
    activeTab === 'overview'
      ? `=== USER PROMPT ===\n${log.instruction || log.user_prompt || ''}\n\n=== RAW GENERATOR OUTPUT ===\n${log.output || ''}`
      : activeTab === 'system'
      ? currentSystemPrompt
      : activeTab === 'user'
      ? currentUserPrompt
      : activeTab === 'thinking'
      ? currentThinking || ''
      : activeTab === 'tools'
      ? JSON.stringify(log.tool_calls || [], null, 2)
      : activeTab === 'run'
      ? `Run ID: ${runId || '(none)'}\n\n=== USER PROMPT ===\n${log.instruction || log.user_prompt || ''}\n\n=== RAW GENERATOR OUTPUT ===\n${log.output || ''}`
      : currentRawOutput

  // Distinct categorization of injected files
  const userTaggedFiles = log.ref_files || []
  const plannerSelectedSet = new Set(plannerContextFiles.map(f => f.toLowerCase()))
  const allInjectedPaths = log.injected_files || []

  // Planner discovered files that were injected into the prompt
  const plannerInjectedFiles = plannerContextFiles

  // Pinned/System files injected by backend that weren't part of plannerContextFiles
  const pinnedInjectedFiles = allInjectedPaths.filter(p => {
    const norm = p.toLowerCase()
    return !plannerSelectedSet.has(norm) && !plannerContextFiles.some(f => norm.endsWith(f.toLowerCase()))
  })

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 md:p-6 bg-black/60 backdrop-blur-[2px] animate-fade-in select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[14px] shadow-2xl w-full max-w-4xl h-[85vh] overflow-hidden text-[var(--text)] animate-scale-in flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)] bg-[var(--bg-hover)]/40 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-7 h-7 rounded-full bg-[var(--accent-brown)]/15 text-[var(--accent-brown)] flex items-center justify-center shadow-xs">
              <Activity className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold text-[var(--text-heading)]">
                  Assist Telemetry & Context Inspector
                </h3>
                <span
                  className="text-[10px] px-2 py-0.5 rounded-full font-mono bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  title="Execution architecture mode: dual-agent endpoint planner & writer, conversational chat, or autonomous CLI harness"
                >
                  {isHarness
                    ? `Harness: ${log.model_used?.split(':')[0] || 'CLI'}`
                    : log.mode === 'review'
                    ? 'Endpoint: Editorial Review'
                    : isDualAgent
                    ? 'Endpoint: Dual-Agent Edit'
                    : log.mode === 'chat'
                    ? 'Endpoint: Chat'
                    : 'Endpoint: Edit'}
                </span>
                {log.success === false && (() => {
                  const badge = getFailureBadgeInfo(log)
                  return (
                    <span
                      data-testid="telemetry-failure-badge"
                      className="text-[10px] px-2 py-0.5 rounded-full font-mono bg-red-500/15 border border-red-500/30 text-red-600 dark:text-red-400 font-semibold"
                      title={badge.tooltip}
                    >
                      {badge.label}
                    </span>
                  )
                })()}
              </div>
              <p className="text-[10.5px] text-[var(--text-muted)] font-sans truncate max-w-[500px]">
                {log.instruction || log.user_prompt?.slice(0, 80) || 'AI Interaction'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handleCopyAll}
              className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] rounded-[6px] border border-[var(--border-subtle)] flex items-center gap-1.5 transition-all cursor-pointer"
              title="Copy complete JSON telemetry payload including all prompts, token stats, and model output"
            >
              {copiedAll ? <Check className="w-3 h-3 text-[var(--accent-green)]" /> : <Copy className="w-3 h-3" />}
              <span>{copiedAll ? 'JSON Copied' : 'Copy JSON'}</span>
            </button>
            <button
              onClick={onClose}
              className="text-[var(--text-muted)] hover:text-[var(--text-heading)] p-1.5 rounded-[6px] hover:bg-[var(--bg-hover)] transition-all cursor-pointer"
              title="Close telemetry dialog (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Interaction Stepper Bar */}
        <div className="px-5 py-2 bg-[var(--bg-elevated)]/60 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-medium text-[var(--text-secondary)] mr-1" title="Select which agent interaction stage to inspect">
              Interactions:
            </span>
            <button
              onClick={() => handleStepChange('overview')}
              className={`px-2.5 py-1 rounded-[6px] text-[11px] font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
                activeStep === 'overview'
                  ? 'bg-[var(--accent-brown)] text-[var(--text-inverse)] shadow-xs'
                  : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
              }`}
              title="View how document anchors, reference profiles, and planner directives were synthesized into context"
            >
              <Layers className="w-3 h-3" />
              <span>Context Architecture</span>
            </button>

            {isDualAgent && (
              <button
                onClick={() => handleStepChange('planner')}
                className={`px-2.5 py-1 rounded-[6px] text-[11px] font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
                  activeStep === 'planner'
                    ? 'bg-[var(--accent-brown)] text-[var(--text-inverse)] shadow-xs'
                    : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
                }`}
                title="Step 1: Planner Agent scans workspace manifests, identifies relevant context files, and refines the edit directive"
              >
                <Brain className="w-3 h-3" />
                <span>① Planner</span>
                <span className="text-[9.5px] opacity-85 font-mono px-1 rounded bg-black/15">
                  {typeof log.planner_duration_s === 'number' && !isNaN(log.planner_duration_s) ? `${log.planner_duration_s.toFixed(1)}s · ` : ''}{plannerTotalTokens} toks
                </span>
              </button>
            )}

            <button
              onClick={() => handleStepChange('generator')}
              className={`px-2.5 py-1 rounded-[6px] text-[11px] font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
                activeStep === 'generator'
                  ? 'bg-[var(--accent-brown)] text-[var(--text-inverse)] shadow-xs'
                  : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
              }`}
              title="Step 2: Generator/Writer synthesizes the target document anchor with injected reference context to produce the final draft"
            >
              <FileCode className="w-3 h-3" />
              <span>{isDualAgent ? '② Generator / Writer' : 'Generator / Writer'}</span>
              <span className="text-[9.5px] opacity-85 font-mono px-1 rounded bg-black/15">
                {typeof log.writer_duration_s === 'number' && !isNaN(log.writer_duration_s) ? `${log.writer_duration_s.toFixed(1)}s · ` : typeof log.duration_s === 'number' && !isNaN(log.duration_s) ? `${log.duration_s.toFixed(1)}s · ` : ''}{totalTokens} toks
              </span>
            </button>
          </div>

          <div className="text-[10.5px] font-mono text-[var(--text-secondary)] flex items-center gap-1.5" title="Total tokens and elapsed execution time consumed across all steps">
            <span>Cumulative:</span>
            <span className="font-bold text-[var(--text-heading)]">
              {typeof log.duration_s === 'number' && !isNaN(log.duration_s) ? `${log.duration_s.toFixed(2)}s · ` : ''}{combinedTokens} tokens
            </span>
          </div>
        </div>

        {/* Metrics Bar */}
        <div className="px-5 py-2.5 bg-[var(--bg-hover)]/25 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-4 text-[11px] shrink-0">
          <div className="flex items-center gap-4 flex-wrap">
            <div className="flex items-center gap-1.5 text-[var(--text-secondary)]" title="The AI model used for this specific interaction stage">
              <Cpu className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
              <span className="font-medium text-[var(--text-heading)]">Model:</span>
              <span className="font-mono bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)] text-[10px]">
                {currentModel}
              </span>
            </div>

            <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
              <Database className="w-3.5 h-3.5 text-[var(--accent-green)]" />
              <span className="font-medium text-[var(--text-heading)]">Tokens:</span>
              <div className="flex items-center gap-1 font-mono text-[10px]">
                <span className="bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)]" title="Input prompt tokens (system directives + document context + instructions)">
                  In: {currentStepPromptTokens}
                </span>
                <span className="text-[var(--text-muted)]">+</span>
                <span className="bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)]" title="Output completion tokens generated by the model">
                  Out: {currentStepCompletionTokens}
                </span>
                <span className="text-[var(--text-muted)]">=</span>
                <span className="bg-[var(--accent-brown)]/15 text-[var(--accent-brown)] font-bold px-1.5 py-0.5 rounded border border-[var(--accent-brown)]/30" title="Total tokens consumed for this interaction step">
                  {currentStepTotalTokens}
                </span>
              </div>
            </div>

            {currentStepDuration !== undefined && (
              <div
                className="flex items-center gap-1.5 text-[var(--text-secondary)]"
                title="Elapsed execution time / latency for this interaction step"
              >
                <Clock className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
                <span className="font-medium text-[var(--text-heading)]">Elapsed:</span>
                <span className="font-mono bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)] text-[10px] font-semibold text-[var(--text-heading)]">
                  {currentStepDuration < 1 ? `${(currentStepDuration * 1000).toFixed(0)}ms` : `${currentStepDuration.toFixed(2)}s`}
                </span>
              </div>
            )}
          </div>

          {/* Context Window Capacity Gauge — hidden on the overview step for dual-agent
              logs because planner and writer are independent requests with separate context
              windows; summing their tokens against a single limit is not meaningful. */}
          {!(isDualAgent && activeStep === 'overview') && (
            <div
              className="flex items-center gap-2"
              title={`Active context window capacity: ${currentStepPromptTokens.toLocaleString()} input tokens out of ${contextWindow.toLocaleString()} limit (${percentUsed.toFixed(1)}% utilized)`}
            >
              <Percent className="w-3 h-3 text-[var(--text-muted)]" />
              <span className="text-[10.5px] text-[var(--text-secondary)]">Context Window:</span>
              <div className="flex items-center gap-1.5">
                <div className="w-20 h-1.5 bg-[var(--border-subtle)] rounded-full overflow-hidden">
                  <div
                    className="h-full transition-all duration-300 rounded-full"
                    style={{
                      width: `${Math.max(3, percentUsed)}%`,
                      backgroundColor:
                        percentUsed >= 90 ? '#ef4444' : percentUsed >= 70 ? '#d97706' : 'var(--accent-brown)',
                    }}
                  />
                </div>
                <span className="text-[10px] font-mono text-[var(--text-heading)] font-medium">
                  {percentUsed.toFixed(1)}% ({currentStepPromptTokens} / {contextWindow})
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Tab Navigation */}
        <div className="flex items-center justify-between px-5 pt-3 pb-1 border-b border-[var(--border-subtle)] bg-[var(--bg)] shrink-0">
          <div className="flex items-center gap-1 flex-wrap">
            {runId && (
              <button
                data-testid="telemetry-run-tab"
                onClick={() => setActiveTab('run')}
                className={`px-3 py-1 rounded-t-[6px] text-xs font-medium transition-all cursor-pointer border-b-2 flex items-center gap-1.5 ${
                  activeTab === 'run'
                    ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]/50'
                    : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)]/30'
                }`}
                title="Review run: stages, tokens and time, funnel, guard trips, notes and template"
              >
                <Activity className="w-3.5 h-3.5" />
                <span>Run</span>
              </button>
            )}
            <button
              onClick={() => handleTabChange('overview')}
              className={`px-3 py-1 rounded-t-[6px] text-xs font-medium transition-all cursor-pointer border-b-2 flex items-center gap-1.5 ${
                activeTab === 'overview'
                  ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]/50'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)]/30'
              }`}
              title="Visual architecture: context sizes, execution times, user prompt, raw generator output, anchors, and reference files"
            >
              <Layers className="w-3.5 h-3.5" />
              <span>Context Breakdown</span>
            </button>

            <button
              onClick={() => handleTabChange('system')}
              className={`px-3 py-1 rounded-t-[6px] text-xs font-medium transition-all cursor-pointer border-b-2 flex items-center gap-1.5 ${
                activeTab === 'system'
                  ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]/50'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)]/30'
              }`}
              title="View system prompt instructions, guidelines, and injected reference files for this step"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>System Prompt</span>
            </button>

            <button
              onClick={() => handleTabChange('user')}
              className={`px-3 py-1 rounded-t-[6px] text-xs font-medium transition-all cursor-pointer border-b-2 flex items-center gap-1.5 ${
                activeTab === 'user'
                  ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]/50'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)]/30'
              }`}
              title="View the complete prompt payload and document context sent to the model for this step"
            >
              <MessageSquare className="w-3.5 h-3.5" />
              <span>User Prompt</span>
            </button>

            {Boolean(currentThinking || log.thinking_output) && (
              <button
                onClick={() => handleTabChange('thinking')}
                className={`px-3 py-1 rounded-t-[6px] text-xs font-medium transition-all cursor-pointer border-b-2 flex items-center gap-1.5 ${
                  activeTab === 'thinking'
                    ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]/50'
                    : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)]/30'
                }`}
                title="Inspect the internal chain-of-thought reasoning stream generated by the model for this step"
              >
                <Brain className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
                <span>Thinking / Reasoning</span>
              </button>
            )}

            <button
              onClick={() => handleTabChange('output')}
              className={`px-3 py-1 rounded-t-[6px] text-xs font-medium transition-all cursor-pointer border-b-2 flex items-center gap-1.5 ${
                activeTab === 'output'
                  ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]/50'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)]/30'
              }`}
              title="Inspect the unformatted raw completion string returned by the model for this step"
            >
              <FileCode className="w-3.5 h-3.5" />
              <span>Raw Output</span>
            </button>

            {((log.tool_calls && log.tool_calls.length > 0) || sanitizationLogs.length > 0) && (
              <button
                onClick={() => handleTabChange('tools')}
                className={`px-3 py-1 rounded-t-[6px] text-xs font-medium transition-all cursor-pointer border-b-2 flex items-center gap-1.5 ${
                  activeTab === 'tools'
                    ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]/50'
                    : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)]/30'
                }`}
                title="Inspect tool calls, parameter arguments, and unmoderated endpoint exchanges"
              >
                <Wrench className="w-3.5 h-3.5" />
                <span>Tool Calls ({(log.tool_calls?.length ?? 0) || sanitizationLogs.length})</span>
              </button>
            )}
          </div>

          <button
            onClick={() => handleCopy(currentTextForCopy)}
            className="px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] rounded-[6px] border border-[var(--border-subtle)] flex items-center gap-1.5 transition-all cursor-pointer"
            title="Copy text content of the active tab to clipboard"
          >
            {copied ? <Check className="w-3 h-3 text-[var(--accent-green)]" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? 'Copied Tab' : 'Copy Tab'}</span>
          </button>
        </div>

        {/* Content Body (Flex-1 scrollable inside fixed modal container) */}
        <div className="flex-1 p-5 overflow-y-auto bg-[var(--bg-editor)] text-[11px] leading-relaxed select-text">
          {activeTab === 'run' && runId ? (
            <ReviewRunView runId={runId} />
          ) : activeTab === 'overview' ? (
            <div className="flex flex-col gap-4">
              {/* 1. Context Size and Latency Comparison Card for Planner and Generator/Writer */}
              <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] p-4 flex flex-col gap-3 shadow-2xs">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2" title="Context size and execution timing for all pipeline stages">
                  <div className="flex items-center gap-2">
                    <Activity className="w-4 h-4 text-[var(--accent-brown)]" />
                    <span className="font-semibold text-xs text-[var(--text-heading)]">
                      Context Size & Execution Timing Breakdown
                    </span>
                  </div>
                  <span className="text-[10px] text-[var(--text-muted)] font-mono">
                    Total: {log.duration_s !== undefined ? `${log.duration_s.toFixed(2)}s · ` : ''}{combinedTokens} tokens
                  </span>
                </div>

                <div className={`grid grid-cols-1 ${isDualAgent ? 'md:grid-cols-2' : 'md:grid-cols-1'} gap-3 text-[11px]`}>
                  {isDualAgent && (
                    <div className="p-3 bg-[var(--bg-input)] rounded border border-[var(--border-subtle)] flex flex-col gap-2">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-1.5 text-[var(--text-heading)] font-semibold">
                          <Brain className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
                          <span>Step 1: Planner Agent</span>
                        </div>
                        <span className="text-[10px] font-mono bg-[var(--bg-elevated)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)] text-[var(--text-secondary)]">
                          {log.planner_model || log.model_used || 'Planner'}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-2 text-[10.5px]">
                        <div>
                          <span className="text-[var(--text-muted)]">Input Tokens: </span>
                          <span className="font-mono font-medium text-[var(--text)]">{plannerPromptTokens}</span>
                        </div>
                        <div>
                          <span className="text-[var(--text-muted)]">Output Tokens: </span>
                          <span className="font-mono font-medium text-[var(--text)]">{plannerCompletionTokens}</span>
                        </div>
                        <div>
                          <span className="text-[var(--text-muted)]">Total Tokens: </span>
                          <span className="font-mono font-semibold text-[var(--accent-brown)]">{plannerTotalTokens}</span>
                        </div>
                        <div>
                          <span className="text-[var(--text-muted)]">Elapsed Time: </span>
                          <span className="font-mono font-semibold text-[var(--text-heading)]">
                            {typeof log.planner_duration_s === 'number' && !isNaN(log.planner_duration_s)
                              ? log.planner_duration_s < 1
                                ? `${(log.planner_duration_s * 1000).toFixed(0)}ms`
                                : `${log.planner_duration_s.toFixed(2)}s`
                              : 'N/A'}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="p-3 bg-[var(--bg-input)] rounded border border-[var(--border-subtle)] flex flex-col gap-2">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-[var(--text-heading)] font-semibold">
                        <FileCode className="w-3.5 h-3.5 text-[var(--accent-green)]" />
                        <span>{isDualAgent ? 'Step 2: Generator / Writer' : 'Generator / Writer'}</span>
                      </div>
                      <span className="text-[10px] font-mono bg-[var(--bg-elevated)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)] text-[var(--text-secondary)]">
                        {log.model_used || 'Default'}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[10.5px]">
                      <div>
                        <span className="text-[var(--text-muted)]">Input Tokens: </span>
                        <span className="font-mono font-medium text-[var(--text)]">{promptTokens}</span>
                      </div>
                      <div>
                        <span className="text-[var(--text-muted)]">Output Tokens: </span>
                        <span className="font-mono font-medium text-[var(--text)]">{completionTokens}</span>
                      </div>
                      <div>
                        <span className="text-[var(--text-muted)]">Total Tokens: </span>
                        <span className="font-mono font-semibold text-[var(--accent-green)]">{totalTokens}</span>
                      </div>
                      <div>
                        <span className="text-[var(--text-muted)]">Elapsed Time: </span>
                        <span className="font-mono font-semibold text-[var(--text-heading)]">
                          {(() => {
                            const dur = typeof log.writer_duration_s === 'number' ? log.writer_duration_s : log.duration_s
                            if (typeof dur !== 'number' || isNaN(dur)) return 'N/A'
                            return dur < 1 ? `${(dur * 1000).toFixed(0)}ms` : `${dur.toFixed(2)}s`
                          })()}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* 2. User Prompt and Raw Output Overview Cards */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* User Prompt */}
                <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] p-3.5 flex flex-col gap-2 shadow-2xs">
                  <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2" title="The user's original instruction and prompt input">
                    <div className="flex items-center gap-2">
                      <MessageSquare className="w-4 h-4 text-[var(--accent-brown)]" />
                      <span className="font-semibold text-xs text-[var(--text-heading)]">User Prompt</span>
                    </div>
                    <button
                      onClick={() => handleCopy(log.instruction || log.user_prompt)}
                      className="p-1 hover:bg-[var(--bg-hover)] rounded text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-all cursor-pointer"
                      title="Copy user prompt"
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="p-2.5 bg-[var(--bg-input)] rounded border border-[var(--border-subtle)] font-mono text-[10.5px] max-h-44 overflow-y-auto whitespace-pre-wrap leading-relaxed text-[var(--text)]">
                    {log.instruction || log.user_prompt || '(No user prompt recorded)'}
                  </div>
                </div>

                {/* Generator / Writer Raw Output */}
                <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] p-3.5 flex flex-col gap-2 shadow-2xs">
                  <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2" title="Raw output text returned by the generator/writer">
                    <div className="flex items-center gap-2">
                      <FileCode className="w-4 h-4 text-[var(--accent-green)]" />
                      <span className="font-semibold text-xs text-[var(--text-heading)]">Generator / Writer Raw Output</span>
                    </div>
                    <button
                      onClick={() => handleCopy(log.output)}
                      className="p-1 hover:bg-[var(--bg-hover)] rounded text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-all cursor-pointer"
                      title="Copy raw generator output"
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="p-2.5 bg-[var(--bg-input)] rounded border border-[var(--border-subtle)] font-mono text-[10.5px] max-h-44 overflow-y-auto whitespace-pre-wrap leading-relaxed text-[var(--text)]">
                    {log.output || '(No generator output recorded)'}
                  </div>
                </div>
              </div>

              {/* 3. Dual-Agent Coordination Pipeline (Placed above anchor/context cards) */}
              {isDualAgent && (
                <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] p-4 flex flex-col gap-3 shadow-2xs">
                  <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
                    <div className="flex items-center gap-2" title="How the Planner analyzes user intent and synthesizes refined directives for the Writer">
                      <Brain className="w-4 h-4 text-[var(--accent-brown)]" />
                      <span className="font-semibold text-xs text-[var(--text-heading)]">
                        Dual-Agent Coordination Pipeline
                      </span>
                    </div>
                    <span className="text-[10px] text-[var(--text-muted)] font-mono">
                      Planner {log.planner_duration_s !== undefined ? `(${log.planner_duration_s.toFixed(1)}s)` : ''} → Writer {log.writer_duration_s !== undefined ? `(${log.writer_duration_s.toFixed(1)}s)` : ''}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px]">
                    <div className="flex flex-col gap-1 p-3 bg-[var(--bg-input)] rounded border border-[var(--border-subtle)]">
                      <div className="flex items-center gap-1.5 text-[var(--text-secondary)] font-medium">
                        <MessageSquare className="w-3 h-3 text-[var(--accent-brown)]" />
                        <span>1. Raw User Instruction:</span>
                      </div>
                      <p className="font-mono text-[10.5px] text-[var(--text)] whitespace-pre-wrap mt-0.5">
                        {log.instruction || log.user_prompt}
                      </p>
                    </div>
                    <div className="flex flex-col gap-1 p-3 bg-[var(--bg-input)] rounded border border-[var(--border-subtle)]">
                      <div className="flex items-center gap-1.5 text-[var(--text-secondary)] font-medium">
                        <Sparkles className="w-3 h-3 text-[var(--accent-green)]" />
                        <span>2. Planner Refined Directive:</span>
                      </div>
                      <p className="font-mono text-[10.5px] text-[var(--text)] whitespace-pre-wrap mt-0.5">
                        {plannerRefinedQuery || '(Instruction passed directly to writer)'}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* 4. Target Document & Anchor + Context Injected (2-column grid) */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Target File & Anchor Card */}
                <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] p-3.5 flex flex-col gap-2 shadow-2xs">
                  <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-2" title="Active document and targeted text span for replacement or insertion">
                    <FileText className="w-4 h-4 text-[var(--accent-brown)]" />
                    <span className="font-semibold text-xs text-[var(--text-heading)]">Target Document & Anchor</span>
                  </div>
                  <div className="flex flex-col gap-2 text-[11px]">
                    <div className="flex justify-between items-center">
                      <span className="text-[var(--text-secondary)]">Active File:</span>
                      <span className="font-mono font-medium text-[var(--text)] truncate max-w-[220px]" title={log.active_filename || 'Current Document'}>
                        {log.active_filename || 'Current Document'}
                      </span>
                    </div>

                    {log.selected_text ? (
                      <div className="flex flex-col gap-1 mt-1">
                        <div className="flex justify-between items-center">
                          <span className="text-[var(--text-secondary)]">Editor Selection (Target):</span>
                          <span className="font-mono text-[var(--accent-green)] font-medium" title="Length of highlighted text replacing this span">
                            {log.selected_text.length.toLocaleString()} characters
                          </span>
                        </div>
                        <div className="p-2.5 bg-[var(--bg-input)] rounded border border-[var(--border-subtle)] font-mono text-[10px] max-h-24 overflow-y-auto whitespace-pre-wrap leading-relaxed text-[var(--text)]">
                          {log.selected_text}
                        </div>
                      </div>
                    ) : log.target_paragraph ? (
                      <div className="flex flex-col gap-1 mt-1">
                        <span className="text-[var(--text-secondary)]">Cursor Anchor Paragraph:</span>
                        <div className="p-2.5 bg-[var(--bg-input)] rounded border border-[var(--border-subtle)] font-mono text-[10px] max-h-24 overflow-y-auto whitespace-pre-wrap leading-relaxed text-[var(--text)]">
                          {log.target_paragraph}
                        </div>
                      </div>
                    ) : (
                      <div className="text-[var(--text-muted)] italic text-[10.5px]">
                        Full document context provided without localized anchor.
                      </div>
                    )}
                  </div>
                </div>

                {/* Injected Context Files & Manifests Card */}
                <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] p-3.5 flex flex-col gap-2 shadow-2xs">
                  <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-2" title="Reference files, character profiles, and style guidelines injected into the generation context">
                    <Layers className="w-4 h-4 text-[var(--accent-green)]" />
                    <span className="font-semibold text-xs text-[var(--text-heading)]">Context Injected</span>
                  </div>

                  <div className="flex flex-col gap-2.5 text-[11px]">
                    {/* User-tagged ref files */}
                    {userTaggedFiles.length > 0 && (
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-[var(--text-muted)] font-semibold" title="Files tagged directly in the user prompt using @filename">
                          <AtSign className="w-3 h-3 text-[var(--accent-brown)]" />
                          <span>User @file Tags:</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {userTaggedFiles.map((f) => (
                            <span
                              key={f.path}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-mono text-[10px] bg-[var(--accent-brown)]/10 text-[var(--accent-brown)] border border-[var(--accent-brown)]/25"
                              title={`User tagged: ${f.path}`}
                            >
                              @{f.name}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Planner-discovered & Injected Files */}
                    {plannerInjectedFiles.length > 0 && (
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-[var(--text-muted)] font-semibold" title="Files discovered by Planner from workspace manifests and loaded into the Writer prompt">
                          <Brain className="w-3 h-3 text-[var(--accent-green)]" />
                          <span>Planner Discovered & Injected:</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {plannerInjectedFiles.map((f) => (
                            <span
                              key={f}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-mono text-[10px] bg-[var(--accent-green)]/10 text-[var(--accent-green)] border border-[var(--accent-green)]/25"
                              title={`Manifest resolved and injected into system prompt: ${f}`}
                            >
                              <Check className="w-2.5 h-2.5" />
                              <span>{f}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Pinned Reference Files */}
                    {pinnedInjectedFiles.length > 0 && (
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-[var(--text-muted)] font-semibold" title="Reference styles and lore pinned in Settings > Context">
                          <Bookmark className="w-3 h-3 text-[var(--text-muted)]" />
                          <span>Pinned Reference Files (Settings):</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {pinnedInjectedFiles.map((f) => (
                            <span
                              key={f}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-mono text-[10px] bg-[var(--bg-input)] text-[var(--text-secondary)] border border-[var(--border-subtle)]"
                              title={`Pinned context injected: ${f}`}
                            >
                              {f}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {userTaggedFiles.length === 0 &&
                      plannerInjectedFiles.length === 0 &&
                      pinnedInjectedFiles.length === 0 && (
                        <div className="text-[var(--text-muted)] italic text-[11px] py-1">
                          No external reference files required for this turn.
                        </div>
                      )}
                  </div>
                </div>
              </div>

              {/* 5. Tool Calls Summary for Harness */}
              {log.tool_calls && log.tool_calls.length > 0 && (
                <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] p-4 flex flex-col gap-2.5 shadow-2xs">
                  <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2" title="CLI file operations and bash executions performed autonomously by the agent">
                    <div className="flex items-center gap-2">
                      <Wrench className="w-4 h-4 text-[var(--accent-brown)]" />
                      <span className="font-semibold text-xs text-[var(--text-heading)]">
                        Agent Tool Invocations ({log.tool_calls.length})
                      </span>
                    </div>
                    <span className="text-[10px] text-[var(--text-muted)] font-mono">
                      Autonomous Actions
                    </span>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {log.tool_calls.map((t, idx) => {
                      const isRetry = t.tool.toLowerCase().includes('retry') || t.tool.toLowerCase().includes('warning')
                      const isError = t.state === 'error' || Boolean(t.error)
                      const isRunning = t.state === 'running'
                      const desc = t.action || t.detail || t.path || ''
                      return (
                        <div
                          key={idx}
                          className={`flex flex-col gap-1.5 p-2.5 rounded border text-[10.5px] font-mono ${
                            isError
                              ? 'bg-rose-500/10 border-rose-500/30 text-rose-600 dark:text-rose-400'
                              : isRetry
                              ? 'bg-amber-500/10 border-amber-500/30 text-amber-600 dark:text-amber-400'
                              : isRunning
                              ? 'bg-blue-500/10 border-blue-500/30 text-blue-600 dark:text-blue-400'
                              : 'bg-[var(--bg-input)] border-[var(--border-subtle)]'
                          }`}
                        >
                          <div className="flex items-center justify-between w-full">
                            <div className="flex items-center gap-1.5 font-semibold">
                              <span className="text-[9.5px] px-1 py-0.2 rounded bg-black/5 dark:bg-white/5 text-[var(--text-muted)] font-mono">
                                #{idx + 1}
                              </span>
                              {isError ? (
                                <>
                                  <AlertTriangle className="w-3 h-3 text-rose-500" />
                                  <span>{t.tool}</span>
                                </>
                              ) : isRetry ? (
                                <>
                                  <AlertTriangle className="w-3 h-3 text-amber-500" />
                                  <span>Server Retry Notice</span>
                                </>
                              ) : (
                                <span className="text-[var(--accent-brown)]">{t.tool}</span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 max-w-[550px]">
                              <span className={`truncate ${isError ? 'text-rose-700 dark:text-rose-300' : isRetry ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-[var(--text-secondary)]'}`} title={desc}>
                                {desc}
                              </span>
                              {t.timestamp && (
                                <span className="text-[9px] text-[var(--text-muted)] font-mono shrink-0">
                                  {t.timestamp.length >= 19 ? t.timestamp.slice(11, 19) : ''}
                                </span>
                              )}
                              {typeof t.duration_s === 'number' && !isNaN(t.duration_s) && (
                                <span className="px-1.5 py-0.2 rounded bg-black/10 dark:bg-white/10 text-[9.5px] font-mono shrink-0">
                                  {t.duration_s}s
                                </span>
                              )}
                              {isError && (
                                <span className="px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-600 dark:text-rose-300 text-[9px] font-bold uppercase shrink-0">
                                  {t.error?.toLowerCase().includes('timeout') || t.error?.toLowerCase().includes('timed out') ? 'Timed Out' : 'Failed'}
                                </span>
                              )}
                            </div>
                          </div>
                          {isError && (
                            <div className="w-full mt-0.5 p-2 rounded bg-rose-500/15 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-[10px] font-mono flex items-start gap-1.5">
                              <AlertTriangle className="w-3.5 h-3.5 text-rose-500 shrink-0 mt-0.5" />
                              <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                                <span className="font-bold text-[10px] text-rose-700 dark:text-rose-300">Failure Diagnostics:</span>
                                <span className="break-all whitespace-pre-wrap">{t.error || `Tool '${t.tool}' encountered an unhandled error condition.`}</span>
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          ) : activeTab === 'tools' ? (
            <div className="flex flex-col gap-2 font-mono text-[11px]">
              <div className="flex items-center justify-between px-1 pb-1 border-b border-[var(--border-subtle)] flex-wrap gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] text-[var(--text-muted)] font-sans">
                    Showing {dedupedToolCalls.length} tool calls ({toolsSortAsc ? 'Chronological: 1st → Last' : 'Reverse: Newest → Oldest'})
                  </span>
                  {hasAnyCache && (
                    <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-sans font-medium flex items-center gap-0.5">
                      <Zap className="w-3 h-3 text-emerald-500" />
                      <span>Cached responses present</span>
                    </span>
                  )}
                  {loadingSanitizations && (
                    <span className="text-[10px] text-[var(--text-muted)] font-sans italic animate-pulse">
                      · Loading delegations...
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    onClick={() => setExpandAllDetails(prev => !prev)}
                    className="flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--bg-input)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] font-sans cursor-pointer transition-colors"
                    title="Expand or collapse prompts, outputs, and diff details across all tool cards"
                  >
                    {expandAllDetails ? <ChevronDown className="w-3 h-3 text-[var(--accent-brown)]" /> : <ChevronRight className="w-3 h-3 text-[var(--accent-brown)]" />}
                    <span>{expandAllDetails ? 'Collapse All' : 'Expand All'}</span>
                  </button>
                  <button
                    onClick={handleClearCache}
                    disabled={isClearingCache || !hasAnyCache}
                    className="flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--bg-input)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-rose-600 dark:hover:text-rose-400 font-sans cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    title={hasAnyCache ? "Clear persistent uncensored sanitization and audit fact caches to ensure fresh data" : "No delegation cache entries to clear"}
                  >
                    <Trash2 className="w-3 h-3 text-rose-500" />
                    <span>{isClearingCache ? 'Clearing...' : 'Clear Delegation Cache'}</span>
                  </button>
                  <button
                    onClick={() => setToolsSortAsc(prev => !prev)}
                    className="flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--bg-input)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] font-sans cursor-pointer transition-colors"
                    title="Toggle chronological sorting"
                  >
                    <ArrowUpDown className="w-3 h-3 text-[var(--accent-brown)]" />
                    <span>{toolsSortAsc ? 'Ascending (1 → N)' : 'Descending (N → 1)'}</span>
                  </button>
                </div>
              </div>

              {(dedupedToolCalls.length > 0 || sanitizationLogs.length > 0) ? (
                (() => {
                  const matchedSanitizationIds = new Set<string>()
                  const sorted = toolsSortAsc ? dedupedToolCalls : [...dedupedToolCalls].reverse()
                  const renderedCards = sorted.map((t, mapIdx) => {
                    const originalIdx = toolsSortAsc ? mapIdx : dedupedToolCalls.length - 1 - mapIdx
                    const isRetry = t.tool.toLowerCase().includes('retry') || t.tool.toLowerCase().includes('warning')
                    const isError = t.state === 'error' || Boolean(t.error)
                    const isRunning = t.state === 'running'

                    // Candidate tool names from t
                    const candidateTools = new Set<string>()
                    if (t.tool) {
                      candidateTools.add(t.tool.toLowerCase())
                      candidateTools.add(t.tool.toLowerCase().replace(/^(?:mcp:|call_mcp_tool:|margin-nsfw-bridge:|mcp_margin-nsfw-bridge_)/, ''))
                    }

                    let parsedParams: Record<string, any> = {}
                    if (t.parameters) {
                      if (typeof t.parameters === 'string') {
                        try { parsedParams = JSON.parse(t.parameters) } catch { parsedParams = {} }
                      } else if (typeof t.parameters === 'object' && t.parameters !== null) {
                        parsedParams = { ...t.parameters }
                      }
                    }
                    if (parsedParams.Arguments) {
                      if (typeof parsedParams.Arguments === 'string') {
                        try {
                          const nested = JSON.parse(parsedParams.Arguments)
                          if (typeof nested === 'object' && nested !== null) {
                            parsedParams = { ...parsedParams, ...nested }
                          }
                        } catch {}
                      } else if (typeof parsedParams.Arguments === 'object' && parsedParams.Arguments !== null) {
                        parsedParams = { ...parsedParams, ...parsedParams.Arguments }
                      }
                    }

                    const tName = parsedParams.ToolName || parsedParams.tool_name || parsedParams.tool
                    if (typeof tName === 'string') {
                      candidateTools.add(tName.toLowerCase())
                      candidateTools.add(tName.toLowerCase().replace(/^(?:mcp:|call_mcp_tool:|margin-nsfw-bridge:|mcp_margin-nsfw-bridge_)/, ''))
                    }

                    // Candidate target files / character names from t
                    const candidateTargets = new Set<string>()
                    if (t.path) {
                      const pNorm = t.path.toLowerCase().replace(/\\/g, '/')
                      candidateTargets.add(pNorm)
                      const pBase = pNorm.split('/').pop()!
                      if (pBase) candidateTargets.add(pBase)
                    }
                    if (t.detail) {
                      const dNorm = t.detail.toLowerCase().replace(/\\/g, '/')
                      candidateTargets.add(dNorm)
                      const mdMatches = dNorm.match(/[a-z0-9_\-\.\/]+\.md/g)
                      if (mdMatches) {
                        for (const m of mdMatches) {
                          candidateTargets.add(m)
                          const base = m.split('/').pop()!
                          if (base) candidateTargets.add(base)
                        }
                      }
                    }
                    if (t.action) {
                      const aNorm = t.action.toLowerCase().replace(/\\/g, '/')
                      candidateTargets.add(aNorm)
                      const mdMatches = aNorm.match(/[a-z0-9_\-\.\/]+\.md/g)
                      if (mdMatches) {
                        for (const m of mdMatches) {
                          candidateTargets.add(m)
                          const base = m.split('/').pop()!
                          if (base) candidateTargets.add(base)
                        }
                      }
                    }
                    for (const [k, v] of Object.entries(parsedParams)) {
                      if (typeof v === 'string' && v.trim()) {
                        const vTrim = v.trim().toLowerCase().replace(/\\/g, '/')
                        if (vTrim.endsWith('.md') || /chapter|file|path|doc|prop|char|scene|location|target/.test(k.toLowerCase())) {
                          candidateTargets.add(vTrim)
                          const base = vTrim.split('/').pop()!
                          if (base) candidateTargets.add(base)
                        }
                      }
                    }

                    const matching = sanitizationLogs.filter((s, sIdx) => {
                      if (s.bypassed || s.model_used === 'fast_prefilter_bypass') return false
                      const sid = s.id || `san_${sIdx}`
                      if (matchedSanitizationIds.has(sid)) return false

                      const sTool = (s.tool || '').toLowerCase().replace(/^(?:audit:|mcp:|margin-nsfw-bridge:)/, '')
                      const sToolClean = sTool.replace(/^margin_/, '')

                      const toolMatches = candidateTools.has(sTool) || candidateTools.has(sToolClean) || Array.from(candidateTools).some(ct => {
                        const ctClean = ct.replace(/^margin_/, '')
                        return (
                          ct === sTool ||
                          ctClean === sToolClean ||
                          (ct.includes('voice') && sTool.includes('voice')) ||
                          ((ct.includes('character_state') || ct.includes('char_state')) && (sTool.includes('char_state') || sTool.includes('character_state'))) ||
                          (ct.includes('timeline') && sTool.includes('timeline')) ||
                          ((ct.includes('physical') || ct.includes('phys')) && (sTool.includes('phys') || sTool.includes('physical'))) ||
                          ((ct.includes('knowledge') || ct.includes('epistemic')) && (sTool.includes('knowledge') || sTool.includes('epistemic'))) ||
                          ((ct.includes('inventory') || ct.includes('prop')) && (sTool.includes('prop') || sTool.includes('inventory'))) ||
                          ((ct.includes('relationship') || ct.includes('rel_')) && (sTool.includes('relationship') || sTool.includes('rel_'))) ||
                          (ct.includes('spatial') && sTool.includes('spatial')) ||
                          (ct.includes('pacing') && sTool.includes('pacing')) ||
                          (ct.includes('sanitized') && sTool.includes('sanitized')) ||
                          (ct.includes('ask') && sTool.includes('ask')) ||
                          (ct.includes('draft') && sTool.includes('draft')) ||
                          (ct.includes('edit') && sTool.includes('edit')) ||
                          (ct === 'call_mcp_tool' || ct === 'mcp_tool' || ct === 'mcp' || ct === 'tool')
                        )
                      })

                      const sPath = (s.file_path || '').toLowerCase().replace(/\\/g, '/')
                      const sBase = sPath.split('/').pop() || ''

                      const isSameFile = Boolean(
                        sPath && (
                          candidateTargets.has(sPath) ||
                          candidateTargets.has(sBase) ||
                          Array.from(candidateTargets).some(tgt => {
                            if (!tgt) return false
                            const tgtBase = tgt.split('/').pop() || tgt
                            return (
                              tgt === sPath ||
                              tgt === sBase ||
                              tgtBase === sBase ||
                              tgt.includes(sBase) ||
                              sBase.includes(tgt) ||
                              tgt.includes(sPath) ||
                              sPath.includes(tgt)
                            )
                          })
                        )
                      )

                      // Match if tool names match and there is no target file conflict
                      const hasTargetConflict = candidateTargets.size > 0 && Boolean(sPath) && !isSameFile
                      const doesMatch = toolMatches && !hasTargetConflict
                      if (doesMatch) {
                        matchedSanitizationIds.add(sid)
                      }
                      return doesMatch
                    })

                    const isPrefilterBypassed = (
                      (t.tool === 'margin_get_sanitized_document' || t.tool?.includes('sanitized')) &&
                      sanitizationLogs.some(s => {
                        if (!s.bypassed && s.model_used !== 'fast_prefilter_bypass') return false
                        const sP = (s.file_path || '').toLowerCase().replace(/\\/g, '/')
                        const sB = sP.split('/').pop() || ''
                        if (!sP) return true
                        if (candidateTargets.size === 0) return true
                        return candidateTargets.has(sP) || candidateTargets.has(sB) || Array.from(candidateTargets).some(tgt => tgt.includes(sB) || sB.includes(tgt))
                      })
                    )

                    const isDirectlyCached = Boolean((t as any).cached) || (t as any).status === 'cached' || (typeof t.result === 'string' && (t.result.includes('[CACHED') || t.result.includes('"status": "cached"') || t.result.includes('"cached": true')))
                    const hasCachedDelegation = matching.some(m => m.status === 'cached' || m.cached) || isDirectlyCached
                    const hasEndpointDelegation = matching.some(m => m.status !== 'cached' && !m.cached)

                    return (
                      <div
                        id={`tool-call-card-${originalIdx}`}
                        key={mapIdx}
                        className={`p-3 rounded-[8px] flex flex-col gap-2 shadow-2xs scroll-mt-4 transition-all duration-300 ${
                          isError
                            ? 'bg-rose-500/10 border border-rose-500/30'
                            : isRetry
                            ? 'bg-amber-500/10 border border-amber-500/30'
                            : isRunning
                            ? 'bg-blue-500/10 border border-blue-500/30'
                            : 'bg-[var(--bg-elevated)] border border-[var(--border-subtle)]'
                        }`}
                      >
                        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5 flex-wrap gap-2">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-black/5 dark:bg-white/5 text-[var(--text-muted)] font-mono font-semibold">
                              #{originalIdx + 1}
                            </span>
                            {isError ? (
                              <AlertTriangle className="w-3.5 h-3.5 text-rose-500" />
                            ) : isRetry ? (
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                            ) : hasCachedDelegation || hasEndpointDelegation ? (
                              <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                            ) : (
                              <Wrench className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
                            )}
                            <span className={`font-bold ${isError ? 'text-rose-600 dark:text-rose-400' : isRetry ? 'text-amber-500' : 'text-[var(--accent-brown)]'}`}>
                              {isRetry ? 'Server Retry Notice' : t.tool}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9.5px] font-bold uppercase tracking-wider ${
                                isError
                                  ? 'bg-rose-500/20 text-rose-700 dark:text-rose-300'
                                  : isRunning
                                  ? 'bg-blue-500/20 text-blue-700 dark:text-blue-300'
                                  : hasCachedDelegation
                                  ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                                  : hasEndpointDelegation
                                  ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                                  : 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                              }`}
                            >
                              {isError
                                ? (t.error?.toLowerCase().includes('timeout') || t.error?.toLowerCase().includes('timed out') ? 'Timed Out' : 'Failed')
                                : isRunning
                                ? 'Running'
                                : hasCachedDelegation
                                ? '⚡ Cached Result'
                                : hasEndpointDelegation
                                ? '⚡ Uncensored Endpoint'
                                : 'Done'}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 flex-wrap">
                            {(t.start_time || t.timestamp) && (
                              <span
                                className="text-[10px] text-[var(--text-muted)] font-mono"
                                title={
                                  t.start_time && t.end_time
                                    ? `Started: ${t.start_time}\nCompleted: ${t.end_time}`
                                    : `Timestamp: ${t.start_time || t.timestamp}`
                                }
                              >
                                {t.start_time && t.end_time && t.start_time.length >= 19 && t.end_time.length >= 19
                                  ? `${t.start_time.slice(11, 19)} → ${t.end_time.slice(11, 19)}`
                                  : (t.start_time || t.timestamp)!.length >= 19
                                  ? (t.start_time || t.timestamp)!.slice(11, 19)
                                  : (t.start_time || t.timestamp)}
                              </span>
                            )}
                            {((typeof t.duration_ms === 'number' && !isNaN(t.duration_ms)) || (typeof t.duration_s === 'number' && !isNaN(t.duration_s))) && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-input)] border border-[var(--border-subtle)] text-[var(--text-heading)] font-semibold font-mono">
                                ⏱ {t.duration_ms !== undefined ? `${t.duration_ms}ms` : `${t.duration_s}s`}
                              </span>
                            )}
                            {t.path && (
                              <span className="text-[10px] text-[var(--text-muted)] font-mono break-all" title={t.path}>
                                {t.path}
                              </span>
                            )}
                          </div>
                        </div>

                        {t.action && (
                          <div className="text-[10.5px] text-[var(--text-heading)] font-semibold flex items-center gap-1.5">
                            <span className="text-[var(--text-muted)] font-normal text-[10px]">Action:</span>
                            <span>{t.action}</span>
                          </div>
                        )}

                        {/* Parameter List: Full un-truncated wrapped arguments */}
                        {t.parameters && typeof t.parameters === 'object' && Object.keys(t.parameters).length > 0 ? (
                          <div className="flex flex-col gap-1 mt-0.5 text-[10px]">
                            {Object.entries(t.parameters)
                              .filter(([k]) => !['toolAction', 'toolSummary', 'ServerName'].includes(k))
                              .map(([k, v]) => (
                                <div key={k} className="flex flex-col gap-0.5 leading-snug">
                                  <span className="font-semibold text-[var(--accent-brown)] text-[10px]">{k}:</span>
                                  <div className="text-[var(--text-secondary)] break-words whitespace-pre-wrap font-mono text-[9.5px] bg-black/5 dark:bg-white/5 p-1.5 rounded border border-[var(--border-subtle)] select-text">
                                    {typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v)}
                                  </div>
                                </div>
                              ))}
                          </div>
                        ) : t.detail ? (
                          <div className={`whitespace-pre-wrap break-words text-[10px] leading-relaxed select-text ${isError ? 'text-rose-700 dark:text-rose-300' : isRetry ? 'text-amber-700 dark:text-amber-300' : 'text-[var(--text-secondary)]'}`}>
                            {t.detail}
                          </div>
                        ) : null}

                        {isError && (
                          <div className="mt-1.5 p-2 rounded bg-rose-500/15 border border-rose-500/30 text-rose-800 dark:text-rose-200 text-[10px] font-mono flex items-start gap-2">
                            <AlertTriangle className="w-3.5 h-3.5 text-rose-500 shrink-0 mt-0.5" />
                            <div className="flex flex-col gap-1 min-w-0 flex-1">
                              <span className="font-bold text-[10px] text-rose-700 dark:text-rose-300 uppercase tracking-wider">
                                Error Diagnostics:
                              </span>
                              <div className="p-2 rounded bg-black/10 dark:bg-black/30 text-[10px] break-all whitespace-pre-wrap select-text border border-rose-500/20 leading-relaxed text-rose-800 dark:text-rose-200">
                                {t.error || `Tool '${t.tool}' reported an error state without detailed message. ${t.action ? `(Attempted action: ${t.action})` : ''}`}
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Ultimate Tool Execution Output / Result directly on outermost element */}
                        {t.result && (
                          <div className="flex flex-col gap-1 mt-1 text-[10px]">
                            <div className="flex items-center justify-between font-semibold text-[var(--accent-brown)]">
                              <span className="flex items-center gap-1">
                                <FileText className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
                                <span>Tool Execution Result ({t.result.length.toLocaleString()} chars):</span>
                              </span>
                              <CopyButton text={t.result} label="Copy Result" />
                            </div>
                            <pre className="max-h-[220px] overflow-y-auto whitespace-pre-wrap break-words font-mono text-[9.5px] bg-black/5 dark:bg-white/5 p-2 rounded border border-[var(--border-subtle)] text-[var(--text)] select-text leading-relaxed">
                              {t.result}
                            </pre>
                          </div>
                        )}

                        {/* Collapsible Sections for Fast Pre-filter & Nested Uncensored Endpoint Delegations */}
                        {(matching.length > 0 || isPrefilterBypassed || isDirectlyCached) && (
                          <div className="mt-1 flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-1.5 font-sans">
                            {isPrefilterBypassed && (
                              <div className="p-1.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-[9.5px] flex items-center gap-1.5 font-sans">
                                <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                                <span>⚡ Fast Pre-filter: No NSFW triggers detected; document read verbatim without LLM delegation.</span>
                              </div>
                            )}

                            {isDirectlyCached && matching.length === 0 && (
                              <div className="p-1.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-[9.5px] flex items-center gap-1.5 font-sans">
                                <Zap className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                                <span>⚡ Cached Response: Result returned from persistent delegation/fact cache.</span>
                              </div>
                            )}

                            {matching.length > 0 && (
                              <details
                                open={openDetailsMap[`nested_${originalIdx}`] ?? expandAllDetails}
                                onToggle={(e) => {
                                  const isOpen = (e.target as HTMLDetailsElement).open
                                  setOpenDetailsMap(prev => ({ ...prev, [`nested_${originalIdx}`]: isOpen }))
                                }}
                                className="group border border-[var(--border-subtle)] rounded bg-[var(--bg-elevated)] p-2"
                              >
                                <summary className="cursor-pointer text-[10px] font-semibold text-[var(--text-heading)] flex items-center justify-between select-none hover:text-[var(--accent-brown)]">
                                  <span className="flex items-center gap-1.5">
                                    <Layers className="w-3.5 h-3.5 text-indigo-500" />
                                    <span>Nested Endpoint Delegations & Sanitizations ({matching.length} calls)</span>
                                  </span>
                                  <span className="text-[9px] text-[var(--text-muted)] group-open:hidden">Click to expand details</span>
                                </summary>

                                <div className="mt-2 flex flex-col gap-2">
                                  {matching.map((m, mIdx) => {
                                    const isCachedItem = Boolean(m.cached) || m.status === 'cached'
                                    const isFailedItem = m.status === 'failed' || Boolean(m.error)
                                    const isDocumentDiff = m.tier === 'document_sanitization_diff' || m.tier === 'tier1_narrative' || m.tier === 'document_sanitization_summary' || m.tier === 'tier2_minimal'
                                    const pContent = m.request_prompt || m.original_text || (isCachedItem ? `Cache query for: ${m.file_path || m.tool || t.tool}` : '')
                                    const rContent = m.response_text || m.sanitized_text || m.cached_value || (isCachedItem ? '[Cached results retrieved from local cache]' : '')
                                    const tierMeta = formatDelegationTierLabel(m.tier, m.tool || t.tool, m.file_path)
                                    return (
                                      <div key={mIdx} className="p-2.5 rounded bg-black/5 dark:bg-white/5 border border-[var(--border-subtle)] flex flex-col gap-2 text-[10px]">
                                        <div className="flex items-center justify-between flex-wrap gap-2">
                                          <div className="flex items-center gap-1.5 flex-wrap">
                                            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                                            <span className="font-semibold text-[var(--accent-brown)]">
                                              {tierMeta.title}
                                            </span>
                                            <span className={`px-1.5 py-0.2 rounded text-[8.5px] font-semibold border ${tierMeta.badgeClass}`}>
                                              {tierMeta.badgeText}
                                            </span>
                                            {m.file_path && (
                                              <span className="text-[9px] font-mono text-[var(--text-muted)] bg-[var(--bg-input)] px-1 py-0.5 rounded border border-[var(--border-subtle)]">
                                                {m.file_path}
                                              </span>
                                            )}
                                          </div>
                                          <div className="flex items-center gap-1.5 flex-wrap">
                                            {!isDocumentDiff && (m.start_time || m.end_time || m.timestamp) && (
                                              <span
                                                className="text-[9px] font-mono text-[var(--text-muted)] bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)]"
                                                title={`Start: ${m.start_time || 'N/A'}\nEnd: ${m.end_time || 'N/A'}`}
                                              >
                                                {m.start_time && m.end_time && m.start_time.length >= 19 && m.end_time.length >= 19
                                                  ? `${m.start_time.slice(11, 19)} → ${m.end_time.slice(11, 19)}`
                                                  : (m.start_time || m.end_time || m.timestamp)!.length >= 19
                                                  ? (m.start_time || m.end_time || m.timestamp)!.slice(11, 19)
                                                  : (m.start_time || m.end_time || m.timestamp)}
                                              </span>
                                            )}
                                            {((m.tokens_in !== undefined || m.tokens_out !== undefined || m.total_tokens !== undefined) && ((m.tokens_in ?? 0) + (m.tokens_out ?? 0) > 0 || (m.total_tokens ?? 0) > 0)) && (
                                              <div className="flex items-center gap-1 text-[9px] font-mono text-[var(--text-muted)] bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)]">
                                                <Zap className="w-2.5 h-2.5 text-amber-500" />
                                                <span>In: {m.tokens_in ?? 0}</span>
                                                <span>·</span>
                                                <span>Out: {m.tokens_out ?? 0}</span>
                                                <span>·</span>
                                                <span className="font-semibold text-[var(--text-heading)]">Total: {m.total_tokens ?? ((m.tokens_in ?? 0) + (m.tokens_out ?? 0))} tok</span>
                                              </div>
                                            )}
                                            {isCachedItem ? (
                                              <span className="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 text-[9px] font-bold uppercase tracking-wider">
                                                ⚡ Cached Result
                                              </span>
                                            ) : isDocumentDiff ? (
                                              <span className="px-1.5 py-0.2 rounded bg-violet-500/20 text-violet-600 dark:text-violet-400 text-[9px] font-bold uppercase tracking-wider">
                                                📄 Document Diff
                                              </span>
                                            ) : m.status === 'running' ? (
                                              <span className="px-1.5 py-0.2 rounded bg-blue-500/20 text-blue-600 dark:text-blue-400 text-[9px] font-bold uppercase tracking-wider animate-pulse">
                                                ⏳ In-Flight
                                              </span>
                                            ) : isFailedItem ? (
                                              <span className="px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-600 dark:text-rose-400 text-[9px] font-bold uppercase tracking-wider">
                                                ⚠️ Failed
                                              </span>
                                            ) : (
                                              <span className="px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-600 dark:text-amber-400 text-[9px] font-bold uppercase tracking-wider">
                                                ⚡ Uncensored Endpoint
                                              </span>
                                            )}
                                            {!isDocumentDiff && ((typeof m.duration_ms === 'number' && !isNaN(m.duration_ms)) || (typeof m.duration_s === 'number' && !isNaN(m.duration_s))) && (
                                              <span className="text-[9.5px] font-mono text-[var(--text-muted)]" title={`Start: ${m.start_time || 'N/A'}\nEnd: ${m.end_time || 'N/A'}`}>
                                                ⏱ {m.duration_ms !== undefined ? `${m.duration_ms}ms` : `${m.duration_s}s`}
                                              </span>
                                            )}
                                          </div>
                                        </div>

                                        {(m.purpose || tierMeta.subtitle) && (
                                          <div className="text-[9.5px] text-[var(--text-secondary)] flex items-center gap-1.5 bg-indigo-500/10 border border-indigo-500/20 px-2 py-1 rounded">
                                            <span className="font-semibold text-indigo-700 dark:text-indigo-300">Purpose:</span>
                                            <span className="text-[var(--text)] font-sans">{m.purpose || tierMeta.subtitle}</span>
                                          </div>
                                        )}

                                        {m.model_used && (
                                          <div className="text-[9.5px] text-[var(--text-muted)] font-mono">
                                            Endpoint Model: <span className="text-[var(--text-heading)]">{m.model_used}</span>
                                          </div>
                                        )}

                                        {m.error && (
                                          <div className="p-2 rounded bg-rose-500/15 border border-rose-500/30 text-rose-800 dark:text-rose-200 text-[9.5px] font-mono whitespace-pre-wrap select-text">
                                            Error: {m.error}
                                          </div>
                                        )}

                                        {m.system_prompt || m.user_prompt ? (
                                          <div className="flex flex-col gap-1.5">
                                            {m.system_prompt && (
                                              <details open={expandAllDetails || isFailedItem} className={`group border rounded p-1.5 ${isFailedItem ? 'border-rose-500/30 bg-rose-500/5' : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]'}`}>
                                                <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                                  <span className="flex items-center gap-1.5">
                                                    <Terminal className={`w-3 h-3 ${isFailedItem ? 'text-rose-500' : 'text-[var(--accent-brown)]'}`} />
                                                    <span className={isFailedItem ? 'text-rose-700 dark:text-rose-300' : ''}>
                                                      System Prompt ({m.system_prompt.length.toLocaleString()} chars)
                                                    </span>
                                                  </span>
                                                  <CopyButton text={m.system_prompt} label="Copy System Prompt" />
                                                </summary>
                                                <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-[var(--border-subtle)] leading-relaxed select-text">
                                                  {m.system_prompt}
                                                </pre>
                                              </details>
                                            )}
                                            {m.user_prompt && (
                                              <details open={expandAllDetails || isFailedItem} className={`group border rounded p-1.5 ${isFailedItem ? 'border-rose-500/30 bg-rose-500/5' : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]'}`}>
                                                <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                                  <span className="flex items-center gap-1.5">
                                                    <FileText className="w-3 h-3 text-indigo-500" />
                                                    <span className={isFailedItem ? 'text-rose-700 dark:text-rose-300' : ''}>
                                                      User Prompt / Manuscript Context ({m.user_prompt.length.toLocaleString()} chars)
                                                    </span>
                                                  </span>
                                                  <CopyButton text={m.user_prompt} label="Copy User Prompt" />
                                                </summary>
                                                <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-[var(--border-subtle)] leading-relaxed select-text">
                                                  {m.user_prompt}
                                                </pre>
                                              </details>
                                            )}
                                          </div>
                                        ) : pContent ? (
                                          <details open={expandAllDetails || isFailedItem} className={`group border rounded p-1.5 ${isFailedItem ? 'border-rose-500/30 bg-rose-500/5' : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]'}`}>
                                            <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                              <span className="flex items-center gap-1">
                                                <Terminal className={`w-3 h-3 ${isFailedItem ? 'text-rose-500' : 'text-[var(--accent-brown)]'}`} />
                                                <span className={isFailedItem ? 'text-rose-700 dark:text-rose-300' : ''}>
                                                  {isFailedItem ? 'Prompt / Request Sent to Endpoint (Timed Out / Failed)' : 'Prompt / Request Sent to Endpoint'} ({pContent.length.toLocaleString()} chars)
                                                </span>
                                              </span>
                                              <CopyButton text={pContent} label="Copy Prompt" />
                                            </summary>
                                            <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-[var(--border-subtle)] leading-relaxed select-text">
                                              {pContent}
                                            </pre>
                                          </details>
                                        ) : null}

                                        {rContent && (
                                          <details open={expandAllDetails} className="group border border-[var(--border-subtle)] rounded bg-[var(--bg-elevated)] p-1.5">
                                            <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                              <span className="flex items-center gap-1">
                                                <Brain className="w-3 h-3 text-emerald-500" />
                                                {isCachedItem ? 'Cached Output Returned' : 'Endpoint Response Received'} ({rContent.length.toLocaleString()} chars)
                                              </span>
                                              <CopyButton text={rContent} label="Copy Response" />
                                            </summary>
                                            <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-[var(--border-subtle)] leading-relaxed select-text">
                                              {rContent}
                                            </pre>
                                          </details>
                                        )}

                                        {m.written_file_content && (
                                          <details open={expandAllDetails} className="group border border-emerald-500/30 rounded bg-emerald-500/5 p-1.5">
                                            <summary className="cursor-pointer text-[9.5px] text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-between select-none hover:text-emerald-800 dark:hover:text-emerald-200">
                                              <span className="flex items-center gap-1">
                                                <FileText className="w-3 h-3 text-emerald-500" />
                                                File Content Written to Disk ({m.file_path || t.path || 'Document'}) ({m.written_file_content.length.toLocaleString()} chars)
                                              </span>
                                              <CopyButton text={m.written_file_content} label="Copy Written File" />
                                            </summary>
                                            <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-emerald-500/20 leading-relaxed select-text">
                                              {m.written_file_content}
                                            </pre>
                                          </details>
                                        )}

                                        {m.diff_preview && (
                                          <details open={expandAllDetails} className="group border border-[var(--border-subtle)] rounded bg-[var(--bg-elevated)] p-1.5">
                                            <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                              <span className="flex items-center gap-1">
                                                <FileCode className="w-3 h-3 text-blue-500" />
                                                Sanitization Diff ({m.changed_lines_count ?? 0} lines changed{typeof m.additions_count === 'number' && typeof m.deletions_count === 'number' && (m.additions_count > 0 || m.deletions_count > 0) ? ` [−${m.deletions_count} / +${m.additions_count}]` : ''})
                                              </span>
                                              <CopyButton text={m.diff_preview} label="Copy Diff" />
                                            </summary>
                                            <div className="mt-1.5">
                                              <SanitizationDiffViewer diffText={m.diff_preview} />
                                            </div>
                                          </details>
                                        )}
                                      </div>
                                    )
                                  })}
                                </div>
                              </details>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })

                  const unmatchedSanitizations = sanitizationLogs.filter((s, sIdx) => {
                    const sid = s.id || `san_${sIdx}`
                    return !matchedSanitizationIds.has(sid) && !s.bypassed && s.model_used !== 'fast_prefilter_bypass'
                  })

                  return (
                    <>
                      {/* Interactive Execution Sequence Flow for Quick Assessment */}
                      {sorted.length > 0 && (
                        <div className="flex flex-col gap-1.5 p-2 rounded-[8px] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-2xs mb-1">
                          <div
                            className="flex items-center justify-between cursor-pointer select-none px-1"
                            onClick={() => setPipelineExpanded(prev => !prev)}
                          >
                            <div className="flex items-center gap-1.5 font-sans font-semibold text-[11px] text-[var(--text-heading)]">
                              <Layers className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
                              <span>Execution Sequence Flow ({sorted.length} calls)</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-[9.5px] text-[var(--text-muted)] font-sans">
                                {pipelineExpanded ? 'Collapse' : 'Expand Flow'}
                              </span>
                              {pipelineExpanded ? <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)]" /> : <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />}
                            </div>
                          </div>

                          {pipelineExpanded && (
                            <div className="flex flex-wrap items-center gap-1.5 py-1 text-[10px] font-sans">
                              {sorted.map((item, pIdx) => {
                                const origIdx = toolsSortAsc ? pIdx : dedupedToolCalls.length - 1 - pIdx
                                const isErr = item.state === 'error' || Boolean(item.error)
                                const isRun = item.state === 'running'
                                const cleanName = item.tool.replace(/^(?:margin_|audit:)/, '')
                                const pTarget = item.path || (item.parameters?.chapter_file || item.parameters?.relative_path || item.parameters?.Arguments?.chapter_file || item.parameters?.Arguments?.relative_path || '')
                                const baseTarget = typeof pTarget === 'string' ? pTarget.split(/[/\\]/).pop() : ''
                                
                                return (
                                  <button
                                    key={pIdx}
                                    onClick={() => {
                                      const el = document.getElementById(`tool-call-card-${origIdx}`)
                                      if (el) {
                                        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
                                        el.classList.add('ring-2', 'ring-[var(--accent-brown)]')
                                        setTimeout(() => el.classList.remove('ring-2', 'ring-[var(--accent-brown)]'), 1800)
                                      }
                                    }}
                                    className={`flex items-center gap-1.5 px-2 py-1 rounded-[6px] border transition-all cursor-pointer text-left ${
                                      isErr
                                        ? 'bg-rose-500/15 border-rose-500/30 text-rose-700 dark:text-rose-300 hover:bg-rose-500/25'
                                        : isRun
                                        ? 'bg-blue-500/15 border-blue-500/30 text-blue-700 dark:text-blue-300 hover:bg-blue-500/25 animate-pulse'
                                        : 'bg-[var(--bg-input)] border-[var(--border-subtle)] text-[var(--text)] hover:border-[var(--accent-brown)] hover:bg-[var(--bg-hover)]'
                                    }`}
                                    title={`Step #${origIdx + 1}: ${item.tool}\nClick to jump to card`}
                                  >
                                    <span className="font-mono font-bold text-[9px] text-[var(--text-muted)]">
                                      #{origIdx + 1}
                                    </span>
                                    <span className="font-semibold text-[10px] text-[var(--accent-brown)]">
                                      {cleanName}
                                    </span>
                                    {baseTarget && (
                                      <span className="text-[9px] text-[var(--text-muted)] font-mono truncate max-w-[80px]">
                                        {baseTarget}
                                      </span>
                                    )}
                                    {(item.duration_ms !== undefined || typeof item.duration_s === 'number') && (
                                      <span className="text-[8.5px] font-mono text-[var(--text-muted)]">
                                        ⏱{item.duration_ms !== undefined ? `${item.duration_ms}ms` : `${item.duration_s}s`}
                                      </span>
                                    )}
                                  </button>
                                )
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {renderedCards}

                      {unmatchedSanitizations.length > 0 && (
                        <div className="mt-4 flex flex-col gap-2">
                          <div className="text-[11px] font-semibold text-[var(--text-heading)] flex items-center gap-1.5 border-b border-[var(--border-subtle)] pb-1">
                            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                            <span>Additional Uncensored Endpoint Delegations ({unmatchedSanitizations.length})</span>
                          </div>
                          {unmatchedSanitizations.map((item, uIdx) => {
                            const isCached = Boolean(item.cached) || item.status === 'cached'
                            const isRunning = item.status === 'running'
                            const isFailed = item.status === 'failed' || Boolean(item.error)
                            const pContent = item.request_prompt || item.original_text || ''
                            const rContent = item.response_text || item.sanitized_text || item.cached_value || ''
                            const tierMeta = formatDelegationTierLabel(item.tier, item.tool, item.file_path)
                            return (
                              <div
                                key={uIdx}
                                className="p-3 rounded-[8px] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] flex flex-col gap-2 shadow-2xs"
                              >
                                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5 flex-wrap gap-2">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                                    <span className="font-bold text-[var(--accent-brown)]">
                                      {tierMeta.title}
                                    </span>
                                    <span className={`px-1.5 py-0.2 rounded text-[8.5px] font-semibold border ${tierMeta.badgeClass}`}>
                                      {tierMeta.badgeText}
                                    </span>
                                    {item.file_path && (
                                      <span className="text-[9.5px] font-mono text-[var(--text-muted)] bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)]">
                                        {item.file_path}
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    {(item.tokens_in !== undefined || item.tokens_out !== undefined || item.total_tokens !== undefined) && (
                                      <div className="flex items-center gap-1 text-[9px] font-mono text-[var(--text-muted)] bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)]">
                                        <Zap className="w-2.5 h-2.5 text-amber-500" />
                                        <span>In: {item.tokens_in ?? 0}</span>
                                        <span>·</span>
                                        <span>Out: {item.tokens_out ?? 0}</span>
                                        <span>·</span>
                                        <span className="font-semibold text-[var(--text-heading)]">Total: {item.total_tokens ?? ((item.tokens_in ?? 0) + (item.tokens_out ?? 0))} tok</span>
                                      </div>
                                    )}
                                    <span
                                      className={`px-1.5 py-0.2 rounded text-[9px] font-bold uppercase tracking-wider ${
                                        isFailed
                                          ? 'bg-rose-500/20 text-rose-700 dark:text-rose-300'
                                          : isRunning
                                          ? 'bg-blue-500/20 text-blue-700 dark:text-blue-300'
                                          : isCached
                                          ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                                          : 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                                      }`}
                                    >
                                      {isFailed ? '⚠️ Failed' : isRunning ? '⏳ In-Flight' : isCached ? '⚡ Cached Result' : '⚡ Uncensored Endpoint'}
                                    </span>
                                    {((typeof item.duration_ms === 'number' && !isNaN(item.duration_ms)) || (typeof item.duration_s === 'number' && !isNaN(item.duration_s))) && (
                                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-input)] border border-[var(--border-subtle)] text-[var(--text-heading)] font-semibold font-mono" title={`Start: ${item.start_time || 'N/A'}\nEnd: ${item.end_time || 'N/A'}`}>
                                        ⏱ {item.duration_ms !== undefined ? `${item.duration_ms}ms` : `${item.duration_s}s`}
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {(item.purpose || tierMeta.subtitle) && (
                                  <div className="text-[9.5px] text-[var(--text-secondary)] flex items-center gap-1.5 bg-indigo-500/10 border border-indigo-500/20 px-2 py-1 rounded">
                                    <span className="font-semibold text-indigo-700 dark:text-indigo-300">Purpose:</span>
                                    <span className="text-[var(--text)] font-sans">{item.purpose || tierMeta.subtitle}</span>
                                  </div>
                                )}

                                {item.system_prompt || item.user_prompt ? (
                                  <div className="flex flex-col gap-1.5">
                                    {item.system_prompt && (
                                      <details open={expandAllDetails || isFailed} className={`group border rounded p-1.5 ${isFailed ? 'border-rose-500/30 bg-rose-500/5' : 'border-[var(--border-subtle)] bg-[var(--bg-input)]'}`}>
                                        <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                          <span className="flex items-center gap-1.5">
                                            <Terminal className={`w-3 h-3 ${isFailed ? 'text-rose-500' : 'text-[var(--accent-brown)]'}`} />
                                            <span className={isFailed ? 'text-rose-700 dark:text-rose-300' : ''}>
                                              System Prompt ({item.system_prompt.length.toLocaleString()} chars)
                                            </span>
                                          </span>
                                          <CopyButton text={item.system_prompt} label="Copy System Prompt" />
                                        </summary>
                                        <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-[var(--border-subtle)] leading-relaxed select-text">
                                          {item.system_prompt}
                                        </pre>
                                      </details>
                                    )}
                                    {item.user_prompt && (
                                      <details open={expandAllDetails || isFailed} className={`group border rounded p-1.5 ${isFailed ? 'border-rose-500/30 bg-rose-500/5' : 'border-[var(--border-subtle)] bg-[var(--bg-input)]'}`}>
                                        <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                          <span className="flex items-center gap-1.5">
                                            <FileText className="w-3 h-3 text-indigo-500" />
                                            <span className={isFailed ? 'text-rose-700 dark:text-rose-300' : ''}>
                                              User Prompt / Manuscript Context ({item.user_prompt.length.toLocaleString()} chars)
                                            </span>
                                          </span>
                                          <CopyButton text={item.user_prompt} label="Copy User Prompt" />
                                        </summary>
                                        <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-[var(--border-subtle)] leading-relaxed select-text">
                                          {item.user_prompt}
                                        </pre>
                                      </details>
                                    )}
                                  </div>
                                ) : pContent ? (
                                  <details open={expandAllDetails || isFailed} className={`group border rounded p-1.5 ${isFailed ? 'border-rose-500/30 bg-rose-500/5' : 'border-[var(--border-subtle)] bg-[var(--bg-input)]'}`}>
                                    <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                      <span className="flex items-center gap-1">
                                        <Terminal className={`w-3 h-3 ${isFailed ? 'text-rose-500' : 'text-[var(--accent-brown)]'}`} />
                                        <span className={isFailed ? 'text-rose-700 dark:text-rose-300' : ''}>
                                          {isFailed ? 'Prompt / Request Sent to Endpoint (Timed Out / Failed)' : 'Prompt / Request Sent to Endpoint'} ({pContent.length.toLocaleString()} chars)
                                        </span>
                                      </span>
                                      <CopyButton text={pContent} label="Copy Prompt" />
                                    </summary>
                                    <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-[var(--border-subtle)] leading-relaxed select-text">
                                      {pContent}
                                    </pre>
                                  </details>
                                ) : null}

                                {rContent && (
                                  <details open={expandAllDetails} className="group border border-[var(--border-subtle)] rounded bg-[var(--bg-input)] p-1.5">
                                    <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                      <span className="flex items-center gap-1">
                                        <Brain className="w-3 h-3 text-emerald-500" />
                                        {isCached ? 'Cached Output Returned' : 'Endpoint Response Received'} ({rContent.length.toLocaleString()} chars)
                                      </span>
                                      <CopyButton text={rContent} label="Copy Response" />
                                    </summary>
                                    <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-[var(--border-subtle)] leading-relaxed select-text">
                                      {rContent}
                                    </pre>
                                  </details>
                                )}

                                {item.written_file_content && (
                                  <details open={expandAllDetails} className="group border border-emerald-500/30 rounded bg-emerald-500/5 p-1.5">
                                    <summary className="cursor-pointer text-[9.5px] text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-between select-none hover:text-emerald-800 dark:hover:text-emerald-200">
                                      <span className="flex items-center gap-1">
                                        <FileText className="w-3 h-3 text-emerald-500" />
                                        File Content Written to Disk ({item.file_path || 'Document'}) ({item.written_file_content.length.toLocaleString()} chars)
                                      </span>
                                      <CopyButton text={item.written_file_content} label="Copy Written File" />
                                    </summary>
                                    <pre className="mt-1.5 max-h-[350px] overflow-y-auto whitespace-pre-wrap text-[9px] font-mono text-[var(--text)] bg-black/10 dark:bg-black/30 p-2 rounded border border-emerald-500/20 leading-relaxed select-text">
                                      {item.written_file_content}
                                    </pre>
                                  </details>
                                )}

                                {item.diff_preview && (
                                  <details open={expandAllDetails} className="group border border-[var(--border-subtle)] rounded bg-[var(--bg-input)] p-1.5">
                                    <summary className="cursor-pointer text-[9.5px] text-[var(--text-secondary)] font-semibold flex items-center justify-between select-none hover:text-[var(--text-heading)]">
                                      <span className="flex items-center gap-1">
                                        <FileCode className="w-3 h-3 text-blue-500" />
                                        Sanitization Diff ({item.changed_lines_count ?? 0} lines changed)
                                      </span>
                                      <CopyButton text={item.diff_preview} label="Copy Diff" />
                                    </summary>
                                    <div className="mt-1.5">
                                      <SanitizationDiffViewer diffText={item.diff_preview} />
                                    </div>
                                  </details>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </>
                  )
                })()
              ) : (
                <div className="text-[var(--text-muted)] italic">No tool calls or endpoint delegations recorded for this interaction.</div>
              )}
            </div>
          ) : (
            <div className="font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text)]">
              {currentTextForCopy}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-hover)]/20 flex items-center justify-between shrink-0">
          <div className="text-[10.5px] text-[var(--text-muted)] font-mono">
            {formatLocalTimestamp(log.timestamp)}
          </div>
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-[6px] text-xs font-medium bg-[var(--bg-hover)] text-[var(--text)] hover:bg-[var(--border-subtle)] transition-all cursor-pointer"
            title="Close telemetry dialog (Esc)"
          >
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
