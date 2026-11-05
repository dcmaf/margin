import { Check, X } from 'lucide-react'
import { useToastStore, type Toast } from '../stores/toastStore'

// Minimalist treatment: one flat surface for every kind, color reserved
// for the glyph only. No tinted backgrounds, no heavy shadows.
const GLYPH_STYLES: Record<Toast['kind'], string> = {
  success: 'text-[var(--accent-green)]',
  error: 'text-red-400',
  info: 'text-[var(--text-muted)]',
}

export function Toaster() {
  const toasts = useToastStore((s) => s.toasts)
  const dismiss = useToastStore((s) => s.dismiss)
  if (toasts.length === 0) return null
  return (
    <div className="fixed top-4 right-4 z-[10010] flex flex-col gap-2 items-end">
      {toasts.map((t) => (
        <div
          key={t.id}
          className="relative animate-scale-in max-w-[320px] rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[0_2px_8px_rgba(0,0,0,0.04)]"
        >
          <button
            type="button"
            onClick={() => dismiss(t.id)}
            className="flex items-center gap-2 w-full text-left pl-3 pr-8 py-2.5 cursor-pointer"
          >
            <span className="flex items-center justify-center w-6 h-6 rounded-[6px] bg-[var(--bg-hover)] shrink-0">
              {t.kind === 'error'
                ? <X size={13} className={GLYPH_STYLES[t.kind]} />
                : <Check size={13} className={GLYPH_STYLES[t.kind]} />}
            </span>
            {/* Provider errors can be long: clamp here, the full text is in the title and the telemetry. */}
            <span
              title={t.message}
              className={`text-[12.5px] leading-snug line-clamp-4 break-words ${t.kind === 'error' ? 'text-red-500' : 'text-[var(--text-heading)]'}`}
            >
              {t.message}
            </span>
          </button>
          {t.action && (
            <div className="flex justify-end px-3 pb-2 -mt-1">
              <button
                type="button"
                onClick={() => {
                  t.action!.run()
                  dismiss(t.id)
                }}
                className="text-[11.5px] font-medium text-[var(--accent-brown)] hover:text-[var(--accent-brown-hover)] underline underline-offset-2 cursor-pointer"
              >
                {t.action.label}
              </button>
            </div>
          )}
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => dismiss(t.id)}
            className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-[6px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-heading)]"
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  )
}
