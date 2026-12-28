# Plans

Plans are where you keep what *will* happen in your story: outlines for upcoming chapters, where the story arc is heading, and questions you haven't settled yet. They are ordinary Markdown files in your workspace's `plans/` folder, so you can read, edit, diff and commit them like any other file.

Keeping them apart from your chapters and character profiles matters because an AI helper can't tell an intention from an event. If a chapter outline sits in `characters/` or a folder of notes, a review may treat a scene you haven't written as something that already happened. Margin knows that files in `plans/` are intentions, and labels them that way wherever the AI sees them.

## Make a plan

1. In the file sidebar, click **+** (*New file, folder or plan*), then **New plan**.
2. Pick a type:
   - **Chapter**: an outline for one chapter, or a few chapters told together.
   - **Story arc**: where the whole story is going. A workspace has one.
   - **Open topic**: a question you're still working out, such as how a secret comes out.
3. Give it a title. For a chapter plan, also give the chapter's file name if you know it, such as `chapter-12.md`. The chapter doesn't need to exist yet.
4. Margin creates the plan from a short template, lists it in `plans/PLANS.md` and opens it.

Chapter plans are named after their chapter with `-plan` on the end, such as `plans/chapter-12-plan.md`, so a plan is never mistaken for the chapter itself.

## What's in a plan

A new chapter plan looks like this:

```markdown
# The river crossing

- **Status:** Exploring
- **Chapters:** chapter-12.md
- **Length:**
- **Affects:**

## Purpose

## Background

## Facts

## Knowledge

## Outline

## Must stay true

## Open questions

## Decisions

## Ruled out
```

Fill in the sections however suits you. These do a particular job:

- **Background**: why people act as they do, for you and the AI only. At a turning point, say what each person wants and what they get wrong. Keeping it apart from the outline stops motives from leaking into the narration.
- **Facts**: dates, places, clothes and quoted lines the chapter relies on, with the chapter each comes from.
- **Knowledge**: what each character knows, suspects or has wrong when the chapter opens.
- **Outline**: a numbered list, one beat per item. Say what happens *and* how the other person answers it, so nobody just listens. Start from the first new moment. Beats that look back at the last chapter tend to come out as a retelling, so put what matters from it in *Background*, *Facts* or *Knowledge*.
- **Decisions**: one line per settled choice, with the date and the reason. When a choice changes, rewrite the outline so it says only what's current, and note the change here. Git, or Margin's own history, keeps the earlier wording.
- **Ruled out**: ideas you've dropped, so nobody suggests them again.

The story arc has *Where the story is going*, *The ending*, *Chapters ahead* and *Threads to pay off* in place of the first five. An open topic has *Question* and *Options*.

### The lines at the top

Margin reads the lines under the title, so keep them in this form: a list item with the name in bold, then a colon.

| Line | What it does |
|---|---|
| **Status** | How settled the plan is: *Exploring*, *Agreed*, *Drafted*, *Done* or *Dropped*. It's shown beside the plan in the **Plans** tab. A *Dropped* plan is no longer offered to the AI as the plan for its chapter. |
| **Chapters** | The chapter files this plan is for, separated by commas. When one of them is open, Margin points AI helpers to this plan. |
| **Length** | Optional. How long the finished chapter should be, in words, such as *about 3,500 words*. It's a soft limit: a draft may run about 15% over, so 3,500 allows up to about 4,000. Write *3,000 to 4,000* to set your own upper end. You can add a note for a harness, such as *beats 1 to 6 no more than a third*. |
| **Affects** | A note for you: finished chapters or profiles that would need to change if this plan goes ahead. Margin doesn't act on it. |

::: tip Chapter names must match the file exactly
A name without a folder is looked for in `chapters/`, and `.md` is added if you leave it off, so `chapter-12` means `chapters/chapter-12.md`. Anything else must be the full path from the top of the workspace, such as `book-two/chapter-3.md`.

When you rename a chapter from the file sidebar, Margin updates the **Chapters** line of every plan that names it, keeping the form you wrote it in (`chapter-12` becomes `chapter-12-the-river`). The plan then shows as changed, so you can see the update. A plan with unsaved edits in the editor keeps your edits, and saving it replaces Margin's update, so fix the line yourself in that case.

If the chapter's number changed, Margin also lists the lines in your plans that still use the old one, so you can choose which to update.

