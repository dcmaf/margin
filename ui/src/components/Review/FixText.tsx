import type { Segment, SegmentMark } from '../../lib/fixContext'

const CUT = 'rounded-[2px] line-through bg-[color-mix(in_srgb,var(--danger)_18%,transparent)] decoration-[color-mix(in_srgb,var(--danger)_60%,transparent)]'
const NEW = 'rounded-[2px] bg-[color-mix(in_srgb,var(--accent-green)_26%,transparent)]'

const MARKS: Record<Exclude<SegmentMark, 'same'>, string> = {
  cut: CUT,
  new: NEW,
  said: 'rounded-[2px] bg-[color-mix(in_srgb,var(--accent-brown)_22%,transparent)]',
  other: 'underline decoration-dotted decoration-[var(--text-muted)] underline-offset-2',
}

const TITLES: Partial<Record<SegmentMark, string>> = {
  said: 'These words already say it',
  other: 'Another ticked fix',
}

/** Text with a fix marked in it: cuts struck through, new words highlighted. */
export function FixText({ segments }: { segments: Segment[] }) {
  return (
    <>
      {segments.map((s, i) => s.mark === 'same'
        ? <span key={i}>{s.text}</span>
        : <span key={i} data-mark={s.mark} title={TITLES[s.mark]} className={`${MARKS[s.mark]} ${s.mark === 'new' && segments[i - 1]?.mark === 'cut' ? 'ml-[3px]' : ''}`}>{s.text}</span>)}
    </>
  )
}
