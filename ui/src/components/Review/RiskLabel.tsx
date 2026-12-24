import { useReviewIssueStore, type ReviewIssue, type RiskLevel } from '../../stores/reviewIssueStore'
import { isClosedIssue } from '../../lib/queueView'
import { RISK_LEVELS } from '../../lib/reviewIssueMigration'
import { RISK_NAMES, countRisks, riskExplanation, riskOf } from '../../lib/reviewRisk'

const TONE: Record<RiskLevel, string> = {
  low: 'text-[var(--accent-green)]',
  medium: 'text-[var(--text-secondary)]',
  high: 'text-[var(--danger)]',
}

const MARGINS_LEVEL = 'margin'

/** How risky the suggestion is, with the reasons on hover. On an open issue the author can change it. */
export function RiskLabel({ issue }: { issue: ReviewIssue }) {
  const setRiskOverride = useReviewIssueStore(state => state.setRiskOverride)
  const level = riskOf(issue)
  if (!level || !issue.risk) return null
  const explanation = riskExplanation(issue)
  const look = `shrink-0 text-[9.5px] font-sans normal-case tracking-normal font-medium ${TONE[level]}`

  if (isClosedIssue(issue)) {
    return <span data-testid={`risk-${issue.id}`} className={look} title={explanation}>{RISK_NAMES[level]}</span>
  }
  return (
    <select
      data-testid={`risk-${issue.id}`}
      value={level}
      title={explanation}
      aria-label={explanation}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      onChange={e => {
        const next = e.target.value
        const own = RISK_LEVELS.find(l => l === next)
        setRiskOverride(issue.id, own && own !== issue.risk ? own : null)
      }}
      className={`${look} bg-transparent rounded px-0.5 cursor-pointer hover:bg-[var(--bg-hover)] focus:outline-none focus:ring-1 focus:ring-[var(--accent-brown)]`}
    >
      {RISK_LEVELS.map(l => (
        <option key={l} value={l} className="bg-[var(--bg-elevated)] text-[var(--text)]">{RISK_NAMES[l]}</option>
      ))}
      {issue.riskOverride && (
        <option value={MARGINS_LEVEL} className="bg-[var(--bg-elevated)] text-[var(--text)]">Use Margin&apos;s label</option>
      )}
    </select>
  )
}

interface RiskFilterProps {
  issues: ReviewIssue[]
  selected: RiskLevel | null
  onSelect: (level: RiskLevel | null) => void
}

/** One chip per level in the queue; clicking the chosen one again shows everything. */
export function RiskFilter({ issues, selected, onSelect }: RiskFilterProps) {
  const counts = countRisks(issues)
  return (
    <>
      {RISK_LEVELS.filter(l => counts[l] > 0).map(level => (
        <button
          key={level}
          type="button"
          data-testid={`risk-filter-${level}`}
          aria-pressed={selected === level}
          onClick={() => onSelect(selected === level ? null : level)}
          className={`px-2 py-0.5 rounded-full border text-[10.5px] font-medium shrink-0 cursor-pointer ${
            selected === level
              ? 'border-[var(--accent-brown)] bg-[var(--accent-brown)] text-[var(--text-inverse)]'
              : `border-[var(--border-subtle)] hover:border-[var(--border)] ${TONE[level]}`
          }`}
        >
          {RISK_NAMES[level]} ({counts[level]})
        </button>
      ))}
    </>
  )
}
