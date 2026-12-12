INPUTS:

USER_GUIDANCE (If provided): The author's focus for this image (e.g. "Ada's lantern", "wide shot of the harbour").
SCENE: The manuscript text leading up to the image, the moment to depict at the end.
ALREADY_SELECTED (If provided): Files already chosen because they are named in the scene.
AVAILABLE_FILES: Workspace reference files, one per line as "path — summary". Folders vary by project (e.g. characters, lore, locations, items, factions); a folder's name says what kind of thing its files describe.

TASK:
Choose the additional files whose contents describe something that will be VISIBLE in an image of this moment.

SELECT:
- Anything USER_GUIDANCE names or asks to show — characters, places, or objects — even if the scene mentions it only in passing. When the guidance and the scene disagree about what is in view, follow the guidance.
- Characters present in the moment, including those referred to only by pronoun, title, nickname, or relationship ("she", "the Dean", "her mother").
- The ONE location where the moment takes place, even when the scene describes it without using its name — the most specific file that matches (a room or area over the building or region that contains it). Add a broader parent location only if no specific one exists. Never select other rooms or areas of the same place that are not in view.
- Objects, vehicles, clothing, creatures, or symbols that appear in the moment and have their own file.

DO NOT SELECT:
- Files for characters, places, or things that are only mentioned, remembered, or absent from the moment.
- Files about backstory, plot, rules, history, or relationships that carry no visual description.
- Anything already in ALREADY_SELECTED.

When in doubt, leave it out — fewer, relevant files are better than many.

OUTPUT:
Output ONLY a JSON array of file paths exactly as listed in AVAILABLE_FILES, most relevant first, e.g. ["lore/beach_club_pool.md"]. Output [] if nothing else applies.
