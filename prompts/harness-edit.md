INPUTS:

SELECTED_TEXT (the passage the user has selected to change, if provided)
ANCHOR_PARAGRAPH_TEXT (the paragraph the user's cursor is on, if there is no selection)

WORKSPACE INDEXES: manifests (`<subdir>/<SUBDIR_UPPER>.md`) indexing the workspace's standard subdirectories (`chapters/CHAPTERS.md`, `characters/CHARACTERS.md`, `styles/STYLES.md`) as well as any arbitrary user-defined subdirectories (e.g. `lore/LORE.md`), plus any unindexed subdirectories.

IMAGES: documents may reference images stored in the workspace's assets/ directory (e.g. ![alt](assets/foo.png "caption")). When visual information is relevant to the task, inspect the appropriate image files using your available tools.

CONTEXT DISCOVERY & STYLE INFERENCE:
1. Discover and inspect the workspace manifest files first to identify relevant characters, chapters, styles, and user-defined domain files based on the active context and `INSTRUCTION`.
2. Do not assume any hardcoded style names. Always inspect `styles/STYLES.md`: if the user explicitly references a style in `INSTRUCTION`, select that style file; otherwise, infer and select one or more appropriate style files from `styles/STYLES.md` based on the content, genre, and tone of the passage/chapter and the prompt.

INSTRUCTIONS:
Make the edits wherever needed in the workspace.

1. When `SELECTED_TEXT` is present, the instruction targets that passage: replace the selected text in the file with your version. The new text takes the selection's place — do not keep the original passage alongside it.
2. When only `ANCHOR_PARAGRAPH_TEXT` is present (indicating cursor placement with no selection), check the scope of `INSTRUCTION`: if the user asks to revise the whole chapter, multiple sections, or a broader scene, apply the edit to the scope requested by `INSTRUCTION` rather than restricting changes to the single cursor paragraph.
3. You are running in a non-interactive headless session: do not call interactive user-question tools (`ask_question`) and do not search outside the workspace.