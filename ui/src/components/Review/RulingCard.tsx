import { useState } from 'react'
import { BookmarkCheck, Undo2 } from 'lucide-react'
import {
  defaultTarget,
  MAX_RULING_CHARS,
  type RulingOffer,
  type RulingPlace,
  type RulingRecord,
  type RulingTarget,
} from '../../lib/rulings'
import { useRulingStore } from '../../stores/rulingStore'
import { toast } from '../../stores/toastStore'

const BUTTON = 'px-2 py-0.5 rounded text-[10.5px] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer'
const PLAIN = `${BUTTON} border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)]`

const placeKey = (target: RulingTarget) => JSON.stringify([target.path, target.section])

/** Who will read a ruling saved there, where that isn't everyone. */
function readersNote(section: string, place: RulingPlace | undefined): string | null {
  if (place?.kind === 'prose') return 'Applies to everything Margin writes or reviews in this workspace.'
  if (section === 'Background') return 'Used when drafting. Reviews don\'t read this section.'
  return null
}

function PlaceSelect({ places, value, onChange }: { places: RulingPlace[]; value: RulingTarget; onChange: (t: RulingTarget) => void }) {
  const targets = places.flatMap(place => place.sections.map(section => ({ place, target: { path: place.path, section } })))
  return (
    <select
      data-testid="ruling-place"
      aria-label="Where to save it"
      value={placeKey(value)}
      onChange={e => {
        const picked = targets.find(t => placeKey(t.target) === e.target.value)
        if (picked) onChange(picked.target)
      }}
      className="w-full px-1.5 py-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg)] text-[10.5px] text-[var(--text-heading)]"
    >
      {targets.map(({ place, target }) => (
        <option key={placeKey(target)} value={placeKey(target)}>
          {target.section ? `${target.section} (${place.label})` : place.label.charAt(0).toUpperCase() + place.label.slice(1)}
        </option>
      ))}
    </select>
  )
}

/** Offers to save a ruling. Nothing is written until the author clicks Save, and the wording can be changed first. */
export function RulingCard({ runId, issueId, turn, offer, offered, onClose }: {
  runId: string
  issueId: string
  turn: number
  offer: RulingOffer
  /** The AI offered it, so what becomes of it is kept; otherwise the author opened the card */
  offered: boolean
  onClose?: () => void
}) {
  const places = useRulingStore(s => s.places)
  const save = useRulingStore(s => s.save)
  const decline = useRulingStore(s => s.decline)
  const load = useRulingStore(s => s.load)
  const failed = useRulingStore(s => s.status === 'failed')
  const [text, setText] = useState(offer.text)
  const [editing, setEditing] = useState(!offered)
  const [picked, setPicked] = useState<RulingTarget | null>(null)
  const [busy, setBusy] = useState(false)
  const target = picked ?? defaultTarget(offer, places)
  const place = places.find(p => p.path === target?.path)
  const note = target ? readersNote(target.section, place) : null

  const run = async (action: () => Promise<unknown>, failure: string, closes = true) => {
    setBusy(true)
    try {
      await action()
      if (closes) onClose?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : failure)
    } finally {
      setBusy(false)
    }
  }
  const onSave = () => {
    if (!target) return
    const edited = text.trim() !== offer.text
    void run(() => save(runId, issueId, { turn, text, ...target, offered, edited }), 'Could not save the ruling.')
  }
  const onNotNow = () => {
    if (offered) void run(() => decline(runId, issueId, turn), 'Could not close the offer.')
    else onClose?.()
  }

  return (
    <div data-testid={`ruling-card-${turn}`} role="group" aria-label="Save a ruling" className="flex flex-col gap-1.5 p-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px]">
      <span className="font-medium text-[var(--text-heading)]">Save this for later drafts and reviews?</span>
      {editing ? (
        <textarea
          data-testid="ruling-text"
          aria-label="The ruling"
          rows={3}
          maxLength={MAX_RULING_CHARS}
          value={text}
          onChange={e => setText(e.target.value)}
          className="w-full resize-y px-2 py-1 rounded-[6px] border border-[var(--border-subtle)] focus:border-[var(--text-muted)] bg-[var(--bg)] text-[11px] leading-relaxed text-[var(--text-heading)] outline-none"
        />
      ) : (
        <p data-testid="ruling-offer" className="border-l-2 border-[var(--accent-brown)] pl-1.5 leading-relaxed text-[var(--text-heading)] select-text">{text}</p>
      )}
      {failed && <p data-testid="ruling-load-error" className="text-[10.5px] text-[var(--text-muted)]">Margin couldn't load the places to save it to.</p>}
      {target && <PlaceSelect places={places} value={target} onChange={setPicked} />}
      {note && <p className="text-[10px] text-[var(--text-muted)]">{note}</p>}
      <div className="flex items-center gap-1.5">
        {failed ? (
          <button type="button" data-testid="ruling-retry" disabled={busy} onClick={() => void run(() => load(runId), 'Could not load the places.', false)} className={PLAIN}>Try again</button>
        ) : (
          <button
            type="button"
            data-testid="ruling-save"
            disabled={busy || !target || !text.trim()}
            onClick={onSave}
            className={`${BUTTON} font-medium bg-[var(--text-accent)] text-[var(--text-inverse)] hover:opacity-90`}
          >
            Save
          </button>
        )}
        {!editing && !failed && <button type="button" data-testid="ruling-edit" disabled={busy} onClick={() => setEditing(true)} className={PLAIN}>Edit</button>}
        {!(failed && offered) && <button type="button" data-testid="ruling-decline" disabled={busy} onClick={onNotNow} className={PLAIN}>{offered ? 'Not now' : 'Cancel'}</button>}
      </div>
    </div>
  )
}

