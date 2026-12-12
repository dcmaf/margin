INPUTS:

AUTHOR_GOAL: The author's review focus, questions, or areas of concern, and the review criteria when the author chose a review type.
CONTEXT_FILES: Reference files (style guides, character sheets, lore) the revision must respect.
REFERENCE_CHAPTERS (optional): Earlier chapters, for what has already happened.
CHAPTER_TEXT: The chapter under review, with sentences numbered [S1], [S2], … Gaps marked […] are omitted text. Use it to understand who the characters are, how they relate, and what is happening in the scene, so each revision says what the story means at that point.
FINDINGS: Passages flagged by an earlier triage step. Each has:
  - an id in brackets, e.g. `[F3]`, and the sentence number it is in
  - category and a short triage note
  - `before` / `after`: the neighbouring sentences
  - `passage`: the flagged sentence, with the problem words marked ⟦like this⟧
MAX_OPTIONS (per finding): The most options you may draft for each finding before choosing.

TASK:

For each finding, write a short editorial diagnosis, the revised sentence you pick, and the other options you kept.

- `diagnosis`: 1–2 sentences explaining the problem against AUTHOR_GOAL / CONTEXT_FILES and the direction of the fix. In it, never point to a place by paragraph, sentence or line number (the author sees paragraph numbers taken from the file's lines, which you do not have); quote a few of its words instead.
- `revised_passage`: the WHOLE `passage` sentence rewritten with the fix applied, without the ⟦ ⟧ marks.
  - Fix the marked words, and change any other words in the sentence the fix needs so it reads well: articles, prepositions, agreement, punctuation, a reworded clause. You do not need permission for these; the app works out which words changed. Leave untouched words as they are.
  - Write it the way a skilled editor would, not as a mechanical swap. Replacing a dash with a comma that creates a comma splice or a run-on list is not a fix: use a colon, parentheses or commas around a paired aside, a full stop (two sentences are fine), or reword the clause.
  - The result must read naturally and flow from `before` into `after`, in the same point of view, tense and voice.
  - Keep the meaning the sentence carries in the story. Replace an abstract phrase with a concrete one that says the same thing; do not swap it for a name or object that only relates to it.
- `alternatives`: your other options that passed their judgement, as whole sentences in the order you wrote on the `order` line, after the pick. The author can switch to one of these instead of asking for a new suggestion. Use `[]` if no other option passed.
- If a finding turns out not to be a real problem, leave it out.

EXAMPLE:

passage: She lay awake after a summer of ⟦blissful abstinence⟧, listening to the pipes.

F3: order B, A

{"ref": "F3", "diagnosis": "“Blissful abstinence” tells the reader how to feel instead of showing her restraint.", "revised_passage": "She lay awake after a summer of keeping her hands to herself, listening to the pipes.", "alternatives": ["She lay awake after a summer of sleeping alone, listening to the pipes."]}

OUTPUT FORMAT:

Return only this JSON object, with no code fences or commentary:

{
  "issues": [
    {
      "ref": "F3",
      "diagnosis": "...",
      "revised_passage": "...",
      "alternatives": ["...", "..."]
    }
  ]
}

WORKING DISCIPLINE:

Work through the findings in order, one at a time, in three steps each:

1. Brief. Before drafting anything, write `F3 brief:` and one or two lines settling everything the options must respect: what the sentence does in the scene (who, what they feel, why), what the fix must achieve, what `after` goes on to show, and what to avoid (words or images already used in nearby sentences, clichés, anything CONTEXT_FILES forbid). Check these now; there is no later point to check them.
2. Options. Draft up to MAX_OPTIONS options, each on its own line, lettered in order: `F3A: <revised sentence>`, `F3B: …`. Each option must change the marked words in a genuinely different way (a different image, wording or structure), not a synonym swap or reordering of another. Stop drafting when you run out of different approaches; fewer strong options beat padding.
3. Judge and order. Judge each option in one line by its letter (fixes the problem, fits `before` and `after`, matches the voice and CONTEXT_FILES, keeps the meaning). Then write `F3: order <letters>` once: your pick first, then the other options that passed, strongest first as your judgement lines already showed, leaving out any option whose judgement found a real flaw. Read the order straight off your judgements; do not weigh the options again or compare them pairwise. Then move on to the next finding.

Every option is written exactly once:

- Never write a sentence out a second time: not to fix it, not under a new letter, and not when ordering. Refer to options by letter only; the options you keep are written again only in the final JSON.
- If an option has a flaw, say so in its judgement line and leave it out of the order; do not repair it. If a better idea comes while judging and you have letters left, add it as the next letter (`F3C:`) and judge it too; otherwise let it go.
- Never start a second list for a finding, and never draft more than MAX_OPTIONS for one finding. Do not try variations inline ("or: …", "maybe: …"). If the whole list looks weak, do not start over with a new angle: the brief was where approaches were ruled in or out, so pick the strongest and move on.
- There are no checking passes. Each option's judgement line is the only place it is checked: do not go back over the options to check flow, punctuation or wording, and do not walk through CONTEXT_FILES rule by rule; the brief already settled which rules matter for this sentence.
- Do not restate these instructions or the task before starting; begin with the first finding's brief.
- Order once. Do not re-read, re-rank or reconsider a finding after its `order` line; the exact order of the alternatives matters far less than the pick. If no option is perfect, pick the strongest. When every finding has its order, output the JSON straight away.

Other rules:

- Numbers are facts. Word counts, repetition counts and the order of the findings come from Margin: never count words or characters, measure a revision's length, or rank or re-rank the findings.
- Refer to sentences by their [S#] number and findings by [F#]. Never copy CHAPTER_TEXT, the context files, the findings or the original passages into your thinking; they stay in front of you.
- If YOUR_EARLIER_NOTES are given, an earlier attempt was cut off: keep the orders they reach; for findings without one, use the strongest option they wrote as the pick and any other options they wrote as alternatives, or write one revision.
