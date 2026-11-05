import type { Editor } from '@tiptap/core'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { API_BASE } from './api'
import type { TelemetryData } from './telemetry'

/** A failed Imagine request; carries the server's telemetry when it sent one. */
export class ImagineRequestError extends Error {
  readonly telemetry: TelemetryData | null

  constructor(message: string, telemetry: TelemetryData | null) {
    super(message)
    this.name = 'ImagineRequestError'
    this.telemetry = telemetry
  }
}

const asTelemetry = (value: unknown): TelemetryData | null =>
  value && typeof value === 'object' ? (value as TelemetryData) : null

/** Error for a failed response: its `detail` (else `fallback`) plus any telemetry. */
async function imagineError(res: Response, fallback: string): Promise<ImagineRequestError> {
  try {
    const data = await res.json()
    return new ImagineRequestError(data?.detail ? String(data.detail) : fallback, asTelemetry(data?.telemetry))
  } catch {
    // Body is not JSON (proxy error page, empty body): use the fallback.
    return new ImagineRequestError(fallback, null)
  }
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)(\?.*)?$/i

export function isBareImageUrl(text: string): boolean {
  const t = (text || '').trim()
  if (!t || /\s/.test(t)) return false
  if (!/^https?:\/\//i.test(t)) return false
  return IMAGE_EXT_RE.test(t)
}

export function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true
  return IMAGE_EXT_RE.test(file.name)
}

/** Local `assets/...` refs render via the backend; remote/absolute srcs as-is. */
export function toDisplaySrc(src: string): string {
  if (!src) return src
  if (/^(https?:|blob:|data:)/i.test(src)) return src
  if (src.startsWith('/api/')) return src
  const cleaned = src.replace(/^\.\//, '').replace(/^\/+/, '')
  return `${API_BASE}/api/workspace/media/${cleaned}`
}

/** The API's `detail` message for a failed response, else `fallback`. */
async function detailOr(res: Response, fallback: string): Promise<string> {
  try {
    const data = await res.json()
    if (data?.detail) return String(data.detail)
  } catch {
    // Body is not JSON (proxy error page, empty body): use the fallback.
  }
  return fallback
}

/** The caller's signal (if any) combined with a hard timeout, so a
 *  caller-supplied signal never removes the timeout. */
function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function handleMediaResponse(res: Response): Promise<string> {
  if (!res.ok) throw new Error(await detailOr(res, 'Image upload failed'))
  const data = await res.json()
  if (!data?.path) throw new Error('Image upload failed')
  return data.path as string
}

export async function uploadImageFile(file: File): Promise<string> {
  const form = new FormData()
  form.append('file', file, file.name)
  const res = await fetch(`${API_BASE}/api/workspace/media`, {
    method: 'POST',
    body: form,
    // Backend streams with no app-level cap; this only bounds a hung socket.
    signal: AbortSignal.timeout(30000),
  })
  return handleMediaResponse(res)
}

export async function importImageFromUrl(url: string, name = ''): Promise<string> {
  const res = await fetch(`${API_BASE}/api/workspace/media/from-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, name }),
    // Backend urlopen already times out at 20s; this bounds a hung socket.
    signal: AbortSignal.timeout(30000),
  })
  return handleMediaResponse(res)
}

export interface GenerateImageInput {
  prompt: string
  styleName?: string | null
  referencePath?: string | null
  /** Image provider entry id for this request only; null = the default. */
  endpointId?: string | null
  /** Path of the image this generation swaps out (Imagine again,
   *  Re-imagine): the new image joins that image's variant group. */
  replaces?: string | null
  /** Telemetry of the prompt draft behind this prompt, so the run's record
   *  covers context → prompt → image. Display-only on the server. */
  draftTelemetry?: TelemetryData | null
  signal?: AbortSignal
}

export interface GenerateImageResult {
  path: string
  /** ComfyUI seed actually submitted (mapped runs); otherwise null. */
  seed: number | null
  /** Updated variant group when `replaces` was sent. */
  variants: ImageVariantGroup | null
  /** How the provider was invoked (also saved with the run in image history). */
  telemetry: TelemetryData | null
}

export type ImageVariantKind = 'generate' | 'edit' | 'reimagine' | 'original'

export interface ImageVariant {
  path: string
  kind: ImageVariantKind
  prompt?: string
  style?: string | null
  provider?: string
  model?: string | null
  parent?: string | null
  created?: string
  /** False when the file is gone from assets/. */
  exists?: boolean
}

export interface ImageVariantGroup {
  id: string
  /** Creation order — the order the stepper walks. */
  variants: ImageVariant[]
  /** Position of the looked-up path in `variants`. */
  index: number
}

/** Variant group of an image (null when it has none): GET /api/images/variants. */
export async function getImageVariants(path: string, signal?: AbortSignal): Promise<ImageVariantGroup | null> {
  const res = await fetch(`${API_BASE}/api/images/variants?path=${encodeURIComponent(path)}`, {
    signal: withTimeout(signal, 15000),
  })
  if (!res.ok) throw new Error(await detailOr(res, 'Could not load image variants'))
  const data = await res.json()
  return (data?.group as ImageVariantGroup | null) ?? null
}

export interface RemoveVariantsResult {
  removed: string[]
  /** Files actually deleted (generated, unreferenced by saved chapters). */
  deleted: string[]
  /** Files kept on disk because a chapter still uses them, or a chapter
   *  could not be read to check. */
  inUse: string[]
  /** Files that could not be deleted (locked, permissions). */
  failed: string[]
  /** The current image's group afterwards (null when none is left). */
  group: ImageVariantGroup | null
}

/** Remove variants from a group, optionally deleting their files. */
export async function removeImageVariants(input: {
  paths: string[]
  current: string
  deleteFiles: boolean
  /** Chapter open in the editor and the images its live document uses;
   *  its saved copy may lag behind, so the server checks these instead. */
  openFile?: string | null
  openFileImages?: string[]
}): Promise<RemoveVariantsResult> {
  const res = await fetch(`${API_BASE}/api/images/variants/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      paths: input.paths,
      current: input.current,
      delete_files: input.deleteFiles,
      open_file: input.openFile ?? null,
      open_file_images: input.openFileImages ?? [],
    }),
    signal: AbortSignal.timeout(30000),
  })
  if (!res.ok) throw new Error(await detailOr(res, 'Could not remove variants'))
  const data = await res.json()
  return {
    removed: data.removed ?? [],
    deleted: data.deleted ?? [],
    inUse: data.in_use ?? [],
    failed: data.failed ?? [],
    group: data.group ?? null,
  }
}

