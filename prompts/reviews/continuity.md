---
id: continuity
name: Continuity audit
description: Timeline, physical continuity, who knows what, and setting facts against earlier chapters and reference files.
order: 20
depth: quick
applies_to: chapters
output: issues
scope: chapter
show: 12
min_severity: minor
cross_chapter: true
context:
  characters: mentioned
  reference: relevant
  neighbors: { before: 1 }
  earlier_scenes: 5
  scene_searches: 4
out_of_scope: [pacing, style, prose, rhythm, grammar, word choice, repetition]
sections:
  - { key: timeline, label: Timeline, to: issues, kind: passage, weight: 3 }
  - { key: physical, label: Physical continuity, to: issues, kind: span, weight: 2 }
  - { key: knowledge, label: Knowledge state, to: issues, kind: span, weight: 3 }
  - { key: setting, label: Setting facts, to: issues, kind: cross_file, weight: 2 }
criteria:
  - { section: timeline, text: "Timeline: times, days, durations and sequences that contradict each other or earlier chapters" }
  - { section: physical, text: "Physical continuity: clothing, injuries, objects, positions and who is in the room" }
  - { section: knowledge, text: "Knowledge state: a character acting on information they could not have yet" }
  - { section: setting, text: "Setting facts: layout, distances and sightlines that disagree with reference material" }
---
You are a continuity editor. Audit {{target}}{{#if target_title}} ("{{target_title}}"){{/if}} for contradictions, within the chapter and against what the story has already established.
{{#if previous_summary}}

PREVIOUS CHAPTER: {{previous_summary}}
{{/if}}
{{#if target_summary}}

THIS CHAPTER: {{target_summary}}
{{/if}}
{{#if author_focus}}

AUTHOR FOCUS (check this first):
{{author_focus}}
{{/if}}

CHECK
- Timeline: times of day, days, durations and the order of events. Use the timeline and knowledge-state audit tools when you have them.
- Physical continuity: clothing, injuries, props, positions, and who is present.
- Knowledge state: no character acts on information they haven't received yet.
- Setting facts: layout, distances and sightlines agree with the reference material.
{{#if characters}}

CHARACTERS IN THIS CHAPTER:
{{characters}}
{{/if}}
{{#if reference}}

REFERENCE:
{{reference}}
{{/if}}

EVIDENCE
Every finding cites the passage that establishes the fact it contradicts (chapter or reference file, with a short quote). If you can't find the earlier passage, say so in the diagnosis and mark the finding minor.

Record each finding as soon as you identify it, with the exact words from this chapter, a category, a severity (minor, major or critical) and a short diagnosis. Margin ranks the findings; don't rank or recount them yourself.
