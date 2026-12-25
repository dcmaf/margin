# Faster, better reviews: design proposal

Status: design agreed, 2026-12-24. All six steps are built (see [Build order](#build-order)).

## Summary

Four changes, in build order:

1. **One prompt per suggestion.** The review only finds problems. Each finding the author will see then gets its own prompt, which can also answer "cut this" or "this needs a discussion".
2. **Risk labels and batch apply.** Low and Medium fixes are listed in one window, before and after, and the ticked ones are applied together. Only fixes that can't change what the story says start ticked. High-risk fixes are still handled one at a time.
3. **A draft check against the plan.** A separate check compares a new draft with its plan and fixes clear breaches before the author reads it.
4. **Saving rulings to the plan.** When the author settles a point about the story in a thread, one click records it where later drafts and reviews will read it.

The order matters. Batch apply is only safe once suggestions are good enough to accept, so 1 comes before 2. Changes 3 and 4 don't depend on the first two, but 4 makes 3 stronger, because each saved ruling is something the next draft is checked against.

Two rules hold throughout:

- **Risk is about meaning, not severity.** A critical grammar error is safe to fix. A minor change to why someone leaves the room is not.
- **Code decides what may be applied without a closer look.** A model can raise a fix's risk but never lower it.

## What one chapter showed

These figures come from one chapter that was planned, drafted and reviewed in Margin in December 2026: 9 reviews, 85 findings and 199 thread messages over about two and a half days. Story details are left out on purpose, because this repository is public.

| What happened | What it means for the design |
|---|---|
| Of 34 fixes where the review had offered a suggestion, about 7 used it. | First suggestions are the weakest step (change 1). |
| In at least 14 threads, the AI argued against the review's own suggestion. | The same model does better with one issue at a time (change 1). |
| Threads often found that the best fix was a cut. | A suggestion must be able to be a cut (change 1). |
| One suggestion added a gesture the chapter had already used three times nearby. | Check suggestions for repeats in code (change 1). |
| 22 of 59 fixes needed no input beyond "suggest" and "apply". | A good share of the clicking is routine (change 2). |
| The author steered 2 of 9 stock-phrase fixes, but 12 of 13 logic fixes and 8 of 11 pacing fixes. | The kind of fix predicts whether the author is needed (change 2). |
| The draft reported that it had broken a limit in the plan, but left it that way. It became the first review's top finding. | The drafter shouldn't be the only one checking the draft (change 3). |
| 36 of 98 draft paragraphs survived word for word. | There is room for a better first draft (change 3). |
| The author explained the same character's position in three separate reviews. | Rulings need to outlive the thread (change 4). |

This is one chapter by one author, and some counts are approximate because they were read from saved threads. Each change below therefore says what to measure on the next chapter.

---

## 1. One prompt per suggestion

### What happened before

This is how it worked until steps 1a and 1b. Suggestions came from three places:

- **During the review.** The harness may record a replacement along with the finding, while it is still reading. With the endpoint on, the bridge's style audit writes some too. Margin doesn't ask for another one.
- **In one batch afterwards.** Findings without a suggestion go back to the review's own conversation in a single prompt (`_resumed_suggestions`).
- **On the endpoint, in batches of up to five.** This happens for endpoint reviews, and for harness reviews while the endpoint is on for explicit content (`_bridge_suggestions`).

All three are limited to rewriting: `review-compose.md` asks for a whole revised sentence, and `build_issue` and `revision_span` drop an empty result. A cut can't be expressed at all.

### Proposed

1. **The review finds, and doesn't fix.** The review prompt stops inviting replacements. If a harness records one anyway, it is passed along as an idea, not used as the suggestion.
2. **Each presented finding gets its own prompt**, `review-suggest.md`. It replaces `review-compose.md`, and **Write suggestion** uses it too. Held findings get one only when promoted, as now.
3. **Several run at once.** Findings appear in the queue straight away, marked *Writing suggestion…*, and fill in as each one finishes. They are written in queue order, and opening an issue moves it to the front.
4. **The answer is a decision**, not just a sentence:

```json
{
  "action": "replace | cut | discuss",
  "passage": "The words to change, copied exactly",
  "revised": "The new wording; empty for a cut",
  "alternatives": ["Up to two other wordings that take a different approach"],
  "reason": "One sentence on why this works",
  "change": "grammar | stock_phrase | filler | restated | rhythm | voice | image | dialogue | fact | motive | structure",
  "restates": "For restated: the words that already say it, copied exactly, and their file"
}
```

| Action | What the author sees |
|---|---|
| `replace` | The suggestion, as today |
| `cut` | The passage struck through, with **Cut** in place of **Accept** |
| `discuss` | No suggestion, but a sentence on what has to be decided first, and **Discuss** as the main button |

`alternatives` keeps the **‹ ›** choices the popover offers today. `change` and `restates` feed the risk label in change 2. `passage` may cover up to the paragraph around the finding, because the right fix is often to drop the sentence beside it.

### What each prompt contains

It gets what an issue thread gets, since that is what already works better: the thread briefing (issue, decisions in other threads, writing preferences), the fact-check rule and the bridge's search. It also gets the titles of the other findings in the same paragraph, so that two fixes don't collide.

| Setup | How the prompt runs |
|---|---|
| Claude Code | Forks the review's conversation, as an issue thread does, so it has already read the chapter |
| OpenCode, Codex, Antigravity | A new conversation with the same briefing. These have no fork option in Margin, so each one reads the chapter itself |
| Endpoint | One call per finding, with the chapter or a window around the passage. It has a prompt of its own, `review-suggest-endpoint.md`, because an endpoint can't look anything up |

When the author opens the issue, its thread continues the conversation that wrote the suggestion, so "why not cut it?" needs no recap. The suggestion isn't stored as a thread message: that would mark the issue *In discussion* before the author has said anything.

### Checks in code

Before a suggestion is shown, Margin checks that:

- `passage` is in the chapter word for word, inside the finding's paragraph, and the result differs from it.
- The new wording adds no distinctive word or phrase that the chapter already uses nearby. This extends the counting in `prose_metrics.py`. It catches repeated wording, not the same gesture in different words, so the prompt asks for that too.
- It contains no content-filter placeholder.

A failed check gets one retry that names the problem. If that fails too, the finding is shown without a suggestion and says why. For a `restated` cut, Margin also looks up the words in `restates`. Not finding them doesn't withhold the cut, but it does make it high risk (change 2).

### Explicit passages

With the endpoint on for explicit content, every suggestion the harness didn't record itself goes to the endpoint today, even for passages that aren't explicit. In one run the endpoint had about 17 of 21 suggestions to write and took 211 seconds, more than half of a five-minute review.

Proposed: use the test that already keeps explicit text out of harness prompts (`harness_private_text`). Explicit passages still go only to the endpoint. The rest go to the harness, which reads the filtered chapter as it did during the review. If a passage can't be classified, it goes to the endpoint.

As built in step 1b:

- One function, `choose_side`, decides for reviews, **Continue**, **Write suggestion** and **Promote**. It builds the prompt the harness would get and allows it only if nothing in it is explicit.
- A paragraph that is partly explicit counts as explicit, and so does a finding that cites one. The harmless-looking words of such a paragraph are kept back too: Margin cuts the context shown with a quote at the paragraph's end, and leaves out decisions and counted phrases that come from it.
- The limit of five applies to the findings the endpoint has to write, so in a mixed chapter the harness's findings don't use it up.
- A review that can't attach the filtering bridge stops. A bridge tool whose endpoint call fails no longer hands explicit text to a harness instead.
- The check goes by words, so it can miss a passage that is only suggestive. Whether the harness keeps to the bridge for reading rests on its instructions, as in reviews and threads.

### Implementation

| Area | Change |
|---|---|
| `harness-review.md`, `line-edit.md` | Stop asking for replacements and alternatives. The bridge's audit tool records findings only. |
| `review_suggest.py` (new) | Builds the prompt, parses the decision and runs the checks. No model calls, so it can be tested directly. |
| `review.py` | A small worker pool replaces the batch calls in `_harness_suggestions` and `_compose_stage`. |
| `build_issue`, `is_composable`, `canAcceptIssue` | Read a stored `suggestion_action`, so an empty replacement can mean a cut instead of "not written yet". |
| Saved runs | New optional issue fields: `suggestion_action`, `suggestion_reason`, `change`, `restates`. Older runs load as `replace`. |
| Editor and popover | Accept, revert and highlighting for a cut. Highlighting an applied fix currently searches for the replacement text, which a cut doesn't have. |

Things to get right:

- **A failed fork must not affect the others.** Today a failed fork makes the run forget its review conversation (`drop_fork`). With several running, one failure would strip the rest of their context.
- **Stop** ends every worker, keeps the finished suggestions, and leaves the rest with **Write suggestion**.
- **The chapter can change while suggestions are being written.** Each result is located again before it is shown, as Regenerate does.
- **Local endpoints** usually handle one request at a time, so they get one worker and go through the existing endpoint queue.

### Cost

This uses more tokens: up to 12 prompts for a full review instead of one. Forks share the review's context, so much of that should be cheaper cached input, but this needs measuring before the default number of workers is set. I suggest starting with three.

*Quick* reviews (Developmental and Continuity) still write no suggestions, because their findings usually need a decision first.

### Measure

- Share of accepted fixes that use the first suggestion. Baseline: about 7 of 34.
- Threads where the first message is only "suggest a fix".
- Time until the first suggestion and until the last, and tokens per review.

---

## 2. Risk labels and batch apply

### The levels

| Level | What it covers | What Margin does |
|---|---|---|
| **Low** | Grammar and typos, stock phrases, filler, and cuts of narration that restates something right beside it | Lists it in **Review fixes**, ticked |
| **Medium** | Rhythm, voice, new images, any dialogue, fact fixes with a clear source, and cuts of something said earlier in the same scene | Lists it in **Review fixes**, unticked, with the reason for its level |
| **High** | Motive, emotional logic, pacing, structure, who knows what, explicit passages, the chapter's ending, cuts of something from an earlier scene or chapter, and anything in another file | Opens as a discussion |

### How a fix gets its level

The starting level comes from the fix's `change` value: `grammar`, `stock_phrase` and `filler` start at Low; `rhythm`, `voice`, `image`, `dialogue` and `fact` at Medium; `motive` and `structure` at High. `restated` depends on distance (see below). Code then raises it one level for each rule that applies, up to High. Nothing lowers it.

- It changes words inside quotation marks, or cuts a line of dialogue. (At least Medium.)
- It adds a name, number, date, time or place that isn't in the original passage. (At least Medium.)
- It touches a passage or topic the author has already ruled on.
- It changes or removes more than about 40 words, or cuts more than one sentence.
- The review rated the finding critical.

These always make it High: an explicit passage, the chapter's last three paragraphs, a change in another file or in more than one, a `discuss` answer, or an unknown `change` value.

The label shows its reason on hover, such as *Medium: changes dialogue*. The author can change the level of any issue.

#### Restated text

Cutting a repeat is safe when both occurrences sit together, because the reader has only just read the first one. It is riskier when the first is in an earlier scene. A character telling someone what happened to them repeats events the reader knows, but the telling can be the point: what they leave out, and how the listener takes it.

So the level depends on where the words in `restates` are:

| The other occurrence is | Level |
|---|---|
| In the same paragraph or the one next to it, in the same scene | Low |
| Elsewhere in the same scene | Medium |
| In an earlier scene or chapter | High |
| Not found word for word | High |

Margin measures this from the text, using the paragraphs and scene breaks in the file (`split_scenes` already finds these), and doesn't take the model's word for it. The other rules still apply on top, so a repeat inside dialogue is never Low, even beside the original.

#### As built in step 2a

- `review_risk.py` sets the level when a suggestion is stored. Regenerating, editing or stepping to another version gives the new wording a level of its own and drops the author's, which was for the old one.
- *At least Medium* is a floor, so a `dialogue` fix that changes dialogue stays Medium. The rules for long changes, critical findings and settled passages each add a level. The rule for cuts of more than one sentence does too.
- A cut that names what it repeats is judged by that distance, even when the model calls it `filler`.
- Until rulings exist (change 4), "already ruled on" means that an earlier finding about the same words was dismissed or resolved.
- Added to the *at least Medium* rules: new wording that drops a name, number or time, or adds or removes a "not", and anything from Regenerate or Refine, whose kind of change was never named.
- A chapter passage that can't be found or checked is High.
- Levels are worked out again when a review is opened and when its chapter is saved, because a cut is no longer Low once the sentence it repeats is gone. Step 2b still has to check each fix right before it is applied.
- A name is recognised by its capital, so a new one that starts a sentence and is nowhere else in the chapter is missed. So is a new place without a capital.

### Applying a batch

#### What the labels showed

The first full line edit with labels had 22 suggestions: 2 Low, 13 Medium and 7 High. The author applied both Low fixes and 10 of the 13 Medium ones without opening a thread. So a button for Low fixes alone would have saved two clicks, and left the Medium fixes to be accepted one by one.

Loosening the rules isn't the answer. One Medium fix the model called a stock phrase put in a new story detail, and one it called grammar brought in a fact from elsewhere. Both were worth reading first. So Medium fixes join the list, but the author ticks them.

#### The Review fixes window

**Review fixes (15)** sits above the queue and counts the Low and Medium fixes that are ready. It opens a wide window over the editor, because the panel is too narrow to compare wording. The fixes are in story order, and each row shows:

- a tick box: Low starts ticked, Medium doesn't
- the paragraph number, the kind of fix, and the risk label with its reason
- the change in one line, with cuts struck through, new words highlighted and a few words around them
- why the review raised it, and for restated text, the words that already say it
- **Discuss**, which closes the window and opens the issue's thread

High-risk fixes aren't listed. The window says how many are left in the queue. Wording is changed in the queue or a thread, not here.

#### Seeing a fix in context

One line is enough for a typo, but not for judging rhythm or a cut. Pointing at a row opens a pop-up with the passage as it will read:

- **The whole paragraph with the fix in place,** marked as in the row, and the paragraph before and after it. The issue popover shows one sentence each side, which is too little for a rhythm fix. The pop-up scrolls if they are long.
- **For restated text, the words that already say it are highlighted** too. If they are outside those paragraphs, they are quoted below with their paragraph number.
- **Other ticked fixes in those paragraphs** are shown as they will read, so that neighbouring fixes are judged together.

It works like the queue's pop-ups: it opens beside the row after a short pause, stays open while the pointer is in it, and its text can be selected. It also opens when a row gets keyboard focus, and Esc closes it without closing the window. The text comes from the open editor, so unsaved edits are included. If the passage can't be found, the row says so and can't be ticked.

Clicking a row also scrolls the chapter to the passage behind the window.

#### Applying

**Apply 6 fixes** writes the ticked ones together. The window then lists what was applied, each with **Undo**, and anything skipped, with the reason. The same list stays in the review panel as one card. Unticked fixes stay in the queue; nothing is dismissed.

Undo needs care, because Margin compares and merges text by paragraph:

- **One fix per paragraph in each batch.** Undoing one of two fixes in a paragraph would undo both. Ticking one holds the other back, with a note, and it is offered again afterwards. Of two Low fixes in a paragraph, the higher-ranked one starts ticked.
- **One changeset per fix**, linked by a shared `batch_id` and shown as a single card. Each keeps its own issue, so statuses, history and "settled earlier" work as they do now.
- **Undo checks for later edits.** Margin protects newer text only while a change is still undecided. If a paragraph has been edited since an applied fix, Undo stops and shows both versions instead of restoring the old one.

The batch saves the open file first and takes the same write queue as thread edits. Each fix's level is worked out again just before it is written. One that has risen since the window opened is skipped and listed, and so is one whose passage has changed. If writing fails partway, the card shows exactly which fixes were applied.

#### As built in step 2b

- `review_batch.py` applies a batch, `review_fixes.py` has the two routes, and `fixPlaces.ts` reads the open chapter for `fixContext.ts`.
- Undo doesn't use the three-way merge that thread changes use: with two insertions at the same place, that merge keeps only one. It finds the fixed paragraphs in the chapter as it is now, and puts the old ones back only if nobody has edited them.
- Two more pairs can't go in together: whole paragraphs cut side by side, because their undos would meet at one point, and a cut with a change to the words it repeats.
- The window sends the text around each passage. When its words are in the chapter more than once, `passage_place.py` uses that text to change the one that was shown, and skips the fix when it can't tell.
- Apply and Undo refuse while an AI edit runs or waits for Accept or Reject: it remembers positions and text from before.
- While a thread is writing files, Apply and Undo say so instead of waiting in line.
- **Revert** on a finding whose fix came from a batch uses the same undo, so it checks for later edits too. After **Update** it puts the words back as for a fix accepted alone, because the batch's undo would see the new wording as an edit.
- A fix whose passage was rewritten gets a High label when the chapter is saved, and leaves the window then.

### Automatic, later

The first version always waits for **Apply**. A setting could later allow *Off*, *Ask* (the default) and *Automatic*, where low-risk fixes are applied when the review ends and shown on the same card.

I'd only offer *Automatic* after at least 40 low-risk fixes over two or more chapters, with 95% or more kept without changes. Those numbers are a starting point, not something the data has shown. The setting would belong to one workspace, and Margin would suggest going back to *Ask* if undos rise.

### Implementation

| Area | Change |
|---|---|
| `review_risk.py` (new) | Pure function: a finding and its suggestion in, level and reasons out. |
| `review_changesets.py` | `batch_id`, and a check for later edits before undoing. |
| `review_batch.py`, `review_fixes.py` router (new) | Apply takes the ticked fixes as they were shown and returns what was applied and skipped. Undo takes one out again. |
| Issue fields | `risk`, `risk_reasons`, `risk_override`. |
| Queue | Risk label and filter, **Review fixes**, and the card for an applied batch. |
| `ReviewFixesModal.tsx` (new) | The window: rows, ticks, Apply and the results. |
| `fixContext.ts` (new) | Pure function: chapter text, a fix and the other ticked fixes in; the marked paragraphs for a row and its pop-up out. |

### Measure

- Low-risk fixes unticked, undone or edited afterwards.
- Medium fixes ticked in the window, and how many of those are undone. Many undos would mean the window makes it too easy to agree.
- Medium and High fixes accepted without changes. If a kind of fix is nearly always accepted, it may belong a level lower.
- Clicks and messages per resolved finding.

---

## 3. A draft check against the plan

### What happens today

`harness-draft.md` asks the drafter to reread its own draft against the style guides, the character sheets and *Must stay true*, and to fix what breaks them. In the example above it noticed a breach, reported it and left it in. An endpoint draft, written one beat at a time, isn't checked at all.

### Proposed

A Draft turn gets two more steps before its change card appears:

1. **Check.** A new conversation, not the drafter's, reads the plan, the draft, the style guides and the writing preferences. It returns one line per requirement: *met*, *broken* or *unclear*, with a quote from the draft.
2. **Repair, once.** The drafter's conversation gets only the broken items and changes only those passages. The check then runs again on those items.

What gets checked:

| Plan section | Question |
|---|---|
| Outline | Is each beat there, in order, and does the other person respond? |
| Must stay true, Ruled out | Is anything here contradicted? |
| Facts, Knowledge | Is a fact wrong, or does someone know too much? |
| Background | Did a private motive end up in the narration or in dialogue? |
| Length, and any limit on a beat | Counted by Margin, not the model |
| Style guides, writing preferences | Clear breaches of a stated rule only |

The author gets one change card with the finished draft, and a short report in the reply:

> **Checked against the plan:** 14 of 15 points met. Fixed: beat 2 ran longer than the plan allows. Not fixed: beat 6 has no response from the listener.

### Limits

- **One repair round.** More would cost time and tend to flatten the prose. Whatever is left is reported, not hidden.
- **It checks the plan, not the quality.** Pacing, voice and taste stay with the reviews.
- **Unclear plans are reported, not guessed at.** If two sections disagree, the report says so.
- **If the check fails or runs out of time**, the draft is kept and the reply says it wasn't checked.
- **Explicit scenes.** With the content filter on, the checker can't read them, so it lists those beats as *not checked*.
- **Endpoints** get the check as a report only at first. Repairing means rewriting a beat that later beats already build on.

### Implementation

| Area | Change |
|---|---|
| `plan_check.py` (new) | Builds the checklist from the plan's sections, parses the results and counts lengths. |
| `prompts/plan-check.md` (new) | The checker's instructions, editable in Settings. |
| `run_agent_turn` | Lets a Draft turn run its check and repair before changes are captured, so all of it lands in one changeset under one hold of the write queue. |
| `plan_draft_turn.py` | The report-only check for endpoints. |
| Time limit | Drafts get 30 minutes in total now. The check and repair need their own allowance, so that a long draft doesn't lose its check. |

As built: `plan_check_turn.py` runs the check for harnesses and endpoints, and `run_agent_turn` has a step for work that follows an answer (`AgentTurn.follow_up`). Each call has its own allowance: 10 minutes for the check, 15 for the repair and 5 for checking again. Three details differ from the proposal or add to it:

- A chapter that is longer than its Length as a whole is reported, not repaired, because shortening it would rewrite far more than the broken passages.
- A limit on some beats is read from the plan by the checker and counted by Margin, from where the checker says each beat starts.
- Each breach is tracked on its own. The report keeps apart what was fixed, what wasn't, and what only the second check found, which nothing has tried to fix.
- A blank line between paragraphs that a repair swallowed is put back.
- If a repair removes much of the chapter, Margin puts the draft back, also when the repair crashed.

A **Check against plan** button on an existing chapter could reuse the check without the repair. That would also give a first review a cheaper starting point.

### Measure

- Broken items found and repaired in each draft.
- Findings in the first review that a plan section already covered. This should fall towards zero.
- Share of draft paragraphs that survive word for word. Baseline: 36 of 98.

---

## 4. Saving rulings to the plan

> **Built, with these differences.** Undo removes the exact line instead of using a changeset, because rejecting a changeset could conflict in a list or delete a new plan with later edits in it. Reviews also read the two sections from the story arc; otherwise a story-wide ruling wouldn't reach them. The offer rules are in their own prompt, `review-ruling.md`, sent with every message, because a thread's briefing is sent only once. They aren't sent to the smallest endpoints. **Save as a ruling** is a button under the turn.

### What happens today

An author's explanation stays in its thread. Other threads in the same review see a short version of it, and later reviews are told which findings were settled. Neither carries the general point, such as what a character would never promise. The next review raises it again through a different sentence.

### Proposed

When the author states something that holds beyond the current passage, the thread's reply ends with a card:

> **Save this to the chapter plan?**
> *Must stay true:* She offers him the room but never says for how long.
> **Save** · **Edit** · **Not now**

- **The AI proposes and the author saves.** Nothing is written without a click, and the wording can be edited first.
- **Margin writes the line, not the model.** It adds one dated line to the chosen section and records it as a normal changeset, so it can be undone.
- **Only the author's own statements count.** The prompt requires the ruling to come from the author's message, not from the AI's suggestion or from accepting a fix. At most one card per turn.
- **Save as a ruling** is also in the menu of any author message, for when the AI doesn't offer.

The proposal is a fenced `margin-ruling` block that Margin removes from the reply and shows as a card, the same way the plan interview shows its questions.

### Where a ruling goes

| Kind of ruling | Place |
|---|---|
| A limit on this chapter | *Must stay true* in the chapter's plan |
| Why someone acts as they do | *Background* in the chapter's plan |
| An idea to avoid | *Ruled out* in the chapter's plan |
| True across the story | The same section of `story-arc.md` |
| About prose, not story | `prompts/writing-preferences.md` |

Rulings don't go under *Decisions*: endpoint drafts aren't given that section. If the chapter has no plan, the card offers the story arc, or a new plan for the chapter.

### Who reads them

Saving a ruling only helps if later work sees it.

- **Drafts** and the draft check already read these sections, or will with change 3. The exception is an endpoint draft, which isn't given the story arc.
- **Reviews don't read plans**, by design, so that unwritten story is never taken as fact. Proposed exception: a review gets the *Must stay true* and *Ruled out* lines of its own chapter's plan, headed `THE AUTHOR'S RULINGS`, with the instruction not to report a finding that argues against one. The rest of the plan stays out.
- **Suggestions and issue threads** get the same lines.
- **Risk labels** use them to raise any fix that touches a ruling.

Rulings that contain explicit terms are left out of harness prompts while the content filter is on, as settled findings are now.

A ruling can also hide a real problem. If a finding contradicts one, it goes to the held list, labelled *Against a ruling*, so it can still be found and promoted.

### Implementation

| Area | Change |
|---|---|
| `plan_rulings.py` (new) | Parses the block, picks the plan and section, and inserts the line. |
| `harness-review-thread.md`, `review-thread.md` | When to offer a ruling, and when not to. |
| `review_pipeline.py` | The rulings block, next to the scope and settled notes. |
| `review_history.py` | The *Against a ruling* label. |
| Thread view | The card, and **Save as a ruling**. |

### Measure

- Rulings offered, saved, edited and declined. If most are declined, the prompt is offering too often.
- Findings in later reviews that go against a saved ruling.

---

## Build order

Each step can be its own pull request and is useful alone.

| Step | Contents | Move on when |
|---|---|---|
| **1a** (built) | One prompt per finding, cuts, `discuss` and the code checks, for harnesses | Clearly more first suggestions are used on a real chapter |
| **1b** (built) | The endpoint path, and sending only explicit passages to it | A mixed chapter no longer waits on the endpoint for ordinary passages |
| **2a** (built) | Risk labels only, with nothing applied automatically | The labels match what the author actually does |
| **2b** (built) | The Review fixes window with its pop-up, batch apply and undo | |
| **3** (built) | The draft check | |
| **4** (built) | Rulings: the card first, then reading them in reviews | |

2a comes before 2b so that the labels can be compared with real decisions before anything relies on them.

## Tests

- **Suggestions:** each action is parsed; cuts can be accepted and reverted; a repeated phrase triggers one retry; one failed worker doesn't affect the others; Stop keeps finished work; explicit passages never reach a harness; older runs still load.
- **Risk:** a table of fixes with their expected level, including each rule that raises it; restated text beside the original, elsewhere in the scene, in an earlier scene, and with a quote that isn't in the story; and a check that no input can lower a level.
- **Batch:** only Low fixes start ticked, and High ones are never listed; a fix whose level has risen is skipped; two fixes in one paragraph are split across batches; each fix can be undone on its own; Undo never overwrites a later edit; a changed passage is skipped.
- **Context pop-up:** it shows the paragraph with the fix in place and its neighbours, including at the start and end of a chapter; the restated words are marked, or quoted when they are further away; unsaved edits are included; it works from the keyboard.
- **Draft check:** a planted breach is found and repaired; only broken passages change; a failed check keeps the draft; everything lands in one changeset.
- **Rulings:** nothing is written without a click; a line goes in the right section and can be undone; reviews get the rulings but no other plan text.
- **End to end:** review, apply a batch, undo one fix, save a ruling, then review again. This uses the isolated workspace and mocked AI responses.

Whether suggestions are *better* can't be tested with mocks. For step 1a, I'd run the old and new prompts on the same findings from a finished chapter and have the author pick between them without knowing which is which. That needs the author's agreement, because it sends their text to their configured AI again.

## Risks

| Risk | Response |
|---|---|
| A low-risk fix changes meaning after all | Code rules raise the level, every fix is shown before and after, and each can be undone |
| Batches make it easy to stop reading | The list shows the actual text and its context, only low-risk fixes start ticked, and high-risk ones are never listed |
| Separate prompts produce fixes that don't fit together | Each sees the other findings in its paragraph, and a batch takes one fix per paragraph |
| Higher token use, or hitting plan limits partway | Few workers, queue order, and unfinished findings keep **Write suggestion** |
| The draft check makes prose cautious or mechanical | It checks only what the plan states, with one repair round |
| Rulings pile up and contradict each other | One line each, in the plan's own sections, which the author already edits and trims |
| A ruling hides a real problem | Such findings are held with a label, not dropped |

## Alternatives considered

- **Improve the batch prompt instead.** It would be cheaper, but a batch still splits attention across findings, and threads show that the same model does better with one.
- **Let the model rate its own risk.** It is the same judgement that wrote the fix. Code rules are cruder, but they can be read, tested and explained.
- **Use severity as risk.** Severity says how much a problem matters, not how safe it is to fix.
- **Apply everything and review it as one large diff.** Fast, but it brings back the problem of judging many decisions at once, and logic fixes nearly always needed the author.
- **Have the drafter check itself harder.** It already does, and it missed or excused its own breach.
- **Store rulings in agent memory.** Each helper has its own, outside the workspace, so nothing would be shared or versioned.

## Decisions made

Agreed with the author on 2026-12-24:

1. **Every presented finding gets its own prompt on a harness.** On an endpoint, the first five do, and the rest when asked for.
2. **A cut has its own button, Cut,** so that nobody deletes a line by habit.
3. **The Low group is grammar, stock phrases, filler and cuts of restated text,** the last only when both occurrences sit together. Restating something from an earlier scene is High.
4. **The draft check repairs once on a harness,** and only reports on an endpoint.
5. **Reviews read rulings by default,** from *Must stay true* and *Ruled out* only. This is narrower than the **Use story plan** option in the [planning threads design](./planning-threads.md), which stays off by default.

Added on 2026-12-24, after the first full review with risk labels:

6. **Medium fixes are listed with the Low ones, but start unticked.** High ones stay in the queue.
7. **Pointing at a fix shows it in context,** with the paragraphs around it.
