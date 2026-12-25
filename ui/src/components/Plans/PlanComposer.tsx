import { useCallback, useRef } from 'react'
import { FileText, MessagesSquare, NotebookPen, Quote, Send, Square, X } from 'lucide-react'
import { useInputHeight } from '../../hooks/useInputHeight'
import type { PlanMode, PlanThreadInfo } from '../../lib/planThreadApi'
import type { ThreadState } from '../../lib/threadState'
import { useEditorStore } from '../../stores/editorStore'
import { planHarness, usePlanThreadStore } from '../../stores/planThreadStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { InputResizeHandle } from '../InputResizeHandle'
import { SelectionQuote } from '../threads/ThreadParts'
import { DraftChapterButtons } from './DraftChapterButtons'

const INPUT_HEIGHT_KEY = 'margin-plan-input-height'
const DEFAULT_UPDATE = "Update the plan with what we've settled so far."

/** The text going with the next message, or an offer to add what is selected in the document. */
function QuotedText({ id }: { id: string }) {
  const quoted = usePlanThreadStore(s => s.selections[id] ?? null)
  const setSelection = usePlanThreadStore(s => s.setSelection)
  const selected = useEditorStore(s => s.pendingEditSelection?.text || s.selectedText)
  if (quoted) {
    return (
      <div data-testid="plan-selection-chip" className="flex items-start gap-1">
        <div className="flex-1 min-w-0"><SelectionQuote text={quoted} /></div>
        <button type="button" aria-label="Remove quoted text" onClick={() => setSelection(id, null)} className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
          <X className="w-3 h-3" />
        </button>
      </div>
    )
  }
  if (!selected.trim()) return null
  return (
    <button
      type="button"
      data-testid="plan-quote-selection"
      onClick={() => setSelection(id, selected)}
      title="Send the text selected in the document with this message"
      className="self-start max-w-full flex items-center gap-1 px-1.5 py-0.5 rounded border border-dashed border-[var(--border)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] cursor-pointer"
    >
      <Quote className="w-2.5 h-2.5 shrink-0" />
      <span className="truncate">Add selected text: {selected.trim().slice(0, 60)}</span>
    </button>
  )
}

/** The review letter that the next message takes into the plan. */
function LetterChip({ id, chapter, busy }: { id: string; chapter: string; busy: boolean }) {
  const setLetter = usePlanThreadStore(s => s.setLetter)
  return (
    <div data-testid="plan-letter-chip" className="flex items-start gap-1.5 px-2 py-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg)] text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
      <FileText className="w-3 h-3 shrink-0 mt-0.5 text-[var(--accent-brown)]" />
      <span className="flex-1 min-w-0 break-words">
        <span className="font-medium text-[var(--text-heading)]">Review letter on {chapter.split('/').pop()?.replace(/\.md$/i, '')}.</span>{' '}
        Add anything you want changed, such as the length or where to split it, or choose Revise plan as it is.
      </span>
      <button type="button" disabled={busy} aria-label="Leave the letter out" onClick={() => setLetter(id, null)} className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-40">
        <X className="w-3 h-3" />
      </button>
    </div>
  )
}

function StopButton({ onStop }: { onStop: () => void }) {
  return (
    <button type="button" data-testid="plan-stop" onClick={onStop} className="self-start flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--bg-hover)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--danger)] cursor-pointer">
      <Square className="w-2.5 h-2.5" />
      Stop
    </button>
  )
}

