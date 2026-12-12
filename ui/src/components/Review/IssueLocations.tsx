import type { SyntheticEvent } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { ReviewIssue } from '../../stores/reviewIssueStore'
import type { IssueLocation } from '../../lib/issueLocations'
import { fileLabel, issueLocations, locationPosition, locationProgress, stepLocation } from '../../lib/issueLocations'
import { goToIssueLocation } from '../../lib/issueNavigation'

/**
 * The location navigator and list for multi-location issues (a repeated word's occurrences, the
 * sides of a continuity clash). Shared by the queue card and the popover.
 */

const stop = (e: SyntheticEvent) => {
  e.preventDefault()
  e.stopPropagation()
}

interface NavigatorProps {
  issueId: string
  locations: IssueLocation[]
  anchorIndex: number
  onStep: (delta: number) => void
  compact?: boolean
}

/** "‹ Occurrence 2 of 6 ›": steps through the issue's locations, wrapping at either end. */
export function LocationNavigator({ issueId, locations, anchorIndex, onStep, compact = false }: NavigatorProps) {
  const position = locationPosition(locations, anchorIndex)
  const current = locations[position]
  const label = compact ? `${position + 1}/${locations.length}` : `${current?.label ?? 'Location'} · ${position + 1} of ${locations.length}`
  const button = 'p-0.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer'
  return (
    <div data-testid={`location-nav-${issueId}`} className="flex items-center gap-0.5 select-none font-sans">
      <button
        type="button"
        data-testid={`location-prev-${issueId}`}
        aria-label="Previous location"
        title="Previous location (Alt+↑)"
        onMouseDown={stop}
        onClick={e => {
          e.stopPropagation()
          onStep(-1)
        }}
        className={button}
      >
        <ChevronLeft className="w-3 h-3" />
      </button>
      <span data-testid={`location-label-${issueId}`} className="text-[10px] text-[var(--text-secondary)] tabular-nums whitespace-nowrap">
        {label}
      </span>
      <button
        type="button"
        data-testid={`location-next-${issueId}`}
        aria-label="Next location"
        title="Next location (Alt+↓)"
        onMouseDown={stop}
        onClick={e => {
          e.stopPropagation()
          onStep(1)
        }}
        className={button}
      >
        <ChevronRight className="w-3 h-3" />
      </button>
    </div>
  )
}

function stateBadge(loc: IssueLocation): string | null {
  if (loc.state === 'edited') return 'edited'
  if (loc.state === 'kept') return 'kept'
  if (loc.state === 'right') return 'right'
  if (loc.state === 'elsewhere') return fileLabel(loc.file)
  return null
}

interface ListProps {
  issueId: string
  locations: IssueLocation[]
  anchorIndex: number
  onSelect: (anchorIndex: number) => void
  /** Go to the location and put the cursor in the manuscript there */
  onEdit?: (anchorIndex: number) => void
  onKeep?: (anchorIndex: number, kept: boolean) => void
  /** Write a fix for this location alone */
  onSuggest?: (anchorIndex: number) => void
  onAcceptSuggestion?: (anchorIndex: number) => void
  onDismissSuggestion?: (anchorIndex: number) => void
  /** The location whose suggestion is being written */
  suggestingIndex?: number | null
}

const ACTION_BUTTON =
  'px-1.5 py-0.5 rounded text-[9.5px] font-sans font-medium border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] cursor-pointer'

type RowActionProps = Pick<ListProps, 'onEdit' | 'onKeep' | 'onSuggest' | 'suggestingIndex'> & { issueId: string; loc: IssueLocation }

function RowActions({ issueId, loc, onEdit, onKeep, onSuggest, suggestingIndex }: RowActionProps) {
  // The side the author said is right stays as it is; "Which is right?" changes that choice
  if (loc.state === 'right') return null
  const kept = loc.state === 'kept'
  const writing = suggestingIndex === loc.index
  return (
    <span className="flex items-center gap-1 shrink-0">
      {onSuggest && loc.state === 'open' && !loc.suggestion && (
        <button
          type="button"
          data-testid={`location-suggest-${issueId}-${loc.index}`}
          title="Write a fix for this passage alone"
          disabled={suggestingIndex !== null && suggestingIndex !== undefined}
          onMouseDown={stop}
          onClick={e => {
            e.stopPropagation()
            onSuggest(loc.index)
          }}
          className={`${ACTION_BUTTON} disabled:opacity-50`}
        >
          {writing ? 'Writing…' : 'Suggest'}
        </button>
      )}
      {onEdit && loc.state !== 'edited' && !kept && (
        <button
          type="button"
          data-testid={`location-edit-${issueId}-${loc.index}`}
          title="Go to this location and edit it in the manuscript"
          onMouseDown={stop}
          onClick={e => {
            e.stopPropagation()
            onEdit(loc.index)
          }}
          className={ACTION_BUTTON}
        >
          Edit
        </button>
      )}
      {onKeep && loc.state !== 'edited' && (
        <button
          type="button"
          data-testid={`location-keep-${issueId}-${loc.index}`}
          aria-pressed={kept}
          title={kept ? 'No longer keep this one: it is open again' : 'Keep this use as it is: it no longer counts as left to fix'}
          onMouseDown={stop}
          onClick={e => {
            e.stopPropagation()
            onKeep(loc.index, !kept)
          }}
          className={`${ACTION_BUTTON} ${kept ? 'bg-[color-mix(in_srgb,var(--accent-green)_12%,transparent)] text-[var(--accent-green)]' : ''}`}
        >
          {kept ? 'Kept' : 'Keep'}
        </button>
      )}
    </span>
  )
}

