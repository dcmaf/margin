import React, { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Copy, Check, Maximize2, Minimize2, ArrowDown, Clock, ExternalLink, X, ChevronRight, ChevronDown } from 'lucide-react'

export interface ThinkingDropdownProps {
  text: string
  title?: string
  defaultOpen?: boolean
  isOpen?: boolean
  onOpenChange?: (open: boolean) => void
  isStreaming?: boolean
  elapsedSeconds?: number
}

function formatElapsed(seconds?: number): string {
  if (seconds === undefined) return ''
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

interface ParsedBlock {
  type: 'divider' | 'heading' | 'list' | 'paragraph'
  content?: string
  items?: string[]
}

function parseThinkingBlocks(rawText: string): ParsedBlock[] {
  const clean = rawText.replace(/<\/?think>/gi, '').trim()
  if (!clean) return []

  const normalized = clean.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
  const rawParagraphs = normalized.split(/\n\n+/)
  const blocks: ParsedBlock[] = []

  for (const para of rawParagraphs) {
    const trimmed = para.trim()
    if (!trimmed) continue
    if (trimmed === '---' || trimmed === '***') {
      blocks.push({ type: 'divider' })
      continue
    }

    const lines = trimmed.split('\n').map(l => l.trim()).filter(Boolean)
    let currentTextLines: string[] = []
    let currentBulletLines: string[] = []

    const flushText = () => {
      if (currentTextLines.length > 0) {
        blocks.push({
          type: 'paragraph',
          content: currentTextLines.join(' '),
        })
        currentTextLines = []
      }
    }

    const flushBullets = () => {
      if (currentBulletLines.length > 0) {
        blocks.push({
          type: 'list',
          items: [...currentBulletLines],
        })
        currentBulletLines = []
      }
    }

    for (const line of lines) {
      if (line === '---' || line === '***') {
        flushText()
        flushBullets()
        blocks.push({ type: 'divider' })
      } else if (/^(#{1,4}\s+|Stage\s+\d+:)/i.test(line)) {
        flushText()
        flushBullets()
        blocks.push({
          type: 'heading',
          content: line.replace(/^#{1,4}\s+/, ''),
        })
      } else if (/^([*\-•]|\d+\.)\s+/.test(line)) {
        flushText()
        currentBulletLines.push(line.replace(/^([*\-•]|\d+\.)\s+/, ''))
      } else {
        flushBullets()
        currentTextLines.push(line)
      }
    }
    flushText()
    flushBullets()
  }

  return blocks
}

export function ThinkingDropdown({
  text,
  title: titleProp,
  defaultOpen = false,
  isOpen,
  onOpenChange,
  isStreaming = false,
  elapsedSeconds,
}: ThinkingDropdownProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen)
  const [isInlineExpanded, setIsInlineExpanded] = useState(false)
  const [viewMode, setViewMode] = useState<'formatted' | 'raw'>('formatted')
  const [showModal, setShowModal] = useState(false)
  const [copied, setCopied] = useState(false)
  const [modalCopied, setModalCopied] = useState(false)
  const [showScrollBottom, setShowScrollBottom] = useState(false)

  const open = isOpen !== undefined ? isOpen : internalOpen
  const scrollRef = useRef<HTMLDivElement>(null)
  const isAutoScrollRef = useRef(true)

  useEffect(() => {
    setInternalOpen(defaultOpen)
  }, [defaultOpen])

  // Auto-scroll to bottom while streaming if user hasn't scrolled up
  useEffect(() => {
    if (open && isStreaming && isAutoScrollRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [text, open, isStreaming])

  useEffect(() => {
    if (!showModal) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowModal(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [showModal])

  const handleToggle = () => {
    const next = !open
    setInternalOpen(next)
    onOpenChange?.(next)
  }

  const handleScroll = () => {
    if (!scrollRef.current) return
    const { scrollTop, scrollHeight, clientHeight } = scrollRef.current
    const isAtBottom = scrollHeight - scrollTop - clientHeight < 24
    isAutoScrollRef.current = isAtBottom
    setShowScrollBottom(!isAtBottom && !!isStreaming)
  }

  const scrollToBottom = () => {
    if (!scrollRef.current) return
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    isAutoScrollRef.current = true
    setShowScrollBottom(false)
  }

  const handleCopy = async (e: React.MouseEvent, isModal = false) => {
    e.stopPropagation()
    try {
      const copyText = text.replace(/<\/?think>/gi, '').trim()
      await navigator.clipboard.writeText(copyText)
      if (isModal) {
        setModalCopied(true)
        setTimeout(() => setModalCopied(false), 2000)
      } else {
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
      }
    } catch (err) {
      console.warn('Failed to copy thinking text:', err)
    }
  }

  const isReviewOutput = text.includes('### Review Output') || text.includes('## Review Report')
  const title = titleProp || (isReviewOutput ? 'Review Output & Commentary' : 'Thought Process')
  const wordCount = text
    ? text.replace(/<\/?think>/gi, '').trim().split(/\s+/).filter(Boolean).length
    : 0

  const parsedBlocks = parseThinkingBlocks(text)

  return (
    <div className="flex flex-col gap-0 self-start w-full mb-0 select-none">
      {/* Header bar */}
      <div className="flex items-center justify-between w-full py-0.5">
        <button
          type="button"
          onClick={handleToggle}
          className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)] font-sans hover:text-[var(--text-secondary)] transition-colors select-none py-0.5 w-fit cursor-pointer"
        >
          {open ? (
            <ChevronDown className="w-2.5 h-2.5" />
          ) : (
            <ChevronRight className="w-2.5 h-2.5" />
          )}

          {isStreaming ? (
            <div className="flex items-center gap-1.5 text-[var(--accent-brown)] font-medium">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--accent-brown)] opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--accent-brown)]" />
              </span>
              <span>Thinking…</span>
            </div>
          ) : (
            <span className="font-medium">{text ? title : 'Thinking'}</span>
          )}

          {typeof elapsedSeconds === 'number' && (
            <span
              className={`font-mono text-[9.5px] px-1.5 py-0.2 rounded-[4px] border ${
                isStreaming
                  ? 'bg-[var(--bg-elevated)] border-[var(--border-subtle)] text-[var(--accent-brown)]'
                  : 'text-[var(--text-muted)] border-transparent'
              }`}
            >
              <Clock className="w-2.5 h-2.5 inline mr-1 opacity-70" />
              {formatElapsed(elapsedSeconds)}
            </span>
          )}

          {!isStreaming && wordCount > 0 && (
            <span className="text-[9.5px] text-[var(--text-muted)] opacity-70 font-sans">
              ({wordCount.toLocaleString()} words)
            </span>
          )}
        </button>

        {open && text && (
          <div className="flex items-center gap-1 text-[9.5px] text-[var(--text-muted)] shrink-0">
            <button
              type="button"
              onClick={() => setViewMode(v => (v === 'formatted' ? 'raw' : 'formatted'))}
              className="px-1.5 py-0.5 rounded hover:bg-[var(--bg-elevated)] hover:text-[var(--text-secondary)] transition-colors cursor-pointer"
              title="Toggle between formatted and raw monospace view"
            >
              {viewMode === 'formatted' ? 'Raw' : 'Formatted'}
            </button>
            <button
              type="button"
              onClick={e => handleCopy(e, false)}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              title="Copy thinking trace"
            >
              {copied ? <Check className="w-2.5 h-2.5 text-emerald-500" /> : <Copy className="w-2.5 h-2.5" />}
            </button>
            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                setIsInlineExpanded(prev => !prev)
              }}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              title={isInlineExpanded ? 'Collapse height' : 'Expand height in panel'}
            >
              {isInlineExpanded ? (
                <Minimize2 className="w-2.5 h-2.5" />
              ) : (
                <Maximize2 className="w-2.5 h-2.5" />
              )}
            </button>
            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                setShowModal(true)
              }}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              title="Open full commentary in modal"
            >
              <ExternalLink className="w-2.5 h-2.5" />
            </button>
          </div>
        )}
      </div>

      {/* Content drawer */}
      {open && (
        <div className="relative w-full mt-1">
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className={`font-sans text-[11px] text-[var(--text-secondary)] leading-relaxed ${
              isInlineExpanded ? 'max-h-[500px]' : 'max-h-[170px]'
            } overflow-y-auto pl-3 pr-2 py-1.5 border-l-2 border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 rounded-r-[6px] select-text transition-all`}
          >
            {viewMode === 'raw' ? (
              <pre className="font-mono text-[10px] text-[var(--text-muted)] leading-relaxed whitespace-pre-wrap select-text">
                {text.replace(/<\/?think>/gi, '').trim()}
              </pre>
            ) : (
              <div className="flex flex-col gap-2 select-text">
                {parsedBlocks.map((block, idx) => {
                  if (block.type === 'divider') {
                    return <hr key={idx} className="border-[var(--border-subtle)] my-1" />
                  }
                  if (block.type === 'heading') {
                    return (
                      <div
                        key={idx}
                        className="text-[11px] font-semibold text-[var(--accent-brown)] mt-0.5 tracking-tight"
                      >
                        {block.content}
                      </div>
                    )
                  }
                  if (block.type === 'list' && block.items) {
                    return (
                      <ul key={idx} className="list-disc pl-3.5 space-y-1">
                        {block.items.map((item, lIdx) => (
                          <li key={lIdx} className="text-[10.5px] leading-relaxed">
                            {item}
                          </li>
                        ))}
                      </ul>
                    )
                  }
                  return (
                    <p key={idx} className="text-[10.5px] leading-relaxed text-[var(--text)]">
                      {block.content}
                    </p>
                  )
                })}
              </div>
            )}
          </div>

          {/* Jump to bottom button when user scrolled up during stream */}
          {showScrollBottom && (
            <button
              type="button"
              onClick={scrollToBottom}
              className="absolute bottom-2 right-3 flex items-center gap-1 px-2 py-0.5 bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-md rounded-full text-[9.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] transition-all cursor-pointer z-10"
            >
              <ArrowDown className="w-2.5 h-2.5" />
              <span>Bottom</span>
            </button>
          )}
        </div>
      )}

      {/* Full Commentary Reading Modal */}
      {showModal &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs select-text animate-fade-in"
            onClick={() => setShowModal(false)}
          >
            <div
              className="relative flex flex-col w-full max-w-3xl max-h-[85vh] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-xl shadow-2xl overflow-hidden animate-scale-in"
              onClick={e => e.stopPropagation()}
            >
              {/* Modal Header */}
              <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="text-[13px] font-semibold text-[var(--text-heading)]">
                    {title}
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)] font-mono bg-[var(--bg-hover)] px-2 py-0.5 rounded border border-[var(--border-subtle)]">
                    {wordCount.toLocaleString()} words · {text.length.toLocaleString()} chars
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={e => handleCopy(e, true)}
                    className="flex items-center gap-1.5 px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] rounded border border-[var(--border-subtle)] transition-colors cursor-pointer"
                    title="Copy all text"
                  >
                    {modalCopied ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                        <span className="text-emerald-500 font-medium">Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowModal(false)}
                    className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:bg-[var(--bg-hover)] rounded transition-colors cursor-pointer"
                    title="Close"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Modal Body */}
              <div className="flex-1 overflow-y-auto p-6 font-mono text-[12px] text-[var(--text)] leading-relaxed whitespace-pre-wrap select-text bg-[var(--bg-editor)]">
                {text}
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}
