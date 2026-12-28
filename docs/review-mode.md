# Review Mode

Review mode gives you an editor's read of a chapter. It finds problems and ranks them, and shows each one in the manuscript, so you can fix them one at a time. For a finding that needs more than a one-line fix, open a **thread** and talk it through. The thread can then rewrite a passage, or several files, for you to check before you keep the change.

The examples on this page use a small sample story: a harbour town, a lighthouse keeper named Ada, and her brother Tom. They use these files:

```
chapters/
  CHAPTERS.md
  01-The_Lighthouse.md
  02-The_Storm.md
characters/
  CHARACTERS.md
  ada.md
  tom.md            ← "Tom, the harbourmaster, keeps all twelve moorings in repair."
```

## At a glance

| Step | What you do | What Margin does |
|---|---|---|
| 1. Set up | Pick a review type, a scope and how many issues to show | Works out what your AI setup can do with this chapter |
| 2. Run | Click **Run Review** | Finds problems, ranks them in code, and writes suggestions for the top ones |
| 3. Triage | Work through the queue: accept, refine, dismiss | Highlights each issue in the editor |
| 4. Discuss | Open a thread for anything bigger | Holds a separate conversation per issue |
| 5. Change | Ask the thread to **Propose** or **Apply** a fix | Records every changed file as a changeset you accept or reject, file by file or change by change |
| 6. Recheck | Click **Recheck open** | Finds out which issues your edits have already fixed |

---

## Starting a review

Open the AI Assist panel and choose **Review** from the mode menu. The menu sits next to Edit and Chat, and clicking the mode label cycles through all three.

### Review type

The **Review** dropdown lists the review templates in the order we recommend running them:

| Template | Produces | Use it for | Depth |
|---|---|---|---|
| **Developmental pass** | Letter | Structure, pacing, stakes and the chapter hook | Quick |
| **Continuity audit** | Issues | Timeline, physical continuity, who knows what, and setting facts checked against earlier chapters and reference files | Quick |
| **Character voice** | Issues | Dialogue and point of view checked against each character's profile | Full |
| **Line & AI-pattern edit** | Letter + issues | Stock phrasing, broken metaphors, telling, rhythm, hedging, and genre craft notes | Full |
| **Repetition & tics** | Letter + issues | Repeated words, phrases and sentence openings, close echoes, habitual gestures, and your workspace's known tics. Margin counts these itself instead of asking the model | Full |
| **Freeform** | Issues | Your own request, exactly as you type it in the focus box | Full |

**Depth** is the template's preset; each template also presets its Show and Min. Once you change a template's settings, Margin keeps your choice for that template.

#### A recommended order

Work from the largest changes down to the smallest, so that later passes don't polish text an earlier pass will cut or rewrite:

1. **Developmental pass.** Its findings can cut or move whole scenes, so anything polished before it may be wasted.
2. **Continuity audit,** once the structure is settled, since moving scenes can create new continuity problems.
3. **Character voice,** before line edits, because fixing a voice means rewriting lines.
4. **Line & AI-pattern edit,** at the sentence level.
5. **Repetition & tics,** last, because every earlier rewrite adds or removes repeats. Its counts come from Margin rather than the model, so it's quick to run again after your final edits.

**Freeform** fits anywhere, for one specific check such as *does the storm arrive after the lamp is lit*.

The early passes are preset to **Quick** depth: their findings usually lead to rewrites rather than one-line replacements, so writing a suggestion for every issue would waste time. You can still ask for a suggestion on any issue.

Repetition belongs to **Repetition & tics** alone. The line edit doesn't look for echoes or known tics, so the two passes never report the same repeat.

Each template carries a badge for your current setup:

- **Full:** the template runs as designed.
- **Adapted:** the template runs with stated changes. Hover the badge to see them.
- **Unavailable:** the template can't run on this setup, and the badge says why and what would enable it.

