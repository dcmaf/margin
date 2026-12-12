import { useEffect, useState } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { getRunTelemetry, isAbortError, type ReviewFunnel, type RunTelemetry, type StageTelemetry } from '../../lib/reviewApi'
import { TIER_LABEL } from '../../lib/reviewScope'

const CARD = 'bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[10px] p-3.5 flex flex-col gap-2 shadow-2xs'
const CARD_TITLE = 'text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]'

function useRunTelemetry(runId: string) {
  const [state, setState] = useState<{ runId: string; data: RunTelemetry | null; error: string | null } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    getRunTelemetry(runId, controller.signal)
      .then(data => setState({ runId, data, error: null }))
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        setState({ runId, data: null, error: err instanceof Error ? err.message : 'Could not load run telemetry.' })
      })
    return () => controller.abort()
  }, [runId])
  return state && state.runId === runId ? state : null
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col">
      <span className="text-[9.5px] uppercase tracking-wide text-[var(--text-muted)]">{label}</span>
      <span className="font-mono text-[11px] text-[var(--text)] break-all">{value || '—'}</span>
    </div>
  )
}

function FunnelRow({ funnel }: { funnel: ReviewFunnel }) {
  const steps: Array<[string, number]> = [
    ['found', funnel.found],
    ['deduped', funnel.deduped],
    ['presented', funnel.presented],
    ['held', funnel.held],
    ['below severity', funnel.belowSeverity],
  ]
  return (
    <div data-testid="run-view-funnel" className="flex items-center gap-1.5 flex-wrap text-[11px]">
      {steps.map(([label, n], i) => (
        <span key={label} className="flex items-center gap-1.5">
          {i > 0 && <span className="text-[var(--text-muted)]">→</span>}
          <span className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)]">
            <span className="font-mono text-[var(--text-heading)]">{n}</span>{' '}
            <span className="text-[var(--text-secondary)]">{label}</span>
          </span>
        </span>
      ))}
    </div>
  )
}

function StageTable({ stages }: { stages: StageTelemetry[] }) {
  return (
    <table data-testid="run-view-stages" className="w-full text-[11px] border-collapse">
      <thead>
        <tr className="text-left text-[10px] uppercase tracking-wide text-[var(--text-muted)]">
          <th className="py-1 font-medium">Stage</th>
          <th className="py-1 font-medium text-right">Calls</th>
          <th className="py-1 font-medium text-right">Prompt</th>
          <th className="py-1 font-medium text-right">Output</th>
          <th className="py-1 font-medium text-right">Time</th>
        </tr>
      </thead>
      <tbody>
        {stages.map((s, i) => (
          <tr key={`${s.stage}-${i}`} className="border-t border-[var(--border-subtle)]">
            <td className="py-1 capitalize text-[var(--text-heading)]">{s.stage}</td>
            <td className="py-1 text-right font-mono">{s.calls}</td>
            <td className="py-1 text-right font-mono">{s.promptTokens.toLocaleString()}</td>
            <td className="py-1 text-right font-mono">{s.completionTokens.toLocaleString()}</td>
            <td className="py-1 text-right font-mono">{s.durationS.toFixed(1)}s</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function GuardTrips({ stages }: { stages: StageTelemetry[] }) {
  const trips = stages.flatMap(s => s.guardTrips.map(t => ({ stage: s.stage, ...t })))
  if (trips.length === 0) return <p className="text-[11px] text-[var(--text-muted)]">No guard trips.</p>
  return (
    <ul data-testid="run-view-guard-trips" className="flex flex-col gap-1 text-[11px]">
      {trips.map((t, i) => (
        <li key={`${t.stage}-${i}`} className="flex items-start gap-1.5">
          <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0 text-[var(--danger)]" />
          <span>
            <span className="capitalize font-medium">{t.stage}</span>: {t.reason || 'stopped'}
            <span className="text-[var(--text-muted)]">
              {t.retried ? ' · retried' : ''}
              {t.salvaged ? ' · salvaged' : ''}
            </span>
          </span>
        </li>
      ))}
    </ul>
  )
}

function RunTelemetryBody({ data }: { data: RunTelemetry }) {
  return (
    <div className="flex flex-col gap-3">
      <div className={CARD}>
        <span className={CARD_TITLE}>Run</span>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Fact label="Tier" value={data.tier ? TIER_LABEL[data.tier] : ''} />
          <Fact label="Template" value={data.template?.id ?? ''} />
          <Fact label="Source" value={data.template?.source ?? ''} />
          <Fact label="Hash" value={data.template?.hash ?? ''} />
        </div>
      </div>
      <div className={CARD}>
        <span className={CARD_TITLE}>Stages</span>
        {data.stages.length > 0 ? <StageTable stages={data.stages} /> : <p className="text-[11px] text-[var(--text-muted)]">No stages recorded.</p>}
      </div>
      {data.funnel && (
        <div className={CARD}>
          <span className={CARD_TITLE}>Funnel</span>
          <FunnelRow funnel={data.funnel} />
        </div>
      )}
      <div className={CARD}>
        <span className={CARD_TITLE}>Guard trips</span>
        <GuardTrips stages={data.stages} />
      </div>
      {data.notes.length > 0 && (
        <div className={CARD}>
          <span className={CARD_TITLE}>Notes</span>
          <ul className="list-disc pl-4 text-[11px] text-[var(--text-secondary)]">
            {data.notes.map(n => <li key={n}>{n}</li>)}
          </ul>
        </div>
      )}
      {data.logIds.length > 0 && (
        <p className="text-[10px] text-[var(--text-muted)] font-mono break-all">Log entries: {data.logIds.join(', ')}</p>
      )}
    </div>
  )
}

/** Read-only Run view for the Telemetry Inspector (design 11.2), from `GET /runs/{id}/telemetry`. */
export function ReviewRunView({ runId }: { runId: string }) {
  const state = useRunTelemetry(runId)
  return (
    <div data-testid="review-run-view" className="flex flex-col gap-3 text-[11px]">
      {!state && (
        <p className="flex items-center gap-2 text-[var(--text-muted)]">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading run telemetry…
        </p>
      )}
      {state?.error && <p className="text-[var(--danger)]">{state.error}</p>}
      {state?.data && <RunTelemetryBody data={state.data} />}
    </div>
  )
}
