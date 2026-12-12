import type React from 'react'

/**
 * Minimal markdown → React nodes (headings, lists, quotes, code, bold/italic/code spans).
 * Text is only ever placed as React children, never as HTML, so model output can't inject markup.
 */
export function renderMarkdown(text: string): React.ReactNode[] {
  if (!text) return []
  const lines = text.split('\n')
  const nodes: React.ReactNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code block
    if (line.startsWith('```')) {
      const lang = line.slice(3).trim()
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      nodes.push(
        <pre key={i} className="bg-[var(--bg-hover)] rounded-[6px] px-3 py-2 my-1.5 overflow-x-auto">
          <code className="text-[11px] font-mono text-[var(--text)]">
            {lang && <span className="text-[var(--text-muted)] text-[9px] uppercase tracking-widest block mb-1">{lang}</span>}
            {codeLines.join('\n')}
          </code>
        </pre>
      )
      i++ // skip closing ```
      continue
    }

    // Headings
    const h6 = line.match(/^###### (.+)/)
    const h5 = line.match(/^##### (.+)/)
    const h4 = line.match(/^#### (.+)/)
    const h3 = line.match(/^### (.+)/)
    const h2 = line.match(/^## (.+)/)
    const h1 = line.match(/^# (.+)/)
    if (h1) { nodes.push(<p key={i} className="font-semibold text-[var(--text-heading)] mt-2 mb-0.5">{inlineMarkdown(h1[1])}</p>); i++; continue }
    if (h2) { nodes.push(<p key={i} className="font-semibold text-[var(--text-heading)] mt-1.5 mb-0.5 text-[11px]">{inlineMarkdown(h2[1])}</p>); i++; continue }
    if (h3) { nodes.push(<p key={i} className="font-medium text-[var(--text-secondary)] mt-1 mb-0.5 text-[10px] uppercase tracking-wide">{inlineMarkdown(h3[1])}</p>); i++; continue }
    if (h4) { nodes.push(<p key={i} className="font-medium text-[var(--text-secondary)] mt-0.5 mb-0.5 text-[10px] uppercase tracking-wide">{inlineMarkdown(h4[1])}</p>); i++; continue }
    if (h5) { nodes.push(<p key={i} className="font-medium text-[var(--text-muted)] mt-0.5 mb-0.5 text-[9px] uppercase tracking-wide">{inlineMarkdown(h5[1])}</p>); i++; continue }
    if (h6) { nodes.push(<p key={i} className="font-medium text-[var(--text-muted)] mt-0.5 mb-0.5 text-[9px] uppercase tracking-wide">{inlineMarkdown(h6[1])}</p>); i++; continue }

    // Blockquote
    if (line.startsWith('> ')) {
      nodes.push(
        <div key={i} className="border-l-2 border-[var(--border)] pl-2.5 my-1 text-[var(--text-secondary)] italic">
          {inlineMarkdown(line.slice(2))}
        </div>
      )
      i++; continue
    }

    // Horizontal rule
    if (/^[-*]{3,}$/.test(line.trim())) {
      nodes.push(<hr key={i} className="border-[var(--border)] my-2" />)
      i++; continue
    }

    // Bullet list
    if (/^[-*+] /.test(line)) {
      const items: React.ReactNode[] = []
      while (i < lines.length && /^[-*+] /.test(lines[i])) {
        items.push(<li key={i}>{inlineMarkdown(lines[i].slice(2))}</li>)
        i++
      }
      nodes.push(<ul key={`ul-${i}`} className="list-disc list-inside my-1 space-y-0.5">{items}</ul>)
      continue
    }

    // Numbered list
    if (/^\d+\. /.test(line)) {
      const items: React.ReactNode[] = []
      while (i < lines.length && /^\d+\. /.test(lines[i])) {
        items.push(<li key={i}>{inlineMarkdown(lines[i].replace(/^\d+\. /, ''))}</li>)
        i++
      }
      nodes.push(<ol key={`ol-${i}`} className="list-decimal list-inside my-1 space-y-0.5">{items}</ol>)
      continue
    }

    // Empty line → spacing
    if (line.trim() === '') {
      nodes.push(<div key={i} className="h-1.5" />)
      i++; continue
    }

    // Normal paragraph
    nodes.push(<p key={i} className="my-0.5 leading-relaxed">{inlineMarkdown(line)}</p>)
    i++
  }

  return nodes
}

export function inlineMarkdown(text: string): React.ReactNode[] {
  // Handle bold, italic, inline code in sequence
  const parts: React.ReactNode[] = []
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|__[^_]+__|_[^_]+_)/g
  let last = 0
  let m: RegExpExecArray | null
  let idx = 0
  while ((m = regex.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    const raw = m[0]
    if (raw.startsWith('`')) {
      parts.push(<code key={idx++} className="bg-[var(--bg-hover)] px-1 py-0.5 rounded text-[10.5px] font-mono">{raw.slice(1, -1)}</code>)
    } else if (raw.startsWith('**') || raw.startsWith('__')) {
      parts.push(<strong key={idx++} className="font-semibold text-[var(--text-heading)]">{raw.slice(2, -2)}</strong>)
    } else {
      parts.push(<em key={idx++} className="italic text-[var(--text-secondary)]">{raw.slice(1, -1)}</em>)
    }
    last = m.index + raw.length
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}