A template that comes from your workspace rather than from Margin is marked *From this workspace*. See [Writing your own templates](#writing-your-own-templates).

### The focus box

Whatever you type in the focus box goes to the reviewer as the author's focus, whichever template you pick. With **Freeform**, it is the whole request.

> **Example focus:** *Check that the storm arrives after Ada lights the lamp, not before. Tom should not know about the broken lens yet.*

### The setup bar

| Control | What it does |
|---|---|
| **Scope** | **Whole chapter**, **Selection** (the text selected in the editor), or **Scenes** (one or more of the chapter's scenes, split at headings or `* * *`) |
| **Focus** | Checkboxes for the template's sections, such as *AI & formula patterns* and *Craft notes*. Unchecked sections are left out of the prompt entirely, which saves time and tokens |
| **Show** | How many issues go into the queue. Margin finds about twice this many and holds the rest (see [Held findings](#held-findings)) |
| **Min** | The minimum severity. Findings below it are held rather than shown |
| **Depth** | **Quick**: mechanical checks and triage only; suggestions are written when you ask for one on an issue. **Full**: every issue in the queue gets a suggestion (on an endpoint, the first five) |

The bar remembers its values per template. If you always run "Line edit, one scene, 5 issues", you set that once.

On an endpoint, the bar also shows the planned number of model calls. How long they take depends on your model.

### Preview prompt

**Preview prompt** shows the exact prompt the reviewer will receive, with the chapter summary, character profiles and reference excerpts filled in. You can edit it for this run only; the bar then shows *Custom prompt for this run*, with a button to discard your edits.

### The capability chip

The chip in the review header summarises how the review will run, for example `LM Studio · 16K · Windowed`. Click it to see in plain words what was adapted, and what a larger context window or an agent harness would change. See [Harnesses and endpoints](#harnesses-and-endpoints).

---

## Reading the results

Above the results, a short line says how the review was set up, for example *Line & AI-pattern edit · Whole chapter · show 12 · min minor · Full*. A second line appears only when it has something to add: the sections you narrowed **Focus** to (*Focus: Verdict, Craft notes*), and **Your note**, which opens what you typed in the focus box. A freeform review shows your request in full, since it is the whole review. Hover over the line to read it whole if the panel cuts it short. **×** hides the line, leaving a small **Review settings** link to bring it back; Margin remembers the choice.

### Paragraph numbers

In review mode, a small number in the left margin beside each paragraph shows its paragraph number, for example *Conflicts with "I didn't sleep" (paragraph 209)*. Reviews and threads use these numbers to point to places, so you can find each one at a glance.

A paragraph's number is the line of the Markdown file it starts on. Each blank line between paragraphs takes a number too, so a chapter's paragraphs usually go 1, 3, 5. This keeps the numbers the same as the lines the reviewing agent reads.

Other markup is numbered the same way:

- **Lists:** each item, nested ones too, has its own line, so a list numbers 9, 10, 11 with no gaps. The numbers sit in the same column as the paragraphs', clear of the bullets.
- **Quotes:** each paragraph of a quote is numbered, not the quote as a whole.
- **Headings, rules and code blocks:** each gets the number of its first line, and a code block's blank lines don't break it up.
- **Tables:** a table has one number, that of its first row.
- **Accepted suggestions that add a paragraph break:** until the chapter is reopened, the new paragraphs show as one, numbered by the first. The numbers after it already count both.

The numbers are not part of your text: you can't select or copy them, and they never reach the file. They update a moment after you stop typing, so after an edit that adds or removes lines, a number in an older review may point a little off. They disappear when you leave review mode.

To give the letter, queue and threads more height, click **Hide input** above the setup bar. It folds the setup bar and focus box into a one-line **Show input** bar, keeping anything you have typed.

### The letter

Letter templates (*Developmental pass*, *Line & AI-pattern edit*, *Repetition & tics*) produce an edit letter, shown in a collapsible **Letter** section above the queue. A short example:

> **Verdict.** A strong, atmospheric opening. The storm arrives on time and the lighthouse feels lived in. The middle third leans on weather description where Ada's choices should carry the scene.
>
> **Top revisions**
> 1. Cut the second description of the waves before Ada climbs the stairs.
> 2. "A breath she didn't know she was holding": replace it with something only Ada would notice.
> 3. Tom's line "I'm fine, honestly" sounds unlike his profile (terse, never reassures).
>
> **Word count:** 3,412 (target 2,500–3,500).

Margin fills the word count and repetition tallies itself and gives them to the model as facts. The *Top revisions* list is the top of Margin's own ranking, so the model never invents counts or re-ranks its findings.

#### Plans for later chapters

A chapter doesn't have to settle everything it raises. The *Developmental pass* is given what you've [planned](./plans.md) for the chapters after it: the next plan's *Purpose* and *Outline*, the *Purpose* of up to five plans after that, and the story arc's *Threads to pay off*. It's told to treat these as intentions, not events. So it doesn't fault this chapter for something a later one picks up, but it can point out a line that gives a later moment away, or a later scene that needs something set up here. Dropped plans and blocked files are left out. When a harness works with an endpoint for explicit content, a line Margin recognises as explicit is shown to it only as *planned, but hidden*, so the review may ask you to check that plan.

The letter ends with **Carried forward**, a short list of what the chapter leaves open and which plan picks it up:

> - Who cut the rope: planned for chapter 3, beat 2.
> - Not planned yet: does Ada find out that Tom kept the key?

The *Not planned yet* lines are there to plan from. When you click [**Interview me**](./plans.md#be-interviewed) on a later chapter's plan, the AI is given these lists from the last three reviewed chapters before it, and can ask you about what's still open.

Only a harness writes *Carried forward*. On an endpoint the letter is written from the findings alone, so the section is left out, though the review still takes the plans into account.

If the letter asks for more than you want to fix by hand, click **Revise the plan** at the end of it. That takes the letter into the chapter's plan, so you can [draft a new version](./plans.md#revise-the-plan-from-a-review-letter) that keeps the best of this one.

### The triage queue

Each finding is an **issue**. The queue groups issues by letter section and sorts them by priority, then severity. Issues come in four kinds:

| Kind | Looks like | Example |
|---|---|---|
| **Span** | One phrase, with a ready replacement | "a breath she didn't know she was holding" → "Ada counted the seconds between flashes" |
| **Passage** | A run of sentences, highlighted with a lighter wash | Paragraphs 3–4 explain Ada's fear after the scene has already shown it |
| **Chapter** | One pattern with many occurrences, each underlined with dots | "suddenly" ×9; selecting the issue highlights all nine |
| **Cross-file** | Text that disagrees with another file | Chapter 2 says the harbour has *fourteen* moorings; `characters/tom.md` says *twelve* |

Click an issue in the queue, or its highlight in the editor, to open the popover.

Only open issues stay highlighted in the text. Once an issue is applied, resolved or dismissed, its highlight and underlines go away, so the text you have already dealt with reads clean. Open it from the queue to see where it was: while it is open, its text is marked again (green for an applied replacement, grey for a dismissed issue), and the popover offers **Revert** or **Reopen**. Words you cut leave nothing to mark, so a small dashed line shows where they were. Editing the text of a resolved or dismissed issue doesn't make the issue go stale. An applied issue still goes stale if you edit its replacement, because Revert could no longer put the original back.

To make room in a long queue:

- The **›** at the start of a card folds it to one line, showing just its rank, title and severity. Click it again to unfold it. Folding a card doesn't select the issue.
- The **⇕** button at the end of the filter row folds every card listed, or unfolds them all once they are folded.
- **Hide closed (N)** in the filter row hides applied, resolved and dismissed issues and drops them from the counts. **Show closed** brings them back, and with them **Revert** for an applied issue. If every issue is closed, a **Show them** link stays in the queue.

Margin remembers folded cards for each run, and keeps the hide setting between sessions.

### Issues with several locations

A chapter issue such as "suddenly" ×9 points at every place the word appears. Fixing it rarely means changing all nine the same way: keep the strongest uses and vary or cut the rest. Its queue card shows the current occurrence with **‹ 1/9 ›** instead of a struck-out quote, and its popover lists every location with its words in context.

A continuity error, a contradiction or an echo involves two passages: the one to change, and the one it conflicts with. Reviews record the second passage too, as **Evidence**: in the same chapter (*Evidence · Here*) or in another file, such as the line of a character sheet a finding cites (*Evidence · ada*). Clicking an evidence row in another file opens that file. A structure or pacing note about a passage can cite other passages the same way, as the scene it echoes or the beat it delays: the passage comes first (*Here*), then each cited passage, and the navigator steps through them. **Suggest a fix** in its thread lists them all and asks what to change where.

For these conflicts (continuity, consistency, a character acting against their sheet) the popover asks **Which is right?** with a button for each passage. The one you pick stays as it is (marked *right*), and the others are what to change, with **Edit**. If you pick the first passage, the suggestion is set aside, since it would rewrite the passage you just said is right; Accept and Regenerate go away. **Change** clears your answer. Your choice is saved with the run.

**Suggest** on a location's row writes a fix for that passage alone, with the same call as Regenerate. For a conflict it is told which side you said is right; for a repeated word, to vary or cut just that use. The fix appears under the row, struck-out words then new ones, and is saved with the run. **Accept** there changes only that passage (Ctrl+Z undoes it), marks the row edited, and leaves the issue open for the rest. **Dismiss** discards the fix. Suggest is offered for passages in the open file. Runs made before this change list only the first passage; their diagnosis names the other by paragraph.

- **‹ ›** on the card or in the popover, or **Alt+↓ / Alt+↑** (Option on a Mac), moves to the next or previous location. The editor scrolls there, and the current location gets a stronger outline than the others.
- Click a row in the popover's list, or an underlined occurrence in the manuscript, to jump straight to it.
- **Edit** on a row goes to that occurrence and puts the cursor after it, ready to rewrite. Once you change the words, its underline goes, the row is marked **edited**, and the issue stays open for the rest. Editing in the manuscript directly works the same way.
- **Keep** marks a use you want as it is: its underline turns quiet and it no longer counts as left to fix. Click **Kept** to undo it. Kept uses are saved with the run.
- The popover's progress line tracks you through it, for example *4 of 9 left · 7 uses, flagged at 5*. For a counted finding it compares the uses left with the level the word was flagged at, and the queue card shows how many are left. Edited uses are counted as gone, so treat this as a guide.
- Each location is found again by the words around it, so a use you rewrote shows as **edited** rather than taking over another use of the same words. A lone quote mark before a line of dialogue doesn't count as surrounding words, since many lines start with one.
- **Recount** (on findings Margin counted, such as repeated words and sentence openings) saves the chapter and counts again, exactly and without a model call. If the word is still over its limit, the issue's count, title and locations are refreshed, and the uses you kept stay kept. If it is under the limit now, the issue is resolved with the new count as its note, for example *Recounted: 9 → 4 uses, under the limit of 5.* A sentence opening is counted only where it starts a sentence, so "and I didn't move" doesn't count towards an "I didn't" opening.
- **Mark resolved** appears once every location is decided, or once a counted word is under its limit.
- A location in another file shows that file's name; moving to it opens the file.

### The popover

Most suggestions are new wording, but not all. A suggestion can also be one of these:

- **A cut.** The words are struck through and nothing takes their place. The button reads **Cut** instead of **Accept**. If the cut takes out a whole paragraph, the empty line goes with it.
- **Something to decide first.** Some problems have no right wording until you settle a question, such as what Ada knew when she left the lighthouse. The popover says what has to be decided, and **Discuss ›** is the main button. If you want wording anyway, click **Write suggestion**.

A short line under the suggestion says why it works.

Each suggestion also has a **risk label**, in the queue, the popover and the thread. It says how likely the fix is to change what the story says, which is not the same as how serious the problem is:

| Label | What gets it |
|---|---|
| **Low risk** | Grammar, stock phrases, filler, and cuts of narration that repeats something in the same paragraph or the one next to it |
| **Medium risk** | Rhythm, voice, images, facts, any dialogue, a name, number or time added or dropped, a "not" added or removed, wording from **Regenerate** or **Refine**, and cuts of something said elsewhere in the same scene |
| **High risk** | Why someone acts, structure, explicit passages, the last three paragraphs of the chapter, anything in another file, repeats of an earlier scene or chapter, and anything you have to decide first |

The AI names the kind of fix. Margin then checks the text and can only raise the level: also one step each for a critical finding, more than 40 words, a cut of more than one sentence, or a passage where you dismissed or resolved an earlier finding. Point at the label to see the reasons.

To change a label, choose another level from it. New wording gets a new label. The chips above the queue show one level at a time. Margin applies nothing by itself, whatever the label. Suggestions from older reviews have no label.

- **Accept** (or **Cut**)**:** put the suggested replacement into the manuscript. Ctrl+Z (Cmd+Z on a Mac) undoes it, and **Revert** puts the original text back. Revert also works after you close and reopen the chapter. For a cut it needs the text on either side to be much as it was, because that is how Margin finds the place.
- **Regenerate:** write a different suggestion. If an issue has no suggestion yet (as with *Quick* depth, after the first five on an endpoint, or when you stopped the review), this button reads **Write suggestion**. Until it has one, the quoted text is shown plainly, labelled *Quoted Text*, in both the popover and the queue card: it marks what the finding is about, not words to delete. Once a suggestion is written, the quote is struck through as the text the suggestion would replace or cut.
- **Refine:** tell the reviewer how to change the suggestion, for example *"Keep it under ten words and use the lamp."*
- **‹ ›:** step through earlier suggestions. You can also edit the suggestion by hand before you accept it.
- **Ref:** where the issue cites another file, open that file at the cited passage, even if the file's line numbers have changed since.
- **Discuss ›:** open the issue's thread. This is the main action for passage, chapter and cross-file issues, which have no single replacement to accept.
- **Dismiss:** take the issue off the queue. **Reopen** brings it back.

The popover's telemetry button shows the exact calls behind the issue: the call that wrote its suggestion, its latest Regenerate or Refine, or else the review run that found it. Findings Margin counts itself (repetition, rhythm) made no model call, so they show what was counted and where.

### Apply several fixes at once

**Review fixes (N)** above the queue opens a window with the chapter's low and medium-risk fixes that are ready, in story order. Low ones start ticked. Medium ones don't, and say why they are Medium. High-risk fixes stay in the queue.

- **See a fix in context:** point at it, or move to it with the keyboard. A pop-up shows the whole paragraph with the fix in place and the paragraphs around it. For a repeat, the words that already say it are highlighted. Other ticked fixes nearby are shown as they will read, with a dotted underline. **Esc** closes the pop-up.
- **Find it in the chapter:** click the row to scroll the chapter to it.
- **Change the wording:** not here. **Discuss ›** opens the issue's thread, or use the queue.
- **Apply N fixes** saves the chapter with the ticked fixes in it. Anything Margin had to skip is listed with the reason, such as a label that has gone up since. Fixes you didn't tick stay in the queue, and stay unticked if you go back to the list. Finish or stop a running AI edit first, and accept or reject its changes.

Some fixes can't go in together: two in the same paragraph or list, two whole paragraphs cut side by side, or a cut and a change to the words it repeats. Ticking one holds the other back, and you can apply it afterwards.

Each applied fix has its own **Undo**, in the window and later under **Applied together** above the queue. If you have edited the paragraph since, Undo changes nothing and shows you both versions. **Revert** on the issue does the same.

### Issue status

| Status | Meaning |
|---|---|
| Pending | Not dealt with yet |
| Applied | A suggestion was accepted, or a change proposed in the issue's own thread was. The queue offers to mark it resolved |
| Resolved | Done, with an optional note saying how |
| Dismissed | Set aside |
| **Affected** | Another thread changed the text this issue points at. A **Changed by thread** link opens that thread |
| Stale | The quoted text is gone and nothing explains why. Margin falls back to the scene it was in |

### Held findings

Margin finds broadly but shows narrowly. Findings that rank below your **Show** count, or below **Min** severity, wait in a collapsed list under the queue ("17 more lower-priority findings"). They have no editor highlights. Point at one to read the whole finding and why it isn't in the queue. **Promote** moves one into the queue and writes its suggestion (letter templates such as the Developmental pass move it without one; use **Write suggestion** if you want it). If a suggestion can't be written, the finding still moves and Margin says why (the model call failed, the quoted text has changed, or the reply wasn't usable). **Promote top 5**, under the list, does the same for the five that rank highest. When five or fewer are left, it becomes **Promote all** and takes every one. The list already shows every held finding, and nothing is re-run to find more.

Three kinds of finding are set aside in the same list, with a label, instead of being ranked. **Promote top 5** skips them, but you can still **Promote** one, or use **Promote all** once only these are left:

- **Settled earlier:** the finding repeats one you applied, resolved or dismissed in an earlier review of the same chapter. Each review is told what you already settled there, and Margin checks for repeats the model reports anyway. A different problem in the same passage still goes in the queue. So does a counted word whose count has grown since you settled it. Reopening the earlier issue, or deleting its run, lets it be raised again.
- **Outside this review:** the finding is about something the review type leaves to another one, such as pacing in a *Line & AI-pattern edit*. If you ask about that topic in the focus box, it counts as part of the review.
- **Against a ruling:** the finding argues against something you [saved as a ruling](#save-a-ruling). It's kept in case the ruling itself is the problem.

Issues that threads discover along the way are also held, marked *New, from thread …*, until you promote them. A run accepts at most 10 such additions, so threads can't grow the queue without limit.

### Runs

Each review is a **run**, saved under `outputs/reviews/` in your workspace with its letter, issues, threads and changesets. The run picker (**Runs**) opens or deletes earlier runs, so last week's review of chapter 1 is still there after you review chapter 2. The **History** button at the top right of the AI Assist panel lists the same runs on its **Reviews** tab, from any mode; it starts there in Review mode, and opening a run switches to Review mode.

---

## Issue threads

A thread is a separate conversation about one issue. Open one with **Discuss ›** on an issue, or with the thread button on its queue row. Open threads appear as tabs next to **Queue**. A tab whose thread finishes while you are on another tab gets a badge. A message you've started but not sent stays in its thread when you switch tabs, and Margin keeps it if you close the app. The issue's description at the top of a thread shows three lines; hover over it to read the rest.

When you send a message it moves to the top of the thread, with a line under it that shows the AI is working. The reply follows below, and the thread doesn't scroll by itself, so you can read from the start. Opening a thread shows your latest message and its reply the same way.

The **General** tab holds the conversation about the whole review, such as *"Which of these issues are about Tom?"* or *"Outline what chapter 3 should resolve."*

### Suggest a fix

**Suggest a fix**, next to **Send** in an issue's thread, asks the reviewer how to resolve the issue, in Discuss mode, so nothing changes yet. The question fits the issue:

- **A repeated word or phrase:** which uses to keep and which to change, with replacement text (or "cut it") for each one to change, aiming under the limit Margin flagged it at. Every use is listed with the words around it, along with the ones you have kept or already edited, so the reply leaves those alone.
- **A continuity clash or contradiction:** which passage is right and why, then the replacement for the other one. If you have already answered **Which is right?**, it asks only for the replacement.
- **Anything else:** a replacement for the passage with a sentence on why, plus one genuinely different alternative.

The reply gets **Apply this**, like any Discuss reply. To review the edits first, switch to **Propose** and ask for "the changes you suggested" instead.

### Discuss, Propose, Apply

The mode next to **Send** sets what a turn is allowed to do:

| Mode | What the assistant does | File changes |
|---|---|---|
| **Discuss** | Talks it through and can show wording inline | None |
| **Propose** | Writes the change into the files | Kept as a **pending** changeset for you to review |
| **Apply** | Makes the change | Kept as a pending changeset, or accepted straight away if *Auto-accept thread changes* is on in **Settings > General** |

A typical exchange on the moorings issue:

> **You (Discuss):** Tom's profile says twelve moorings but chapter 2 says fourteen. Which should win?
>
> **Assistant:** Chapter 1 also mentions "the twelfth mooring, nearest the lighthouse", so twelve is established twice. I'd change chapter 2 to match.
>
> **You (Propose):** Do that, and keep the sentence rhythm.
>
> **Assistant:** Changed "fourteen moorings" to "twelve moorings" in `chapters/02-The_Storm.md`.
> *Changes from turn 2 · 1 file · pending*

Under a reply that proposes wording, an **Apply this** button sends "Apply the version you proposed above." in Apply mode, so you don't have to type it.

Other actions on a thread:

- **Mark resolved:** mark the issue resolved straight away. **Resolve with note…** asks how it was resolved first (*"Moorings fixed to twelve in chapter 2"*).
- **Dismiss:** set the issue aside.
- **Jump to anchor:** show the issue's passage in the editor.
- **Split from here:** turn a message into a new child issue with its own thread. Use it when a side point deserves its own work, for example *"Tom's dialogue tic, 'honestly', shows up in every chapter."*
- Each turn has its own telemetry button showing its prompt and output.

### Save a ruling

Some of what you say in a thread holds beyond the one passage: *"She'd never tell them why she stayed."* Saved as a **ruling**, it's one line in your plan, so you don't have to explain it again.

When the AI notices you've said something like that, its reply ends with a card showing the line and where it would go. **Save** writes it, **Edit** lets you change the wording first, and **Not now** closes the card. To save something it didn't pick up, click **Save as a ruling** under the turn with your message. Nothing is written until you click **Save**.

| Save it to | For |
|---|---|
| **Must stay true** in the chapter's plan | A limit on the story |
| **Ruled out** in the chapter's plan | An idea to avoid |
| **Background** in the chapter's plan | Why someone acts as they do |
| The same sections of the story arc | Something that holds for the whole story |
| Writing preferences | A rule about style |

If the chapter has no plan yet, Margin makes one. **Undo** under the saved ruling takes the line out again. It leaves a plan that was made for it, and it won't remove a line you've changed since.

Later drafts and draft checks read the ruling with the rest of the plan. Reviews, threads and suggestions get only the lines under *Must stay true* and *Ruled out*, from the chapter's plan and the story arc. The *Developmental pass* also gets *Decisions*, so it judges how well the chapter carries out a choice you've made, such as its ending, instead of arguing with it. Reviews never get *Background*. The *Developmental pass* also reads [what later chapters are planned to do](#plans-for-later-chapters). A suggestion that touches a ruling is at least Medium risk. With the endpoint on for explicit content, rulings Margin recognises as explicit are left out of what a harness is given.

If a chapter has more rulings than fit in the prompt, each section gets an equal share of the room first. The review's notes then say how many were left out. Writing preferences have a limit too: Margin reads only the first 6,000 characters, so it won't save a ruling to a file that is already longer.

Small endpoints (the *chunked* and *minimal* tiers) don't offer rulings themselves, but **Save as a ruling** still works.

### Sending a selection

Select text in the editor while in Review mode and a small router appears with an optional note box:

- If the selection overlaps an open issue, it offers **Add to thread …?** (Enter accepts).
- Otherwise it offers **New issue from selection**, which creates an issue for that passage, opens its thread and sends your note as the first message.
- Or send it to **General**.

The selection menu over the text offers **+ Note** in place of **+ Margin**: it puts the cursor in the note box, and brings the box back if you closed it. **Rewrite** and **Imagine** work as in the other modes. Before a review is open there's no note box, so **+ Note** isn't shown.

> **Example:** select *"The lamp had never failed in forty years"* and write *"But chapter 1 says it failed during the last storm."* The new thread starts with that question about that sentence.

### One writing turn at a time

Discuss turns can run in several threads at once. Propose and Apply turns change files, so only one runs at a time. A second one waits and shows which thread it is waiting for.

While a writing turn runs:

- Your unsaved edits are saved first, then autosave pauses until the turn finishes. You can keep typing; anything you write meanwhile is merged with the thread's changes, and if you both changed the same paragraph your version wins.
- Switching files is blocked while the open file has unsaved changes, so nothing is saved halfway through the turn.

On a local endpoint that serves one request at a time, all review calls to it (threads, reviews and Simple Assist) take turns in a queue instead of colliding.

---

## Changesets

Every Propose or Apply turn records the files it changed, with before and after copies, as a **changeset**. It appears as a card in the thread, for example *Changes from turn 3 · 2 files · pending*. The card's main button is **Review changes**; **Accept all** is there too, for when you have already read the reply.

The queue header counts the ones you haven't reviewed (*"2 changes awaiting review"*). The commit dialog warns before you commit a file that still has a pending changeset.

### Seeing a proposed change in the document

While a change is undecided, Review mode marks it in the document itself, in every file the changeset touched:

- New words are highlighted in green, and the words they replace are struck through beside them.
- When most of a paragraph was rewritten, the old paragraph is shown struck through above the new one instead.
- **Review** at the end of the change opens the changeset viewer at that change.

Click a file name on the changeset card to open that file and scroll to its first change. The marks go away once you accept or reject the change, or rewrite its passage yourself. They are only drawn on screen and are never saved in your files. While the Git diff view is on, its own marks are shown instead.

### Reviewing a changeset

**Review changes** (or **Diff**, once the changeset is settled) opens the changeset viewer: a side-by-side, paragraph-aligned diff with a tab per file. Its title names the issue and the turn, for example *Changes for #3 Ada's eyes · turn 2*.

Each change shows the unchanged paragraph just above and just below it, dimmed, so you can read it in place. Long neighbours are shortened to the part next to the change. Within the change, only the words that differ are marked: struck through in red on the *Before* side, green on the *After* side.

- **Per change (hunk):** accept or reject each changed paragraph on its own, or **Edit** it first.
- **Per file:** **Accept file** or **Reject file**.
- **Whole changeset:** **Reject all** or **Accept all**, in the viewer or on the card.

The changes are already on disk while they are pending. **Accept** keeps them; **Reject** restores the earlier text. Rejecting uses a three-way merge, so edits you or another thread made to the same file since then survive.

A pending change whose text has since been rewritten, by a later turn or by you, is marked **superseded**. It has no **Accept** or **Reject**, and **Reject all** and **Accept all** leave it alone, because either would put older text back over the newer wording. Superseded changes don't count as awaiting review. If the newer text goes away again, for example because you reject the later turn's change, the earlier change is undecided again.

> **Example:** turn 1 proposes *"She looked toward the door."* and you leave it pending. Turn 2 rewrites the same sentence as *"Her eyes went to the door."*. Turn 1's change now shows as superseded, the queue header counts only turn 2's change, and nothing you do with turn 1 brings back the original sentence.

### Editing a change

**Edit** on a change turns its *After* side into a text box with the proposed wording. Change it and **Save** (Ctrl+Enter, Cmd+Enter on a Mac), or **Cancel** (Esc). Your wording goes into the file and the open editor straight away, and it is what Accept keeps. The other changes keep their accept or reject decisions, and a change you had rejected comes back as pending once you edit it. If your text matches the original, the change disappears. Edit is offered for changes to existing files, not for created, deleted or renamed ones.

### Accept all and Accept remaining

When nothing has been rejected, the bulk button reads **Accept all**. Once you reject any change, it reads **Accept remaining** and accepts only what is still undecided. Your rejections stay rejected, and the tooltip says how many.

> **Example:** a thread changed `characters/tom.md` in two places and also edited both chapters. You reject the first profile change, which is why "twelve moorings" stays in the profile. The button now reads **Accept remaining**, with the tooltip *"Accept the 3 undecided changes; 1 rejected change stays rejected"*. One click accepts the other profile change and both chapters, and the moorings stay at twelve.

When everything left has been rejected, the button is greyed out.

### How changesets keep the queue current

After you accept a changeset, Margin re-checks every open issue in the files it touched:

- The change came from the issue's own thread → **Applied**, with an offer to mark it resolved. This waits until every change in the changeset is decided, and an earlier proposal you left alone doesn't hold it back. Reverting the change puts the issue back in discussion.
- Another thread rewrote it → **Affected**, linked to that thread.
- Its text is still there → no change.

### Recheck open

**Recheck open** asks which open and held issues still apply to the current manuscript. Margin re-anchors each issue first, which costs nothing, and only asks the model about issues whose text actually changed. Issues that no longer apply are resolved, and a message reports how many.

### Known tics

On a resolved repetition issue, **+ Known tic** adds the phrase to `prompts/reviews/known-tics.md` in your workspace. Later *Repetition & tics* runs count every known tic automatically.

```markdown
# Known tics

- suddenly
- honestly
- a breath she didn't know she was holding
```

One phrase per line or bullet, up to 200 characters each. Lines starting with `#` or `>` are ignored.

---

## Harnesses and endpoints

Review mode runs on an agent harness (Claude Code, Codex, OpenCode, Antigravity) or on an endpoint (LM Studio, Ollama or any OpenAI-compatible server). It adapts to what each can do instead of hiding features.

### Agent harness

The harness reads the chapter and whatever reference files it needs, records findings as it goes, and in threads edits files directly. Each thread keeps its own harness session, so later turns resume the conversation.

The review itself only looks for problems. Then each finding in the queue gets a suggestion of its own (at *Full* depth), three at a time:

- The findings appear first, marked *Writing suggestion…*, and fill in as each one is ready. You can start on the queue straight away. Opening an issue that is still waiting moves it to the front.
- Margin checks each answer before you see it. The words to change must be in that paragraph, and the new wording must not repeat a word or phrase the chapter already uses close by. An answer that fails goes back once. The second answer may repeat a single word, but if it fails in any other way, the issue says why it has no suggestion.
- **Stop** keeps the suggestions that are finished. The other issues offer **Write suggestion**.
- When you open the issue's thread, it carries on from the conversation that wrote the suggestion, so you can ask "why not cut it?" straight away.

This uses more tokens than one prompt for everything.

#### With the endpoint on for explicit content

If **Use endpoint for NSFW editing and review functions** is on, the harness reads a filtered copy of the chapter through the bridge, and Margin chooses who writes each suggestion:

- **Explicit passages go to your endpoint only.** The harness is never asked about them. A paragraph that is explicit in part counts as explicit, and so does a finding that cites such a paragraph. If Margin can't tell, for example because the quoted text has changed, the endpoint writes that suggestion too.
- **Everything else goes to the harness,** three at a time as above. Anything explicit from elsewhere in the workspace (summaries, character notes, decisions in other threads, your writing preferences) is left out of what Margin sends it.

Both work at the same time, so ordinary passages don't wait for the endpoint. The endpoint writes the first five of its findings by itself, and the rest when you click **Write suggestion**. If one side fails, the other carries on, and the issues say why they have no suggestion. **Write suggestion** and **Promote** choose in the same way. **Regenerate** and **Refine** always use the endpoint while it is on.

Margin recognises explicit text by its words, so a passage that is only suggestive counts as ordinary. The harness is told to read chapters only through the bridge, but Margin can't lock the files themselves. If the bridge can't be attached, the review stops instead of running without it.

Every harness review and thread gets Margin's MCP bridge, so the harness can use these tools:

- **`margin_search`:** keyword search over every scene in the workspace. For continuity it can be limited to chapters before the one under review. The harness uses it to find the earlier passage that establishes a fact (where Ada left the lamp, how many moorings the harbour has) without reading whole chapters. In a thread, every **Propose** and **Apply** message tells the harness to look up any story fact from outside the passage before writing it, and to name the chapter it came from. A **Discuss** message asks for the same check only when the reply offers wording for the text.
  - **Continuity audits must use it.** Chapter summaries leave out most details, so an agent that relies on them can miss a contradiction. Margin counts the searches. If a *Continuity audit* ran fewer than four different ones, Margin asks the same session once to check more details before it shows the results. If searches are still missing, the run notes say so. The first chapter has nothing earlier to search, so it is exempt.
- **`margin_get_manifests`:** every folder manifest in one call. Like `margin_search`, it leaves out `plans/` unless asked for that folder, so an unwritten event isn't mistaken for one that happened.
- **Recording tools:** in reviews, findings are recorded as they are found, so a stopped run keeps them and the issue cap is enforced. In threads, issues can be added, updated or resolved.

With an endpoint configured, the bridge also offers its model-backed tools: privacy-filtered reading, fact extraction and continuity audits. Without one, the harness reads files with its own tools and the bridge offers only the tools above, none of which call a model.

Margin bounds every harness run with watchdogs:

| Watchdog | Default |
|---|---|
| Wall clock per review run | 15 minutes |
| No progress (no tool call, finding or text) | 4 minutes |
| Same tool, same arguments | Stops after more than 3 repeats |
| Text streamed without recording any finding | 20,000 characters |

A stopped run keeps everything it recorded, and **Continue** resumes the same session with "Finish recording, then stop." To change the limits, add a `review_watchdogs` entry to your settings file. A per-harness entry overrides the general one:

```json
"review_watchdogs": {
  "wall_clock_s": 1200,
  "no_progress_s": 300,
  "claude-code": { "wall_clock_s": 1800 }
}
```

### Endpoint tiers

An endpoint can't open files or call tools, so Margin assembles the context itself and splits the work into short, single-purpose calls. How much fits depends on the endpoint's context window and on the length of the chapter you are reviewing:

| Tier | When | How the review runs |
|---|---|---|
| **Whole** | The chapter, the template and the references fit | Triage over the whole chapter, then a call for each suggestion |
| **Windowed** | The chapter fits, but not with references | Suggestions are written from a window around each finding; references are summarised |
| **Chunked** | The chapter doesn't fit | The chapter is triaged in chunks, followed by a final pass over the findings |
| **Minimal** | The window is under about 8K tokens | Review a selection or a scene. Chapter review is unavailable |

At *Full* depth the first five findings in the queue get a suggestion by themselves, one call each and one at a time. For the others, click **Write suggestion** on the issue. The findings and the letter appear first, so you can start before the suggestions are done. Each call gets the chapter, or as much of it around the passage as fits, and Margin checks the answer as it does for a harness. If the endpoint fails three times without one success, Margin stops asking and the issues say why.

The same 16K model can review a 2,000-word chapter whole but has to chunk a 5,000-word one. A thinking model reserves room for its reasoning, so it may land a tier lower.

An endpoint can't search or call audit tools, so Margin does both before triage:

- **Earlier scenes:** *Continuity audit*, *Character voice* and *Freeform* reviews get the scenes from earlier chapters that share the chapter's names and your focus words. Margin finds them with the same scene search the bridge uses. Later chapters are never included. The run notes say how many scenes were added, and the Run view lists them under the *search* stage.
- **Timeline audit:** *Continuity audit* reviews get a short timeline (days, times, places, events) for the chapter and the two chapters before it. On Whole and Windowed tiers Margin extracts any missing timeline with one call per chapter. On Chunked it uses only timelines already cached. The cache is shared with the bridge's own audit tools and is refreshed when a chapter changes, so each chapter is audited once.

> **Example:** a Continuity audit of chapter 2 on a local model is given chapter 1's scene "The harbour has twelve moorings" and its timeline ("Monday morning: Ada lights the lamp"). When chapter 2 says *fourteen moorings* on *Tuesday*, the model can cite the earlier passage instead of guessing.

On an endpoint, threads work like this:

- **Context:** each turn rebuilds its context from a briefing, the passage, a rolling summary of earlier turns (including what you already rejected) and the most recent turns.
- **Propose and Apply:** the model rewrites only the paragraphs around the issue. Margin writes the result and records it as a normal changeset.
- **Changes to other files:** these become follow-ups. Type some search words (`moorings`) and click **Locate**. Leave the file box blank to search every chapter and reference file, or name a file (`characters/tom.md`) to search only that one. Pick a passage, then **Apply** an instruction to it. Each follow-up is its own changeset.

### Feature summary

| Feature | Harness | Whole / Windowed | Chunked | Minimal |
|---|---|---|---|---|
| Template review (letter + issues) | Full | Adapted | Adapted | Selection only |
| Scene search | Tool, any time | Earlier scenes added | Fewer earlier scenes | — |
| Cross-chapter continuity | Full | Timeline audit | Cached timelines only | — |
| Repetition, word count, known tics | Full | Full | Full | Full |
| Threads: Discuss | Full | Full | Passage + summary | Selection threads |
| Threads: Propose and Apply | Full | Full | Small regions | Selection only |
| Changes to several files | One turn | Follow-ups | Follow-ups | — |
| Recheck open | Full | Batched | Batched | Re-anchoring only |

---

## Writing your own templates

Templates are Markdown files with front matter. Margin's built-in templates live in its `prompts/reviews/` folder. To add your own, or to override a built-in one, put a file in `<workspace>/prompts/reviews/`. Workspace templates are versioned with your story and are never read as story material.

A template with the same `id` as a built-in one replaces it in that workspace; a new `id` adds a review type. A minimal example:

```markdown
---
id: dialogue-pass
name: Dialogue pass
description: Tags, beats and whether each speaker sounds like themselves.
applies_to: chapters        # chapters | any
output: issues              # issues | letter | letter+issues
scope: chapter              # chapter | selection | scenes
show: 10
min_severity: minor
context:
  characters: mentioned     # profiles of characters who appear in the chapter
  styles: active
  reference: relevant       # any other folders you've added, chosen by relevance
  neighbors: { before: 1 }  # summary of the previous chapter
  earlier_scenes: 3         # endpoint runs: up to 3 earlier scenes from Margin's scene search (0-8, default 0)
  decisions: true           # the Decisions in the chapter's plan and the story arc, as settled choices (default false)
  plans_ahead: true         # what later chapters are planned to do, so the review doesn't ask for it here (default false)
  scene_searches: 2         # harness runs: at least 2 different scene searches, or Margin asks for more (0-10, default 0)
out_of_scope: [pacing, plot]  # topics to leave to other review types (optional)
sections:
  - { key: tags, label: Dialogue tags, to: issues, kind: span, weight: 2 }
  - { key: voice, label: Voice, to: issues, kind: passage, weight: 3 }
---
You are a dialogue editor. Review {{target}}{{#if target_title}} ("{{target_title}}"){{/if}}.
{{#if characters}}

CHARACTERS:
{{characters}}
{{/if}}
{{#if author_focus}}

AUTHOR'S FOCUS: {{author_focus}}
{{/if}}

Flag dialogue tags that tell the reader how a line was said when the line already shows it,
and lines that don't sound like the character's profile.
```

::: v-pre
**Variables** are filled in before the run. Any `{{#if name}}…{{/if}}` block drops out when its value is empty.

| Variable | Filled with |
|---|---|
| `{{target}}`, `{{target_title}}` | The chapter's path and title |
| `{{target_summary}}`, `{{previous_summary}}` | The chapter's and the previous chapter's entries in `CHAPTERS.md` |
| `{{characters}}` | Profiles (or manifest lines, on smaller tiers) of characters named in the chapter |
| `{{reference}}` | Relevant files from other folders |
| `{{genre}}`, `{{target_words}}` | Workspace review settings (below) |
| `{{craft}}` | The files listed under `includes:`, such as `includes: [craft/{{genre}}.md]` for the genre's craft module (`fiction` or `romance` ship with Margin) |
| `{{known_tics}}` | Your known-tics list |
| `{{author_focus}}` | What you typed in the focus box |

:::

Built-in templates must work in any workspace, so they refer only to `chapters/`, `characters/` and `styles/`; other folders are reached through `reference: relevant`. A workspace template may name folders you've added yourself, but it will then only work in workspaces that have them.

**Workspace review settings** go in `<workspace>/prompts/reviews/settings.yaml`. Every value is optional:

```yaml
genre: mystery              # picks craft/mystery.md if it exists; inferred from your styles otherwise
target_words: 2500-3500     # or 3000 (±10%), <4000, >2000; empty means length isn't checked
known_tics_file: prompts/reviews/known-tics.md
```

The prompts that drive threads (*Harness Review Thread*, *Review Thread*, *Review Thread Summary*) can be edited in **Settings > Context > Agent Prompts**, alongside the other review prompts.

---

## Telemetry

Everything is logged locally, in `outputs/ai_logs/` and with each run; nothing leaves your machine. The review header's telemetry button opens the **Run** view:

- **Stages:** the stage timeline (metrics → triage → rank → letter → suggest on an endpoint), with calls, tokens and time for each.
- **Funnel:** found → shown → held.
- **Guard trips:** which calls were cut off, and why.
- **Notes:** what was adapted for your setup.
- **Template:** the template that was used and its source.

Each issue popover and each thread turn has its own telemetry button. See [Debugging](./debugging.md).

## Where things are stored

```
outputs/reviews/
  index.json                      list of runs
  <run_id>/
    run.json                      template, focus, harness, tier and notes
    summary.md                    the letter
    issues.json                   the queue and held findings
    threads/<issue_id>.jsonl      one line per turn
    threads/rulings.json          rulings offered and saved from this run
    changesets/<id>/              manifest.json, before/, after/
outputs/cache/search/              the scene search index (shared with the bridge)
outputs/cache/audit_facts/         cached timeline audits, one file per chapter
<workspace>/prompts/reviews/      your templates, settings.yaml, known-tics.md
```

`outputs/` is git-ignored. `prompts/reviews/` is not, so your templates and known tics are versioned with the story. Deleting a run from the run picker also deletes its telemetry.
