INPUTS:

AUTHOR_GOAL: The author's review focus, questions, or areas of concern.
MAX_FINDINGS: The most finding lines you may write.
CONTEXT_FILES: Reference files (style guides, character sheets, lore) to judge the text against.
REFERENCE_CHAPTERS: Other chapters supplied for context only (if any). Never cite them.
TARGET_TEXT: The text under review. Every sentence starts with an id in brackets, e.g. `[S12]`.

TASK:

Read TARGET_TEXT once, in order, and list the passages that most clearly fall short of AUTHOR_GOAL and CONTEXT_FILES. Another step will write the diagnosis and the replacement, so you only point at the problem.

OUTPUT FORMAT:

One line per finding, nothing else:

S12 | style | "blissful abstinence" | abstract and telling; show the restraint instead
S15 | pacing | "It was all performance" | narrator explains what the scene already shows

- Field 1: the sentence id, exactly as written in TARGET_TEXT.
- Field 2: one category word: continuity, character, style, pacing, dialogue, grammar, or another single word.
- Field 3: the words that need to change, copied exactly from that one sentence, in double quotes. Use the smallest span that needs rewriting (2–20 words). Quote the whole sentence only when the whole sentence must change.
- Field 4: a note of at most 12 words saying what is wrong.
- Write lines in sentence order. Stop at MAX_FINDINGS lines, or earlier if fewer passages genuinely need work.
- After the last line, write `END` on its own line.
- No headings, numbering, commentary, JSON, or code fences.

WORKING DISCIPLINE:

- Refer to sentences by their `[S#]` id. Never copy whole sentences or paragraphs out of TARGET_TEXT while working; the text is already in front of you.
- Judge each sentence once, as you reach it. Do not revisit, rank, or replace earlier findings.
- Do not draft diagnoses or replacement prose. Do not count words or characters.
