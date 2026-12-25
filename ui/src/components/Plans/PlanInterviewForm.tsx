import { Check, Send } from 'lucide-react'
import {
  answersMessage,
  interviewDraftPrefix,
  MAX_ANSWER_CHARS,
  questionAnswer,
  readAnswers,
  type InterviewAnswer,
  type InterviewQuestion,
  type PassageChoice,
} from '../../lib/planInterview'
import type { PlanThreadInfo } from '../../lib/planThreadApi'
import { planHarness, usePlanThreadStore } from '../../stores/planThreadStore'
import { useSettingsStore } from '../../stores/settingsStore'

const NO_ANSWER: InterviewAnswer = { option: null, text: '' }
const SEND_BUTTON = 'flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer'

const CHOICES: { id: PassageChoice; label: string }[] = [{ id: 'keep', label: 'Keep' }, { id: 'leave', label: 'Leave out' }, { id: 'ai', label: 'Let the AI decide' }]

/** The choices beside each passage. One left unmarked goes to the AI too, and clicking a choice again takes it back. */
function Passages({ passages, answer, onChange }: {
  passages: string[]
  answer: InterviewAnswer
  onChange: (answer: InterviewAnswer) => void
}) {
  const choose = (passage: string, choice: PassageChoice) => {
    const rest = Object.fromEntries(Object.entries(answer.choices ?? {}).filter(([p]) => p !== passage))
    onChange({ ...answer, choices: answer.choices?.[passage] === choice ? rest : { ...rest, [passage]: choice } })
  }
  return (
    <ul className="flex flex-col gap-1">
      {passages.map(passage => {
        const chosen = answer.choices?.[passage]
        return (
          <li key={passage} className="flex flex-col gap-1 px-2 py-1.5 rounded-[6px] border border-[var(--border-subtle)] text-[11px] leading-relaxed text-[var(--text)]">
            <span className={chosen === 'leave' ? 'text-[var(--text-muted)] line-through' : ''}>{passage}</span>
            <span role="group" aria-label={passage} className="flex items-center gap-1 flex-wrap">
              {CHOICES.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={chosen === id}
                  onClick={() => choose(passage, id)}
                  className={`flex items-center gap-1 px-1.5 py-px rounded border text-[10.5px] cursor-pointer transition-colors ${chosen === id
                    ? 'border-[var(--accent-brown)] bg-[var(--bg-hover)] text-[var(--text-heading)]'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-brown)]'}`}
                >
                  {chosen === id && <Check aria-hidden className="w-2.5 h-2.5 text-[var(--accent-brown)]" />}
                  {label}
                </button>
              ))}
            </span>
          </li>
        )
      })}
      <li className="text-[10.5px] text-[var(--text-muted)]">The AI decides about any you don't mark.</li>
    </ul>
  )
}

function Question({ index, question, answer, onChange }: {
  index: number
  question: InterviewQuestion
  answer: InterviewAnswer
  onChange: (answer: InterviewAnswer) => void
}) {
  const labelId = `plan-interview-label-${index}`
  return (
    <div role="group" aria-labelledby={labelId} data-testid={`plan-interview-question-${index}`} className="flex flex-col gap-1">
      <p id={labelId} className="text-[11.5px] leading-relaxed font-medium text-[var(--text-heading)]">{index + 1}. {question.question}</p>
      {question.why && <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">{question.why}</p>}
      {question.passages.length > 0 && <Passages passages={question.passages} answer={answer} onChange={onChange} />}
      {question.options.map(option => {
        const picked = answer.option === option
        return (
          <button
            key={option}
            type="button"
            aria-pressed={picked}
            onClick={() => onChange({ ...answer, option: picked ? null : option })}
            className={`flex items-start gap-1.5 text-left px-2 py-1 rounded-[6px] border text-[11px] leading-relaxed cursor-pointer transition-colors ${picked
              ? 'border-[var(--accent-brown)] bg-[var(--bg-hover)] text-[var(--text-heading)]'
              : 'border-[var(--border-subtle)] text-[var(--text)] hover:border-[var(--accent-brown)]'}`}
          >
            {picked && <Check aria-hidden className="w-3 h-3 mt-[3px] shrink-0 text-[var(--accent-brown)]" />}
            <span>{option}</span>
          </button>
        )
      })}
      <textarea
        rows={answer.text ? 3 : 1}
        maxLength={MAX_ANSWER_CHARS}
        aria-label={`Your own answer to question ${index + 1}`}
        value={answer.text}
        onChange={e => onChange({ ...answer, text: e.target.value })}
        placeholder={question.passages.length > 0 ? 'Anything else to keep or leave out…' : answer.option ? 'Add to this…' : question.options.length > 0 ? 'Or in your own words…' : 'Your answer…'}
        className="w-full resize-y px-2 py-1 rounded-[6px] border border-[var(--border-subtle)] focus:border-[var(--text-muted)] bg-transparent text-[11px] leading-relaxed text-[var(--text-heading)] placeholder:text-[var(--text-muted)] outline-none"
      />
    </div>
  )
}

/** The interview's latest questions. Unsent answers are kept, and stay when sending them fails. */
export function PlanInterviewForm({ info, turn, questions }: { info: PlanThreadInfo; turn: number; questions: InterviewQuestion[] }) {
  const draftKey = `${interviewDraftPrefix(info.id)}${turn}`
  const draft = usePlanThreadStore(s => s.drafts[draftKey])
  const setDraft = usePlanThreadStore(s => s.setDraft)
  const sendTurn = usePlanThreadStore(s => s.sendTurn)
  const hasHelper = useSettingsStore(s => planHarness(s.settings?.default_harness) !== null)
  const answers = readAnswers(draft)
  const answered = questions.filter((q, i) => questionAnswer(q, answers[i])).length

  const send = async (finish: boolean) => {
    const sent = await sendTurn(info.id, answersMessage(questions, answers, finish), 'answers')
    // A stopped or cut short turn may not have recorded them
    if (sent && usePlanThreadStore.getState().live[info.id]?.turns.at(-1)?.status === 'ok') setDraft(draftKey, '')
  }

  return (
    <div data-testid="plan-interview" className="flex flex-col gap-3 p-2.5 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
      {questions.map((question, i) => (
        <Question
          key={i}
          index={i}
          question={question}
          answer={answers[i] ?? NO_ANSWER}
          onChange={answer => setDraft(draftKey, JSON.stringify({ ...answers, [i]: answer }))}
        />
      ))}
      {!hasHelper && (
        <p data-testid="plan-interview-needs-helper" className="text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
          Interviews need an agent helper, so these can't be sent to an endpoint. Your answers are kept until you switch back.
        </p>
      )}
      <div className="flex items-center justify-end gap-1 flex-wrap">
        <span data-testid="plan-interview-count" className="mr-auto text-[10.5px] text-[var(--text-muted)]">{answered} of {questions.length} answered</span>
        <button
          type="button"
          data-testid="plan-interview-finish"
          disabled={answered === 0 || !hasHelper}
          onClick={() => void send(true)}
          title="Send these answers and get no more questions"
          className={`${SEND_BUTTON} border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--accent-brown)]`}
        >
          Send and finish
        </button>
        <button
          type="button"
          data-testid="plan-interview-send"
          disabled={answered === 0 || !hasHelper}
          onClick={() => void send(false)}
          title="Send these answers. Unanswered questions are skipped, and more may follow."
          className={`${SEND_BUTTON} bg-[var(--text-accent)] text-[var(--text-inverse)] font-medium`}
        >
          <Send className="w-2.5 h-2.5" />
          Send answers
        </button>
      </div>
    </div>
  )
}
