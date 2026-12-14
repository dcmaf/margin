import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { Loader2 } from 'lucide-react'
import { createPlan, type PlanType } from '../lib/plans'

interface CreatePlanModalProps {
  onClose: () => void
  onCreated: (path: string) => void
}

const TYPES: { id: PlanType; label: string; hint: string; placeholder: string }[] = [
  { id: 'chapter', label: 'Chapter', hint: 'Outline one upcoming chapter.', placeholder: 'e.g. Chapter 12: The letter' },
  { id: 'arc', label: 'Story arc', hint: 'Where the whole story is going. One per workspace.', placeholder: 'Story arc' },
  { id: 'topic', label: 'Open topic', hint: 'A question to settle, such as who knows a secret.', placeholder: 'e.g. Who knows the secret?' },
]

const FIELD = 'w-full px-3 py-1.5 bg-[var(--bg)] border border-[var(--border-subtle)] focus:border-[var(--accent-brown)] rounded-[6px] text-xs text-[var(--text)] placeholder-[var(--text-muted)] focus:outline-none transition-colors'
const LABEL = 'block text-[11px] font-medium text-[var(--text-secondary)] mb-1'

/** Asks for a plan's type and title, then creates and opens it. Mount it only while open. */
export function CreatePlanModal({ onClose, onCreated }: CreatePlanModalProps) {
  const [type, setType] = useState<PlanType>('chapter')
  const [title, setTitle] = useState('')
  const [chapter, setChapter] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const titleRef = useRef<HTMLInputElement>(null)
  const selected = TYPES.find((t) => t.id === type) ?? TYPES[0]
  const finalTitle = title.trim() || (type === 'arc' ? selected.placeholder : '')

  useEffect(() => titleRef.current?.focus(), [])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isCreating) onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isCreating, onClose])

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (isCreating || !finalTitle) return
    setIsCreating(true)
    setError(null)
    try {
      onCreated(await createPlan({ title: finalTitle, type, chapter: type === 'chapter' ? chapter.trim() : '' }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The plan could not be created.')
      setIsCreating(false)
    }
  }

  // Portaled for the same reason as CreateFileModal: the sidebar's transform traps `fixed`.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-[2px] animate-fade-in">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-plan-title"
        className="bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-lg shadow-xl max-w-sm w-full p-4 space-y-3 text-[var(--text)]"
      >
        <div className="space-y-1">
          <h3 id="create-plan-title" className="text-sm font-semibold text-[var(--text-heading)]">New plan</h3>
          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
            Saved to plans/. The AI treats plans as intentions, not as story that has happened.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <div role="radiogroup" aria-label="Plan type" className="flex gap-1.5">
              {TYPES.map((t) => (
                <label
                  key={t.id}
                  className={`flex-1 text-center px-2 py-1.5 text-xs font-medium rounded-md border cursor-pointer transition-colors focus-within:ring-1 focus-within:ring-[var(--accent-brown)] ${t.id === type
                    ? 'border-[var(--accent-brown)] text-[var(--text-heading)] bg-[var(--bg-hover)]'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'}`}
                >
                  <input
                    type="radio"
                    name="plan-type"
                    value={t.id}
                    checked={t.id === type}
                    disabled={isCreating}
                    onChange={() => { setType(t.id); setError(null) }}
                    className="sr-only"
                  />
                  {t.label}
                </label>
              ))}
            </div>
            <p className="text-[11px] text-[var(--text-secondary)] mt-1">{selected.hint}</p>
          </div>

          <div>
            <label htmlFor="plan-title" className={LABEL}>Title</label>
            <input
              id="plan-title"
              ref={titleRef}
              type="text"
              maxLength={150}
              value={title}
              onChange={(e) => { setTitle(e.target.value); setError(null) }}
              disabled={isCreating}
              className={FIELD}
              placeholder={selected.placeholder}
            />
          </div>

          {type === 'chapter' && (
            <div>
              <label htmlFor="plan-chapter" className={LABEL}>Chapter file (optional)</label>
              <input
                id="plan-chapter"
                type="text"
                maxLength={150}
                value={chapter}
                onChange={(e) => { setChapter(e.target.value); setError(null) }}
                disabled={isCreating}
                className={FIELD}
                placeholder="e.g. chapter-12.md"
              />
              <p className="text-[11px] text-[var(--text-secondary)] mt-1">
                It doesn't need to exist yet. Agents use it to find this plan when you open the chapter.
              </p>
            </div>
          )}

          {error && <p role="alert" className="text-[11px] text-[var(--danger)] font-medium">{error}</p>}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={isCreating}
              className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] transition-colors cursor-pointer disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isCreating || !finalTitle}
              className="px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--accent-brown)] hover:opacity-90 text-[var(--text-inverse)] transition-all cursor-pointer flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isCreating && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{isCreating ? 'Creating...' : 'Create'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}
