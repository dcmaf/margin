/**
 * Pure helpers for the changeset viewer: the unchanged paragraphs around a change (context), and
 * which words of a changed paragraph differ (highlighting). No React or store state here.
 */

/** Words, punctuation and whitespace runs, in order. */
function tokenize(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+|[^\p{L}\p{N}\s]+|\s+/gu) || []
}

/** One run of text on one side of a change; `changed` runs are highlighted. */
export interface DiffSegment {
  text: string
  changed: boolean
}

export interface WordDiff {
  before: DiffSegment[]
  after: DiffSegment[]
}

export interface HunkContext {
  /** The unchanged paragraph just above the change, shortened to its end; null at the top of the file */
  above: string | null
  /** The unchanged paragraph just below the change, shortened to its start; null at the end of the file */
  below: string | null
}

interface HunkPlace {
  beforeStart: number
  beforeEnd: number
}

/** Past this many token comparisons a change is shown whole rather than word by word. */
export const MAX_WORD_DIFF_CELLS = 400_000
export const CONTEXT_CHARS = 280

/** Same paragraph split as the backend (`split_paras`): LF, no trailing newlines, blank-line separated. */
export function splitParas(text: string): string[] {
  const norm = (text || '').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  return norm ? norm.split('\n\n') : []
}

function shortenEnd(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(text.length - max)
  const space = cut.indexOf(' ')
  return '…' + (space >= 0 && space < 40 ? cut.slice(space + 1) : cut)
}

function shortenStart(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return (space > max - 40 ? cut.slice(0, space) : cut) + '…'
}

/** The paragraphs on either side of a change, from the file's before text (they are unchanged). */
export function hunkContext(before: string, hunk: HunkPlace, maxChars = CONTEXT_CHARS): HunkContext {
  const paras = splitParas(before)
  const above = hunk.beforeStart > 0 ? paras[hunk.beforeStart - 1] : undefined
  const below = paras[hunk.beforeEnd]
  return {
    above: above === undefined ? null : shortenEnd(above, maxChars),
    below: below === undefined ? null : shortenStart(below, maxChars),
  }
}

function pushSegment(out: DiffSegment[], text: string, changed: boolean): void {
  if (!text) return
  const last = out[out.length - 1]
  if (last && last.changed === changed) last.text += text
  else out.push({ text, changed })
}

/** Longest-common-subsequence table over the token slices a and b (dp[i][j] = LCS of a[i:], b[j:]). */
function lcsTable(a: string[], b: string[]): Uint32Array[] {
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  return dp
}

/** Walks the table, marking tokens only one side has as changed. */
function walkLcs(a: string[], b: string[], dp: Uint32Array[], out: WordDiff): void {
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      pushSegment(out.before, a[i++], false)
      pushSegment(out.after, b[j++], false)
    } else if (j >= b.length || (i < a.length && dp[i + 1][j] >= dp[i][j + 1])) {
      pushSegment(out.before, a[i++], true)
    } else {
      pushSegment(out.after, b[j++], true)
    }
  }
}

/** A lone space kept between two changed runs reads as part of the change. */
function absorbLoneSpaces(segments: DiffSegment[]): DiffSegment[] {
  const out: DiffSegment[] = []
  segments.forEach((seg, k) => {
    const between = k > 0 && k < segments.length - 1 && segments[k - 1].changed && segments[k + 1].changed
    pushSegment(out, seg.text, seg.changed || (between && /^\s+$/.test(seg.text)))
  })
  return out
}

/** Word-level difference between the two sides of one change. */
export function wordDiff(before: string, after: string): WordDiff {
  const a = tokenize(before)
  const b = tokenize(after)
  let lo = 0
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++
  let hiA = a.length
  let hiB = b.length
  while (hiA > lo && hiB > lo && a[hiA - 1] === b[hiB - 1]) { hiA--; hiB-- }

  const out: WordDiff = { before: [], after: [] }
  const head = a.slice(0, lo).join('')
  pushSegment(out.before, head, false)
  pushSegment(out.after, head, false)
  const midA = a.slice(lo, hiA)
  const midB = b.slice(lo, hiB)
  if ((midA.length + 1) * (midB.length + 1) > MAX_WORD_DIFF_CELLS) {
    pushSegment(out.before, midA.join(''), true)
    pushSegment(out.after, midB.join(''), true)
  } else {
    walkLcs(midA, midB, lcsTable(midA, midB), out)
  }
  const tail = a.slice(hiA).join('')
  pushSegment(out.before, tail, false)
  pushSegment(out.after, tail, false)
  return { before: absorbLoneSpaces(out.before), after: absorbLoneSpaces(out.after) }
}
