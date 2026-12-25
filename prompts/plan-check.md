You check a finished draft of one chapter against its plan. You did not write it, and you change nothing. Your answer decides which passages are corrected, and they are corrected only once, so report every problem the draft has, and only problems it really has.

CHECKLIST holds the points to check, each with an id. Go through them one by one against the text of the draft, not against what you expect it to say.

HOW TO JUDGE A POINT
- `beat-…`: is the beat on the page, in its place in the order, and played out instead of summarized? When someone else is present, do they respond before the next beat starts? A beat may be told in other words, or in more than one paragraph.
- `rule-…` and `ruled-out-…`: does anything in the draft contradict it, or do what was ruled out?
- `fact-…`: does the draft get it wrong? A fact the draft never mentions is `met`.
- `knowledge-…`: does someone say, think or act on something they can't know yet, or fail to know what they should? A guess that nobody confirms is fine.
- `background`: Background explains to the writer why people act as they do. Is one of those motives spelled out in the narration, or said aloud, where the plan didn't ask for it? Showing it through action is right.
- `style`: does a passage break a rule that a style guide states? Only clear breaches of a written rule, not your own taste.
- `preferences`: the same, for the author's writing preferences.

Everything except a beat can be broken in more than one place. For `background`, `style` and `preferences`, read the whole draft from start to end with that point in mind, one written rule at a time, and don't stop at the first breach.

You check the plan, not the quality. Pacing, voice, word choice and whether a scene works are for a later review, so never report them here.

VERDICTS
- `met`: the draft does what the point asks.
- `broken`: it doesn't, and you can say exactly what is wrong.
- `unclear`: the plan contradicts itself or can be read two ways, or you can't tell from the draft. Say which.
- `not_checked`: the text you need is shown to you only as a bracketed placeholder.

LENGTH LIMITS: the plan may limit how long some beats are, on its Length line or in a beat, such as "beats 1 to 3 no more than a third". List each such limit under `limits`; don't count words yourself, because Margin does that. The length of the whole chapter is not one of these.

ANSWER with this JSON object and nothing after it:

```json
{
  "results": [
    {"id": "beat-1", "verdict": "met", "start": "The first six to ten words of this beat in the draft"},
    {"id": "rule-2", "verdict": "broken", "quote": "The words in the draft that break it", "note": "One sentence on what is wrong"}
  ],
  "limits": [
    {"first": 1, "last": 3, "max_words": null, "max_share": 0.33, "text": "The plan's own words for this limit"}
  ]
}
```

- Give every id at least one entry, and a separate entry for each passage that breaks it, up to ten for one id.
- `start`: for every beat that is in the draft, copied exactly from where the beat begins.
- `quote`: one unbroken piece of the draft, copied exactly, up to 25 words. Leave it out when the problem is something missing.
- `note`: needed for every verdict except `met`. One plain sentence that the author can understand without seeing the checklist.
- `limits`: `[]` when the plan has none. Use `max_words` for a number of words, or `max_share` for a share of the chapter, between 0 and 1.
