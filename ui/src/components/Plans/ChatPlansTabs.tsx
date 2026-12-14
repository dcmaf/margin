import { usePlanThreadStore } from '../../stores/planThreadStore'

const TABS = [{ label: 'Chat', plans: false }, { label: 'Plans', plans: true }]

/** Switches Chat mode between the ordinary chat and planning. */
export function ChatPlansTabs() {
  const plansOpen = usePlanThreadStore(s => s.plansOpen)
  const setPlansOpen = usePlanThreadStore(s => s.setPlansOpen)
  const unseen = usePlanThreadStore(s => !s.plansOpen && Object.values(s.live).some(t => t.unseen > 0))
  return (
    <div role="tablist" aria-label="Chat or plans" className="flex items-center gap-0.5 font-sans text-[11px]">
      {TABS.map(tab => (
        <button
          key={tab.label}
          type="button"
          role="tab"
          aria-selected={plansOpen === tab.plans}
          data-testid={`assist-tab-${tab.label.toLowerCase()}`}
          onClick={() => setPlansOpen(tab.plans)}
          className={`relative px-2 py-1 rounded-[6px] cursor-pointer transition-colors ${
            plansOpen === tab.plans ? 'bg-[var(--bg-hover)] text-[var(--text-heading)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
          }`}
        >
          {tab.label}
          {tab.plans && unseen && <span title="New reply" className="absolute top-0.5 right-0 w-1.5 h-1.5 rounded-full bg-[var(--accent-brown)]" />}
        </button>
      ))}
    </div>
  )
}