/** Message box of a planning thread. "Keep the plan updated" decides whether a message may change files. */
export function PlanComposer({ info, thread }: { info: PlanThreadInfo; thread: ThreadState }) {
  const { id, keepUpdated } = info
  const draft = usePlanThreadStore(s => s.drafts[id] ?? '')
  const letter = usePlanThreadStore(s => s.letters[id])
  const setDraft = usePlanThreadStore(s => s.setDraft)
  const updateThread = usePlanThreadStore(s => s.updateThread)
  const sendTurn = usePlanThreadStore(s => s.sendTurn)
  const stopTurn = usePlanThreadStore(s => s.stopTurn)
  const hasHelper = useSettingsStore(s => planHarness(s.settings?.default_harness) !== null)
  const hasEndpoint = useSettingsStore(s => Boolean(s.settings?.active_endpoint))
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const measure = useCallback(() => inputRef.current?.offsetHeight ?? 56, [])
  const inputSize = useInputHeight(INPUT_HEIGHT_KEY, measure)
  const busy = thread.running || info.running

  const send = (text: string, mode: PlanMode) => {
    if (!text.trim() || busy || !hasHelper) return
    setDraft(id, '')
    void sendTurn(id, text, mode)
  }

  /** Interview, Revise and Draft take what is in the message box along as a note. */
  const sendWithNote = async (mode: 'interview' | 'revise' | 'draft' | 'redraft', chapter?: string) => {
    if (busy) return
    const note = draft
    setDraft(id, '')
    const ok = await sendTurn(id, note, mode, chapter)
    // A refused turn (a draft with an empty outline, say) gives the note back unless something new was typed
    if (!ok && note && !usePlanThreadStore.getState().drafts[id]) setDraft(id, note)
  }

  const submit = () => {
    if (letter) void sendWithNote('revise')
    else send(draft, keepUpdated ? 'update' : 'discuss')
  }

  if (!hasHelper) {
    return (
      <div className="shrink-0 flex flex-col gap-1.5">
      <p data-testid="plan-needs-helper" className="px-2.5 py-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px] leading-relaxed text-[var(--text-secondary)]">
        Planning conversations and interviews need an agent helper, such as Claude Code or Codex. Choose one in the Chat tab's model menu.
        {hasEndpoint && ' Your endpoint can still draft a chapter from its plan, one beat of the Outline at a time. A new version of a chapter that already has text needs an agent helper too.'}
        {letter && ' The review letter stays attached until you choose one.'}
        {draft && ' Your unsent message is kept.'}
      </p>
      {busy ? <StopButton onStop={() => void stopTurn(id)} /> : hasEndpoint && (
        <div className="flex items-center gap-1 flex-wrap">
          <DraftChapterButtons docs={info.docs} disabled={busy} onDraft={(chapter, mode) => void sendTurn(id, '', mode, chapter)} />
        </div>
      )}
      </div>
    )
  }

  return (
    <div data-testid="plan-composer" className="relative shrink-0 flex flex-col gap-1.5 p-2 rounded-[10px] border border-[var(--border-subtle)] focus-within:border-[var(--text-muted)] bg-[var(--bg-elevated)] transition-colors">
      <InputResizeHandle testId="plan-input-resize" onPointerDown={inputSize.startDrag} onReset={inputSize.reset} />
      {letter && <LetterChip id={id} chapter={letter.chapter} busy={busy} />}
      <QuotedText id={id} />
      <textarea
        ref={inputRef}
        data-testid="plan-input"
        aria-label="Message about this plan"
        rows={3}
        style={inputSize.height !== null ? { height: inputSize.height } : undefined}
        value={draft}
        onChange={e => setDraft(id, e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            submit()
          }
        }}
        placeholder={letter ? 'A note to go with the letter (optional)…' : 'Talk the plan through…'}
        className="w-full resize-none bg-transparent text-[12px] leading-relaxed text-[var(--text-heading)] placeholder:text-[var(--text-muted)] outline-none select-text overflow-y-auto"
      />
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <label
          className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-secondary)] cursor-pointer"
          title="On: what you settle is written into the plan straight away, and you can reject any change. Off: messages change nothing until you choose Update plan."
        >
          <input
            type="checkbox"
            data-testid="plan-keep-updated"
            checked={keepUpdated}
            disabled={busy}
            onChange={e => void updateThread(id, { keepUpdated: e.target.checked })}
            className="accent-[var(--accent-brown)]"
          />
          Keep the plan updated
        </label>
        <span className="flex items-center justify-end gap-1 flex-wrap ml-auto">
          {!busy && !letter && info.docs.length > 0 && (
            <button
              type="button"
              data-testid="plan-interview-start"
              onClick={() => void sendWithNote('interview')}
              title="Get questions about what the plan leaves open, with answers to pick from. Anything in the message box is sent as a note, such as what to ask about."
              className="flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] cursor-pointer"
            >
              <MessagesSquare className="w-2.5 h-2.5 text-[var(--accent-brown)]" />
              Interview me
            </button>
          )}
          {!busy && !letter && <DraftChapterButtons docs={info.docs} disabled={busy} again onDraft={(chapter, mode) => void sendWithNote(mode, chapter)} />}
          {!keepUpdated && !busy && !letter && (
            <button
              type="button"
              data-testid="plan-update"
              onClick={() => send(draft.trim() ? draft : DEFAULT_UPDATE, 'update')}
              title="Write what you have settled into the plan"
              className="flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] cursor-pointer"
            >
              <NotebookPen className="w-2.5 h-2.5 text-[var(--accent-brown)]" />
              Update plan
            </button>
          )}
          {busy ? (
            <StopButton onStop={() => void stopTurn(id)} />
          ) : (
            <button
              type="button"
              data-testid="plan-send"
              disabled={!letter && !draft.trim()}
              onClick={submit}
              title={letter ? 'Take the letter into the plan. You can accept or reject each change.' : 'Send (Enter)'}
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--text-accent)] text-[var(--text-inverse)] text-[10.5px] font-medium disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <Send className="w-2.5 h-2.5" />
              {letter ? 'Revise plan' : 'Send'}
            </button>
          )}
        </span>
      </div>
    </div>
  )
}