/** Every location with its words in context; the quote is marked, not struck through. */
function SuggestionPreview({ issueId, loc, onAccept, onDismiss }: { issueId: string; loc: IssueLocation; onAccept?: (i: number) => void; onDismiss?: (i: number) => void }) {
  const suggestion = loc.suggestion
  if (!suggestion) return null
  return (
    <span data-testid={`location-suggestion-${issueId}-${loc.index}`} className="flex flex-col gap-1 mt-0.5 pl-1.5 border-l-2 border-[var(--accent-green)]">
      <span className="font-sans text-[11px] leading-snug break-words">
        <del className="text-[var(--text-muted)]">{suggestion.exactQuote}</del>{' '}
        <ins className="no-underline text-[var(--accent-green)] font-medium">{suggestion.replacement}</ins>
      </span>
      <span className="flex items-center gap-1">
        {onAccept && loc.state === 'open' && (
          <button
            type="button"
            data-testid={`location-accept-${issueId}-${loc.index}`}
            title="Put this fix in the manuscript (Ctrl+Z to undo); the issue stays open"
            onMouseDown={stop}
            onClick={e => {
              e.stopPropagation()
              onAccept(loc.index)
            }}
            className={`${ACTION_BUTTON} bg-[color-mix(in_srgb,var(--accent-green)_12%,transparent)] text-[var(--accent-green)]`}
          >
            Accept
          </button>
        )}
        {onDismiss && (
          <button
            type="button"
            data-testid={`location-dismiss-${issueId}-${loc.index}`}
            title="Discard this suggestion"
            onMouseDown={stop}
            onClick={e => {
              e.stopPropagation()
              onDismiss(loc.index)
            }}
            className={ACTION_BUTTON}
          >
            Dismiss
          </button>
        )}
      </span>
    </span>
  )
}

export function IssueLocationList({
  issueId, locations, anchorIndex, onSelect, onEdit, onKeep, onSuggest, onAcceptSuggestion, onDismissSuggestion, suggestingIndex = null,
}: ListProps) {
  return (
    <ol data-testid={`location-list-${issueId}`} className="flex flex-col gap-0.5 select-none">
      {locations.map(loc => {
        const current = loc.index === anchorIndex
        const badge = stateBadge(loc)
        return (
          <li key={loc.index}>
            <div
              role="button"
              tabIndex={0}
              data-testid={`location-row-${issueId}-${loc.index}`}
              aria-current={current ? 'location' : undefined}
              onMouseDown={stop}
              onClick={e => {
                e.stopPropagation()
                onSelect(loc.index)
              }}
              onKeyDown={e => {
                if (e.key !== 'Enter' && e.key !== ' ') return
                e.preventDefault()
                onSelect(loc.index)
              }}
              className={`w-full text-left flex flex-col gap-0.5 px-1.5 py-1 rounded-[5px] border cursor-pointer transition-colors ${
                current
                  ? 'border-[var(--accent-brown)] bg-[color-mix(in_srgb,var(--accent-brown)_10%,transparent)]'
                  : 'border-transparent hover:bg-[var(--bg-hover)]'
              } ${loc.state === 'edited' || loc.state === 'kept' || loc.state === 'right' ? 'opacity-60' : ''}`}
            >
              <span className="flex items-center gap-1.5 font-sans text-[9.5px] uppercase tracking-wide text-[var(--text-muted)]">
                <span className={current ? 'text-[var(--accent-brown)] font-semibold' : ''}>{loc.label}</span>
                {badge && (
                  <span className="normal-case tracking-normal px-1 rounded bg-[var(--bg-hover)] text-[var(--text-secondary)]">{badge}</span>
                )}
                <span className="flex-1" />
                <RowActions issueId={issueId} loc={loc} onEdit={onEdit} onKeep={onKeep} onSuggest={onSuggest} suggestingIndex={suggestingIndex} />
              </span>
              <span className="font-sans text-[11px] leading-snug text-[var(--text-secondary)] line-clamp-2 break-words">
                {loc.prefix && <span className="opacity-70">…{loc.prefix}</span>}
                <mark className="bg-[color-mix(in_srgb,var(--accent-brown)_22%,transparent)] text-[var(--text-heading)] font-medium rounded-[2px] px-0.5">
                  {loc.quote}
                </mark>
                {loc.suffix && <span className="opacity-70">{loc.suffix}…</span>}
              </span>
              <SuggestionPreview issueId={issueId} loc={loc} onAccept={onAcceptSuggestion} onDismiss={onDismissSuggestion} />
            </div>
          </li>
        )
      })}
    </ol>
  )
}

