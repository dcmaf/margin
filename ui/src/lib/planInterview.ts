import { isRecord, readArray, readString, readStringArray } from './reviewJson'
import type { ThreadTurn } from './reviewThreadApi'

/** The plan interview: questions an agent ends its reply with (prompts/plan-interview.md), and the author's answers. */

export const INTERVIEW_REQUEST = 'Interview me about this plan.'
export const FINISH_REQUEST = "That's enough questions. Finish the interview."
export const MAX_ANSWER_CHARS = 1500
const MAX_QUESTIONS = 8
const MAX_OPTIONS = 5
const MAX_PASSAGES = 12

export interface InterviewQuestion {
  question: string
  why: string
  options: string[]
  /** Passages of an earlier draft to keep or leave out, asked instead of offering options */
  passages: string[]
}

export type PassageChoice = 'keep' | 'leave' | 'ai'

export interface InterviewAnswer {
  /** The suggested answer that was picked, or null */
  option: string | null
  /** The author's own words, alone or added to the option */
  text: string
  /** What the author marked; a passage without a choice is left to the AI, like one marked `ai` */
  choices?: Record<string, PassageChoice>
}

const BLOCK = /```margin-interview[^\n]*\n([\s\S]*?)```/
const OPEN_BLOCK = /\n?```margin-[\s\S]*$/

function questionFrom(raw: unknown): InterviewQuestion | null {
  if (!isRecord(raw)) return null
  const question = readString(raw.question).trim()
  if (!question) return null
  const lines = (value: unknown, most: number) => [...new Set(readStringArray(value).map(o => o.trim()).filter(Boolean))].slice(0, most)
  const passages = lines(raw.passages, MAX_PASSAGES)
  return { question, why: readString(raw.why).trim(), options: passages.length > 0 ? [] : lines(raw.options, MAX_OPTIONS), passages }
}

/** A reply's text and its questions. A block that can't be read stays in the text, so nothing asked is lost. */
export function parseInterview(reply: string): { text: string; questions: InterviewQuestion[] } {
  const match = BLOCK.exec(reply)
  if (!match) return { text: reply, questions: [] }
  let data: unknown
  try {
    data = JSON.parse(match[1])
  } catch (err) {
    console.warn('[plans] unreadable interview questions', err)
    return { text: reply, questions: [] }
  }
  const list = isRecord(data) ? readArray(data.questions) : []
  const questions = list.map(questionFrom).filter((q): q is InterviewQuestion => q !== null).slice(0, MAX_QUESTIONS)
  if (questions.length === 0) return { text: reply, questions }
  return { text: reply.replace(match[0], '').trim(), questions }
}

/** The reply so far without the questions block, which is raw JSON while it streams in. */
export function hideInterviewBlock(streamed: string): string {
  return streamed.replace(BLOCK, '').replace(OPEN_BLOCK, '')
}

/**
 * The latest questions, until they are answered. They may come in any turn, as the author can also reply in the
 * message box. Answers count only once their turn finished, so a stopped or failed one leaves the form to send again.
 */
export function openInterview(turns: ThreadTurn[]): { turn: number; questions: InterviewQuestion[] } | null {
  for (const turn of [...turns].reverse()) {
    const { questions } = parseInterview(turn.reply)
    if (questions.length > 0) return { turn: turn.turn, questions }
    if (turn.mode === 'answers' && turn.status === 'ok') return null
  }
  return null
}

export function answerText(answer: InterviewAnswer | undefined): string {
  const option = answer?.option ?? ''
  const text = answer?.text.trim() ?? ''
  if (!option || !text) return option || text
  return `${option}${/[.!?…]$/.test(option) ? '' : '.'} ${text}`
}

/** The passages to keep, leave out and decide about as lists, then the author's own words; empty when nothing was marked. */
function passagesText(passages: string[], answer: InterviewAnswer | undefined): string {
  const chosen = (choice: PassageChoice) => passages.filter(p => (answer?.choices?.[p] ?? 'ai') === choice).map(p => `- ${p}`)
  const text = answer?.text.trim() ?? ''
  const marked = passages.some(p => answer?.choices?.[p])
  const lists: [string, string[]][] = [['Keep', chosen('keep')], ['Leave out', chosen('leave')], ['You decide', chosen('ai')]]
  const parts = marked || text ? lists.filter(([, lines]) => lines.length > 0).map(([title, lines]) => `${title}:\n${lines.join('\n')}`) : []
  return [...parts, ...(text ? [text] : [])].join('\n')
}

export function questionAnswer(question: InterviewQuestion, answer: InterviewAnswer | undefined): string {
  return question.passages.length > 0 ? passagesText(question.passages, answer) : answerText(answer)
}

/** The answers as the author's message, with each question so it reads on its own. */
export function answersMessage(questions: InterviewQuestion[], answers: Record<number, InterviewAnswer>, finish: boolean): string {
  const lines = questions.map((q, i) => `${i + 1}. ${q.question}\n${questionAnswer(q, answers[i]) || '(skipped)'}`)
  return [...lines, ...(finish ? [FINISH_REQUEST] : [])].join('\n\n')
}

// Unsent answers are kept with the unsent messages, under a key of their own

export const interviewDraftPrefix = (threadId: string) => `${threadId}#interview-`

function readChoices(raw: Record<string, unknown>): Record<string, PassageChoice> {
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, PassageChoice] => ['keep', 'leave', 'ai'].includes(String(e[1]))))
}

export function readAnswers(draft: string | undefined): Record<number, InterviewAnswer> {
  if (!draft) return {}
  try {
    const raw: unknown = JSON.parse(draft)
    if (!isRecord(raw)) return {}
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, Record<string, unknown>] => isRecord(e[1]))
      .map(([i, a]) => [Number(i), {
        option: readString(a.option) || null, text: readString(a.text), ...(isRecord(a.choices) ? { choices: readChoices(a.choices) } : {}),
      }]))
  } catch (err) {
    console.warn('[plans] unreadable saved interview answers', err)
    return {}
  }
}
