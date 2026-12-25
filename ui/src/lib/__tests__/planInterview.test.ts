import { describe, expect, it, vi } from 'vitest'
import { answersMessage, answerText, hideInterviewBlock, openInterview, parseInterview, readAnswers } from '../planInterview'
import type { ThreadTurn } from '../reviewThreadApi'

const block = (body: string) => `Two gaps.\n\n\`\`\`margin-interview\n${body}\n\`\`\``
const REPLY = block('{"questions":[{"question":"What does she want?","why":"Sets the tone.","options":["Truth","Truth",""," Escape "]},{"why":"no question"}]}')
const QUESTION = { question: 'What does she want?', why: 'Sets the tone.', options: ['Truth', 'Escape'], passages: [] }
const turn = (n: number, mode: string, reply: string, status = 'ok') => ({ turn: n, mode, reply, status }) as unknown as ThreadTurn

describe('planInterview', () => {
  it('separates the questions from the reply and drops unusable ones', () => {
    expect(parseInterview(REPLY)).toEqual({ text: 'Two gaps.', questions: [QUESTION] })
    expect(parseInterview('Just talk.')).toEqual({ text: 'Just talk.', questions: [] })
  })

  it('leaves questions it cannot read in the reply', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broken = block('{"questions": [')
    expect(parseInterview(broken)).toEqual({ text: broken, questions: [] })
    vi.restoreAllMocks()
  })

  it('hides the block while it streams in', () => {
    expect(hideInterviewBlock('Two gaps.\n\n```margin-interview\n{"ques')).toBe('Two gaps.\n')
    expect(hideInterviewBlock('```js\ncode')).toBe('```js\ncode')
  })

  it('keeps the latest questions open until answers get through', () => {
    const asked = turn(1, 'interview', REPLY)
    expect(openInterview([asked, turn(2, 'update', 'An aside.')])?.turn).toBe(1)
    for (const status of ['failed', 'stopped', 'cut_short', 'watchdog']) {
      expect(openInterview([asked, turn(2, 'answers', 'Half a', status)])?.turn).toBe(1)
    }
    expect(openInterview([asked, turn(2, 'update', REPLY)])?.turn, 'answered in the message box').toBe(2)
    expect(openInterview([asked, turn(2, 'answers', REPLY)])?.turn).toBe(2)
    expect(openInterview([asked, turn(2, 'answers', 'All settled.')])).toBeNull()
  })

  it('writes the answers with their questions, and marks skipped ones', () => {
    expect(answerText({ option: 'Truth.', text: ' Even if it hurts ' })).toBe('Truth. Even if it hurts')
    expect(answerText({ option: null, text: 'She says wait... then goes' })).toBe('She says wait... then goes')
    const text = answersMessage([QUESTION, { ...QUESTION, question: 'Who knows?' }], { 0: { option: 'Escape', text: '' } }, true)
    expect(text).toBe("1. What does she want?\nEscape\n\n2. Who knows?\n(skipped)\n\nThat's enough questions. Finish the interview.")
  })

  it('asks about passages of an earlier draft, and sends what to keep, leave out and decide', () => {
    const { questions } = parseInterview(block('{"questions":[{"question":"What stays?","passages":["The bell","The bell","The gull","The rope"],"options":["x"]}]}'))
    expect(questions).toEqual([{ question: 'What stays?', why: '', options: [], passages: ['The bell', 'The gull', 'The rope'] }])
    const choices = { 'The bell': 'keep', 'The gull': 'leave' } as const
    expect(answersMessage(questions, { 0: { option: null, text: 'And the lamp.', choices } }, false))
      .toBe('1. What stays?\nKeep:\n- The bell\nLeave out:\n- The gull\nYou decide:\n- The rope\nAnd the lamp.')
    expect(answersMessage(questions, { 0: { option: null, text: '', choices: {} } }, false)).toContain('(skipped)')
    const toAi = { 0: { option: null, text: '', choices: { 'The rope': 'ai' } } } as const
    expect(answersMessage(questions, readAnswers(JSON.stringify(toAi)), false)).toContain('You decide:\n- The bell\n- The gull\n- The rope')
    const saved = { 0: { option: null, text: '', choices: { ...choices, 'The rope': 'maybe' } } }
    expect(readAnswers(JSON.stringify(saved))[0].choices).toEqual(choices)
  })

  it('reads saved answers back, and starts over when they are damaged', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const saved = { 1: { option: null, text: 'Tom' } }
    expect(readAnswers(JSON.stringify(saved))).toEqual(saved)
    expect(readAnswers('{"0":')).toEqual({})
    expect(readAnswers(undefined)).toEqual({})
    vi.restoreAllMocks()
  })
})
