import { afterEach, describe, expect, it, vi } from 'vitest'
import { changedPart, followUpFrom, updateMentions } from '../planRename'

const mention = { path: 'plans/a.md', line: 3, text: 'After 0208.', after: 'After 0209.', suggested: true }

afterEach(() => vi.unstubAllGlobals())

describe('planRename', () => {
  it('reads what the server found and drops what it cannot use', () => {
    expect(followUpFrom({ note: 'n', mentions: [mention, { path: 'x' }, null] })).toEqual({ note: 'n', mentions: [mention] })
    expect(followUpFrom(undefined)).toEqual({ note: '', mentions: [] })
  })

  it('shows the whole number that changes, with some of the line around it', () => {
    expect(changedPart('After 0208, she', 'After 0209, she')).toEqual({ before: 'After ', from: '0208', to: '0209', rest: ', she' })
    const long = 'word '.repeat(40)
    const part = changedPart(`${long}0208 ${long}`, `${long}0209 ${long}`)
    expect(part.before.startsWith('…') && part.rest.endsWith('…')).toBe(true)
    expect(part.from).toBe('0208')
  })

  it('sends the chosen lines and passes on why it failed', async () => {
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify({ updated_plans: ['plans/a.md'], skipped: 1 })))
    vi.stubGlobal('fetch', fetchMock)
    const followUp = { oldPath: 'plans/0208-plan.md', newPath: 'plans/0209-plan.md', mentions: [mention] }
    expect(await updateMentions(followUp)).toEqual({ updatedPlans: ['plans/a.md'], skipped: 1 })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).mentions).toEqual([{ path: 'plans/a.md', line: 3, text: 'After 0208.' }])
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ detail: 'No.' }), { status: 400 }))
    await expect(updateMentions(followUp)).rejects.toThrow('No.')
  })
})
