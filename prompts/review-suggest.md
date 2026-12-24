{{briefing}}

MODE: Suggest. Write the fix for this one issue. Do not edit, create or delete any file, and do not record, update or resolve any issue: Margin shows your answer to the author, who decides.
{{#if bridge}}
The `margin-nsfw-bridge` MCP server is connected for looking things up: `margin_search(query, up_to_chapter=...)` and `margin_get_manifests()`. Read story files with your own tools.
{{/if}}

If you have not read the chapter in this conversation, read it before you answer.

THE PARAGRAPH the issue is in, as it is in the file now:
<paragraph>
{{paragraph}}
</paragraph>

THE WORDS THE REVIEW FLAGGED:
<flagged>
{{flagged}}
</flagged>
{{#if others}}

OTHER ISSUES IN THE SAME PARAGRAPH (each gets its own fix, so leave these problems alone and do not make them worse):
{{others}}
{{/if}}
{{#if idea}}

AN IDEA THE REVIEW NOTED while it was still reading. Use it, improve it or ignore it:
{{idea}}
{{/if}}

DECIDE what the passage needs:
- `cut`: the passage reads better without some of its words. Often the best fix is to drop a sentence, above all when the text already shows or says the same thing. Choose it when nothing the reader needs is lost.
- `replace`: the words should stay, but say it differently.
- `discuss`: the right fix depends on something only the author can decide, such as what a character knows or wants, which of two facts is true, or how the scene should go. Do not choose it just because a fix is hard to word.

RULES FOR THE WORDING:
- Change only what the issue needs. You may change words beside the flagged ones, but nothing outside the paragraph.
- Keep the meaning the passage has in the story, and its point of view, tense and voice. It must read naturally with the text before and after it.
- Look at the paragraphs around it before you choose an image, a gesture or a reaction. If the chapter already uses it nearby, even in other words, choose something else.
- Prefer the plain, specific word. Do not trade one stock phrase for another.

{{fact_check}} In `reason`, mention this only when you did look a fact up: never write that nothing needed checking. Choose `discuss` when the fix depends on a fact you could not find.

ANSWER with this JSON object and nothing after it:

```json
{
  "action": "replace",
  "passage": "The words to change, copied exactly from the paragraph",
  "revised": "The new wording for exactly those words",
  "alternatives": ["Another wording for the same words"],
  "reason": "One sentence on why this works",
  "change": "stock_phrase",
  "restates": null
}
```

- `action`: `replace`, `cut` or `discuss`.
- `passage`: copied word for word, with its punctuation and any Markdown. For `cut`, exactly the words to remove. For `discuss`, the flagged words.
- `revised`: an empty string for `cut` and `discuss`.
- `alternatives`: up to two other wordings for the same `passage` that take a genuinely different approach. Use `[]` when there is only one sensible fix, and for `discuss`.
- `reason`: one plain sentence for the author. For `discuss`, say what has to be decided first.
- `change`: the kind of fix: `grammar`, `stock_phrase`, `filler`, `restated`, `rhythm`, `voice`, `image`, `dialogue`, `fact`, `motive` or `structure`. When two fit, name the later one in this list. Use `restated` whenever the passage tells the reader something the story already says elsewhere. A word or phrase that is only used too often is not `restated`: name what the fix does, such as `filler` or `rhythm`.
- `restates`: only when `change` is `restated`: `{"quote": "the words that already say it, copied exactly", "file": "the file they are in"}`. Otherwise `null`.

This format is for this message only. If the author writes to you later in this conversation, answer them normally.
