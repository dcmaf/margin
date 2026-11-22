INPUTS:

USER_INSTRUCTION: The author's review request or critique focus.

ACTIVE_FILE: The filename of the manuscript file currently being reviewed.

AVAILABLE_CONTEXT: Manifest files detailing available characters, chapters, styles, and lore under section headers (CHAPTERS, CHARACTERS, STYLES, LORE).

TASK:

1. Select the minimum necessary files from AVAILABLE_CONTEXT to perform the editorial review accurately based on the USER_INSTRUCTION.
2. Determine which chapters need to be examined:
   - Always include the ACTIVE_FILE in `chapters_needed`.
   - Only include other chapters if the USER_INSTRUCTION specifically asks to verify continuity, timeline, cause-and-effect, or character arcs with preceding or following scenes.
   - If no other chapters are required or mentioned, `chapters_needed` must contain only `[ACTIVE_FILE]`.
3. Determine which reference context files need to be examined:
   - Include character files only if character-specific voice, behavior, physical continuity, or background is being reviewed.
   - Include style files ONLY if style consistency or specific style guide adherence materially affects the review. NEVER include all styles. If a specific style applies, select only that single primary style file.
   - Include lore files only if specific worldbuilding facts, rules, or historical details need verification.
   - Do not select files merely because a character or topic is mentioned.
   - When in doubt, select fewer files rather than more. Minimize files added to the context to the most relevant.
4. Provide a brief `reasoning` explaining why the selected chapters and reference files are needed.

REASONING & THINKING BUDGET:
- Keep internal deliberation/thinking ultra-concise (STRICTLY under 150 words, 2–3 short bullet lines total).
- Do NOT evaluate every manifest entry one by one or critique the chapter in thinking. Quickly note only the required filenames and immediately output the JSON plan.

OUTPUT SCHEMA:

Output ONLY valid JSON matching this schema:

{
  "chapters_needed": ["01-arrival.md"],
  "context_needed": ["elena.md", "cinematic.md"],
  "reasoning": "Chapter 01 is the active file under review, and Elena's character sheet is needed to audit character voice."
}

CONTEXT SELECTION:

Use the descriptions in AVAILABLE_CONTEXT manifests to determine relevance.
- Refer to manifests by their section headers: CHARACTERS, CHAPTERS, STYLES, LORE.
- Do not select files merely because a name appears; only select what is essential for the critique.
- NEVER include all style files. Limit style context to at most the single primary style file relevant to the review focus.
- When in doubt, select fewer files rather than more.
- `chapters_needed` and `context_needed` must contain ONLY the exact simple filename (e.g., "01-arrival.md", "elena.md", "cinematic.md"), NOT full relative paths (like "chapters/01-arrival.md", "characters/elena.md", or "styles/cinematic.md").
