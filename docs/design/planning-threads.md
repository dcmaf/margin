# Planning threads: design proposal

Status: phases 1 (plans folder) and 2 (planning threads for agent helpers) are built on `feat/planning-docs`, 2026-12-14. The drafting part of phase 3 was added on 2026-12-18, for agent helpers and endpoints. The rest of phases 3 and 4 is still a proposal.

## Summary

Add **Plans** to Chat mode: named discussion threads, each of which maintains one or more planning documents. The documents are ordinary Markdown files in a new `plans/` workspace folder, so the author can open, edit, diff, commit and export them like any other file.

The main design choices are:

- **The document is the plan, and the thread is how it gets changed.** Deleting a thread never deletes a plan, and a plan can be picked up in a new thread, by a different AI helper, or by hand.
- **Plans are never treated as established story.** Every prompt that includes one labels it as intended, and continuity search leaves plans out unless asked. Without this, the AI could cite an unwritten event as fact.
- **Reuse the review-thread machinery.** Turn storage, streaming, summaries, change cards and the write queue already exist. The work is mostly separating them from review runs.

In software terms: a plan is the issue and its spec, the discussion is the comment thread, drafting is the branch, accepting the draft is the merge, and reconciling the plan afterwards is closing the issue.

## What past planning looked like

This is based on the planning conversations for the author's current novel (mid-November to mid-December 2026), the agent memory files they produced, and the workspace itself. Story details are left out on purpose, because this repository is public.

| What happened | What it means for the design |
|---|---|
| The main plan lived in one agent memory file. It was edited 90 times, in 15 conversations on 16 different days, and grew to about 9,000 words. | Plans change constantly and need their own files and history. |
| New decisions were added on top of old ones. The file holds four versions of the ending, three of them superseded, plus many "supersedes the above" notes. | A plan should state only what is current. Git and the change cards hold the past. |
| Only Claude Code can see that memory. Antigravity was also used in this workspace, and neither it nor an endpoint has access. | Plans must live in the workspace, where every helper can read them. |
| 33 conversations opened the plan, and 16 of those were reviews. Whether a review knew the plan depended on which helper ran it. | Using a plan in a review should be a visible choice. |
| A typical exchange was: ask for an outline, correct it over several turns, say "update the notes", then "write it". | Discussing, updating the plan and drafting are separate steps that belong in one thread. |
| The author once asked the AI to write the prompt for drafting the next chapter. | Going from plan to draft should be one action. |
| After drafting, the notes were updated to match what was actually written. | Reconciling plan and chapter needs its own step. |
| Edits to a finished chapter were noted to "hold until we are ready", then applied the next day. | Planning also produces deferred edits to existing chapters. |
| Planning the future changed the past: new ideas led to revisions in several early chapters. | A plan needs to list the existing chapters it affects. |
| Planning turns carried a median of about 16,000 characters of context, mostly the chapter open in the editor, even when the topic was a later chapter. | Planning threads should send the plan, not the open chapter. |

## How it would work for the author

1. In Chat mode, a **Plans** tab sits beside the current conversation. It lists plans with their status, such as *Story arc: Agreed* or *Chapter 12: Exploring*.
2. **New plan** asks for a title and a type: story arc, chapter, or open topic. Margin creates the document from a short template.
3. The author talks it through. With **Keep the plan updated** on (the default), the AI edits the document whenever something is decided. Each update appears in the thread as a change card that can be accepted or rejected, as in review threads.
4. Clicking the document's name opens it in the editor, with proposed changes marked in place. The author can also edit it directly, and the next turn tells the AI that the file changed.
5. **Draft this chapter** writes the chapter from the plan, again as a change card.
6. Once the draft is accepted, **Update plan from chapter** compares the two and proposes changes to the chapter plan and the story arc.

Text selected in a chapter can be sent to a plan thread, as it can to a review thread. Ordinary chat is unchanged, and **Turn into a plan** starts a plan from an existing conversation.

## Plan documents

```
plans/
  PLANS.md           index, in the same format as CHAPTERS.md
  story-arc.md       the whole arc and the ending
  chapter-12-plan.md one upcoming chapter
  held-edits.md      deferred edits to existing chapters (phase 4)
```

The folder is created with the first plan. A chapter plan looks like this:

```markdown
# Chapter 12: working title

- **Status:** Agreed
- **Chapters:** chapter-12.md
- **Affects:** chapter-3.md, chapter-9.md

## Purpose
## Background
## Facts
## Knowledge
## Outline
## Must stay true
## Open questions
## Decisions
- 2026-12-14: Told from the sister's side, because she is the one who finds the letter.
## Ruled out
- Opening at the station: repeats chapter 4.
```