interface QueueCardProps {
  issue: ReviewIssue
  anchorIndex: number
  currentFilePath: string | null
}

/** The queue card's line for a multi-location issue: the current location's words and "‹ 2/9 ›". */
export function QueueCardLocations({ issue, anchorIndex, currentFilePath }: QueueCardProps) {
  const locations = issueLocations(issue, currentFilePath)
  const current = locations[locationPosition(locations, anchorIndex)]
  if (!current) return null
  const progress = locationProgress(issue, locations)
  const step = (delta: number) => {
    const next = stepLocation(locations, anchorIndex, delta)
    if (next) void goToIssueLocation(issue, next.index)
  }
  return (
    <div data-testid={`quote-snippet-${issue.id}`} className="flex items-center gap-1.5 min-w-0">
      <span className={`flex-1 min-w-0 font-sans text-[10.5px] line-clamp-1 ${current.state === 'edited' ? 'opacity-60' : ''}`}>
        <mark className="bg-[color-mix(in_srgb,var(--accent-brown)_18%,transparent)] text-[var(--text-heading)] rounded-[2px] px-0.5">
          {current.quote}
        </mark>
        <span className="text-[var(--text-muted)]"> · {current.state === 'edited' || current.state === 'kept' ? current.state : current.label}</span>
        <span data-testid={`location-progress-${issue.id}`} className="text-[var(--text-muted)]">
          {' · '}{progress.left === 0 ? 'all decided' : `${progress.left} left`}
        </span>
      </span>
      <LocationNavigator issueId={issue.id} locations={locations} anchorIndex={anchorIndex} onStep={step} compact />
    </div>
  )
}

interface ConflictChoiceProps {
  issueId: string
  locations: IssueLocation[]
  rightIndex: number | null
  /** The issue has a written suggestion for its first passage */
  hasSuggestion: boolean
  onChoose: (anchorIndex: number | null) => void
}

/**
 * "Which is right?" for a conflict (a continuity slip, a character acting against their sheet):
 * the author picks the side that stays, and the other side is what to change.
 */
export function ConflictChoice({ issueId, locations, rightIndex, hasSuggestion, onChoose }: ConflictChoiceProps) {
  const chosen = rightIndex === null ? null : locations.find(l => l.index === rightIndex) ?? null
  if (!chosen) {
    return (
      <div data-testid={`conflict-choice-${issueId}`} className="flex flex-wrap items-center gap-1 text-[10.5px] text-[var(--text-secondary)] select-none">
        <span className="font-medium text-[var(--text-heading)] mr-0.5">Which is right?</span>
        {locations.map(loc => (
          <button
            key={loc.index}
            type="button"
            data-testid={`conflict-choose-${issueId}-${loc.index}`}
            title={`Keep “${loc.quote}” as it is and change the other side`}
            onMouseDown={stop}
            onClick={e => {
              e.stopPropagation()
              onChoose(loc.index)
            }}
            className={ACTION_BUTTON}
          >
            {loc.label}
          </button>
        ))}
      </div>
    )
  }
  const others = locations.filter(l => l.index !== chosen.index).length
  return (
    <div data-testid={`conflict-choice-${issueId}`} className="flex flex-col gap-0.5 text-[10.5px] text-[var(--text-secondary)] select-none">
      <span className="flex flex-wrap items-center gap-1">
        <span data-testid={`conflict-answer-${issueId}`}>
          <span className="font-medium text-[var(--accent-green)]">{chosen.label}</span> is right. Change the other {others === 1 ? 'passage' : 'passages'} with Edit.
        </span>
        <button
          type="button"
          data-testid={`conflict-clear-${issueId}`}
          title="Choose again"
          onMouseDown={stop}
          onClick={e => {
            e.stopPropagation()
            onChoose(null)
          }}
          className={ACTION_BUTTON}
        >
          Change
        </button>
      </span>
      {chosen.index === 0 && hasSuggestion && (
        <span data-testid={`conflict-suggestion-aside-${issueId}`} className="text-[var(--text-muted)] italic">
          The suggestion rewrote this passage, so it is set aside.
        </span>
      )}
    </div>
  )
}
