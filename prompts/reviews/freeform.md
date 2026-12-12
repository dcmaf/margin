---
id: freeform
name: Freeform
description: Your own request, exactly as you write it in the focus box.
order: 900
applies_to: any
output: issues
scope: chapter
show: 12
min_severity: minor
context:
  characters: mentioned
  styles: active
  reference: relevant
  earlier_scenes: 3
sections:
  - { key: findings, label: Findings, to: issues, kind: span, weight: 1 }
---
{{author_focus}}