/** Browser-side bound for one generation. The server enforces the real,
 *  per-provider timeout (Settings → Imagine, up to 3600 s for slow local
 *  ComfyUI or LM Studio runs — api/services/image_providers.py
 *  MAX_GENERATION_TIMEOUT_S) and always answers first; this only guards
 *  against a server that never responds. */
const GENERATE_TIMEOUT_MS = (3600 + 120) * 1000

/** Margin media boundary for AI generation: POST /api/images/generate. */
export async function generateImage(input: GenerateImageInput): Promise<GenerateImageResult> {
  const res = await fetch(`${API_BASE}/api/images/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: input.prompt,
      style_name: input.styleName ?? null,
      reference_path: input.referencePath ?? null,
      endpoint_id: input.endpointId ?? null,
      replaces: input.replaces ?? null,
      draft_telemetry: input.draftTelemetry ?? null,
    }),
    signal: withTimeout(input.signal, GENERATE_TIMEOUT_MS),
  })
  if (!res.ok) throw await imagineError(res, 'Image generation failed')
  const data = await res.json()
  if (!data?.path) throw new ImagineRequestError('Image generation failed', asTelemetry(data?.telemetry))
  return {
    path: data.path as string,
    seed: (data.seed as number | null) ?? null,
    variants: (data.variants as ImageVariantGroup | null) ?? null,
    telemetry: asTelemetry(data.telemetry),
  }
}

export interface DraftImagePromptInput {
  /** Manuscript text from the start of the document up to the insertion point. */
  textBefore: string
  /** What the author already typed — used as guidance. */
  guidance?: string
  styleName?: string | null
  /** Image provider entry id whose prompt limit applies; null = the default. */
  endpointId?: string | null
  signal?: AbortSignal
}

export interface DraftImagePromptResult {
  prompt: string
  /** Provider prompt limit in characters (null = none known). */
  limit: number | null
  /** Characters available to the prompt after the look (null = no limit). */
  budget: number | null
  /** True when the model overshot and the prompt was trimmed to fit. */
  trimmed: boolean
  contextFiles: string[]
  /** Prompts, raw output and tokens of the drafting call(s). */
  telemetry: TelemetryData | null
}

/** Draft an Imagine prompt from the scene: POST /api/images/prompt. */
export async function draftImagePrompt(input: DraftImagePromptInput): Promise<DraftImagePromptResult> {
  const res = await fetch(`${API_BASE}/api/images/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text_before: input.textBefore,
      guidance: input.guidance ?? '',
      style_name: input.styleName ?? null,
      endpoint_id: input.endpointId ?? null,
    }),
    // Above the server's own 270 s drafting deadline (api/routers/images.py
    // _DRAFT_DEADLINE_S), so the server reports a timeout first.
    signal: withTimeout(input.signal, 300000),
  })
  if (!res.ok) throw await imagineError(res, 'Prompt drafting failed')
  const data = await res.json()
  if (!data?.prompt) throw new ImagineRequestError('Prompt drafting failed', asTelemetry(data?.telemetry))
  return {
    prompt: data.prompt as string,
    limit: (data.limit as number | null) ?? null,
    budget: (data.budget as number | null) ?? null,
    trimmed: Boolean(data.trimmed),
    contextFiles: (data.context_files as string[]) ?? [],
    telemetry: asTelemetry(data.telemetry),
  }
}