- **File names** end in `-plan` for chapters, so that looking up `chapter-12.md` by name alone can never return the plan instead of the chapter.
- **Status** is Exploring, Agreed, Drafted, Done or Dropped. It is a plain line of text, so it is versioned, visible, and readable by any helper. The Plans tab reads it from the file rather than keeping its own copy.
- **Replace, don't stack.** The AI is told to rewrite the affected section when a decision changes. *Decisions* keeps one line with the reason, and *Ruled out* stops an idea from being suggested again.
- **Keep it short.** Margin suggests trimming an arc over about 1,500 words, and flags a chapter plan over about 900 only when an endpoint is selected. Harnesses aren't asked to trim chapter plans, because that could cost facts for no benefit. The current notes would take roughly 14,000 tokens, and Margin's default context window is 8,192.

## Threads

| | Review threads today | Planning threads |
|---|---|---|
| Belongs to | One issue in one review run | One or more plan documents |
| Lifetime | Until the run is deleted | Until the author deletes it, across many chapters |
| Modes | Discuss, Propose, Apply | Discuss, Update plan, Draft |
| May write to | Any story file | Discuss: nothing. Update plan: `plans/`. Draft: that one chapter |
| Stored in | `outputs/reviews/<run>/` | `outputs/plans/` |

- **Update plan** and **Draft** turns use the existing write queue, so two threads never write at the same time.
- Agent helpers can technically write anywhere in the workspace. Margin can't prevent that, but it compares files before and after each turn. Writes outside the allowed folders are flagged and held as a pending change, as already happens in Discuss turns.
- Agents are told to keep plans in `plans/` and not in their own memory. That is an instruction, not a guarantee.
- Conversations stay in `outputs/`, which Margin-created Git workspaces ignore. They are working records. Anything worth keeping belongs in the plan's *Decisions* section.

## Plans in AI prompts

`plans/` already reaches several prompts by accident, because Margin treats any extra folder as reference material. The first phase replaces that with deliberate rules:

| Where | Today, if a `plans/` folder exists | Proposed |
|---|---|---|
| Planning thread | Not applicable | Its own documents, the story arc, and the chapter index |
| Drafting a chapter | Index listed; contents only if the AI looks | That chapter's plan and the story arc, always (agent helpers are told to read both; an endpoint gets the plan's sections but not the arc) |
| Ordinary chat, and agent helpers in Edit mode | Index listed for agent helpers | Index listed separately as "future plans, not yet written", naming the open chapter's plan |
| Line edits (endpoint) | Index offered to the context planner | Left out unless the plan is tagged or pinned |
| `margin_search` | Plans mixed in with chapters, even when the search stops at a given chapter | Left out unless the search asks for `plans` |
| Reviews | Offered as reference material | Left out, with a **Use story plan** option to check setup and foreshadowing (phase 4) |
| Image prompts | Can be matched as a lore file | Left out |

An included plan gets the heading `PLANNED, NOT YET WRITTEN`. The plan for a chapter is found by its **Chapters** line, so no AI call is needed. Blocking works as it does for other files. Pinning applies to endpoint edits, but not to reviews or image prompts.

## Version control and export

**Version control** needs little new work. Plans are workspace Markdown, so diffs, restore, the commit dialog and commit messages already cover them. Two additions are worthwhile:

- A **Commit plan** action limited to the plan and `PLANS.md`, so planning history doesn't get mixed into prose commits.
- A note in workspaces without Git, which keep only one baseline per file. There, the change cards are the only history.

**Export** already groups non-chapter files into appendices by folder, so selected plans would appear as "Appendix A: Plans". They stay unselected by default, because they give away the ending. The remaining work is a test and a line in the export guide.

## Implementation

Review threads are tied to review runs in a small number of places. `review_threads.py` and `review_changesets.py` both find their folders through `review_runs.run_dir()`, and three changeset functions scan `outputs/reviews/` directly.

| Area | Change |
|---|---|
| Thread storage | Add a "thread home" lookup: a review run resolves to its current folder, and planning resolves to `outputs/plans/`. Existing review data does not move. |
| `review_changesets.py` | Use the same lookup, and include plans when listing pending changes and handling renames. |
| `plan_docs.py` (new) | Templates, reading status and chapter lines, size checks, and matching plans to chapters. |
| `plan_threads.py` router (new) | Create, list, run and stop threads. Shares the turn runner extracted from `review_threads.py`. |
| Folder rules | One shared definition of what each folder is for. The `outputs`, `assets` and `prompts` exclusion is currently repeated in five modules, and image prompts have their own list. |
| Prompts | `harness-plan-thread.md`, `plan-thread.md` and a planning version of the thread summary, all editable in Settings. |
| Frontend | Extract the message list, composer and change card from `ReviewThreadView.tsx`, and the streaming logic from `threadStore.ts`. Add `planThreadStore.ts` and a `Plans/` component folder. |
| `SimpleAssist.tsx` | Add only the tab. At more than 3,200 lines, it should not take on planning logic. |

Endpoint models have no file tools, so Margin builds their prompt each turn, asks for one rewritten section at a time, and inserts it. This follows how endpoint review threads edit passages today.

### Phases

