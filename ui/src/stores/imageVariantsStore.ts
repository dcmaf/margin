import { create } from 'zustand'
import { getImageVariants } from '../lib/media'
import { useEditorStore } from './editorStore'
import type { ImageVariantGroup } from '../lib/media'

/**
 * Cache of image variant groups, keyed by every member's path so any
 * variant finds its group without another request. `null` = looked up,
 * no group. Missing key = not looked up yet.
 */
interface ImageVariantsStore {
  byPath: Record<string, ImageVariantGroup | null>
  /** Look up (once) the group of `path`; `force` refetches. */
  load: (path: string, force?: boolean) => Promise<void>
  /** Store a group returned by the server under all its members. */
  put: (group: ImageVariantGroup | null, forPath?: string) => void
  /** Forget paths (removed variants) so they are looked up again. */
  forget: (paths: string[]) => void
  /** Drop everything (another workspace: the same relative path is a
   *  different image there). */
  clear: () => void
}

const inflight = new Map<string, Promise<void>>()
let generation = 0

export const useImageVariantsStore = create<ImageVariantsStore>((set, get) => ({
  byPath: {},
  load: async (path, force = false) => {
    if (!path) return
    if (!force && path in get().byPath) return
    const pending = inflight.get(path)
    if (pending) return pending
    const startedIn = generation
    const p = (async () => {
      try {
        const group = await getImageVariants(path)
        if (startedIn === generation) get().put(group, path)
      } catch (err) {
        // A failed lookup just hides the stepper; it retries next time.
        console.warn('Margin: image variants lookup failed', err)
      } finally {
        if (startedIn === generation) inflight.delete(path)
      }
    })()
    inflight.set(path, p)
    return p
  },
  put: (group, forPath) => set((s) => {
    const next = { ...s.byPath }
    // A refetch replaces the old group wholesale: members it no longer
    // lists (files gone, pruned server-side) must not keep the stale one.
    const old = forPath ? s.byPath[forPath] : null
    if (old) {
      for (const v of old.variants) if (next[v.path] === old) delete next[v.path]
    }
    if (group) {
      for (const v of group.variants) next[v.path] = group
    } else if (forPath) {
      next[forPath] = null
    }
    return { byPath: next }
  }),
  forget: (paths) => set((s) => {
    const next = { ...s.byPath }
    for (const p of paths) delete next[p]
    return { byPath: next }
  }),
  clear: () => {
    // Lookups still in flight belong to the old workspace; their results
    // are discarded because `generation` moves on.
    generation += 1
    inflight.clear()
    set({ byPath: {} })
  },
}))

// Paths are workspace-relative, so a workspace switch invalidates the cache.
useEditorStore.subscribe((state, prev) => {
  if (state.workspaceDir !== prev.workspaceDir) useImageVariantsStore.getState().clear()
})
