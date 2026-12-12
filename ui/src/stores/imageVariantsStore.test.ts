import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImageVariantGroup } from '../lib/media'

const getImageVariants = vi.fn()
vi.mock('../lib/media', () => ({ getImageVariants: (...a: unknown[]) => getImageVariants(...a) }))

const { useImageVariantsStore } = await import('./imageVariantsStore')
const { useEditorStore } = await import('./editorStore')

const GROUP: ImageVariantGroup = {
  id: 'g_1',
  index: 0,
  variants: [{ path: 'assets/generated/a.png', kind: 'generate' }, { path: 'assets/generated/b.png', kind: 'edit' }],
}

afterEach(() => {
  useImageVariantsStore.getState().clear()
  getImageVariants.mockReset()
})

describe('imageVariantsStore', () => {
  it('caches a group under every member', async () => {
    getImageVariants.mockResolvedValue(GROUP)
    await useImageVariantsStore.getState().load('assets/generated/a.png')
    expect(useImageVariantsStore.getState().byPath['assets/generated/b.png']).toBe(GROUP)
  })

  it('drops the cache when the workspace changes', async () => {
    getImageVariants.mockResolvedValue(GROUP)
    await useImageVariantsStore.getState().load('assets/generated/a.png')
    useEditorStore.getState().setWorkspaceDir('/other/workspace')
    expect(useImageVariantsStore.getState().byPath).toEqual({})
  })

  it('discards a lookup that finishes after a workspace switch', async () => {
    let resolve!: (g: ImageVariantGroup) => void
    getImageVariants.mockReturnValue(new Promise((r) => { resolve = r }))
    const pending = useImageVariantsStore.getState().load('assets/generated/a.png')
    useImageVariantsStore.getState().clear()
    resolve(GROUP)
    await pending
    expect(useImageVariantsStore.getState().byPath).toEqual({})
  })

  it('a refetch that drops members does not leave them on the stale group', async () => {
    getImageVariants.mockResolvedValue(GROUP)
    await useImageVariantsStore.getState().load('assets/generated/a.png')
    // b's file was deleted: the server pruned it and dissolved the group.
    getImageVariants.mockResolvedValue(null)
    await useImageVariantsStore.getState().load('assets/generated/a.png', true)
    const byPath = useImageVariantsStore.getState().byPath
    expect(byPath['assets/generated/a.png']).toBeNull()
    expect('assets/generated/b.png' in byPath).toBe(false)
  })
})