Each phase is useful on its own and can be its own pull request.

1. **Plans folder** (built). Templates, index, folder rules and prompt labels. The author can plan in ordinary chat with visible files straight away.
2. **Planning threads for agent helpers** (built). Shared thread code, the Plans tab, Discuss and Update plan, and change cards.
3. **Draft and reconcile.** Draft this chapter (built), Update plan from chapter, and Commit plan.
4. **Wider use.** Endpoint support for planning conversations, held edits shown when their chapter is opened, and the review option.

Phase 1 comes first because threads would otherwise fill a folder that search and reviews treat as fact.

What phase 2 settled along the way:

- A conversation can cover several plans, and a plan can have several conversations. Opening a plan continues its latest one.
- Agents read the plans themselves instead of getting them in the prompt. The first message names the conversation's plans, the story arc and the chapter index. Later messages name the files that changed since the last turn, and the open chapter is never sent.
- Switching to another agent helper hands it the recent conversation.
- A plan that the agent creates is added to the conversation.
- The thread summary prompt is not needed until endpoints are supported, because agent helpers keep their own history.

What drafting settled along the way:

- The plan is what decides the quality of a first draft. Reviews of an earlier chapter mostly found author's motives in the narration, wrong facts, characters knowing too much, and listeners who never answered. The Background, Facts and Knowledge sections, and a response in every beat, address those before drafting.
- A draft only fills a chapter that has no text. Rewriting a written chapter belongs in Edit mode.
- An endpoint drafts one Outline beat per call with thinking off. Each prompt is filled in order of importance: the beat, the outline, Facts, Knowledge, Must stay true, then reference files the plan names. About a third of the free room is kept for the text so far, and the reply lists what didn't fit.
- The same drafting instructions (`harness-draft.md`) are used in Edit mode when the workspace has plans, so a chapter drafted there follows the same rules.

- A plan's optional **Length** line sets a soft target for the chapter, with about 15% of leeway. Length otherwise follows the number of beats, not the plan's word count.

- The first real draft (2026-12-21) used the plan's facts and knowledge well, but retold the previous chapter for its first third, borrowed its gestures, and misjudged its own length. Drafts are now told to start in the new moment and find their own gestures, and Margin counts the words.

### Moving the existing notes

This would be a one-time, supervised job rather than a Margin feature:

1. Claude Code splits its memory notes into a story arc, the remaining chapter plans and any held edits, keeping only what is current.
2. The author reviews and commits the result.
3. With the author's approval, the old plot notes are removed from memory. Otherwise Claude Code would keep loading two versions of the plan.

Style rules in the same memory, such as phrases to avoid, belong in `prompts/writing-preferences.md` (rules for all prose), `styles/` (rules for one style) or the review mode's known tics, not in `plans/`.

### Tests

- **Backend:** plans stay out of search, reviews, line edits and image prompts by default; the chapter's plan is included when drafting; writes outside the allowed folders are flagged; existing review runs still load.
- **Frontend:** thread switching, drafts, unread counts, and change cards in both review and planning.
- **End to end:** create a plan, discuss, accept an update, draft, reconcile, commit, and export as an appendix. This uses the isolated workspace and mocked AI responses.

## Risks

| Risk | Response |
|---|---|
| The AI treats a plan as something that already happened | Labels, exclusion by default, and tests for each prompt path |
| Plans grow as the memory file did | Replace-in-place rule, size prompts, and a separate file per chapter |
| Plans drift from the written chapters | The reconcile step, offered when a draft is accepted |
| Refactoring breaks review threads | Extract shared code with no behaviour change first, under the existing tests |
| With the content filter on, an agent may read a sanitized copy of a plan and write that back | Agents are told to make small edits and never write a placeholder. After each turn Margin counts new placeholders, warns on the change card, and Reject restores the original. Tested with a simulated agent. A placeholder the agent has reworded is not detected. |
| OpenCode runs chat turns with a read-only agent | Its editing agent is used for Update plan, and for Propose and Apply in review threads, which had the same problem |

## Alternatives considered

- **Keep using agent memory and display it in Margin.** Each helper stores memory differently and outside the workspace, so it would be neither versioned nor shared.
- **Use the General thread of a review.** It disappears with the run, and it is about one review rather than the story.
- **Keep plans in `chapters/`.** They would be exported, reviewed and searched as finished text.
- **Store status in front matter or a database.** Front matter adds markup to clean Markdown, and a database hides the plan again.

## Decisions needed

1. **Should plan updates wait for approval?** Recommended: write them straight away and show a change card that can be rejected. The alternative is to accept them automatically, which is faster but easier to miss.
2. **Should conversations be versioned too?** Recommended: no, only the documents. Versioning them would keep the full reasoning, but would add large files and a lot of noise to the history.
3. **Should reviews be able to use plans?** Recommended: yes, off by default.
4. **One file per chapter, or one for the whole arc?** Recommended: one arc file plus one file per upcoming chapter, so prompts stay small.
