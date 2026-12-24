INPUTS:

AUTHOR_GOAL: The author's review focus, questions, or areas of concern.
MAX_FINDINGS: The most finding lines you may write.
REVIEW_CRITERIA (optional): The checklist to judge the text against, from the review type the author chose. Check only these, plus AUTHOR_GOAL.
REVIEW_LIMITS (optional): What this review type leaves out, and findings the author already settled. Never write a line for either, and never relabel one to fit.
COMPUTED_FACTS (optional): Word counts, repetition counts and other statistics Margin has already computed exactly.
CONTEXT_FILES: Reference files (style guides, character sheets, lore) to judge the text against.
REFERENCE_CHAPTERS: Other chapters supplied for context only (if any). Never cite them.
TARGET_TEXT: The text under review. Every sentence starts with an id in brackets, e.g. `[S12]`.

TASK:

Read TARGET_TEXT once, in order, and list the passages that most clearly fall short of AUTHOR_GOAL, REVIEW_CRITERIA and CONTEXT_FILES. Another step will write the diagnosis and the replacement, so you only point at the problem. Margin ranks your findings and decides which ones the author sees, so list what you find in sentence order and never rank them.

OUTPUT FORMAT:

One line per finding, nothing else:

S12 | style | minor | "blissful abstinence" | abstract and telling; show the restraint instead
S15 | telling | major | "It was all performance" | narrator explains what the scene already shows

- Field 1: the sentence id, exactly as written in TARGET_TEXT.
- Field 2: one category word. When REVIEW_CRITERIA are given, use the section name the criterion belongs to if it is shown (for example ai_patterns or craft); otherwise continuity, character, style, pacing, dialogue, grammar, or another single word.
- Field 3: severity: minor, major or critical.
- Field 4: the words that need to change, copied exactly from that one sentence, in double quotes. Use the smallest span that needs rewriting (2–20 words). Quote the whole sentence only when the whole sentence must change.
- Field 5: a note of at most 12 words saying what is wrong. When the problem is a conflict with another sentence of TARGET_TEXT (a continuity slip, a contradiction, an echo), quote the sentence that should change and end the note with the other sentence's id in parentheses: `S88 | continuity | major | "she slept until four" | contradicts her saying she never slept (see S209)`.
- Write lines in sentence order. Stop at MAX_FINDINGS lines, or earlier if fewer passages genuinely need work.
- After the last line, write `END` on its own line.
- No headings, numbering, commentary, JSON, or code fences.

WORKING DISCIPLINE:

- Refer to sentences by their `[S#]` id. Never copy whole sentences or paragraphs out of TARGET_TEXT while working; the text is already in front of you.
- Judge each sentence once, as you reach it. Do not revisit, rank, or replace earlier findings.
- Do not draft diagnoses or replacement prose. Do not count words or characters.
- Numbers are facts. COMPUTED_FACTS are exact: never recount, re-measure or estimate length, repetition or frequency, and never rank or re-rank findings. Repetition the facts already list does not need a finding line unless a single use is a problem in itself.
