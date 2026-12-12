import type { ImageVariant, ImageVariantGroup } from './media'

/**
 * The variant `dir` steps from `current` (wrapping around), skipping
 * variants whose file is gone. Null when there is nowhere else to go.
 */
export function stepVariant(
  group: ImageVariantGroup | null | undefined,
  current: string,
  dir: 1 | -1,
): ImageVariant | null {
  if (!group || group.variants.length < 2) return null
  const n = group.variants.length
  const start = group.variants.findIndex((v) => v.path === current)
  // Unknown current (shouldn't happen): enter at either end.
  let i = start < 0 ? (dir === 1 ? -1 : n) : start
  for (let k = 0; k < n; k++) {
    i = (i + dir + n) % n
    const v = group.variants[i]
    if (v.path === current) return null
    if (v.exists !== false) return v
  }
  return null
}

/** Variants still on disk, in stepper order. `current` (the image the
 *  document shows) always counts, even when its file is gone, so the
 *  stepper's "n of m" stays right while it is broken. */
export function availableVariants(group: ImageVariantGroup | null | undefined, current?: string): ImageVariant[] {
  return group ? group.variants.filter((v) => v.exists !== false || v.path === current) : []
}

/** The variant to show instead of `current` when its file is missing:
 *  the newest one still on disk. Null when none survives. */
export function survivingVariant(group: ImageVariantGroup | null | undefined, current: string): ImageVariant | null {
  if (!group) return null
  for (let i = group.variants.length - 1; i >= 0; i--) {
    const v = group.variants[i]
    if (v.path !== current && v.exists !== false) return v
  }
  return null
}

const KIND_LABEL: Record<string, string> = {
  generate: 'Generated',
  edit: 'Edited (Imagine again)',
  reimagine: 'Re-imagined',
  original: 'Original',
}

/** Tooltip text for a variant: kind, look and prompt. */
export function describeVariant(v: ImageVariant): string {
  const parts = [KIND_LABEL[v.kind] ?? v.kind]
  if (v.style) parts.push(`look: ${v.style}`)
  if (v.model) parts.push(v.model)
  const head = parts.join(' · ')
  return v.prompt ? `${head}\n${v.prompt}` : head
}