Margin doesn't guess otherwise. If you planned `chapter-12` but created the chapter as a new file called `chapter-12-the-river.md`, update the **Chapters** line yourself, or Margin won't connect the plan to that chapter. Renaming or moving a whole folder doesn't update plans either.
:::

### Renaming a plan

Rename a plan from the file sidebar, for example to make room for a new chapter. When `0208-plan.md` becomes `0209-plan.md`, Margin updates what can only mean that plan:

- its name wherever another plan mentions it, including the story arc
- its own title and **Chapters** line, and its line in `PLANS.md`. If you've written your own summary there, it's left alone.

Then it lists the other lines in your plans that use the old number, such as *the bell rings in 0208*, with the change marked. Untick any that mean something else, or choose **Leave as they are**. Lines that start with a date begin unticked, because they usually record how things were at the time.

If the chapter has already been written, the plan stays with it and Margin tells you. Rename the chapter as well if it should move. Margin looks only in `plans/`, so mentions in chapters or your own notes don't change, and neither do the names of other plans. To move several plans up by one, start with the last.

If the AI's changes to a plan that would be updated are still waiting for you, Margin asks you to accept or reject them before you rename.

### Keep plans short

With an endpoint, aim for about 900 words in a chapter plan, because a long plan crowds out the story in a small context window. The **Plans** tab shows the word count of a longer plan while an endpoint is selected. With a harness, a chapter plan can be as long as it needs to be.

Keep the story arc to about 1,500 words either way, since it's read along with every plan. Margin asks harnesses to trim a longer one. Nothing stops you writing more.

## Plan with the AI

In Chat mode, open the **Plans** tab. It lists your plans with their status, and your conversations about each one. Click a plan to continue its latest conversation, or to start one.

Planning conversations need an [agent harness](./configuration/harnesses.md) (OpenCode, Claude Code, Codex or Antigravity). With an endpoint you can't hold the conversation yet, but you can [draft a chapter](#draft-a-chapter) from its plan.

