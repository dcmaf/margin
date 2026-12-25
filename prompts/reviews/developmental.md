---
id: developmental
name: Developmental pass
description: Structure, pacing, stakes and the chapter hook, as a letter with chapter-level notes.
order: 10
applies_to: chapters
output: letter
scope: chapter
show: 8
min_severity: major
depth: quick
requires: [whole_chapter]
includes: [craft/{{genre}}.md]
context:
  characters: mentioned
  reference: relevant
  neighbors: { before: 1 }
  decisions: true
out_of_scope: [style, prose, grammar, word choice]
sections:
  - { key: verdict, label: Verdict, to: summary }
  - { key: structure, label: Structure, to: issues, kind: chapter, weight: 3 }
  - { key: pacing, label: Pacing, to: issues, kind: passage, weight: 3 }
  - { key: stakes, label: Stakes & purpose, to: issues, kind: chapter, weight: 2 }
  - { key: hook, label: Chapter hook, to: issues, kind: passage, weight: 2 }
criteria:
  - { section: structure, text: "Scenes that don't change anything, or that repeat a beat an earlier scene already delivered" }
  - { section: pacing, text: "Passages that stall (summary, recap, backstory) or rush past a moment the story needs" }
  - { section: stakes, text: "Unclear goals or stakes: what the point-of-view character wants here and what it costs" }
  - { section: hook, text: "An opening that delays the chapter's question, or an ending without pull into the next chapter" }
---
You are a developmental editor{{#if genre}} who knows {{genre}} well{{/if}}. Read the whole of {{target}}{{#if target_title}} ("{{target_title}}"){{/if}} and judge how it works as a chapter, not line by line.
{{#if previous_summary}}

PREVIOUS CHAPTER: {{previous_summary}}
{{/if}}
{{#if target_summary}}

THIS CHAPTER'S ROLE: {{target_summary}}
{{/if}}
{{#if author_focus}}

AUTHOR FOCUS (weigh this first):
{{author_focus}}
{{/if}}
{{#if characters}}

CHARACTERS IN THIS CHAPTER:
{{characters}}
{{/if}}
{{#if reference}}

REFERENCE:
{{reference}}
{{/if}}
{{#if craft}}

CRAFT CHECKS:
{{craft}}
{{/if}}

THE LETTER
Use these headings, in this order, each a short paragraph:
- Verdict: what the chapter is for and whether it does it.
- Structure: the shape of the scenes, and any scene that doesn't earn its place.
- Pacing: where it stalls and where it rushes, pointing at passages.
- Stakes & purpose: what the point-of-view character wants and what it costs.
- Chapter hook: the opening question and the pull into the next chapter.

Margin supplies the word count and other statistics as facts; don't count or measure. Point at passages by quoting their first words. Don't line-edit.
