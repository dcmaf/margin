import React, { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { X, Activity, Cpu, Database, FileCode, Check, Copy, Clock, Layers, AlertTriangle } from 'lucide-react'
import {
  detailEntries,
  formatDuration,
  stageBadge,
  telemetryStages,
  telemetryTabs,
  tokenCounts,
  type TelemetryData,
  type TelemetryStage,
} from '../lib/telemetry'

export type { TelemetryData } from '../lib/telemetry'

interface TelemetryViewerModalProps {
  isOpen: boolean
  onClose: () => void
  title: string
  telemetry: TelemetryData | null
}

const CHIP = 'font-mono bg-[var(--bg-input)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)]'
const SUMMARY = 'summary'
/** Sections worth repeating on the Summary tab, in this order. */
const SUMMARY_SECTION_IDS = ['drafted', 'final_prompt']

const MetricsBar: React.FC<{ telemetry: TelemetryData }> = ({ telemetry }) => {
  const tokens = tokenCounts(telemetry)
  const details = detailEntries(telemetry)
  return (
    <div className="px-4 py-2.5 bg-[var(--bg-hover)]/20 border-b border-[var(--border-subtle)] flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px]">
      <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
        <Cpu className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
        <span className="font-medium text-[var(--text-heading)]">Model:</span>
        <span className={CHIP}>{telemetry.model || 'Unknown / Default'}</span>
      </div>

      {tokens && (
        <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
          <Database className="w-3.5 h-3.5 text-[var(--accent-green)]" />
          <span className="font-medium text-[var(--text-heading)]">Tokens:</span>
          <div className="flex items-center gap-1 font-mono text-[10px]">
            <span className={CHIP} title="Prompt tokens">Prompt: {tokens.prompt}</span>
            <span className="text-[var(--text-muted)]">+</span>
            <span className={CHIP} title="Completion tokens">Output: {tokens.completion}</span>
            <span className="text-[var(--text-muted)]">=</span>
            <span className="bg-[var(--accent-brown)]/15 text-[var(--accent-brown)] font-bold px-1.5 py-0.5 rounded border border-[var(--accent-brown)]/30" title="Total tokens">
              Total: {tokens.total}
            </span>
          </div>
        </div>
      )}

      {telemetry.duration_s !== undefined && (
        <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
          <Clock className="w-3.5 h-3.5 text-[var(--accent-brown)]" />
          <span className="font-medium text-[var(--text-heading)]">Elapsed:</span>
          <span className={`${CHIP} font-bold text-[var(--text-heading)]`}>{formatDuration(telemetry.duration_s)}</span>
        </div>
      )}

      {details.map(([label, value]) => (
        <div key={label} className="flex items-center gap-1 text-[var(--text-secondary)]" data-testid="telemetry-detail">
          <span className="font-medium text-[var(--text-heading)]">{label}:</span>
          <span className={CHIP}>{value}</span>
        </div>
      ))}
    </div>
  )
}

const tabClass = (active: boolean) =>
  `shrink-0 px-3 py-1 rounded-t-[6px] text-xs font-medium transition-all cursor-pointer border-b-2 flex items-center gap-1.5 ${
    active
      ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]/50'
      : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)]/30'
  }`

const stageButtonClass = (active: boolean) =>
  `shrink-0 px-2.5 py-1 rounded-[6px] text-[11px] font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
    active
      ? 'bg-[var(--accent-brown)] text-[var(--text-inverse)]'
      : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
  }`

/** Summary + one button per stage, in pipeline order. */
const StageBar: React.FC<{ stages: TelemetryStage[]; active: string; onSelect: (id: string) => void }> = ({
  stages,
  active,
  onSelect,
}) => (
  <div className="px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 flex items-center gap-1.5 overflow-x-auto">
    <button type="button" data-testid="telemetry-stage-tab" onClick={() => onSelect(SUMMARY)} className={stageButtonClass(active === SUMMARY)}>
      <Layers className="w-3 h-3" />
      <span>Summary</span>
    </button>
    {stages.map((stage, i) => {
      const badge = stageBadge(stage)
      return (
        <button
          key={stage.id}
          type="button"
          data-testid="telemetry-stage-tab"
          onClick={() => onSelect(stage.id)}
          className={stageButtonClass(active === stage.id)}
          title={stage.error ? `Failed: ${stage.error}` : undefined}
        >
          {stage.status === 'error' && <AlertTriangle className="w-3 h-3 text-[var(--danger)]" />}
          <span>{`${i + 1}. ${stage.label}`}</span>
          {badge && <span className="text-[9.5px] opacity-85 font-mono px-1 rounded bg-black/15">{badge}</span>}
        </button>
      )
    })}
  </div>
)

const StageCard: React.FC<{ stage: TelemetryStage; index: number; onOpen: () => void }> = ({ stage, index, onOpen }) => {
  const tokens = tokenCounts(stage)
  const failed = stage.status === 'error'
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid="telemetry-stage-card"
      className="text-left p-3 bg-[var(--bg-input)] rounded-[8px] border border-[var(--border-subtle)] hover:border-[var(--accent-brown)] flex flex-col gap-2 cursor-pointer transition-colors"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--text-heading)]">{`${index + 1}. ${stage.label}`}</span>
        <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border border-[var(--border-subtle)] ${failed ? 'text-[var(--danger)]' : 'text-[var(--text-secondary)]'}`}>
          {stage.status || 'ok'}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10.5px]">
        <span className="col-span-2 truncate" title={stage.model || undefined}>
          <span className="text-[var(--text-muted)]">Model: </span><span className="font-mono">{stage.model || '—'}</span>
        </span>
        <span className="col-span-2"><span className="text-[var(--text-muted)]">Time: </span><span className="font-mono">{typeof stage.duration_s === 'number' ? formatDuration(stage.duration_s) : '—'}</span></span>
        {tokens && (
          <span className="col-span-2">
            <span className="text-[var(--text-muted)]">Tokens: </span>
            <span className="font-mono">{tokens.prompt} in · {tokens.completion} out · {tokens.total} total</span>
          </span>
        )}
      </div>
      {failed && stage.error && <span className="text-[10.5px] text-[var(--danger)]">{stage.error}</span>}
      <div className="flex flex-wrap gap-1">
        {detailEntries(stage).map(([label, value]) => (
          <span key={label} className={`${CHIP} text-[10px]`}>{label}: {value}</span>
        ))}
      </div>
    </button>
  )
}

const SummaryView: React.FC<{ stages: TelemetryStage[]; onOpen: (id: string) => void }> = ({ stages, onOpen }) => {
  const highlights = SUMMARY_SECTION_IDS.flatMap((id) =>
    stages.flatMap((stage) => (stage.sections ?? []).filter((s) => s.id === id && s.content).map((s) => ({ stage, section: s }))),
  )
  return (
    <div className="flex flex-col gap-4 font-sans" data-testid="telemetry-summary">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {stages.map((stage, i) => (
          <StageCard key={stage.id} stage={stage} index={i} onOpen={() => onOpen(stage.id)} />
        ))}
      </div>
      {highlights.map(({ stage, section }) => (
        <div key={`${stage.id}:${section.id}`} className="flex flex-col gap-1">
          <span className="text-[10.5px] font-semibold text-[var(--text-heading)]">{section.label}</span>
          <div className="p-2.5 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-input)] font-mono whitespace-pre-wrap break-words">
            {section.content}
          </div>
        </div>
      ))}
    </div>
  )
}

const Header: React.FC<{ title: string; onClose: () => void }> = ({ title, onClose }) => (
  <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-hover)]/40">
    <div className="flex items-center gap-2">
      <div className="w-6 h-6 rounded-full bg-[var(--accent-brown)]/15 text-[var(--accent-brown)] flex items-center justify-center">
        <Activity className="w-3.5 h-3.5" />
      </div>
      <h3 className="text-xs font-semibold text-[var(--text-heading)]">Telemetry — {title}</h3>
    </div>
    <button
      onClick={onClose}
      aria-label="Close telemetry"
      className="text-[var(--text-muted)] hover:text-[var(--text-heading)] p-1 rounded-[4px] hover:bg-[var(--bg-hover)] transition-all cursor-pointer"
    >
      <X className="w-4 h-4" />
    </button>
  </div>
)

export const TelemetryViewerModal: React.FC<TelemetryViewerModalProps> = ({
  isOpen,
  onClose,
  title,
  telemetry,
}) => {
  const [activeStage, setActiveStage] = useState(SUMMARY)
  const [activeTab, setActiveTab] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  // Each open starts on the Summary (or first) tab.
  const [wasOpen, setWasOpen] = useState(isOpen)
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen)
    if (isOpen) {
      setActiveStage(SUMMARY)
      setActiveTab(null)
      setCopied(false)
    }
  }

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  if (!isOpen || !telemetry) return null

  const stages = telemetryStages(telemetry)
  const stage = stages.find((s) => s.id === activeStage) ?? null
  const showSummary = stages.length > 0 && !stage
  const scope: TelemetryData = stage ?? telemetry
  const tabs = showSummary ? [] : telemetryTabs(scope)
  const current = tabs.find((t) => t.id === activeTab) ?? tabs[0]
  const currentText = showSummary
    ? JSON.stringify(telemetry, null, 2)
    : current?.content ?? '(No telemetry recorded)'

  const selectStage = (id: string) => {
    setActiveStage(id)
    setActiveTab(null)
  }

  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return createPortal(
    <div
      data-testid="telemetry-viewer"
      // Above every app dialog layer (Imagine / image detail use z-[10002]).
      className="fixed inset-0 z-[10050] flex items-center justify-center p-4 bg-black/55 backdrop-blur-[2px] animate-fade-in select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="bg-[var(--bg)] border border-[var(--border-subtle)] rounded-[12px] shadow-2xl w-[760px] max-w-[92vw] h-[600px] max-h-[88vh] overflow-hidden text-[var(--text)] animate-scale-in flex flex-col">
        <Header title={title} onClose={onClose} />
        {stages.length > 0 && <StageBar stages={stages} active={stage ? stage.id : SUMMARY} onSelect={selectStage} />}
        <MetricsBar telemetry={scope} />

        {/* Tabs */}
        <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-1 border-b border-[var(--border-subtle)] bg-[var(--bg)]">
          <div className="flex items-center gap-1 overflow-x-auto min-w-0">
            {showSummary && <span className="px-1 py-1 text-xs text-[var(--text-secondary)]">Overview of every step</span>}
            {tabs.map((tab) => (
              <button key={tab.id} onClick={() => setActiveTab(tab.id)} className={tabClass(tab.id === current?.id)}>
                {tab.id === 'output' && <FileCode className="w-3.5 h-3.5" />}
                <span>{tab.label}</span>
              </button>
            ))}
          </div>

          <button
            onClick={() => handleCopy(currentText)}
            title={showSummary ? 'Copy the whole telemetry as JSON' : 'Copy this tab'}
            className="shrink-0 px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] rounded-[4px] border border-[var(--border-subtle)] flex items-center gap-1 transition-all cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3 text-[var(--accent-green)]" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? 'Copied' : showSummary ? 'Copy JSON' : 'Copy'}</span>
          </button>
        </div>

        {/* Content Viewer */}
        <div className="flex-1 min-h-0 p-4 overflow-y-auto bg-[var(--bg-editor)] font-mono text-[11px] leading-relaxed select-text whitespace-pre-wrap text-[var(--text)] break-words">
          {showSummary ? <SummaryView stages={stages} onOpen={selectStage} /> : currentText}
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-hover)]/20 flex items-center justify-end">
          <button
            onClick={onClose}
            className="px-3 py-1 rounded-[6px] text-xs font-medium bg-[var(--bg-hover)] text-[var(--text)] hover:bg-[var(--border-subtle)] transition-all cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
