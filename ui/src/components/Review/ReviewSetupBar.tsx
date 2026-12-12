import { useEffect, useMemo, useState } from 'react'
import { Eye, X } from 'lucide-react'
import { useReviewIssueStore } from '../../stores/reviewIssueStore'
import { useEditorStore } from '../../stores/editorStore'
import {
  getCapabilities,
  isAbortError,
  listScenes,
  listTemplates,
  type RenderRequest,
  type ReviewDepth,
  type ReviewSeverity,
  type ReviewTemplateInfo,
  type ScopeKind,
} from '../../lib/reviewApi'
import {
  buildScope,
  deriveScenes,
  editorSelectionText,
  effectiveFocusSections,
  estimateCalls,
  estimateLabel,
  focusableSections,
  isLocalFallbackTemplate,
  prefsForTemplate,
  resolveSelectedTemplate,
  scenesFromBackend,
  SCOPE_OPTIONS,
  SEVERITY_OPTIONS,
  SHOW_OPTIONS,
  templateOptions,
  toggleFocusSection,
  withScopeKind,
  type SceneInfo,
  type ScopePrefs,
} from '../../lib/reviewScope'
import { ReviewTemplatePicker } from './ReviewTemplatePicker'
import { PreviewPromptModal } from './PreviewPromptModal'

const SCOPE_LABEL: Record<ScopeKind, string> = {
  chapter: 'Whole chapter',
  selection: 'Selection',
  scenes: 'Scenes',
}

const SELECT_CLASS =
  'bg-transparent border border-[var(--border-subtle)] rounded px-1 py-0 text-[10px] text-[var(--text)] focus:outline-none cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'

export interface ReviewSetupBarProps {
  currentFilePath: string | null
  /** Markdown of the open chapter, for the Scenes scope. */
  fileContent: string
  /** Changes when the harness or endpoint changes, so templates and capabilities are re-read. */
  configKey: string
  /** Selected harness id, or 'none' for an endpoint, so tiers and badges match what will run. */
  harness: string
  disabled: boolean
  /** The freeform textarea's current text, sent as `author_focus`. */
  getAuthorFocus: () => string
}

/** Loads the template list and capability profile for the open chapter and configuration. */
function useReviewSetupData(currentFilePath: string | null, configKey: string, harness: string) {
  useEffect(() => {
    const { setTemplates, setCapabilities } = useReviewIssueStore.getState()
    if (!currentFilePath) {
      setTemplates([], null)
      setCapabilities(null)
      return
    }
    const controller = new AbortController()
    listTemplates(currentFilePath, controller.signal, harness)
      .then(list => setTemplates(list.templates, list.tier))
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        console.warn('Review templates unavailable; using Freeform:', err)
        setTemplates([], null)
      })
    getCapabilities(currentFilePath, controller.signal, harness)
      .then(profile => setCapabilities(profile))
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        console.warn('Review capability profile unavailable:', err)
        setCapabilities(null)
      })
    return () => controller.abort()
  }, [currentFilePath, configKey, harness])
}

interface ScopeRowProps {
  prefs: ScopePrefs
  disabled: boolean
  onChange: (next: ScopePrefs) => void
  onScopeChange: (scope: ScopeKind) => void
}

