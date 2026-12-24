import { asRecord, isRecord, readArray, readBoolean, readEnum, readNumber, readString, readStringArray } from './reviewJson'
import { ReviewApiError } from './reviewApi'
import type { UpdatedDiskFile } from './reviewChangesetApi'
import { postJson, request } from './reviewThreadApi'

/** Rulings: what the author settles in a review thread, saved to the plan (docs/design/review-automation.md, section 4). */

export const MAX_RULING_CHARS = 500
const KINDS = ['chapter', 'story', 'prose'] as const
type PlaceKind = (typeof KINDS)[number]
const STATUSES = ['saved', 'undone', 'declined'] as const

/** A ruling as it is offered: by the AI at the end of a reply, or made from the author's own message. */
export interface RulingOffer {
  text: string
  section: string
  kind: PlaceKind
}

/** A file a ruling can be saved to. An empty path is the chapter's plan that doesn't exist yet. */
export interface RulingPlace {
  path: string
  kind: PlaceKind
  label: string
  /** [''] when the file has no fixed sections */
  sections: string[]
  exists: boolean
}

export interface RulingRecord {
  id: string
  issueId: string
  turn: number
  status: (typeof STATUSES)[number]
  offered: boolean
  text: string
  path: string
  section: string
}

export interface RulingTarget {
  path: string
  section: string
}

const BLOCK = /```margin-ruling[^\n]*\n([\s\S]*?)```/
const OPEN_BLOCK = /\n?```margin-ruling[\s\S]*$/

/** A reply's text and the ruling it offers to save. A block that can't be read stays in the text. */
export function parseRulingOffer(reply: string): { text: string; offer: RulingOffer | null } {
  const match = BLOCK.exec(reply)
  if (!match) return { text: reply, offer: null }
  let data: unknown
  try {
    data = JSON.parse(match[1])
  } catch (err) {
    console.warn('[rulings] unreadable offer', err)
    return { text: reply, offer: null }
  }
  const text = isRecord(data) ? readString(data.ruling).replace(/\s+/g, ' ').trim() : ''
  if (!isRecord(data) || !text) return { text: reply, offer: null }
  const offer: RulingOffer = {
    text: text.slice(0, MAX_RULING_CHARS),
    section: readString(data.section),
    kind: readEnum(data.scope, KINDS, 'chapter'),
  }
  return { text: reply.replace(match[0], '').trim(), offer }
}

/** The reply so far without the block, which is raw JSON while it streams in. */
export function hideRulingBlock(streamed: string): string {
  return streamed.replace(BLOCK, '').replace(OPEN_BLOCK, '')
}

export function offerFromMessage(message: string): RulingOffer {
  return { text: message.replace(/\s+/g, ' ').trim().slice(0, MAX_RULING_CHARS), section: '', kind: 'chapter' }
}

/** Where an offer goes unless the author picks another place. */
export function defaultTarget(offer: RulingOffer, places: RulingPlace[]): RulingTarget | null {
  const place = places.find(p => p.kind === offer.kind) ?? places[0]
  if (!place) return null
  const wanted = offer.section.trim().toLowerCase()
  return { path: place.path, section: place.sections.find(s => s.toLowerCase() === wanted) ?? place.sections[0] ?? '' }
}

function recordFromApi(value: unknown): RulingRecord | null {
  if (!isRecord(value) || !readString(value.id)) return null
  return {
    id: readString(value.id),
    issueId: readString(value.issue_id),
    turn: readNumber(value.turn),
    status: readEnum(value.status, STATUSES, 'declined'),
    offered: readBoolean(value.offered),
    text: readString(value.text),
    path: readString(value.path),
    section: readString(value.section),
  }
}

function placeFromApi(value: unknown): RulingPlace | null {
  if (!isRecord(value)) return null
  return {
    path: readString(value.path),
    kind: readEnum(value.kind, KINDS, 'chapter'),
    label: readString(value.label),
    sections: readStringArray(value.sections),
    exists: readBoolean(value.exists, true),
  }
}

function present<T>(value: T | null): value is T {
  return value !== null
}

const enc = encodeURIComponent

export async function listRulings(runId: string): Promise<{ rulings: RulingRecord[]; places: RulingPlace[] }> {
  const data = asRecord(await request(`/runs/${enc(runId)}/rulings`, { method: 'GET' }))
  return {
    rulings: readArray(data.rulings).map(recordFromApi).filter(present),
    places: readArray(data.places).map(placeFromApi).filter(present),
  }
}

async function change(path: string, body: unknown): Promise<{ ruling: RulingRecord; updatedFile: UpdatedDiskFile | null }> {
  const data = asRecord(await postJson(path, body))
  const ruling = recordFromApi(data.ruling)
  if (!ruling) throw new ReviewApiError('The server returned an unreadable ruling.', 500)
  const file = asRecord(data.updated_file)
  const updatedFile = readString(file.path)
    ? { path: readString(file.path), before: readString(file.before), after: readString(file.after) }
    : null
  return { ruling, updatedFile }
}

export interface SaveRulingRequest extends RulingTarget {
  turn: number
  text: string
  offered: boolean
  edited: boolean
}

export const saveRuling = (runId: string, issueId: string, req: SaveRulingRequest) =>
  change(`/runs/${enc(runId)}/threads/${enc(issueId)}/rulings`, req)

export const declineRuling = (runId: string, issueId: string, turn: number) =>
  change(`/runs/${enc(runId)}/threads/${enc(issueId)}/rulings/decline`, { turn })

export const undoRuling = (runId: string, rulingId: string) =>
  change(`/runs/${enc(runId)}/rulings/${enc(rulingId)}/undo`, {})
