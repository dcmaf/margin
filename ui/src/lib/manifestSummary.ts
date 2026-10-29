// Helpers for "Title. Summary" entries in a folder manifest.

export function parseManifestEntry(entry: string): { title: string; summary: string } {
  if (!entry) return { title: '', summary: '' }
  const clean = entry.trim()
  const dotMatch = clean.match(/^([^.]+?)\.\s+(.+)$/)
  if (dotMatch) {
    return { title: dotMatch[1].trim(), summary: dotMatch[2].trim() }
  }
  const sepMatch = clean.match(/^([^:—–]+?)\s*[:—–]\s*(.+)$/)
  if (sepMatch) {
    return { title: sepMatch[1].trim(), summary: sepMatch[2].trim() }
  }
  return { title: '', summary: clean }
}

export function detectTitle(content: string, filePath: string): string {
  if (content) {
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('#')) {
        return trimmed.replace(/^#+\s*/, '').trim().replace(/[.:\s—–-]+$/, '')
      }
    }
  }
  const fileName = filePath.split('/').pop() || filePath
  const baseStem = fileName.replace(/\.[^/.]+$/, '').replace(/^\d+[-_]/, '')
  return baseStem.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim()
}

export function buildFormattedSummary(title: string, summary: string): string {
  const cleanTitle = (title || '').trim().replace(/[.:\s—–-]+$/, '')
  const cleanSummary = (summary || '').trim().replace(/^[:\s—–-]+/, '')
  if (cleanTitle && cleanSummary) {
    return `${cleanTitle}. ${cleanSummary}`
  }
  return cleanTitle || cleanSummary
}
