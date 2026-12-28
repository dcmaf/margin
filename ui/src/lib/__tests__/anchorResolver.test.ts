import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { resolveAnchorInContext, resolveIssueAnchor, stripMarkdownFormatting } from '../anchorResolver'

describe('anchorResolver (4-Tier Matching Engine)', () => {
  let editor: Editor

  beforeEach(() => {
    editor = new Editor({
      extensions: [StarterKit, Markdown.configure({ html: false })],
      content: `The clock in the hall struck nine times. Elena entered the room slowly.

She looked at Miller with hesitation. "I arrived at nine sharp," she said calmly.

Miller did not answer immediately. The clock in the hall struck nine times. It happened again later.`,
    })
  })

  afterEach(() => {
    editor.destroy()
  })

  it('Tier 1: resolves exact compound match (prefix + quote + suffix)', () => {
    const prefix = 'hesitation. "'
    const quote = 'I arrived at nine sharp,'
    const suffix = '" she said'

    const match = resolveIssueAnchor(editor, prefix, quote, suffix)
    expect(match).not.toBeNull()
    if (match) {
      const matchedText = editor.state.doc.textBetween(match.from, match.to)
      expect(matchedText).toBe(quote)
    }
  })

  it('Tier 2: resolves unique quote match without prefix or suffix', () => {
    const quote = 'Miller did not answer immediately.'
    const match = resolveIssueAnchor(editor, '', quote, '')
    expect(match).not.toBeNull()
    if (match) {
      const matchedText = editor.state.doc.textBetween(match.from, match.to)
      expect(matchedText).toBe(quote)
    }
  })

  it('Tier 3: resolves ambiguous quote using prefix candidate matching', () => {
    // "The clock in the hall struck nine times." appears in paragraph 1 and paragraph 3
    const quote = 'The clock in the hall struck nine times.'
    const prefix = 'immediately. ' // appears before the second occurrence

    const match = resolveIssueAnchor(editor, prefix, quote, '')
    expect(match).not.toBeNull()
    if (match) {
      const matchedText = editor.state.doc.textBetween(match.from, match.to)
      expect(matchedText).toBe(quote)
      // The match should be near the end of the document (paragraph 3)
      expect(match.from).toBeGreaterThan(100)
    }
  })

  it('Tier 4: resolves ambiguous quote using suffix candidate matching', () => {
    // "The clock in the hall struck nine times." appears twice
    const quote = 'The clock in the hall struck nine times.'
    const suffix = ' It happened' // appears after the second occurrence

    const match = resolveIssueAnchor(editor, '', quote, suffix)
    expect(match).not.toBeNull()
    if (match) {
      const matchedText = editor.state.doc.textBetween(match.from, match.to)
      expect(matchedText).toBe(quote)
      expect(match.from).toBeGreaterThan(100)
    }
  })

  it('Normalizes CRLF and LF newlines seamlessly', () => {
    const quote = 'I arrived at nine sharp,'
    const prefix = 'She looked at Miller with hesitation.\r\n"'
    const suffix = '" she said calmly.'

    const match = resolveIssueAnchor(editor, prefix, quote, suffix)
    expect(match).not.toBeNull()
    if (match) {
      expect(editor.state.doc.textBetween(match.from, match.to)).toBe(quote)
    }
  })

  it('Returns null safely for non-existent quotes', () => {
    const match = resolveIssueAnchor(editor, 'prefix', 'This text does not exist anywhere.', 'suffix')
    expect(match).toBeNull()
  })

  it('Returns null safely when quote is empty', () => {
    const match = resolveIssueAnchor(editor, 'prefix', '', 'suffix')
    expect(match).toBeNull()
  })

  it('Matches curly/smart quotes in document against straight quotes in quote/prefix', () => {
    const curlyEditor = new Editor({
      extensions: [StarterKit, Markdown.configure({ html: false })],
      content: 'Elena entered the room slowly. She said, “I arrived at nine sharp.” Miller frowned.',
    })

    const prefix = 'She said, "'
    const quote = 'I arrived at nine sharp.'
    const suffix = '" Miller'

    const match = resolveIssueAnchor(curlyEditor, prefix, quote, suffix)
    expect(match).not.toBeNull()
    if (match) {
      const matched = curlyEditor.state.doc.textBetween(match.from, match.to)
      expect(matched).toBe('I arrived at nine sharp.')
      // Ensure prefix is NOT included in the range
      expect(matched).not.toContain('She said')
    }
    curlyEditor.destroy()
  })

  it('Ensures prefix is never included in matched anchor range', () => {
    const prefix = 'hesitation. "'
    const quote = 'I arrived at nine sharp,'
    const suffix = '" she said'

    const match = resolveIssueAnchor(editor, prefix, quote, suffix)
    expect(match).not.toBeNull()
    if (match) {
      const matchedText = editor.state.doc.textBetween(match.from, match.to)
      expect(matchedText).toBe(quote)
      expect(matchedText).not.toContain('hesitation')
      expect(matchedText).not.toContain(prefix)
    }
  })

  it('Resolves italic quote surrounded by asterisks in markdown (*quote*) against ProseMirror document text', () => {
    const mdEditor = new Editor({
      extensions: [StarterKit, Markdown.configure({ html: false })],
      content: 'He looked at her and said, *I will never forget this.* Then he walked away.',
    })

    // In the review response, the quote has asterisks from markdown italics: *I will never forget this.*
    const match = resolveIssueAnchor(mdEditor, 'said, ', '*I will never forget this.*', ' Then')
    expect(match).not.toBeNull()
    if (match) {
      const text = mdEditor.state.doc.textBetween(match.from, match.to)
      expect(text).toBe('I will never forget this.')
    }
    mdEditor.destroy()
  })

  it('Resolves italic quote when asterisks leak into prefix and suffix boundaries', () => {
    const mdEditor = new Editor({
      extensions: [StarterKit, Markdown.configure({ html: false })],
      content: 'She whispered, *keep this secret*, before leaving.',
    })

    // Boundary asterisks split across prefix / suffix
    const match = resolveIssueAnchor(mdEditor, 'whispered, *', 'keep this secret*', ' before')
    expect(match).not.toBeNull()
    if (match) {
      const text = mdEditor.state.doc.textBetween(match.from, match.to)
      expect(text).toBe('keep this secret')
    }
    mdEditor.destroy()
  })

  it('Resolves bold and code markdown quotes against document text', () => {
    const mdEditor = new Editor({
      extensions: [StarterKit, Markdown.configure({ html: false })],
      content: 'Take note of **bold action** and `console.log` in the file.',
    })

    const boldMatch = resolveIssueAnchor(mdEditor, 'note of ', '**bold action**', ' and')
    expect(boldMatch).not.toBeNull()
    if (boldMatch) {
      expect(mdEditor.state.doc.textBetween(boldMatch.from, boldMatch.to)).toBe('bold action')
    }

    const codeMatch = resolveIssueAnchor(mdEditor, 'and ', '`console.log`', ' in')
    expect(codeMatch).not.toBeNull()
    if (codeMatch) {
      expect(mdEditor.state.doc.textBetween(codeMatch.from, codeMatch.to)).toBe('console.log')
    }
    mdEditor.destroy()
  })

  it('stripMarkdownFormatting strips various markdown formatting delimiters cleanly', () => {
    expect(stripMarkdownFormatting('*italic text*')).toBe('italic text')
    expect(stripMarkdownFormatting('_italic text_')).toBe('italic text')
    expect(stripMarkdownFormatting('**bold text**')).toBe('bold text')
    expect(stripMarkdownFormatting('__bold text__')).toBe('bold text')
    expect(stripMarkdownFormatting('***bold italic***')).toBe('bold italic')
    expect(stripMarkdownFormatting('~~strike~~')).toBe('strike')
    expect(stripMarkdownFormatting('`inline code`')).toBe('inline code')
    expect(stripMarkdownFormatting('[chapter 1](chapter-1.md)')).toBe('chapter 1')
    expect(stripMarkdownFormatting('*unclosed leading')).toBe('unclosed leading')
    expect(stripMarkdownFormatting('unclosed trailing*')).toBe('unclosed trailing')
  })
})

