import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Eye, Loader2, X } from 'lucide-react'
import { findEditableStage } from '../../lib/reviewScope'
import { isAbortError, renderTemplate, type RenderedStage, type RenderRequest, type RenderResult } from '../../lib/reviewApi'

export interface PreviewPromptModalProps {
  /** The render request; `null` keeps the modal closed. */
  request: RenderRequest | null
  onClose: () => void
  /** The current "Edit for this run" text, or null when the rendered prompt is used as is. */
  override: string | null
  onOverrideChange: (text: string | null) => void
}

// CONTRACT: `prompt_override` replaces the rendered template, which is the harness stage's
// `systemPrompt`. The stage's `userPrompt` is the read-only "MARGIN REVIEW RUN" header the backend
// adds around it, so it is shown separately and never sent back as the override.

const PROMPT_PRE_CLASS =
  'max-h-[260px] overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] text-[var(--text)] bg-[var(--bg-elevated)] rounded p-2 select-text'

function StageBlock({ stage, children, hideSystemPrompt = false }: { stage: RenderedStage; children?: ReactNode; hideSystemPrompt?: boolean }) {
  return (
    <section data-testid={`preview-stage-${stage.stage}`} className="flex flex-col gap-1.5 border border-[var(--border-subtle)] rounded-[8px] p-2.5 bg-[var(--bg)]">
      <header className="flex items-center justify-between text-[11px]">
        <span className="font-medium text-[var(--text-heading)] capitalize">{stage.stage}</span>
        {stage.estTokens > 0 && (
          <span className="font-mono text-[10px] text-[var(--text-muted)]">~{stage.estTokens.toLocaleString()} tokens</span>
        )}
      </header>
      {stage.systemPrompt && !hideSystemPrompt && (
        <details className="text-[10.5px]">
          <summary className="cursor-pointer text-[var(--text-secondary)] select-none">System prompt</summary>
          <pre className="mt-1 max-h-[200px] overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] text-[var(--text)] bg-[var(--bg-elevated)] rounded p-2 select-text">
            {stage.systemPrompt}
          </pre>
        </details>
      )}
      {children ?? (
        <pre className="max-h-[260px] overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] text-[var(--text)] bg-[var(--bg-elevated)] rounded p-2 select-text">
          {stage.userPrompt}
        </pre>
      )}
    </section>
  )
}

interface DialogProps {
  request: RenderRequest
  onClose: () => void
  override: string | null
  onOverrideChange: (text: string | null) => void
}

function useRenderedPrompt(request: RenderRequest) {
  const [state, setState] = useState<{ result: RenderResult | null; error: string | null }>({ result: null, error: null })
  useEffect(() => {
    const controller = new AbortController()
    renderTemplate(request, controller.signal)
      .then(result => setState({ result, error: null }))
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        setState({ result: null, error: err instanceof Error ? err.message : 'Could not render the prompt.' })
      })
    return () => controller.abort()
  }, [request])
  return state
}

function PreviewPromptDialog({ request, onClose, override, onOverrideChange }: DialogProps) {
  const { result, error } = useRenderedPrompt(request)
  const [editing, setEditing] = useState(override !== null)
  const [draft, setDraft] = useState(override ?? '')
  const editableStage = result ? findEditableStage(result.stages) : null

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const toggleEditing = (on: boolean) => {
    setEditing(on)
    if (on && !draft && editableStage) setDraft(editableStage.systemPrompt)
    if (!on) onOverrideChange(null)
  }

  const saveDraft = () => {
    onOverrideChange(draft.trim() ? draft : null)
    onClose()
  }

  return (
    <div
      className="fixed inset-0 z-[10002] flex items-center justify-center p-4 bg-black/50 backdrop-blur-[2px] animate-fade-in"
      onClick={e => {
        if (e.target === e.currentTarget) onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="preview-prompt-title"
      data-testid="preview-prompt-modal"
    >
      <div className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-lg shadow-xl w-full max-w-3xl max-h-[85vh] flex flex-col text-[var(--text)] animate-scale-in">
        <header className="flex items-center justify-between gap-2 px-4 py-3 border-b border-[var(--border-subtle)]">
          <h3 id="preview-prompt-title" className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-heading)]">
            <Eye className="w-4 h-4 text-[var(--accent-brown)]" />
            Preview prompt
            {result?.tier && <span className="text-[11px] font-normal text-[var(--text-muted)] capitalize">· {result.tier}</span>}
          </h3>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-3 text-xs">
          {!result && !error && (
            <div className="flex items-center gap-2 text-[var(--text-muted)]">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Rendering…
            </div>
          )}
          {error && <p data-testid="preview-prompt-error" className="text-[var(--danger)]">{error}</p>}
          {result && result.notes.length > 0 && (
            <ul className="list-disc list-inside text-[11px] text-[var(--text-secondary)]">
              {result.notes.map(note => <li key={note}>{note}</li>)}
            </ul>
          )}
          {result?.stages.map(stage =>
            stage === editableStage ? (
              <StageBlock key={stage.stage} stage={stage} hideSystemPrompt>
                <span className="text-[10.5px] text-[var(--text-muted)]">Run header (added automatically, read-only)</span>
                <pre data-testid="preview-prompt-header" className={PROMPT_PRE_CLASS}>{stage.userPrompt}</pre>
                <span className="text-[10.5px] text-[var(--text-muted)]">
                  {editing ? 'Review prompt (editing for this run)' : 'Review prompt (the rendered template)'}
                </span>
                {editing ? (
                  <textarea
                    data-testid="preview-prompt-override-input"
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    rows={12}
                    className="w-full font-mono text-[10.5px] p-2 rounded border border-[var(--border)] bg-[var(--bg-input)] text-[var(--text)] focus:outline-none focus:border-[var(--accent-brown)] resize-y"
                  />
                ) : (
                  <pre data-testid="preview-prompt-template" className={PROMPT_PRE_CLASS}>{stage.systemPrompt}</pre>
                )}
              </StageBlock>
            ) : (
              <StageBlock key={stage.stage} stage={stage} />
            )
          )}
        </div>

        <footer className="flex items-center justify-between gap-2 px-4 py-3 border-t border-[var(--border-subtle)]">
          <label
            className={`flex items-center gap-1.5 text-[11px] ${editableStage ? 'text-[var(--text-secondary)] cursor-pointer' : 'text-[var(--text-muted)] cursor-not-allowed'}`}
            title={editableStage ? 'Change the prompt for this run only; the template is not modified' : 'Only the harness prompt can be edited'}
          >
            <input
              type="checkbox"
              data-testid="preview-prompt-edit-toggle"
              checked={editing}
              disabled={!editableStage}
              onChange={e => toggleEditing(e.target.checked)}
              className="accent-[var(--accent-brown)]"
            />
            Edit for this run
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
            >
              Close
            </button>
            {editing && editableStage && (
              <button
                type="button"
                data-testid="preview-prompt-save-override"
                onClick={saveDraft}
                className="px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--accent-brown)] hover:bg-[var(--accent-brown-hover)] text-[var(--text-inverse)] cursor-pointer"
              >
                Use for this run
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  )
}

/** Rendered review prompt, read-only, with an "Edit for this run" toggle for the harness stage (design 4.2). */
export function PreviewPromptModal({ request, onClose, override, onOverrideChange }: PreviewPromptModalProps) {
  if (!request || typeof document === 'undefined') return null
  return createPortal(
    <PreviewPromptDialog request={request} onClose={onClose} override={override} onOverrideChange={onOverrideChange} />,
    document.body
  )
}
