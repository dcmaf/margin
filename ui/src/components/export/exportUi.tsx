import type { ReactNode } from 'react'

/** Small theme-variable form primitives shared by the Export dialog. */

export const inputClass =
  'w-full px-2.5 py-1.5 bg-[var(--bg)] border border-[var(--border-subtle)] focus:border-[var(--accent-brown)] rounded-[6px] text-xs text-[var(--text)] placeholder-[var(--text-muted)] focus:outline-none transition-colors'

export function Field({ label, children, htmlFor }: { label: string; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="space-y-1 min-w-0">
      <label htmlFor={htmlFor} className="block text-[11px] font-medium text-[var(--text-secondary)]">{label}</label>
      {children}
    </div>
  )
}

interface SelectProps<T extends string> {
  id: string
  value: T
  options: ReadonlyArray<readonly [T, string]>
  onChange: (value: T) => void
}

export function Select<T extends string>({ id, value, options, onChange }: SelectProps<T>) {
  return (
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      className={`${inputClass} cursor-pointer`}
    >
      {options.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
    </select>
  )
}

export function Check({ label, checked, onChange, hint }: {
  label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string
}) {
  return (
    <label className="flex items-start gap-2 text-xs text-[var(--text)] cursor-pointer select-none" title={hint}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 accent-[var(--accent-brown)] cursor-pointer"
      />
      <span>{label}</span>
    </label>
  )
}
