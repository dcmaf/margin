/**
 * Emphasis markers (`*`, `**`, `_`, `~~`) in a passage taken from a Markdown file. A passage can stop
 * partway through italics, which leaves a marker without its other half.
 */

const ESCAPED = /\\./g
const PAIRED = /([*_]{1,3}|~~)(?=\S)(.*?\S)\1/g
/** Before a word, with no word right before it; and after a word, with none right after. */
const OPENING = /(?<![\p{L}\p{N}*_~])(?:[*_]{1,3}|~~)(?=[^\s*_~])/gu
const CLOSING = /(?<=[^\s*_~])(?:[*_]{1,3}|~~)(?![\p{L}\p{N}*_~])/gu

/** The text without markers that have no other half. Expects paired ones to be gone already. */
export function dropLoneMarkers(text: string): string {
  return text.replace(OPENING, '').replace(CLOSING, '')
}

/** The text with the missing half added to each lone marker, so that it is Markdown on its own. */
export function closeEmphasis(text: string): string {
  // Same length, so nothing else about the text changes
  const rest = text.replace(ESCAPED, m => 'x'.repeat(m.length)).replace(PAIRED, m => 'x'.repeat(m.length))
  const opened = rest.match(OPENING) ?? []
  const closed = rest.replace(OPENING, m => 'x'.repeat(m.length)).match(CLOSING) ?? []
  return [...closed].reverse().join('') + text + [...opened].reverse().join('')
}

/** Whether the text has markers that would show as characters if it were inserted as it is. */
export function hasEmphasis(text: string): boolean {
  return [PAIRED, OPENING, CLOSING].some(marker => text.search(marker) >= 0)
}
