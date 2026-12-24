import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { TurnRulings } from '../RulingCard'
import { listRulings, saveRuling, type RulingPlace, type RulingRecord } from '../../../lib/rulings'
import { useRulingStore } from '../../../stores/rulingStore'

vi.mock('../../../lib/rulings', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../lib/rulings')>()),
  listRulings: vi.fn(),
  saveRuling: vi.fn(),
}))
vi.mock('../../../lib/refreshFiles', () => ({ scheduleFileRefresh: vi.fn() }))

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const PLACE: RulingPlace = { path: 'plans/a-plan.md', kind: 'chapter', label: 'A', sections: ['Must stay true'], exists: true }
const SAVED: RulingRecord = {
  id: 'rul_1', issueId: 'iss_1', turn: 1, status: 'saved', offered: true, text: 'She stays.', path: 'plans/new-plan.md', section: 'Must stay true',
}
const OFFER = { text: 'She stays.', section: 'Must stay true', kind: 'chapter' as const }

describe('rulings under a turn', () => {
  let container: HTMLDivElement
  let root: Root
  const byId = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(listRulings).mockReset()
    vi.mocked(saveRuling).mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useRulingStore.setState({ runId: null, rulings: [], places: [], status: 'loading' })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
  })

  it('keeps an offer readable when the places cannot be loaded, and tries again', async () => {
    vi.mocked(listRulings).mockRejectedValueOnce(new Error('timed out'))
    await act(async () => {
      root.render(<TurnRulings runId="r1" issueId="iss_1" turn={1} offer={OFFER} own={null} onCloseOwn={() => {}} />)
    })
    expect(byId('ruling-card-1')).toBeNull()
    await act(async () => useRulingStore.getState().load('r1'))
    expect(byId('ruling-offer')?.textContent).toBe('She stays.')
    expect(byId('ruling-load-error')).not.toBeNull()
    expect(byId('ruling-save')).toBeNull()

    vi.mocked(listRulings).mockResolvedValueOnce({ rulings: [], places: [PLACE] })
    await act(async () => byId('ruling-retry')!.click())
    expect(byId('ruling-load-error')).toBeNull()
    expect(byId('ruling-save')!.disabled).toBe(false)
  })

  it('does not go back to a review the author has left while saving', async () => {
    vi.mocked(listRulings).mockResolvedValue({ rulings: [], places: [PLACE] })
    let finish: (value: { ruling: RulingRecord; updatedFile: null }) => void = () => {}
    vi.mocked(saveRuling).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await useRulingStore.getState().load('r1')
    const saving = useRulingStore.getState().save('r1', 'iss_1', {
      turn: 1, text: 'She stays.', path: '', section: 'Must stay true', offered: true, edited: false,
    })
    await useRulingStore.getState().load('r2')
    finish({ ruling: SAVED, updatedFile: null })
    await saving
    expect(useRulingStore.getState().runId).toBe('r2')
    expect(vi.mocked(listRulings).mock.calls.map(c => c[0])).toEqual(['r1', 'r2'])
  })
})
