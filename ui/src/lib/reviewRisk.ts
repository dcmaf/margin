import type { ReviewIssue, RiskLevel } from '../stores/reviewIssueStore'

/** Risk labels on suggestions (docs/design/review-automation.md, section 2). Margin's backend sets the level. */

export const RISK_NAMES: Record<RiskLevel, string> = { low: 'Low risk', medium: 'Medium risk', high: 'High risk' }

type Labelled = Pick<ReviewIssue, 'risk' | 'riskReasons' | 'riskOverride'>

/** The author's own level when they set one, else Margin's; null when the suggestion has none. */
export function riskOf(issue: Labelled): RiskLevel | null {
  return issue.risk ? issue.riskOverride ?? issue.risk : null
}

/** "Medium risk: changes dialogue", or what the author set and what Margin had said. */
export function riskExplanation(issue: Labelled): string {
  if (!issue.risk) return ''
  const reasons = (issue.riskReasons ?? []).join('; ')
  const margins = `${RISK_NAMES[issue.risk]}${reasons ? `: ${reasons}` : ''}`
  return issue.riskOverride ? `${RISK_NAMES[issue.riskOverride]}, set by you. Margin's label was ${margins}` : margins
}

/** The chosen level only; everything when none is chosen. */
export function withRisk<T extends Labelled>(issues: T[], level: RiskLevel | null): T[] {
  return level ? issues.filter(i => riskOf(i) === level) : issues
}

export function countRisks(issues: Labelled[]): Record<RiskLevel, number> {
  const counts: Record<RiskLevel, number> = { low: 0, medium: 0, high: 0 }
  for (const issue of issues) {
    const level = riskOf(issue)
    if (level) counts[level] += 1
  }
  return counts
}
