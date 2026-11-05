import { useEffect, useMemo, useRef, useState } from 'react'
import { Activity, Loader2, Maximize2, Sparkles } from 'lucide-react'
import { useEditorStore } from '../../stores/editorStore'
import { useImageGenStore } from '../../stores/imageGenStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useImageVariantsStore } from '../../stores/imageVariantsStore'
import { toast } from '../../stores/toastStore'
import { ImagineRequestError, draftImagePrompt, generateImage, insertStoredImageAt, replaceImageSrc } from '../../lib/media'
import type { DraftImagePromptResult } from '../../lib/media'
import type { TelemetryData } from '../../lib/telemetry'
import { TelemetryViewerModal } from '../TelemetryViewerModal'
import { imageStyleOptions } from './imageStyleOptions'
import { Dropdown } from '../Dropdown'
import { generationModelLabel, useImageProviderPick } from '../../lib/imageProviderPick'
import { promptStats } from '../../lib/promptBudget'
import { PromptCount, PromptEditorModal, PromptLimitWarning } from './PromptEditor'
import { usePromptBudget } from './usePromptBudget'

export function ImageGenerateDialogHost() {
  const dialog = useImageGenStore((s) => s.dialog)
  if (!dialog) return null
  return <ImageGenerateDialog key={`${dialog.anchorPos ?? 0}:${dialog.replaceSrc ?? ''}`} />
}