function ScopeRow({ prefs, disabled, onChange, onScopeChange }: ScopeRowProps) {
  const showOptions = SHOW_OPTIONS.includes(prefs.show) ? SHOW_OPTIONS : [...SHOW_OPTIONS, prefs.show].sort((a, b) => a - b)
  return (
    <div className="flex items-center gap-x-2 gap-y-1 flex-wrap text-[10px] text-[var(--text-secondary)]">
      <label className="flex items-center gap-1">
        <span>Scope:</span>
        <select
          data-testid="review-scope-select"
          value={prefs.scope}
          disabled={disabled}
          onChange={e => onScopeChange(e.target.value as ScopeKind)}
          className={SELECT_CLASS}
        >
          {SCOPE_OPTIONS.map(s => <option key={s} value={s}>{SCOPE_LABEL[s]}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-1" title="Issues presented in the queue; the rest are held">
        <span>Show:</span>
        <select
          id="max-issues-select"
          data-testid="max-issues-select"
          value={prefs.show}
          disabled={disabled}
          onChange={e => onChange({ ...prefs, show: Number(e.target.value) })}
          className={SELECT_CLASS}
        >
          {showOptions.map(n => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-1" title="Findings below this go to the held list">
        <span>Min:</span>
        <select
          data-testid="review-min-severity-select"
          value={prefs.minSeverity}
          disabled={disabled}
          onChange={e => onChange({ ...prefs, minSeverity: e.target.value as ReviewSeverity })}
          className={SELECT_CLASS}
        >
          {SEVERITY_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
      </label>
      <label
        className="flex items-center gap-1"
        title="Quick: mechanical checks and triage, suggestions are written when you choose Write suggestion on an issue. Full: suggestions for every presented issue."
      >
        <span>Depth:</span>
        <select
          data-testid="review-depth-select"
          value={prefs.depth}
          disabled={disabled}
          onChange={e => onChange({ ...prefs, depth: e.target.value as ReviewDepth })}
          className={SELECT_CLASS}
        >
          <option value="quick">Quick</option>
          <option value="full">Full</option>
        </select>
      </label>
    </div>
  )
}

interface FocusRowProps {
  template: ReviewTemplateInfo | null
  prefs: ScopePrefs
  disabled: boolean
  onChange: (next: ScopePrefs) => void
}

function FocusRow({ template, prefs, disabled, onChange }: FocusRowProps) {
  const sections = focusableSections(template)
  if (sections.length === 0) return null
  const checked = new Set(effectiveFocusSections(prefs, template))
  return (
    <div className="flex items-center gap-x-2 gap-y-0.5 flex-wrap text-[10px] text-[var(--text-secondary)]">
      <span>Focus:</span>
      {sections.map(s => (
        <label key={s.key} className="flex items-center gap-0.5 cursor-pointer" title={s.mechanical ? 'Computed in code' : undefined}>
          <input
            type="checkbox"
            data-testid={`review-focus-${s.key}`}
            checked={checked.has(s.key)}
            disabled={disabled}
            onChange={() => onChange(toggleFocusSection(prefs, s.key, template))}
            className="accent-[var(--accent-brown)] w-3 h-3 cursor-pointer"
          />
          <span>{s.label}</span>
        </label>
      ))}
    </div>
  )
}

/**
 * Scenes for the Scenes scope, from the backend so indexes match the pipeline's split.
 * Falls back to a local split only if the backend can't answer (for example an older server).
 */
function useReviewScenes(filePath: string | null, fileContent: string): SceneInfo[] {
  // The saved text changes when the file is saved, which is when the backend's split can change
  const savedRevision = useEditorStore(s => s.openedFiles.find(f => f.path === filePath)?.originalContent ?? '')
  const [backend, setBackend] = useState<{ path: string; scenes: SceneInfo[] } | null>(null)
  const [failedPath, setFailedPath] = useState<string | null>(null)
  useEffect(() => {
    if (!filePath) return
    const controller = new AbortController()
    listScenes(filePath, controller.signal)
      .then(list => {
        setBackend({ path: filePath, scenes: scenesFromBackend(list) })
        setFailedPath(null)
      })
      .catch(err => {
        if (isAbortError(err)) return
        console.warn('Scene list unavailable; splitting scenes locally:', err)
        setFailedPath(filePath)
      })
    return () => controller.abort()
  }, [filePath, savedRevision])
  return useMemo(() => {
    if (!filePath) return []
    if (backend && backend.path === filePath) return backend.scenes
    return failedPath === filePath ? deriveScenes(fileContent) : []
  }, [filePath, backend, failedPath, fileContent])
}

interface SceneChooserProps {
  scenes: SceneInfo[]
  selected: number[]
  disabled: boolean
  onChange: (indexes: number[]) => void
}

function SceneChooser({ scenes, selected, disabled, onChange }: SceneChooserProps) {
  if (scenes.length === 0) {
    return (
      <p className="text-[10px] text-[var(--text-muted)]">
        No scenes found. Scenes start at <code>##</code> headings or <code>* * *</code> breaks.
      </p>
    )
  }
  const chosen = new Set(selected)
  const toggle = (index: number) =>
    onChange(chosen.has(index) ? selected.filter(i => i !== index) : [...selected, index])
  return (
    <div data-testid="review-scene-list" className="flex flex-col gap-0.5 max-h-[96px] overflow-y-auto text-[10px] text-[var(--text-secondary)]">
      {scenes.map(scene => (
        <label key={scene.index} className="flex items-center gap-1 cursor-pointer min-w-0">
          <input
            type="checkbox"
            data-testid={`review-scene-${scene.index}`}
            checked={chosen.has(scene.index)}
            disabled={disabled}
            onChange={() => toggle(scene.index)}
            className="accent-[var(--accent-brown)] w-3 h-3 cursor-pointer shrink-0"
          />
          <span className="truncate" title={scene.label}>{scene.label}</span>
        </label>
      ))}
    </div>
  )
}

/**
 * Review type picker, scope row, Focus checkboxes, call estimate and Preview prompt
 * (design 4.2, 9.1, 8.6). The freeform textarea below it stays the author's focus text.
 */
export function ReviewSetupBar({ currentFilePath, fileContent, configKey, harness, disabled, getAuthorFocus }: ReviewSetupBarProps) {
  useReviewSetupData(currentFilePath, configKey, harness)
  const templates = useReviewIssueStore(s => s.templates)
  const capabilities = useReviewIssueStore(s => s.capabilities)
  const selectedTemplateId = useReviewIssueStore(s => s.selectedTemplateId)
  const scopePrefs = useReviewIssueStore(s => s.scopePrefs)
  const selectedScenes = useReviewIssueStore(s => s.selectedScenes)
  const promptOverride = useReviewIssueStore(s => s.promptOverride)
  const [previewRequest, setPreviewRequest] = useState<RenderRequest | null>(null)

  const options = useMemo(() => templateOptions(templates), [templates])
  const template = resolveSelectedTemplate(options, selectedTemplateId)
  const prefs = useMemo(() => prefsForTemplate(scopePrefs, template), [scopePrefs, template])
  const scenes = useReviewScenes(prefs.scope === 'scenes' ? currentFilePath : null, fileContent)
  const estimate = estimateLabel(estimateCalls(template, capabilities, prefs))

  // Scene indexes belong to one file: another file starts with none chosen
  useEffect(() => {
    useReviewIssueStore.getState().setSelectedScenes([])
  }, [currentFilePath])

  // Keep the legacy max_issues / queue cap in step with the Show count
  useEffect(() => {
    const store = useReviewIssueStore.getState()
    if (store.maxIssues !== prefs.show) store.setMaxIssues(prefs.show)
  }, [prefs.show])

  const updatePrefs = (next: ScopePrefs) => {
    if (template) useReviewIssueStore.getState().setScopePrefs(template.id, next)
  }

  const selectTemplate = (id: string) => {
    const store = useReviewIssueStore.getState()
    store.setSelectedTemplateId(id)
    store.setPromptOverride(null)
  }

  const openPreview = () => {
    if (!template || !currentFilePath) return
    setPreviewRequest({
      harness,
      templateId: template.id,
      targetFile: currentFilePath,
      authorFocus: getAuthorFocus(),
      scope: buildScope({ prefs, selectionText: editorSelectionText(useEditorStore.getState().editor), sceneIndexes: selectedScenes }),
      focusSections: effectiveFocusSections(prefs, template),
      show: prefs.show,
      minSeverity: prefs.minSeverity,
    })
  }

  const previewUnavailable = isLocalFallbackTemplate(template) || !currentFilePath

  return (
    <div data-testid="review-setup-bar" className="flex flex-col gap-1 pb-2 mb-2 border-b border-[var(--border-subtle)] select-none">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-[10px] text-[var(--text-secondary)] shrink-0">Review:</span>
        <ReviewTemplatePicker options={options} selected={template} disabled={disabled} onSelect={selectTemplate} />
        <button
          type="button"
          data-testid="review-preview-prompt-button"
          onClick={openPreview}
          disabled={disabled || previewUnavailable}
          title={previewUnavailable ? 'Preview needs the review templates from the server' : 'Preview the rendered prompt'}
          className="ml-auto flex items-center gap-1 px-1.5 py-0.5 rounded-[6px] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
        >
          <Eye className="w-3 h-3" />
          <span>Preview prompt</span>
        </button>
      </div>
      <ScopeRow
        prefs={prefs}
        disabled={disabled}
        onChange={updatePrefs}
        onScopeChange={scope => updatePrefs(withScopeKind(prefs, scope, template))}
      />
      {prefs.scope === 'scenes' && (
        <SceneChooser
          scenes={scenes}
          selected={selectedScenes}
          disabled={disabled}
          onChange={indexes => useReviewIssueStore.getState().setSelectedScenes(indexes)}
        />
      )}
      <FocusRow template={template} prefs={prefs} disabled={disabled} onChange={updatePrefs} />
      {(estimate || promptOverride !== null) && (
        <div className="flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
          {estimate && (
            <span data-testid="review-estimate" title="Planned model calls on this endpoint; time depends on the model's speed">
              Estimate: {estimate}
            </span>
          )}
          {promptOverride !== null && (
            <span data-testid="review-prompt-override-chip" className="flex items-center gap-1 px-1.5 py-px rounded-full bg-[var(--bg-hover)] text-[var(--text-secondary)]">
              Custom prompt for this run
              <button
                type="button"
                aria-label="Discard custom prompt"
                onClick={() => useReviewIssueStore.getState().setPromptOverride(null)}
                className="cursor-pointer hover:text-[var(--danger)]"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </span>
          )}
        </div>
      )}
      <PreviewPromptModal
        request={previewRequest}
        onClose={() => setPreviewRequest(null)}
        override={promptOverride}
        onOverrideChange={text => useReviewIssueStore.getState().setPromptOverride(text)}
      />
    </div>
  )
}