/** A ruling that was saved, with its undo. */
export function SavedRuling({ runId, ruling }: { runId: string; ruling: RulingRecord }) {
  const undo = useRulingStore(s => s.undo)
  const [busy, setBusy] = useState(false)
  const onUndo = async () => {
    setBusy(true)
    try {
      await undo(runId, ruling)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not undo the ruling.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div data-testid={`ruling-saved-${ruling.turn}`} className="flex items-start gap-1.5 text-[10.5px] text-[var(--text-secondary)]">
      <BookmarkCheck className="w-3 h-3 shrink-0 mt-px text-[var(--accent-brown)]" />
      <span className="min-w-0">
        Saved to {ruling.section ? `${ruling.section} in ` : ''}<span className="font-mono text-[10px]">{ruling.path}</span>: {ruling.text}
      </span>
      <button
        type="button"
        data-testid="ruling-undo"
        disabled={busy}
        onClick={() => void onUndo()}
        className="ml-auto shrink-0 flex items-center gap-1 px-1.5 rounded hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer"
      >
        <Undo2 className="w-2.5 h-2.5" />
        <span>Undo</span>
      </button>
    </div>
  )
}

/** Everything about rulings under one turn: those saved from it, the AI's offer, and the author's own. */
export function TurnRulings({ runId, issueId, turn, offer, own, onCloseOwn }: {
  runId: string
  issueId: string
  turn: number
  offer: RulingOffer | null
  own: RulingOffer | null
  onCloseOwn: () => void
}) {
  const rulings = useRulingStore(s => s.rulings)
  const loaded = useRulingStore(s => s.runId === runId && s.status !== 'loading')
  const here = rulings.filter(r => r.issueId === issueId && r.turn === turn)
  const decided = here.some(r => r.offered)
  return (
    <>
      {here.filter(r => r.status === 'saved').map(r => <SavedRuling key={r.id} runId={runId} ruling={r} />)}
      {loaded && offer && !decided && <RulingCard runId={runId} issueId={issueId} turn={turn} offer={offer} offered />}
      {loaded && own && <RulingCard runId={runId} issueId={issueId} turn={turn} offer={own} offered={false} onClose={onCloseOwn} />}
    </>
  )
}