describe('resolveAnchorInContext', () => {
  const docText = (e: Editor, r: { from: number; to: number } | null) => (r ? e.state.doc.textBetween(r.from, r.to) : null)

  it('finds an occurrence beside its own words', () => {
    const e = new Editor({ extensions: [StarterKit], content: '<p>The lamp turned. Ada lit a lamp again.</p>' })
    const r = resolveAnchorInContext(e, 'Ada lit a ', 'lamp', ' again')
    expect(docText(e, r)).toBe('lamp')
    expect(e.state.doc.textBetween(r!.from - 6, r!.from)).toBe('lit a ')
    e.destroy()
  })

  it('refuses another occurrence of the same word once its own was rewritten', () => {
    const e = new Editor({ extensions: [StarterKit], content: '<p>The light turned. Ada lit a lamp again.</p>' })
    // The plain resolver falls back to the only "lamp" left, which is a different occurrence
    expect(docText(e, resolveIssueAnchor(e, 'The ', 'lamp', ' turned above'))).toBe('lamp')
    expect(resolveAnchorInContext(e, 'The ', 'lamp', ' turned above')).toBeNull()
    e.destroy()
  })

  it('does not take a lone quote mark as its context (a rewritten line of dialogue)', () => {
    // "I didn't sleep," became "I was up all night,"; the occurrence's prefix is just the opening
    // quote mark, which also sits before a kept "I didn't care", so it must not move there
    const e = new Editor({
      extensions: [StarterKit],
      content: `<p>"I didn't care that he was watching."</p><p>"I was up all night," Ada said.</p>`,
    })
    expect(resolveAnchorInContext(e, '"', "I didn't", ' sleep," Ada said.')).toBeNull()
    expect(docText(e, resolveAnchorInContext(e, '"', "I didn't", ' care that he'))).toBe("I didn't")
    e.destroy()
  })

  it('accepts a match when only one side of the context still fits', () => {
    const e = new Editor({ extensions: [StarterKit], content: '<p>Then Ada lit a lamp quickly.</p>' })
    expect(docText(e, resolveAnchorInContext(e, 'Ada lit a ', 'lamp', ' again'))).toBe('lamp')
    e.destroy()
  })
})

describe('quotes that end or start partway through italics', () => {
  const open = (content: string) => new Editor({ extensions: [StarterKit, Markdown.configure({ html: false })], content })
  const found = (e: Editor, prefix: string, quote: string, suffix = '') => {
    const r = resolveIssueAnchor(e, prefix, quote, suffix)
    return r && e.state.doc.textBetween(r.from, r.to)
  }

  it('finds a quote whose closing or opening marker was left outside it', () => {
    const e = open('"Oh. Oh *no*. Nora!"\n\nIt was *far too late* now.\n\nShe was **so very** tired.')
    expect(found(e, '"', 'Oh. Oh *no')).toBe('Oh. Oh no')
    expect(found(e, 'too ', 'late* now')).toBe('late now')
    expect(found(e, '', 'was **so')).toBe('was so')
    e.destroy()
  })

  it('leaves asterisks and underscores that mark nothing', () => {
    expect(stripMarkdownFormatting('5 * 3 is snake_case')).toBe('5 * 3 is snake_case')
  })
})