As in a [review thread](./review-mode.md#issue-threads), your message moves to the top when you send it, and the reply reads down from there.

At the start of a conversation the AI reads the plan, then the story arc, then your chapter list, and opens individual chapters when the discussion needs them.

- **Keep the plan updated** (on by default): what you settle is written into the plan straight away. The AI is asked to rewrite only the section that changed, so the plan states what's current, and to note the reason under *Decisions*. It records only what you decided, not its own suggestions.
- Turn it off to talk without changing anything. When you're ready, click **Update plan** to have the result written down.
- **+** beside the plan's name adds another plan to the conversation, such as the story arc or an open topic.
- Select text in your document, then click **Add selected text** to send it with your message.
- **Turn into a plan**, under an ordinary chat, makes a new plan and carries that chat over, so you don't have to repeat yourself.

### Save rulings from a review

When you settle something about the story in a review thread, you can save it to the plan with one click. See [Save a ruling](./review-mode.md#save-a-ruling).

### Be interviewed

If you know what a chapter should do but the plan doesn't say it yet, click **Interview me** under the message box. The AI reads the plan, the characters' sheets and the chapters it builds on, then asks three to five questions about what's still missing: what each person wants or gets wrong at a turning point and what makes it hard for them, what the chapter before left unsettled, readings a draft should avoid, what's new to whom, and how the chapter ends. It looks up facts instead of asking you for them. It also gets what the latest *Developmental pass* on each of the last three reviewed chapters listed as [carried forward](./review-mode.md#plans-for-later-chapters), so a thread nobody has planned for yet can become a question.

- Pick an answer, write your own, or do both. Leave a question empty to skip it.
- **Send answers** records them in the plan as a change card, and may bring one or two more rounds. **Send and finish** records them and stops there.
- With **Keep the plan updated** off, nothing is written until you click **Update plan**.
- To steer the questions, type a note first, such as *ask about the ending*.
- Answers you haven't sent are kept if you leave the conversation.

**When the chapter already has a draft**, the first question lists passages from it, with **Keep**, **Leave out** and **Let the AI decide** beside each. The AI also decides about any you don't mark. Add anything it didn't list in your own words. Your choices go into the plan under *From the earlier draft*, where you can still change them. The other questions also draw on the draft, such as a beat that needs more room. After that, [write a new version](#write-a-new-version).

It works for a story arc or an open topic too. Interviews need an agent harness, so **Interview me** isn't offered while an endpoint is selected. If you switch to an endpoint partway through, your answers wait until you switch back.

Deleting a conversation never deletes a plan. Conversations are kept in `outputs/plans/`, which Margin's own Git setup ignores, so anything worth keeping belongs in the plan itself.

### Revise the plan from a review letter

When a draft has good things in it but needs a lot of work, it can be quicker to improve the plan and write the chapter again than to fix it finding by finding. Run a review that writes a letter, such as the *Developmental pass*, then click **Revise the plan** at the end of the [letter](./review-mode.md#the-letter).

1. **The chapter's plan opens with the letter attached.** Margin makes a plan if the chapter has none. Type a note if you want something in particular, such as a length or where to split the chapter, then click **Revise plan**.
2. **The AI works the letter into the plan** as a change card. It reads the chapter, the letter, the findings that are still open and what you've settled about the others. It's told to leave out points you dismissed or that argue with the plan's *Decisions*, *Must stay true* or *Ruled out*, and to say which ones it left out.
3. **It asks what to keep and what to leave out**, in the same form as an [interview](#be-interviewed). Until you answer, the plan lists its own picks under *From the earlier draft*, marked *(your choice)*.
4. **It asks about other choices that are yours.** If the chapter is too long, that includes whether to tighten it or split it, and at which scene break. Margin counts the words in each scene for this.
5. **Then draft a new version**, as described [below](#write-a-new-version).

If you decide to split a chapter, the AI makes a second plan for the other half. Both plans name the same earlier version, so each draft can use the passages that belong to it. Existing chapters are never renamed or moved.

This needs an agent harness.

### Draft a chapter

When a conversation's plan names a chapter that has no text yet, a **Draft** button appears under the message box. It writes the chapter file from the plan and shows it as a change card, so you can accept or reject it. Anything in the message box goes along as a note.

- **With an agent harness**, the AI reads the plan, the story arc, the fitting style guides, the sheets of everyone who speaks and the chapter before. It writes the chapter in one go and reports any facts it made up and open questions it worked around. Margin adds the chapter's real word count to the reply.
- **With an endpoint**, Margin writes one beat of the **Outline** at a time, so it works on a small local model. Each beat gets the outline, the end of the text so far, the plan's other sections, and the character sheets and styles the plan mentions by name, as far as they fit. (A workspace's only style guide is always included.) The reply lists anything that was left out. Thinking is turned off for these calls.

To steer how long the chapter is, fill in the plan's **Length** line. A harness gives the important beats more of it. An endpoint gets an even share for each beat, adjusted as it goes, and ignores any note on the line. Without a Length, the number of beats matters most: each one is written out as a scene.

#### The check against the plan

A finished draft is compared with its plan before you read it: each beat of the **Outline**, every line under **Must stay true**, **Ruled out**, **Facts** and **Knowledge**, whether something from **Background** ended up on the page, and clear breaches of your style guides and writing preferences. Margin counts the chapter's length, and any limit you set on some of its beats, itself.

- **With an agent harness**, a new conversation does the check. The one that wrote the draft then fixes what is broken, once, and those points are checked again. It all lands in one change card, and the reply lists what was fixed, what wasn't and what the plan leaves unclear. The second look sometimes finds something the first one missed. Those are listed separately, because nothing has been changed for them. This adds a few minutes to a draft.
- **With an endpoint**, the reply lists what to look at, and the draft stays as it was written. A draft that doesn't fit the context window together with its plan isn't checked.

A chapter that is too long as a whole is reported but not shortened. The check is about the plan, not about how good the prose is, and it can be wrong: use a [review](./review-mode.md) for the rest. If it fails, runs out of time or you stop it, the draft is kept and the reply says that it wasn't checked. With the content filter on, points and passages it hides are listed as *not checked*.

The Outline needs at least one beat for an endpoint, and up to 40. If you stop an endpoint draft, the finished beats are kept.

The plan's status is yours to change afterward.

#### Write a new version

For a chapter that already has text, the button is **New version of** instead. The AI reads the present text as an earlier version, writes the chapter again from the plan as it is now, and carries over passages that still work, starting with those the plan lists to keep under *From the earlier draft*. What that section says to leave out stays out. To make those choices first, click **Interview me**. Where the two differ, the plan decides. The new version is [checked against the plan](#the-check-against-the-plan) like any draft.

- **The chapter keeps its file name.** A second file would count as another chapter in searches, reviews and the chapter list.
- **Rejecting the change card brings the earlier version back.**
- Margin also keeps a copy of each version it replaces in `outputs/drafts/`, so you can still get at it after you accept. These copies aren't part of the story: searches, reviews and chats don't use them. Margin's own Git setup ignores them too, so commit the chapter first if you want the earlier version in your Git history.
- With the content filter on, the AI can't carry over a passage it sees only as a placeholder. It writes that beat new and says so.
- An endpoint can't do this yet. It can only draft a chapter that has no text.

### Review what changed

Every update appears in the conversation as a change card, and is marked in the document when the plan is open. Choose **Review changes** to go through it change by change, or **Accept all** or **Reject all**. Rejecting puts your earlier text back.

::: warning Check the warnings on change cards
In a planning conversation the AI is told to write only in `plans/` (or, for a draft, only the chapter), but harnesses can technically write anywhere in your workspace. If it changed any other file, the card warns you, and you can reject it.

If the content filter is on, the AI reads filtered text with placeholders in it. The card warns you when an update put a placeholder in place of your wording; reject that update to get your wording back. Margin can't spot a placeholder the AI has reworded, so look over changes near filtered passages.
:::

## What the AI does with plans

Plans are intentions, so the AI is never given them as established fact:

| Where | Are plans used? |
|---|---|
| Planning conversations and drafts | The conversation's own plans and the story arc, labelled as intentions |
| Chat and Edit with a harness | Listed separately as *not yet written*, with the plan for the open chapter pointed out. The harness opens the ones it needs. |
| Chat and Edit with an endpoint | Only plans you tag with `@`, the plan you have open in Chat, or plans you pin in Edit |
| Reviews | Only the lines under *Must stay true* and *Ruled out* (see [Save a ruling](./review-mode.md#save-a-ruling)). The *Developmental pass* also gets *Decisions*, so it doesn't argue with a choice you've made. Harnesses are told not to open the plans unless you ask. |
| Scene search (`margin_search`) | Left out, unless the search names the `plans` folder |
| Image prompts | Left out |

When a plan and a chapter disagree, the AI is told the chapter is what happened.

To keep plans out of harness prompts entirely, block the `plans/` folder under [Reference Files](./configuration/context.md#reference-files).

::: tip Updating plans from OpenCode
OpenCode's agent is read-only in ordinary chat. Use a planning conversation, or Edit mode, when you want it to update a plan.
:::

## Bring in plans you already have

If your plans live somewhere else, such as an outline in another folder, notes in another app, or an AI tool's own memory, moving them into `plans/` means every helper works from the same version and none of them mistakes them for story.

1. Make a **Story arc** plan for the overall direction and ending.
2. Make a **Chapter** plan for each chapter you haven't written yet, and an **Open topic** for anything still undecided.
3. Copy in only what's still current. Leave out chapters you've already written, since the chapters themselves now say what happened, and where your notes changed their mind, keep only the latest version.
4. Put anything your old notes ruled out under **Ruled out**, and unresolved contradictions under **Open questions**.
5. Check each plan's **Chapters** line against the chapter's real file name.

You can also do this in a planning conversation: paste or point to the old notes and ask the AI to sort them into plans, then review its change cards.

Keep your originals until you're happy with the plans. After that, update the plans rather than the old notes, or the two will drift apart. If an AI tool keeps its own memory of your story, ask it to use the plan files instead.

## Plans elsewhere in Margin

- **Export**: plans are listed under **Plans** but never ticked for you, because they can give away what happens next. See [Exporting](./export.md).
- **Prompts**: the instructions a harness gets at the start of a planning conversation are under **Settings > Context** as *Harness Plan Thread*. *Plan Interview* holds the interview's questions. *Plan Revise* covers taking in a review letter. *Harness Draft*, *Draft Again* and *Draft Beat* cover drafting, and *Plan Check* the check of a new draft. See [Prompts](./configuration/prompts.md).
- **Index**: `plans/PLANS.md` lists every plan, like the other folder manifests. Margin adds a line when it creates a plan; add your own line if you create a plan file by hand.
