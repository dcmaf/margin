import React, { useState } from 'react'
import { createPortal } from 'react-dom'
import type { ThumbnailSources } from '../lib/commitFiles'

const THUMB_PX = 160
const GAP_PX = 8
const PAD_PX = 8

interface PaneProps {
  label: string
  src: string
}

const ThumbnailPane: React.FC<PaneProps> = ({ label, src }) => {
  const [failed, setFailed] = useState(false)
  return (
    <figure className="m-0 flex flex-col gap-1" style={{ width: THUMB_PX }}>
      <figcaption className="text-[9px] uppercase tracking-wider text-[var(--text-muted)]">{label}</figcaption>
      {failed ? (
        <div
          className="flex items-center justify-center rounded-[6px] border border-dashed border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]"
          style={{ width: THUMB_PX, height: THUMB_PX }}
        >
          Preview unavailable
        </div>
      ) : (
        <img
          src={src}
          alt={label}
          onError={() => setFailed(true)}
          className="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-editor)] object-contain"
          style={{ width: THUMB_PX, height: THUMB_PX }}
        />
      )}
    </figure>
  )
}

/** Fixed-position placement beside `anchor`, flipped/clamped to stay on screen. */
function placement(anchor: DOMRect, width: number, height: number): React.CSSProperties {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const right = anchor.right + GAP_PX
  const left = right + width <= vw - PAD_PX ? right : Math.max(PAD_PX, anchor.left - GAP_PX - width)
  const top = Math.min(Math.max(PAD_PX, anchor.top + anchor.height / 2 - height / 2), Math.max(PAD_PX, vh - height - PAD_PX))
  return { position: 'fixed', left, top, zIndex: 60 }
}

interface PopoverProps {
  sources: ThumbnailSources
  anchor: DOMRect
  path: string
}

/**
 * Hover preview for an image row in the commit dialog: the committed (HEAD)
 * version and/or the version this commit will contain. Rendered in a portal
 * so the scrolling file list can't clip it.
 */
export const CommitThumbnailPopover: React.FC<PopoverProps> = ({ sources, anchor, path }) => {
  const panes: PaneProps[] = []
  const both = Boolean(sources.before && sources.after)
  if (sources.before) panes.push({ label: both ? 'Before' : 'Deleted (last committed)', src: sources.before })
  if (sources.after) panes.push({ label: both ? 'After' : 'New', src: sources.after })
  if (panes.length === 0) return null

  const width = panes.length * THUMB_PX + (panes.length - 1) * GAP_PX + 2 * PAD_PX
  const height = THUMB_PX + 40
  return createPortal(
    <div
      role="tooltip"
      data-testid="commit-thumbnail"
      data-path={path}
      style={placement(anchor, width, height)}
      className="pointer-events-none flex gap-2 rounded-[10px] border border-[var(--border-sidebar)]/70 bg-[var(--bg-elevated)] p-2 shadow-xl animate-fade-in"
    >
      {panes.map((p) => (
        <ThumbnailPane key={p.label} label={p.label} src={p.src} />
      ))}
    </div>,
    document.body
  )
}
