# Images

Images live in your workspace's `assets/` folder and travel with it — upload once, reference as plain Markdown (`![alt](assets/...)`) forever. Full workflow (upload, resize, align, captions) is in the [Writing Guide](../writing-guide.md#images); [Debugging](../debugging.md#image-issues) covers broken references and failed generations.

## Settings → Imagine

Providers, looks, and ComfyUI workflows are configured in **Settings → Imagine**:

- **Providers** — OpenAI-compatible endpoints, Stability, FAL, Google Gemini, or local ComfyUI. The editor never cares which one produced the image. Configure credentials, then **Test provider** before generating.
- **ComfyUI Workflows** — Import your own API-format workflows into two slots: a **text-to-image workflow** for Imagine and an **image edit workflow** (with a `LoadImage` input) for Imagine again. Each slot accepts an optional **seed mapping** so every run gets a fresh random seed; without one, the workflow's saved seed is reused verbatim. Your workflows are never modified — margin overlays prompt, reference, and seed onto a per-run copy.
- **Looks** — Look suffixes appended to your prompt. Shipped looks (`Cinematic`, `Illustration`) can be edited, hidden (Restore brings them back), or reset; add your own below the list. `None` is never deletable and means no suffix.

### Models, prompt limits and timeouts

Each provider has a few optional fields. Leave them empty to use the defaults.

- **Edit model** — a separate model for Imagine again, since some models only create images or only edit them. Empty means the generation model does both. ComfyUI uses its two workflow slots instead.
- **Max prompt length** — the longest prompt the model accepts, in characters, including the look. Margin already knows the limits of `dall-e-2` (1,000), `dall-e-3` (4,000), OpenAI's `gpt-image` models (32,000) and Stability (10,000). A prompt over the limit can't be sent.
- **Generation timeout** (ComfyUI and OpenAI-compatible only) — how long to wait for one image, from 30 to 3,600 seconds. The default is 600 for ComfyUI and 300 for OpenAI-compatible servers. Raise it for a slow local GPU.

### Choosing a provider for one image

The selected row in Settings is the default. The Imagine dialog and the expanded Imagine again bar also have a provider picker, which overrides the default without changing it. Your browser remembers the two picks separately, so you can create images with one provider and edit them with another.

### Content filters

Fiction often trips image providers' content filters, so Margin asks for the most permissive setting wherever a provider's API offers one. This applies to every request, and there is currently no setting for it.

| Provider | What Margin sends |
|---|---|
| Venice | `moderation: low`, and `safe_mode: false` for edits |
| OpenAI `gpt-image` models | `moderation: low` |
| FAL | `enable_safety_checker: false` (FAL honours it only for accounts allowed to turn the checker off) |
| Google Gemini | The adjustable safety categories set to `off` |

Other providers get nothing extra. Each provider's own rules still apply, and it can still refuse a prompt.

## Variants

Images that replaced one another are kept as a series you can [step through](../writing-guide.md#image-variants). The links between them live in `assets/generated/variants.json`, so nothing extra is written to your Markdown. Keep that file with the images when you move or back up a workspace.

## Generation history

Every run is recorded under **History → Images** in the assistant sidebar (newest first, refetched on open): thumbnail, prompt, timestamp, seed, provider. Click an entry for full details — input/output images, submitted prompt, paths — plus Copy prompt and Open-folder actions. Delete individual entries with the hover × button; asset files are kept on disk.

Logs live in your workspace at `outputs/image_logs/images.json` (prompt, submitted text, seed, asset path) — separate from chat `ai_logs/`.