// Text-to-image dialog. Two entries:
// - slash "Imagine": empty start, inserts a new image at the cursor;
// - image pill "Re-imagine": pre-filled with the image's original prompt
//   and look, and swaps that image for a brand-new generation (no
//   reference — unlike "Imagine again", which edits the existing image).
// Imagine from a text selection uses the bubble's inline morph instead.
function ImageGenerateDialog() {
  const dialog = useImageGenStore((s) => s.dialog)
  const closeDialog = useImageGenStore((s) => s.closeDialog)
  const settings = useSettingsStore((s) => s.settings)
  const setShowSettings = useSettingsStore((s) => s.setShowSettings)

  const [prompt, setPrompt] = useState(dialog?.initialPrompt ?? '')
  const options = useMemo(
    () => imageStyleOptions(settings?.image_custom_styles, settings?.image_deleted_styles),
    [settings?.image_custom_styles, settings?.image_deleted_styles],
  )
  const replacing = Boolean(dialog?.replaceSrc)
  const defaultStyle = dialog?.initialStyle ?? settings?.image_default_style ?? 'None'
  const [styleName, setStyleName] = useState(
    defaultStyle && options.some((o) => o.toLowerCase() === String(defaultStyle).toLowerCase())
      ? options.find((o) => o.toLowerCase() === String(defaultStyle).toLowerCase())!
      : 'None',
  )
  const pick = useImageProviderPick('generate')
  const { effectiveProvider, endpointId, options: providerOptions } = pick
  const chooseProvider = (id: string) => {
    pick.choose(id)
    // Draft length info belongs to the old provider's prompt limit.
    setDraft(null)
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Telemetry of the failed request behind `error`, when the server sent it.
  const [errorTelemetry, setErrorTelemetry] = useState<{ title: string; data: TelemetryData } | null>(null)
  const [viewing, setViewing] = useState<{ title: string; data: TelemetryData } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const cancelledRef = useRef(false)
  const [drafting, setDrafting] = useState(false)
  const [draft, setDraft] = useState<Omit<DraftImagePromptResult, 'prompt'> | null>(null)
  const draftAbortRef = useRef<AbortController | null>(null)
  // The last successful draft's telemetry, sent with the generation so the
  // run's record covers context → prompt → image. Kept apart from `draft`,
  // which a provider switch clears (its length info no longer applies).
  const [draftTelemetry, setDraftTelemetry] = useState<TelemetryData | null>(null)
  // What the draft should focus on. Its own field (not the prompt box) so
  // the option is visible and a redraft never feeds on the last draft.
  const [guidance, setGuidance] = useState('')
  // Captured once per mount (the host remounts per dialog via `key`) so a
  // mid-generation file switch drops the insert instead of landing the
  // image in the wrong document.
  const fileAtStartRef = useRef<string | null>(useEditorStore.getState().currentFilePath)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // Larger editor for long prompts (edits a copy; applied on "Use prompt").
  const [bigEditor, setBigEditor] = useState(false)
  // The limit the backend enforces: the generation model's, less the look.
  const budget = usePromptBudget(pick.entry, false, styleName === 'None' ? null : styleName)

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
      draftAbortRef.current?.abort()
    }
  }, [])

  if (!dialog) return null
  const overLimit = promptStats(prompt, budget).over > 0
  const canSubmit = !busy && !drafting && prompt.trim().length > 0 && !overLimit

  // Draft (or redraft) the prompt from the manuscript before the insertion
  // point, steered by the optional focus field. The drafted prompt replaces
  // the prompt box.
  const handleDraft = async () => {
    const editor = useEditorStore.getState().editor
    if (!editor || editor.isDestroyed || busy || drafting) return
    const anchor = Math.min(dialog.anchorPos ?? editor.state.selection.to, editor.state.doc.content.size)
    // Scene breaks are leaf nodes with no text — surface them so the
    // backend can find where the current scene starts.
    const textBefore = editor.state.doc.textBetween(0, anchor, '\n\n', (node) =>
      node.type.name === 'horizontalRule' ? '***' : '')
    setDrafting(true)
    setError(null)
    setErrorTelemetry(null)
    const ctrl = new AbortController()
    draftAbortRef.current = ctrl
    try {
      const result = await draftImagePrompt({
        textBefore,
        guidance: guidance.trim(),
        styleName: styleName === 'None' ? null : styleName,
        endpointId,
        signal: ctrl.signal,
      })
      if (ctrl.signal.aborted) return
      const { prompt: drafted, ...info } = result
      setPrompt(drafted)
      setDraft(info)
      setDraftTelemetry(info.telemetry)
      textareaRef.current?.focus()
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
      const msg = err instanceof Error ? err.message : 'Prompt drafting failed'
      setError(msg)
      if (err instanceof ImagineRequestError && err.telemetry) {
        setErrorTelemetry({ title: 'Imagine prompt draft (failed)', data: err.telemetry })
      }
      toast.error(msg)
    } finally {
      if (draftAbortRef.current === ctrl) {
        draftAbortRef.current = null
        setDrafting(false)
      }
    }
  }

  const handleCancel = () => {
    draftAbortRef.current?.abort()
    if (busy) {
      cancelledRef.current = true
      abortRef.current?.abort()
    }
    closeDialog()
  }

  const handleGenerate = async () => {
    const editor = useEditorStore.getState().editor
    if (!editor || editor.isDestroyed || busy) return
    // Empty or over-limit never submits — the button is disabled, so this
    // is a guard (the backend would refuse an over-limit prompt anyway).
    if (!prompt.trim() || overLimit) return
    setBusy(true)
    setError(null)
    setErrorTelemetry(null)
    cancelledRef.current = false
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const { path, variants } = await generateImage({
        prompt: prompt.trim(),
        styleName: styleName === 'None' ? null : styleName,
        referencePath: null,
        endpointId,
        // Re-imagine: the new image joins the replaced one's variant group.
        replaces: dialog.replaceSrc ?? null,
        draftTelemetry,
        signal: ctrl.signal,
      })
      // Recorded server-side even if the swap below is dropped, so the
      // image stays reachable from the stepper.
      if (variants) useImageVariantsStore.getState().put(variants)
      if (cancelledRef.current || ctrl.signal.aborted) return
      if (editor.isDestroyed) return
      if (useEditorStore.getState().currentFilePath !== fileAtStartRef.current) {
        console.warn('Margin: image target file changed mid-generation — dropping image')
        return
      }
      if (dialog.replaceSrc) {
        // Same swap as Imagine again: keeps alt, caption, size and
        // alignment; the old file stays in assets/generated (still in
        // history) in case the user wants it back.
        if (!replaceImageSrc(editor, dialog.replaceSrc, path)) {
          setError('The original image is no longer in this document — nothing was replaced.')
          return
        }
      } else {
        const anchor = dialog.anchorPos ?? editor.state.selection.to
        // Fixed alt: deriving it from the prompt sliced raw text (mid-word
        // cuts, newlines, Markdown-significant chars) into the image markup.
        insertStoredImageAt(editor, anchor, path, 'generated image')
      }
      // Runs are recorded server-side (prompt, seed, asset, telemetry):
      // the image's pill and the history view open the run's telemetry.
      closeDialog()
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
      const msg = err instanceof Error ? err.message : 'Image generation failed'
      setError(msg)
      if (err instanceof ImagineRequestError && err.telemetry) {
        setErrorTelemetry({ title: 'Image generation (failed)', data: err.telemetry })
      }
      toast.error(msg)
    } finally {
      if (!cancelledRef.current) setBusy(false)
      abortRef.current = null
    }
  }

  return (
    <div
      className="fixed inset-0 z-[10002] flex items-center justify-center bg-black/25 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) closeDialog()
      }}
    >
      <div className="w-full max-w-md rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 shadow-xl">
        <h3 className="text-[14px] font-medium text-[var(--text-heading)]">
          {replacing ? 'Re-imagine' : 'Imagine'}
        </h3>
        {replacing && (
          <p className="mt-1 text-[11px] leading-snug text-[var(--text-muted)]">
            {dialog.initialPrompt
              ? 'Edit the original prompt to generate a brand-new image that replaces this one.'
              : 'No saved prompt for this image — describe the replacement, or draft one from the scene.'}
          </p>
        )}
        <label htmlFor="imagine-guidance" className="mt-4 block text-[12px] font-medium text-[var(--text-secondary)]">
          Draft from the scene <span className="font-normal text-[var(--text-muted)]">(optional)</span>
        </label>
        <div className="mt-1.5 flex items-center gap-2">
          <input
            id="imagine-guidance"
            value={guidance}
            onChange={(e) => setGuidance(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleDraft()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                handleCancel()
              }
              e.stopPropagation()
            }}
            disabled={busy || drafting}
            placeholder="Focus, e.g. Ada's lantern, wide shot of the harbour"
            title="Optional: who or what the drafted prompt should focus on. Also helps pick the character and other reference files."
            className="min-w-0 flex-1 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 text-[12.5px] text-[var(--text)] outline-none focus:border-[var(--text-secondary)] disabled:opacity-60"
          />
          <button
            type="button"
            onClick={() => void handleDraft()}
            disabled={busy || drafting}
            title="Write a prompt from the scene before the cursor, the characters and other reference files it mentions, the focus, and the look"
            className="flex shrink-0 items-center gap-1 rounded-[6px] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-brown)] hover:border-[var(--accent-brown)] hover:text-[var(--accent-brown-hover)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {drafting
              ? <Loader2 className="w-3 h-3 animate-spin" />
              : <Sparkles className="w-3 h-3" />}
            <span>{drafting ? 'Drafting…' : draft ? 'Redraft' : 'Draft'}</span>
          </button>
        </div>
        <div className="mt-3 flex items-center justify-between gap-2">
          <label htmlFor="imagine-prompt" className="block text-[12px] font-medium text-[var(--text-secondary)]">
            Image prompt
          </label>
          <button
            type="button"
            onClick={() => setBigEditor(true)}
            disabled={busy || drafting}
            title="Open the prompt in a larger editor"
            aria-label="Open the prompt in a larger editor"
            className="flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Maximize2 className="w-3 h-3" />
            <span>Larger editor</span>
          </button>
        </div>
        <textarea
          ref={textareaRef}
          id="imagine-prompt"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void handleGenerate()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              handleCancel()
            }
            e.stopPropagation()
          }}
          rows={4}
          placeholder="A cozy cabin in a snowy forest…"
          disabled={busy || drafting}
          className="mt-1.5 w-full resize-y rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 text-[13px] text-[var(--text)] outline-none focus:border-[var(--text-secondary)] disabled:opacity-60"
        />
        <p className="mt-1 flex items-start justify-between gap-3 text-[10.5px] leading-snug text-[var(--text-muted)]">
          <span className="min-w-0">
            {draft && (draft.contextFiles.length > 0
              ? <>Used {draft.contextFiles.map((f) => f.split('/').pop()?.replace(/\.md$/, '')).join(', ')}</>
              : 'No character or reference files matched this scene')}
            {draft?.trimmed && ' · trimmed to fit'}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {draft?.telemetry && (
              <button
                type="button"
                onClick={() => setViewing({ title: 'Imagine prompt draft', data: draft.telemetry! })}
                title="View how the context and prompt were built: prompts, raw output, files and tokens"
                className="flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] cursor-pointer"
              >
                <Activity className="w-3 h-3 text-[var(--accent-brown)]" />
                <span>Telemetry</span>
                {draft.telemetry.usage?.total_tokens ? (
                  <span className="font-mono text-[9px] text-[var(--text-muted)]">({draft.telemetry.usage.total_tokens}t)</span>
                ) : null}
              </button>
            )}
            <PromptCount prompt={prompt} budget={budget} />
          </span>
        </p>
        <PromptLimitWarning prompt={prompt} budget={budget} className="mt-1" />
        {bigEditor && (
          <PromptEditorModal
            title={replacing ? 'Re-imagine prompt' : 'Imagine prompt'}
            subtitle={`Model: ${generationModelLabel(pick.entry)}`}
            initialValue={prompt}
            placeholder="A cozy cabin in a snowy forest…"
            budget={budget}
            onApply={(value) => {
              setPrompt(value)
              setBigEditor(false)
              textareaRef.current?.focus()
            }}
            onClose={() => {
              setBigEditor(false)
              textareaRef.current?.focus()
            }}
          />
        )}
        <label className="mt-3 block text-[12px] font-medium text-[var(--text-secondary)]">Provider</label>
        <Dropdown
          value={effectiveProvider ?? ''}
          onChange={chooseProvider}
          disabled={busy || drafting || providerOptions.length === 0}
          options={providerOptions.length ? providerOptions : [{ value: '', label: 'No providers — add one in Settings' }]}
          rootClassName="mt-1.5"
          portal
        />
        <p className="mt-1 text-[11px] text-[var(--text-muted)] truncate" title={generationModelLabel(pick.entry)}>
          Model: <span className="text-[var(--text-secondary)]">{generationModelLabel(pick.entry)}</span>
          {endpointId && <span> · overrides the default for Imagine here</span>}
        </p>
        <label className="mt-3 block text-[12px] font-medium text-[var(--text-secondary)]">Look</label>
        <Dropdown
          value={styleName}
          onChange={setStyleName}
          disabled={busy || drafting}
          options={options.map((n) => ({ value: n, label: n }))}
          rootClassName="mt-1.5"
          portal
          searchable
          searchPlaceholder="Search looks..."
        />
        <button
          type="button"
          onClick={() => {
            if (!busy) closeDialog()
            setShowSettings(true)
          }}
          className="mt-1.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] underline underline-offset-2 cursor-pointer"
        >
          Manage looks in Settings
        </button>
        {error && (
          <p className="mt-3 text-[12px] leading-relaxed text-[var(--danger)]">
            {error}
            {errorTelemetry && (
              <button
                type="button"
                onClick={() => setViewing(errorTelemetry)}
                className="ml-2 inline-flex items-center gap-1 align-middle text-[11px] text-[var(--text-secondary)] underline underline-offset-2 hover:text-[var(--text-heading)] cursor-pointer"
              >
                <Activity className="w-3 h-3" />
                View telemetry
              </button>
            )}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={handleCancel}
            className="rounded-[6px] border border-[var(--border-subtle)] px-3.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--text-secondary)] transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleGenerate()}
            disabled={!canSubmit}
            className="rounded-[6px] bg-[var(--accent-brown)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--text-inverse)] hover:bg-[var(--accent-brown-hover)] transition-colors disabled:opacity-50 cursor-pointer"
          >
            {busy ? 'Imagining…' : replacing ? 'Replace ✦' : 'Imagine ✦'}
          </button>
        </div>
      </div>
      <TelemetryViewerModal
        isOpen={viewing !== null}
        onClose={() => setViewing(null)}
        title={viewing?.title ?? ''}
        telemetry={viewing?.data ?? null}
      />
    </div>
  )
}
