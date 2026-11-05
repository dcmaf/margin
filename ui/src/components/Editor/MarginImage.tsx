import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { NodeViewWrapper } from '@tiptap/react'
import type { NodeViewProps } from '@tiptap/core'
import { Activity, AlignCenter, AlignLeft, AlignRight, Pencil, ChevronsUpDown, RefreshCw, ChevronLeft, ChevronRight, Images, Maximize2 } from 'lucide-react'
import { findImagePos, generateImage, getImageOrigin, getImageTelemetry, replaceImageSrc, toDisplaySrc } from '../../lib/media'
import { useTelemetryViewerStore, viewTelemetryAction } from '../../stores/telemetryViewerStore'
import type { ImageOrigin } from '../../lib/media'
import { useImageGenStore } from '../../stores/imageGenStore'
import { useImageVariantsStore } from '../../stores/imageVariantsStore'
import { describeVariant } from '../../lib/imageVariants'
import { useImageVariants } from './useImageVariants'
import { ImageVariantStrip, RemoveVariantsDialog } from './ImageVariantStrip'
import { Dropdown } from '../Dropdown'
import { editModelLabel, useImageProviderPick } from '../../lib/imageProviderPick'
import { useSettingsStore } from '../../stores/settingsStore'
import { imageStyleOptions } from './imageStyleOptions'
import { toast } from '../../stores/toastStore'
import { parseImageMarkdown, serializeImageMarkdown } from '../../lib/imageMarkdown'
import type { ImageAlign } from '../../lib/imageMarkdown'
import { numOrNull } from './imageAttributes'
import { overLimitMessage, promptStats } from '../../lib/promptBudget'
import { PromptCount, PromptEditorModal, PromptLimitWarning } from './PromptEditor'
import { usePromptBudget } from './usePromptBudget'

const MIN_SIZE = 32

function useSyncedState<T>(value: T): [T, React.Dispatch<React.SetStateAction<T>>] {
  const [previousValue, setPreviousValue] = useState(value)
  const [state, setState] = useState(value)
  if (!Object.is(previousValue, value)) {
    setPreviousValue(value)
    setState(value)
  }
  return [state, setState]
}

// Filled submit — SimpleAssist's send treatment (solid accent idle, muted
// disabled) in the 5px inner radius shared with the bubble's SendArrow.
const SEND_PILL_CLASS = 'flex items-center justify-center w-6 h-6 rounded-[5px] border border-transparent cursor-pointer select-none shrink-0 transition-[background-color,transform,opacity] duration-150 active:scale-[0.9] bg-[var(--accent-brown)] hover:bg-[var(--accent-brown-hover)] text-[var(--text-inverse)] disabled:bg-[var(--bg-disabled)] disabled:text-[var(--text-disabled)] disabled:border-transparent'

/**
 * Maximum drag width: the editor's content width, not the image frame's.
 * The frame shrink-wraps the image, so measuring it would freeze the clamp
 * at whatever size the last resize committed — shrinking would work once
 * and growing back never would.
 */
function measureMaxWidth(img: HTMLImageElement): number {
  const editorEl = img.closest('.ProseMirror')
  if (editorEl) {
    const cs = window.getComputedStyle(editorEl)
    const w = editorEl.clientWidth - parseFloat(cs.paddingLeft || '0') - parseFloat(cs.paddingRight || '0')
    if (Number.isFinite(w) && w >= MIN_SIZE) return Math.floor(w)
  }
  return Math.max(MIN_SIZE, img.parentElement?.clientWidth || MIN_SIZE)
}

type ResizeMode = 'e' | 'w' | 's' | 'se' | 'sw'

interface ResizeDrag {
  mode: ResizeMode
  startX: number
  startY: number
  startW: number
  startH: number
  ratio: number
  maxW: number
  w: number | null
  h: number | null
}