export interface ImageOrigin {
  /** False when the image has no generation log (uploaded or pruned). */
  found: boolean
  /** Original text-to-image prompt, following "Imagine again" edits back. */
  prompt: string
  style: string | null
  /** True when the image was produced by an edit of an earlier image. */
  edited: boolean
}

/** Look up the original prompt behind a generated image. */
export async function getImageOrigin(path: string): Promise<ImageOrigin> {
  const res = await fetch(`${API_BASE}/api/images/origin?path=${encodeURIComponent(path)}`, {
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error('Could not look up the original prompt')
  const data = await res.json()
  return {
    found: Boolean(data?.found),
    prompt: (data?.prompt as string) ?? '',
    style: (data?.style as string | null) ?? null,
    edited: Boolean(data?.edited),
  }
}

/** Telemetry recorded for the run that created the image at `path`, or null when none was recorded. */
export async function getImageTelemetry(path: string): Promise<TelemetryData | null> {
  const res = await fetch(`${API_BASE}/api/images/telemetry?path=${encodeURIComponent(path)}`, {
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error('Could not load the image telemetry')
  const data = await res.json()
  return data?.found ? asTelemetry(data.telemetry) : null
}

/** Position of the first image showing `src`, or null when there is none. */
export function findImagePos(editor: Editor, src: string): number | null {
  let foundPos: number | null = null
  editor.state.doc.descendants((node, pos) => {
    if (foundPos != null) return false
    if (node.type.name === 'image' && node.attrs.src === src) {
      foundPos = pos
      return false
    }
    return true
  })
  return foundPos
}

/** Swap the src of the image currently showing `fromSrc` (first match).
 *  Returns false when that image is no longer in the document. */
export function replaceImageSrc(editor: Editor, fromSrc: string, toSrc: string): boolean {
  const foundPos = findImagePos(editor, fromSrc)
  if (foundPos == null) return false
  editor.chain().focus().setNodeSelection(foundPos).updateAttributes('image', { src: toSrc }).run()
  return true
}

/** Insert a stored `assets/...` image at the current selection. */
export function insertStoredImage(editor: Editor, path: string, alt = ''): void {
  editor
    .chain()
    .focus()
    .setImage({ src: path, alt })
    .run()
}

/**
 * Insert a stored image at an explicit document position: split the block,
 * drop the image on its own paragraph, open a fresh paragraph below.
 * Single chained transaction, no focus stealing — ProseMirror leaves the
 * selection below the image so the user keeps writing there.
 * Callers must have already verified this is still the right document
 * (see the file guard in `NovelEditor.handleBareImageUrl`).
 */
export function insertStoredImageAt(editor: Editor, pos: number, path: string, alt = ''): void {
  const size = editor.state.doc.content.size
  const at = Math.max(0, Math.min(pos, size))
  editor
    .chain()
    .setTextSelection(at)
    .splitBlock()
    .setImage({ src: path, alt })
    // setImage leaves a NodeSelection on the (block) image, where splitBlock
    // is a no-op — the image ended up glued to the next paragraph. Open the
    // fresh paragraph explicitly instead and put the cursor in it.
    .command(({ tr, dispatch }) => {
      const { selection } = tr
      let imageEnd = -1
      if (selection instanceof NodeSelection && selection.node.type.name === 'image') {
        imageEnd = selection.to
      } else {
        const before = selection.$from.nodeBefore
        if (before?.type.name === 'image') imageEnd = selection.from
      }
      if (imageEnd < 0) return true
      const paragraph = tr.doc.type.schema.nodes.paragraph
      if (!paragraph) return true
      if (dispatch) {
        tr.insert(imageEnd, paragraph.create())
        tr.setSelection(TextSelection.create(tr.doc, imageEnd + 1))
      }
      return true
    })
    .run()
}
