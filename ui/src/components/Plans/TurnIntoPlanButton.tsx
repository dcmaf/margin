import { useState } from 'react'
import { NotebookPen } from 'lucide-react'
import { usePlanThreadStore } from '../../stores/planThreadStore'
import { CreatePlanModal } from '../CreatePlanModal'

const FROM_CHAT_DRAFT = 'Put what we settled in the earlier chat into this plan, and list what is still open.'

/** Starts a plan from the chat on screen; `chatText` is read when the plan is made. */
export function TurnIntoPlanButton({ chatText }: { chatText: () => string }) {
  const [creating, setCreating] = useState(false)
  const startThread = usePlanThreadStore(s => s.startThread)
  const setPlansOpen = usePlanThreadStore(s => s.setPlansOpen)
  return (
    <>
      <button
        type="button"
        data-testid="chat-to-plan"
        onClick={() => setCreating(true)}
        title="Make a plan and continue this conversation there"
        className="self-start flex items-center gap-1 px-2 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)] cursor-pointer select-none"
      >
        <NotebookPen className="w-2.5 h-2.5 text-[var(--accent-brown)]" />
        Turn into a plan
      </button>
      {creating && (
        <CreatePlanModal
          onClose={() => setCreating(false)}
          onCreated={path => {
            const chat = chatText()
            setCreating(false)
            setPlansOpen(true)
            void startThread(path, { chat, draft: FROM_CHAT_DRAFT })
          }}
        />
      )}
    </>
  )
}
