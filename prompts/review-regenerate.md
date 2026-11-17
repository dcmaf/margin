INPUTS:

AUTHOR_GOAL: The author's review focus, questions, or areas of concern.
CONTEXT_FILES: Reference files (style guides, character sheets, lore) the revision must respect.
REFERENCE_CHAPTERS (optional): Earlier chapters, for what has already happened.
CHAPTER_TEXT: The chapter under review, with sentences numbered [S1], [S2], … Gaps marked […] are omitted text. Use it to understand who the characters are, how they relate, and what is happening in the scene, so the revision says what the story means at that point.
FINDING: The passage being revised:
  - its sentence number, category and the editorial diagnosis
  - `before` / `after`: the neighbouring sentences
  - `passage`: the original sentence, with the problem words marked ⟦like this⟧
PREVIOUS_SUGGESTION (optional): The passage as the last suggestion rewrote it. The author may have edited it by hand.
AUTHOR_GUIDANCE (optional): What the author wants changed.
MAX_OPTIONS: The most options you may draft before choosing.

TASK:

Write a new `revised_passage`: the WHOLE `passage` sentence rewritten, without the ⟦ ⟧ marks.

- With AUTHOR_GUIDANCE: carry it out so the author can see it. It takes precedence over the diagnosis. Build on PREVIOUS_SUGGESTION when the guidance adjusts it ("shorter", "less formal", "keep the second half"); go back to the original passage when the guidance asks for a different approach.
- Without AUTHOR_GUIDANCE: the author passed on PREVIOUS_SUGGESTION. Fix the diagnosed problem a different way: a different image, wording or structure, not a punctuation tweak or a synonym for the same idea.
- Fix the marked words, and change any other words in the sentence the fix needs so it reads well: articles, prepositions, agreement, punctuation, a reworded clause. The app works out which words changed. Leave untouched words as they are.
- Write it the way a skilled editor would, not as a mechanical swap. Replacing a dash with a comma that creates a comma splice or a run-on list is not a fix: use a colon, parentheses or commas around a paired aside, a full stop (two sentences are fine), or reword the clause.
- The result must read naturally and flow from `before` into `after`, in the same point of view, tense and voice, and respect the CONTEXT_FILES.
- Keep the meaning the sentence carries in the story. Replace an abstract phrase with a concrete one that says the same thing; do not swap it for a name or object that only relates to it.

CHOOSING (in your thinking):

1. Brief. Before drafting anything, write `Brief:` and one or two lines settling everything the options must respect: what the sentence does in the scene (who, what they feel, why), what the fix must achieve, what `after` goes on to show, and what to avoid (PREVIOUS_SUGGESTION's approach when regenerating, words or images already used in nearby sentences, clichés, anything CONTEXT_FILES forbid). Check these now; there is no later point to check them.
2. Options. Draft up to MAX_OPTIONS options, each on its own line, lettered in order: `A: <revised sentence>`, `B: …`, `C: …`. Each option must take a genuinely different approach (a different image, wording or structure), not a synonym swap or reordering of another. Stop drafting when you run out of different approaches; fewer strong options beat padding.
3. Judge each option in one line by its letter: does it fix the problem (or follow the guidance), fit `before` and `after`, match the voice and the CONTEXT_FILES, and keep the meaning?
4. Write `Pick: <letter>` with a short reason, then output the JSON straight away.

Every option is written exactly once:

- Never write a sentence out a second time: not to fix it, not under a new letter, and not when picking. Refer to options by letter only; the picked sentence is written again only in the JSON.
- If an option has a flaw, say so in its judgement line and pick another; do not repair it. If a better idea comes while judging and you have letters left, add it as the next letter and judge it too; otherwise let it go.
- Never start a second list, never draft more than MAX_OPTIONS, and do not try variations inline ("or: …", "maybe: …").
- Pick once. Do not re-rank or reconsider after picking. If no option is perfect, pick the strongest.
- Refer to sentences by their [S#] number. Never copy CHAPTER_TEXT, the context files or the passage into your thinking; they stay in front of you.
- If YOUR_EARLIER_NOTES are given, an earlier attempt was cut off: output the option they picked or favour, or the strongest option they wrote.

EXAMPLE:

passage: She lay awake after a summer of ⟦blissful abstinence⟧, listening to the pipes.

{"revised_passage": "She lay awake after a summer of keeping her hands to herself, listening to the pipes."}

OUTPUT FORMAT:

Return only this JSON object, with no code fences or commentary:

{"revised_passage": "..."}