export function MarginImageView({ editor, node, selected, updateAttributes, deleteNode, getPos }: NodeViewProps) {
  const { src, alt } = node.attrs
  const width = numOrNull(node.attrs.width)
  const height = numOrNull(node.attrs.height)
  const align = (node.attrs.align ?? null) as ImageAlign | null
  const storedCaption: string = node.attrs.title ?? ''
  const liveSettings = useSettingsStore((s) => s.settings)
  const [captionDraft, setCaptionDraft] = useSyncedState(storedCaption)
  // The caption field only renders when a caption exists or the user
  // explicitly asked for one via the affordance below. Auto-showing it on
  // every selection trapped clicks just below the image inside the input,
  // so clicking out couldn't deselect the node.
  const [captionEditing, setCaptionEditing] = useState(false)
  const captionRef = useRef<HTMLInputElement>(null)
  const sourceText = serializeImageMarkdown(
    alt ?? '', src, storedCaption || null, width, height, align,
  )
  const [sourceDraft, setSourceDraft] = useSyncedState(sourceText)
  // A src that fails to load is a broken path, not an image: hide the img
  // (no broken logo) and caption, and keep the source visible as an
  // editable, hyperlink-styled path so the user can fix it.
  const [broken, setBroken] = useState(false)
  const [previousSrc, setPreviousSrc] = useState(src)
  if (previousSrc !== src) {
    setPreviousSrc(src)
    setBroken(false)
  }
  // "Imagine again" request in flight — pill shows the Rewrite-style
  // shimmer and controls are disabled until the swap lands or fails.
  const [regenerating, setRegenerating] = useState(false)
  // Pencil morphs the pill into a Rewrite-style input bar: the user
  // describes the change they want, and empty never submits.
  // The style pill only appears in the expanded (vertical) view.
  const [editing, setEditing] = useState(false)
  const [editPrompt, setEditPrompt] = useState('')
  const [editStyle, setEditStyle] = useState('None')
  const [editExpanded, setEditExpanded] = useState(false)
  // Which provider Imagine again edits with (expanded view only; a
  // per-browser override that never changes the default provider).
  const editPick = useImageProviderPick('edit')
  // An edit runs on the edit model (when set) and is held to its limit.
  const editBudget = usePromptBudget(editPick.entry, true, editStyle === 'None' ? null : editStyle)
  const editOverMsg = overLimitMessage(promptStats(editPrompt, editBudget), editBudget)
  const [bigEditor, setBigEditor] = useState(false)
  const editInputRef = useRef<HTMLInputElement>(null)
  const editAreaRef = useRef<HTMLTextAreaElement>(null)
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const imagineAgainRef = useRef<{ controller: AbortController; src: string } | null>(null)

  const scheduleFocus = (fn: () => void) => {
    if (focusTimerRef.current) clearTimeout(focusTimerRef.current)
    focusTimerRef.current = setTimeout(fn, 30)
  }

  useEffect(() => {
    return () => {
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current)
      // Dragging the image elsewhere also unmounts this view; its request
      // carries on and finds the image at its new place. Cancel only once
      // the image has left the document.
      const request = imagineAgainRef.current
      if (request && (editor.isDestroyed || findImagePos(editor, request.src) == null)) {
        request.controller.abort()
      }
    }
  }, [editor])

  // External updates (doc switch, AI edits) flow back into the drafts.
  // A new src gets a fresh chance: retry the load instead of staying broken.
  // Deselecting with no caption collapses the field again so the space
  // below the image stays a plain click-out target next time.
  // (Adjusted during render, not in an effect, so there is no extra
  // render pass with stale state.)
  if (!selected && !storedCaption && captionEditing) {
    setCaptionEditing(false)
  }
  // Deselecting closes the Imagine-again bar (never mid-flight).
  if (!selected && !regenerating && (editing || editExpanded)) {
    setEditing(false)
    setEditExpanded(false)
  }
  // The larger editor belongs to the open bar: it closes with it.
  if (bigEditor && !editing) {
    setBigEditor(false)
  }
  // Opening the field via the affordance focuses it for immediate typing.
  useEffect(() => {
    if (captionEditing) captionRef.current?.focus()
  }, [captionEditing])

  const commitCaption = () => {
    const next = captionDraft.trim()
    if (next !== storedCaption) updateAttributes({ title: next || null })
  }

  const commitSource = () => {
    const text = sourceDraft.trim()
    if (!text) {
      deleteNode()
      return
    }
    const parsed = parseImageMarkdown(text)
    if (!parsed) {
      // Not valid image markdown — revert instead of corrupting attrs.
      setSourceDraft(sourceText)
      return
    }
    updateAttributes({
      alt: parsed.alt,
      src: parsed.src,
      title: parsed.title,
      width: parsed.width,
      height: parsed.height,
      align: parsed.align,
    })
  }

  // ── Imagine again (Rewrite-style input, required prompt) ──────────
  // Pencil morphs the pill into an input bar that starts empty — the
  // user describes the change they want, and empty never submits.
  // The old image stays in place if generation fails.
  const openImagineAgain = () => {
    if (regenerating) return
    const settings = useSettingsStore.getState().settings
    setEditPrompt('')
    const options = imageStyleOptions(settings?.image_custom_styles, settings?.image_deleted_styles)
    const def = settings?.image_default_style ?? 'None'
    setEditStyle(
      options.find((o) => o.toLowerCase() === String(def).toLowerCase()) ?? 'None',
    )
    setEditing(true)
    setEditExpanded(false)
    scheduleFocus(() => editInputRef.current?.focus())
  }

  // ── Re-imagine (dialog, original prompt, fresh generation) ──────
  // Opens the Imagine dialog pre-filled with the prompt and look this image
  // was first generated from; Replace swaps in a new text-to-image result
  // instead of editing the current pixels the way Imagine again does.
  const [loadingOrigin, setLoadingOrigin] = useState(false)
  const openReimagine = async () => {
    if (regenerating || loadingOrigin || typeof src !== 'string' || !src) return
    setLoadingOrigin(true)
    let origin: ImageOrigin = { found: false, prompt: '', style: null, edited: false }
    try {
      origin = await getImageOrigin(src)
    } catch (err) {
      console.warn('Margin: original prompt lookup failed', err)
    } finally {
      setLoadingOrigin(false)
    }
    if (editor.isDestroyed) return
    const pos = typeof getPos === 'function' ? getPos() : null
    useImageGenStore.getState().openDialog({
      initialPrompt: origin.prompt,
      anchorPos: typeof pos === 'number' ? pos : null,
      replaceSrc: src,
      initialStyle: origin.style,
    })
  }

  // ── Telemetry of the run that created this image ─────────────────
  // Only generated images have a run; the lookup reads the image history.
  const isGenerated = typeof src === 'string' && src.replace(/\\/g, '/').startsWith('assets/generated/')
  const [loadingTelemetry, setLoadingTelemetry] = useState(false)
  const openTelemetry = async () => {
    if (loadingTelemetry || typeof src !== 'string' || !src) return
    setLoadingTelemetry(true)
    try {
      const telemetry = await getImageTelemetry(src)
      if (telemetry) useTelemetryViewerStore.getState().open('Image generation', telemetry)
      else toast.info('No telemetry was recorded for this image.')
    } catch (err) {
      console.warn('Margin: image telemetry lookup failed', err)
      toast.error('Could not load the image telemetry.')
    } finally {
      setLoadingTelemetry(false)
    }
  }

  const cancelImagineAgain = () => {
    if (regenerating) return
    setEditing(false)
    setEditExpanded(false)
  }

  const submitImagineAgain = async () => {
    const prompt = editPrompt.trim()
    if (regenerating || !prompt) return
    if (editOverMsg) {
      toast.error(editOverMsg)
      return
    }
    const controller = new AbortController()
    imagineAgainRef.current = { controller, src }
    setRegenerating(true)
    try {
      const { path, variants: newGroup } = await generateImage({
        prompt,
        styleName: editStyle === 'None' ? null : editStyle,
        referencePath: src,
        replaces: src,
        endpointId: editPick.endpointId,
        signal: controller.signal,
      })
      if (newGroup) useImageVariantsStore.getState().put(newGroup)
      if (editor.isDestroyed) return
      if (!replaceImageSrc(editor, src, path)) {
        console.warn('Margin: reference image no longer in doc — dropping regeneration')
        return
      }
      setEditing(false)
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return
      console.error('Imagine again failed:', err)
      toast.error(
        `Could not imagine another version: ${err instanceof Error ? err.message : 'Unknown error'}`,
        viewTelemetryAction(err, 'Imagine again (failed)'),
      )
    } finally {
      imagineAgainRef.current = null
      setRegenerating(false)
    }
  }

  // ── Variants (images that replaced each other in this spot) ─────
  const srcPath = typeof src === 'string' ? src : ''
  const variants = useImageVariants({ editor, srcPath, selected, broken, updateAttributes })
  const { hasVariants, isStripOpen, available, position, currentVariant } = variants

  // ── Drag-to-resize ──────────────────────────────────────────────
  // The drag only paints inline styles; the node (and therefore the
  // Markdown) is updated once on release, keeping history to one step.
  const imgRef = useRef<HTMLImageElement>(null)
  const dragRef = useRef<ResizeDrag | null>(null)

  const beginResize = (mode: ResizeMode) => (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const img = imgRef.current
    if (!img) return
    const maxW = measureMaxWidth(img)
    const startW = (width ?? img.clientWidth) || img.naturalWidth || maxW
    const startH = (height ?? img.clientHeight) || img.naturalHeight || maxW
    dragRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      startW,
      startH,
      ratio: startH > 0 ? startW / startH : 1,
      maxW,
      w: null,
      h: null,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const moveResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    const img = imgRef.current
    if (!d || !img) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    // Centered images resize symmetrically so the grabbed edge tracks the
    // cursor 1:1 (a ×1 width change would re-center the frame and leave the
    // dot lagging at half distance). Aligned images anchor one edge, so
    // only the free edge gets a handle (see below) and ×1 is exact there.
    // Vertical is always top-anchored by block flow, so ×1 everywhere.
    const fx = align == null || align === 'center' ? 2 : 1
    let w = d.startW
    let h = d.startH
    if (d.mode === 'e' || d.mode === 'se') w = d.startW + dx * fx
    if (d.mode === 'w' || d.mode === 'sw') w = d.startW - dx * fx
    if (d.mode === 's' || d.mode === 'se' || d.mode === 'sw') h = d.startH + dy
    // Shift-drag on a corner locks the starting aspect ratio. The dominant
    // axis (larger proportional change) drives so both rightward and
    // downward drags feel exact, and toggling Shift mid-drag just works.
    // Height is intentionally NOT capped at the editor width here: for
    // portrait ratios h grows faster than w, and pulling h back to maxW
    // (plus recomputing w from it) is what caused the visible snap.
    const locked = e.shiftKey && (d.mode === 'se' || d.mode === 'sw') && d.ratio > 0
    if (locked) {
      const scaleW = d.startW > 0 ? w / d.startW : 1
      const scaleH = d.startH > 0 ? h / d.startH : 1
      if (Math.abs(scaleW - 1) < Math.abs(scaleH - 1)) {
        w = h * d.ratio
      }
      // Re-clamp while preserving the ratio: fit w to the editor width,
      // then only floor h (growing w with it) — never cap h at maxW.
      w = Math.min(Math.max(w, MIN_SIZE), d.maxW)
      h = w / d.ratio
      if (h < MIN_SIZE) {
        h = MIN_SIZE
        w = h * d.ratio
      }
    }
    w = Math.round(Math.min(Math.max(w, MIN_SIZE), d.maxW))
    h = locked ? Math.round(Math.max(h, MIN_SIZE)) : Math.round(Math.min(Math.max(h, MIN_SIZE), d.maxW))
    img.style.width = `${w}px`
    img.style.height = `${h}px`
    d.w = w
    d.h = h
  }

  const endResize = () => {
    const d = dragRef.current
    dragRef.current = null
    if (!d || d.w == null || d.h == null) return
    // Width-only handles leave height untouched (and vice versa), so an
    // aspect-preserving resize stays width-only in the Markdown.
    updateAttributes({
      ...(d.mode !== 's' ? { width: d.w } : {}),
      ...(d.mode !== 'e' && d.mode !== 'w' ? { height: d.h } : {}),
    })
  }

  // Enter in the caption: commit, then continue writing on a fresh line
  // below the image — the same flow as pressing Enter after any block.
  const exitToNewLine = (input: HTMLInputElement) => {
    commitCaption()
    input.blur()
    const pos = typeof getPos === 'function' ? getPos() : null
    if (pos == null) return
    const end = pos + node.nodeSize
    editor.chain().insertContentAt(end, { type: 'paragraph' }).focus(end + 1).run()
  }

  // The source text hides only when an image actually rendered and the
  // cursor is elsewhere. Broken paths stay visible so they can be fixed.
  const isEditable = editor.isEditable
  const showSource = (selected || broken) && isEditable
  const showChrome = selected && !broken && isEditable

  const handleModes: ResizeMode[] =
    // Aligned images anchor one edge, so the anchored side gets no handle —
    // a width-only commit can't keep a grabbed anchored edge under the
    // cursor, and a slipping dot feels broken. Centered images keep all five.
    align === 'left' ? ['e', 's', 'se']
    : align === 'right' ? ['w', 's', 'sw']
    : ['w', 'e', 's', 'sw', 'se']

  const handleClass: Record<ResizeMode, string> = {
    w: 'margin-image__handle--w',
    e: 'margin-image__handle--e',
    s: 'margin-image__handle--s',
    sw: 'margin-image__handle--sw',
    se: 'margin-image__handle--se',
  }

  const resizeLabel = (mode: ResizeMode): string =>
    `Resize image ${mode === 'e' || mode === 'w' ? 'width' : mode === 's' ? 'height' : 'size'}`

  const alignButtons: { value: ImageAlign; title: string; Icon: typeof AlignLeft }[] = [
    { value: 'left', title: 'Align left', Icon: AlignLeft },
    { value: 'center', title: 'Align center', Icon: AlignCenter },
    { value: 'right', title: 'Align right', Icon: AlignRight },
  ]

  return (
    <NodeViewWrapper
      className="margin-image"
      data-drag-handle
      data-align={align ?? undefined}
    >
      {showSource && (
        <input
          value={sourceDraft}
          onChange={(e) => setSourceDraft(e.target.value)}
          onBlur={commitSource}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commitSource()
              exitToNewLine(e.target as HTMLInputElement)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setSourceDraft(sourceText)
              ;(e.target as HTMLInputElement).blur()
            }
            e.stopPropagation()
          }}
          onMouseDown={(e) => e.stopPropagation()}
          spellCheck={false}
          aria-label={broken ? 'Broken image path — edit to fix' : 'Image markdown source'}
          title={broken ? 'Image not found — edit the path to fix' : undefined}
          className={`margin-image__source${broken ? ' margin-image__source--broken' : ''}`}
        />
      )}
      {broken && isEditable && variants.replacement && (
        // The file is gone but its series has survivors: one click (an
        // undoable edit) shows the newest one instead.
        <button
          type="button"
          className="margin-image__missing-fallback"
          title={variants.replacement.path}
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={() => variants.replacement && variants.showVariant(variants.replacement.path)}
        >
          Image file missing — show the latest variant instead
        </button>
      )}
      {!broken && (
        <div className="margin-image__body">
          <div className="margin-image__frame">
            <img
              ref={imgRef}
              src={toDisplaySrc(src)}
              alt={alt || ''}
              draggable={false}
              onError={() => setBroken(true)}
              className="margin-image__img"
              style={
                width != null || height != null
                  ? {
                      width: width != null ? `${width}px` : undefined,
                      height: height != null ? `${height}px` : 'auto',
                    }
                  : undefined
              }
            />
            {showChrome && handleModes.map((mode) => (
              <div
                key={mode}
                aria-label={resizeLabel(mode)}
                className={`margin-image__handle ${handleClass[mode]}`}
                onPointerDown={beginResize(mode)}
                onPointerMove={moveResize}
                onPointerUp={endResize}
                onPointerCancel={endResize}
                onMouseDown={(e) => e.stopPropagation()}
              />
            ))}
            {showChrome && isStripOpen && !editing && (
              <ImageVariantStrip srcPath={srcPath} variants={variants} />
            )}
            {showChrome && (
              <div
                className={`margin-image__controls${editing && editExpanded ? ' margin-image__controls--expanded' : ''}`}
                style={editing && !editExpanded ? { minWidth: 264 } : undefined}
                onMouseDown={(e) => e.stopPropagation()}
              >
                {regenerating && (
                  <div className="absolute inset-0 rounded-[8px] z-50 pointer-events-none">
                    <div className="absolute inset-0 rounded-[8px] animate-spin-border" />
                  </div>
                )}
                {editing ? (
                  // ── Imagine-again input bar (Rewrite-style) ────────────
                  // Collapsed: bare prompt + expand + send. Expanded stacks
                  // the prompt on top with style + actions in the footer.
                  editExpanded ? (
                    <>
                      <textarea
                        ref={editAreaRef}
                        rows={4}
                        value={editPrompt}
                        onChange={(e) => setEditPrompt(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault()
                            cancelImagineAgain()
                          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault()
                            void submitImagineAgain()
                          }
                          e.stopPropagation()
                        }}
                        onMouseDown={(e) => e.stopPropagation()}
                        disabled={regenerating}
                        placeholder="Describe changes"
                        spellCheck={false}
                        aria-label="Describe image changes"
                        className="w-full bg-transparent text-[11.5px] leading-relaxed text-[var(--text-heading)] placeholder:text-[var(--text-muted)] outline-none px-1 resize-none disabled:opacity-60"
                      />
                      <div className="flex items-center justify-between gap-2 px-1 text-[10.5px]">
                        <p
                          className="min-w-0 text-[var(--text-muted)] truncate"
                          title={`Edit model: ${editModelLabel(editPick.entry)}`}
                        >
                          Edit model: <span className="text-[var(--text-secondary)]">{editModelLabel(editPick.entry)}</span>
                        </p>
                        <PromptCount prompt={editPrompt} budget={editBudget} className="shrink-0" />
                      </div>
                      <PromptLimitWarning prompt={editPrompt} budget={editBudget} className="px-1 text-[10.5px]" />
                      <div className="flex items-center justify-between gap-2">
                        <Dropdown
                          value={editPick.effectiveProvider ?? ''}
                          onChange={editPick.choose}
                          disabled={regenerating || editPick.options.length === 0}
                          variant="minimal"
                          freezeSelection
                          menuContentWidth
                          options={editPick.options.length ? editPick.options : [{ value: '', label: 'No providers' }]}
                          rootClassName="min-w-0 max-w-[130px]"
                          // Fixed-position menu: the in-flow one opens leftward
                          // and is clipped by the editor column.
                          portal
                        />
                      <div className="margin-image__controls-actions">
                          <Dropdown
                            value={editStyle}
                            onChange={setEditStyle}
                            disabled={regenerating}
                            variant="minimal"
                            freezeSelection
                            menuContentWidth
                            options={imageStyleOptions(liveSettings?.image_custom_styles, liveSettings?.image_deleted_styles).map((n) => ({ value: n, label: n }))}
                            rootClassName="shrink-0 max-w-[120px]"
                          />
                          <button
                            type="button"
                            title="Open the prompt in a larger editor"
                            aria-label="Open the prompt in a larger editor"
                            disabled={regenerating}
                            className="margin-image__btn disabled:opacity-40"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => setBigEditor(true)}
                          >
                            <Maximize2 className="margin-image__btn-icon" />
                          </button>
                          <button
                            type="button"
                            title="Single line"
                            aria-label="Collapse image prompt"
                            className="margin-image__btn"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setEditExpanded(false)
                              scheduleFocus(() => editInputRef.current?.focus())
                            }}
                          >
                            <ChevronsUpDown className="margin-image__btn-icon" />
                          </button>
                          <button
                            type="button"
                            title={editOverMsg ?? 'Imagine again'}
                            aria-label="Imagine again"
                            disabled={regenerating || !editPrompt.trim() || Boolean(editOverMsg)}
                            className={SEND_PILL_CLASS}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void submitImagineAgain()}
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" className={`w-3.5 h-3.5 ${regenerating ? 'opacity-30' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                              <line x1="12" y1="19" x2="12" y2="5" />
                              <polyline points="5 12 12 5 19 12" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <input
                        ref={editInputRef}
                        value={editPrompt}
                        onChange={(e) => setEditPrompt(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void submitImagineAgain()
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            cancelImagineAgain()
                          }
                          e.stopPropagation()
                        }}
                        onMouseDown={(e) => e.stopPropagation()}
                        disabled={regenerating}
                        placeholder="Describe changes"
                        spellCheck={false}
                        aria-label="Describe image changes"
                        title={editOverMsg ?? undefined}
                        aria-invalid={editOverMsg ? true : undefined}
                        className={`flex-1 bg-transparent text-[11.5px] placeholder:text-[var(--text-muted)] outline-none px-1 min-w-0 disabled:opacity-60 ${editOverMsg ? 'text-[var(--danger)]' : 'text-[var(--text-heading)]'}`}
                      />
                      <button
                        type="button"
                        title="Expand"
                        aria-label="Expand image prompt"
                        className="margin-image__btn"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setEditExpanded(true)
                          scheduleFocus(() => editAreaRef.current?.focus())
                        }}
                      >
                        <ChevronsUpDown className="margin-image__btn-icon" />
                      </button>
                      <button
                        type="button"
                        title={editOverMsg ?? 'Imagine again'}
                        aria-label="Imagine again"
                        disabled={regenerating || !editPrompt.trim() || Boolean(editOverMsg)}
                        className={SEND_PILL_CLASS}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void submitImagineAgain()}
                      >
                        <svg xmlns="http://www.w3.org/2000/svg" className={`w-3.5 h-3.5 ${regenerating ? 'opacity-30' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <line x1="12" y1="19" x2="12" y2="5" />
                          <polyline points="5 12 12 5 19 12" />
                        </svg>
                      </button>
                    </>
                  )
                ) : (
                  <>
                    {alignButtons.map(({ value, title, Icon }) => (
                      <button
                        key={value}
                        type="button"
                        title={title}
                        aria-label={title}
                        aria-pressed={align === value}
                        className={`margin-image__btn${align === value ? ' margin-image__btn--active' : ''}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => updateAttributes({ align: align === value ? null : value })}
                      >
                        <Icon className="margin-image__btn-icon" />
                      </button>
                    ))}
                    <span className="margin-image__divider" />
                    <button
                      type="button"
                      title="Imagine again"
                      aria-label="Imagine again"
                      disabled={regenerating}
                      className="margin-image__btn disabled:opacity-40"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={openImagineAgain}
                    >
                      <Pencil className={`margin-image__btn-icon${regenerating ? ' opacity-30' : ''}`} />
                    </button>
                    <button
                      type="button"
                      title="Re-imagine from the original prompt (new image, not an edit)"
                      aria-label="Re-imagine from the original prompt"
                      disabled={regenerating || loadingOrigin}
                      className="margin-image__btn disabled:opacity-40"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void openReimagine()}
                    >
                      <RefreshCw className={`margin-image__btn-icon${loadingOrigin ? ' animate-spin' : ''}${regenerating ? ' opacity-30' : ''}`} />
                    </button>
                    {isGenerated && (
                      <button
                        type="button"
                        title="View telemetry: how this image was made (context, prompt, provider call)"
                        aria-label="View image telemetry"
                        disabled={loadingTelemetry}
                        className="margin-image__btn disabled:opacity-40"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void openTelemetry()}
                      >
                        <Activity className={`margin-image__btn-icon${loadingTelemetry ? ' animate-pulse' : ''}`} />
                      </button>
                    )}
                    {hasVariants && (
                      <>
                        <span className="margin-image__divider" />
                        <button
                          type="button"
                          title="Previous variant ( [ )"
                          aria-label="Previous variant"
                          disabled={regenerating}
                          className="margin-image__btn disabled:opacity-40"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => variants.stepTo(-1)}
                        >
                          <ChevronLeft className="margin-image__btn-icon" />
                        </button>
                        <button
                          type="button"
                          title={`${currentVariant ? describeVariant(currentVariant) : 'Variant'}\n\nClick to see all variants`}
                          aria-label={`Variant ${position + 1} of ${available.length}, show all`}
                          aria-expanded={isStripOpen}
                          className={`margin-image__btn margin-image__variant-count${isStripOpen ? ' margin-image__btn--active' : ''}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={variants.toggleStrip}
                        >
                          <Images className="w-3 h-3 mr-1" />
                          {position + 1}/{available.length}
                        </button>
                        <button
                          type="button"
                          title="Next variant ( ] )"
                          aria-label="Next variant"
                          disabled={regenerating}
                          className="margin-image__btn disabled:opacity-40"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => variants.stepTo(1)}
                        >
                          <ChevronRight className="margin-image__btn-icon" />
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
          {!isEditable ? (
            storedCaption ? (
              <span className="margin-image__caption">{storedCaption}</span>
            ) : null
          ) : (storedCaption || captionEditing) ? (
            <input
              ref={captionRef}
              value={captionDraft}
              onChange={(e) => setCaptionDraft(e.target.value)}
              onBlur={() => {
                commitCaption()
                if (!captionDraft.trim() && !storedCaption) setCaptionEditing(false)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  exitToNewLine(e.target as HTMLInputElement)
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setCaptionDraft(storedCaption)
                  if (!storedCaption) setCaptionEditing(false)
                  ;(e.target as HTMLInputElement).blur()
                  editor.commands.focus()
                }
                e.stopPropagation()
              }}
              onMouseDown={(e) => e.stopPropagation()}
              placeholder="Add a caption…"
              aria-label="Image caption"
              className="margin-image__caption"
            />
          ) : (
            // Explicit affordance, not an input: a real <input> here would
            // trap clicks just below the image and prevent deselecting.
            // This button is only mounted while selected, so empty space
            // around it still drops the selection.
            selected && !broken && (
              <button
                type="button"
                aria-label="Add image caption"
                className="margin-image__caption-placeholder"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => setCaptionEditing(true)}
              >
                Add a caption…
              </button>
            )
          )}
        </div>
      )}
      <RemoveVariantsDialog variants={variants} />
      {bigEditor && (
        <PromptEditorModal
          title="Imagine again"
          subtitle={`Describe the changes · edit model: ${editModelLabel(editPick.entry)}`}
          initialValue={editPrompt}
          placeholder="Describe changes"
          budget={editBudget}
          onApply={(value) => {
            setEditPrompt(value)
            setBigEditor(false)
            scheduleFocus(() => editAreaRef.current?.focus())
          }}
          onClose={() => {
            setBigEditor(false)
            scheduleFocus(() => editAreaRef.current?.focus())
          }}
        />
      )}
    </NodeViewWrapper>
  )
}
