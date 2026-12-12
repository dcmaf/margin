import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import type { ReviewTemplateInfo, TemplateAvailability } from '../../lib/reviewApi'
import { availabilityTooltip } from '../../lib/reviewScope'

const BADGE_LABEL: Record<TemplateAvailability, string> = {
  full: 'Full',
  adapted: 'Adapted',
  unavailable: 'Unavailable',
}

const BADGE_CLASS: Record<TemplateAvailability, string> = {
  full: 'bg-[var(--accent-green-bg)] text-[var(--accent-green)] border-[var(--border-chip-active)]',
  adapted: 'bg-[var(--bg-hover)] text-[var(--accent-brown)] border-[var(--border)]',
  unavailable: 'bg-[var(--bg-disabled)] text-[var(--text-muted)] border-[var(--border-subtle)]',
}

export function AvailabilityBadge({ status }: { status: TemplateAvailability }) {
  return (
    <span
      data-testid={`review-availability-${status}`}
      className={`shrink-0 px-1 py-px rounded border text-[9px] font-medium leading-none ${BADGE_CLASS[status]}`}
    >
      {BADGE_LABEL[status]}
    </span>
  )
}

interface TemplateOptionProps {
  template: ReviewTemplateInfo
  selected: boolean
  onPick: (id: string) => void
}

function TemplateOption({ template, selected, onPick }: TemplateOptionProps) {
  const unavailable = template.availability.status === 'unavailable'
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      aria-disabled={unavailable}
      data-testid={`review-template-option-${template.id}`}
      disabled={unavailable}
      title={availabilityTooltip(template)}
      onClick={() => onPick(template.id)}
      className={`w-full flex items-start gap-2 px-2.5 py-1.5 rounded-[8px] text-left transition-colors ${
        unavailable
          ? 'opacity-50 cursor-not-allowed'
          : 'cursor-pointer hover:bg-[var(--border-sidebar)]/40'
      } ${selected ? 'bg-[var(--bg-hover)]' : ''}`}
    >
      <span className="flex-1 min-w-0">
        <span className="flex items-center gap-1.5">
          <span className="text-[11px] text-[var(--text-heading)] truncate">{template.name}</span>
          <AvailabilityBadge status={template.availability.status} />
          {template.source === 'workspace' && (
            <span className="text-[9px] text-[var(--text-muted)]" title="From this workspace's prompts/reviews">
              workspace
            </span>
          )}
        </span>
        {template.description && (
          <span className="block text-[10px] leading-tight text-[var(--text-muted)] line-clamp-2">{template.description}</span>
        )}
      </span>
      <Check size={12} className={`shrink-0 mt-0.5 text-[var(--accent-brown)] ${selected ? '' : 'invisible'}`} />
    </button>
  )
}

export interface ReviewTemplatePickerProps {
  options: ReviewTemplateInfo[]
  selected: ReviewTemplateInfo | null
  disabled: boolean
  onSelect: (templateId: string) => void
}

/** Review type dropdown (design 4.2); unavailable templates are listed with their reason but can't be picked. */
export function ReviewTemplatePicker({ options, selected, disabled, onSelect }: ReviewTemplatePickerProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const pick = (id: string) => {
    onSelect(id)
    setOpen(false)
  }

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        data-testid="review-template-picker"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(v => !v)}
        title={selected ? availabilityTooltip(selected) : 'Review type'}
        className="flex items-center gap-1 max-w-full min-w-0 px-1.5 py-0.5 rounded-[6px] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[10.5px] text-[var(--text)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <span className="truncate">{selected?.name ?? 'Review type'}</span>
        {selected && selected.availability.status !== 'full' && <AvailabilityBadge status={selected.availability.status} />}
        <ChevronDown className={`w-2.5 h-2.5 opacity-60 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div
          role="listbox"
          data-testid="review-template-menu"
          className="absolute left-0 bottom-full mb-1 z-50 w-[260px] max-h-[280px] overflow-y-auto bg-[var(--bg-elevated)] border border-[var(--border-sidebar)]/70 rounded-[12px] p-1 shadow-lg animate-scale-in flex flex-col gap-0.5"
        >
          {options.map(t => (
            <TemplateOption key={t.id} template={t} selected={t.id === selected?.id} onPick={pick} />
          ))}
        </div>
      )}
    </div>
  )
}
