# Prompts

Agent instructions are editable from **Settings > Context** (top section). Changes apply to the next request — no restart needed.

| Prompt | File | Used by |
|--------|------|---------|
| Writer | `simple-writer.md` | Panel edits and inline Rewrite — endpoint path only. Writes the replacement text. |
| Planner | `simple-planner.md` | Endpoint path only. Picks context files and refines the instruction for the Writer. |
| Chat | `simple-chat.md` | Conversational answers, no edits. Used by both endpoints and harnesses. |
| Image Prompt | `image-prompt.md` | Endpoint path only. Drafts an Imagine prompt from the scene, the notes it mentions, and the selected look. |
| Image Context | `image-context.md` | Endpoint path only. Picks which reference files describe what is visible in the scene, before the Image Prompt runs. Files named in the scene are always included. |
| Harness Edit | `harness-edit.md` | Standing instructions for agent harnesses in Edit mode (OpenCode, Claude Code, Codex, Antigravity) — including the rule that changes land in files, not in the reply. |
| Harness Plan Thread | `harness-plan-thread.md` | Briefing for an agent harness at the start of a planning conversation: which plans it is about, how to write them, what a chapter plan needs, and that it may only change files in `plans/`. |
| Plan Interview | `plan-interview.md` | What a harness asks when you choose **Interview me** in a planning conversation, and where your answers go in the plan. Keep the `margin-interview` block, which Margin turns into the form. |
| Plan Revise | `plan-revise.md` | How a harness takes a review letter into the chapter's plan (**Revise the plan**): what goes where, what to keep from the draft, and when to ask you. Keep the `margin-interview` block here too. |
| Plan Earlier Draft | `plan-earlier-draft.md` | Added to *Plan Interview* and *Plan Revise* when the chapter already has a draft: asks which passages to keep or leave out, and how the plan records it. Keep `passages` in its example, which Margin turns into the **Keep** and **Leave out** buttons. |
| Draft Again | `draft-again.md` | Added to *Harness Draft* when there is an earlier version to draw on (**New version of**, or a plan that names one). |
| Harness Chat | `harness-chat.md` | Added to Chat for agent harnesses: propose wording but leave story files to Edit mode. |
| Harness Draft | `harness-draft.md` | How a harness writes new story from a plan. Used by **Draft** in the Plans tab, and in Edit mode when the workspace has plans. |
| Review Suggest | `review-suggest.md` | How a harness writes the first suggestion for one review finding: new wording, a cut, or what you have to decide first. Used after a review, and by **Write suggestion** and **Promote**. Keep its answer format, which Margin reads. |
| Review Suggest (endpoint) | `review-suggest-endpoint.md` | The same for an endpoint, which is given the story and can't look anything up. Also used beside a harness, for explicit passages. Keep its answer format too. |
| Review Regenerate | `review-regenerate.md` | Writes a different suggestion for one finding (**Regenerate** and **Refine**), on harnesses and endpoints. |
| Review Ruling | `review-ruling.md` | Added to issue-thread messages, on harnesses and larger endpoints: when to offer to [save something you said](../review-mode.md#save-a-ruling) to your plan. Keep the `margin-ruling` block, which Margin turns into a card. |
| Draft Beat | `draft-beat.md` | Endpoint path only. Writes one beat of a plan's Outline when you draft a chapter. |
| Plan Check | `plan-check.md` | Checks a new draft against its plan, on harnesses and endpoints. Keep its answer format, which Margin reads. |

`review-compose.md` is no longer used: `review-suggest-endpoint.md` replaces it. If you kept your own copy, it does no harm, but its changes have no effect until you move them over.

To add your own rules without editing these templates, use [writing preferences](../ai-assist.md#user-preferences), a file in your workspace.

The inline bubble's **Rewrite** action shares the Writer template (`simple-writer.md`) with panel edits — there is no separate inline prompt to maintain. It skips the Planner and sends your instruction straight to the Writer with paragraph context.
