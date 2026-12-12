"""Second locations for findings that involve another passage (continuity, contradictions).

Pure: files are served from an in-memory dict through the `resolve` callback, so no
workspace or settings file is touched.
"""
from typing import Dict, Optional, Tuple

from api.services import review_pipeline as rp
from api.services.review_service import number_sentences, parse_triage_lines
from api.services.review_templates import ReviewTemplate

CH = "chapters/02-night.md"
CHAPTER = (
    "# Night\n\n"
    "She slept until four and woke to the gulls.\n\n"
    "The kettle had gone cold on the stove.\n\n"
    "\"I didn't sleep,\" she told him at breakfast.\n"
)
FILES: Dict[str, str] = {
    CH: CHAPTER,
    "characters/nora.md": "# Nora\r\nShe cannot read people.\r\nShe hates gulls.\r\n",
}


def resolve(rel: str) -> Optional[Tuple[str, str]]:
    return (rel, FILES[rel]) if rel in FILES else None


def tpl() -> ReviewTemplate:
    return ReviewTemplate(id="t", name="T", description="", source="app", filename="t.md", raw="", body="")


def recorded(**extra):
    base = {"chapter": CH, "category": "continuity", "severity": "major",
            "exact_quote": "She slept until four", "diagnosis": "Conflicts with her saying she didn't sleep."}
    base.update(extra)
    return base


def test_evidence_in_the_same_chapter_becomes_a_second_location():
    issues = rp.harness_issues([recorded(evidence=[{"exact_quote": "\"I didn't sleep,\" she told him"}])], CH, resolve, tpl())
    anchors = issues[0]["anchors"]
    assert [a["role"] for a in anchors] == ["primary", "evidence"]
    second = anchors[1]
    assert second["file"] == CH and second["exact_quote"] == "\"I didn't sleep,\" she told him"
    assert CHAPTER[second["offset"]:].startswith(second["exact_quote"])
    assert "evidence" not in issues[0]


def test_source_ref_and_other_files_are_located_and_crlf_is_normalized():
    raw = recorded(evidence="She hates gulls.",  # not in this chapter: dropped
                   source_ref={"file": "characters/nora.md", "excerpt": "She cannot read people."})
    anchors = rp.harness_issues([raw], CH, resolve, tpl())[0]["anchors"]
    assert [(a["role"], a["file"]) for a in anchors] == [("primary", CH), ("evidence", "characters/nora.md")]
    assert "\r" not in anchors[1]["prefix"] + anchors[1]["suffix"]


def test_unverifiable_repeated_and_excess_evidence_is_dropped():
    raw = recorded(evidence=[
        "She slept until four",            # the primary quote itself
        {"file": "chapters/missing.md", "exact_quote": "anything"},
        "[INTIMATE SCENE: redacted]",
        "The kettle had   gone cold",      # whitespace differs: still found
        "The kettle had gone cold",        # same place again
    ])
    anchors = rp.harness_issues([raw], CH, resolve, tpl())[0]["anchors"]
    assert [a["exact_quote"] for a in anchors] == ["She slept until four", "The kettle had gone cold"]


def test_compose_keeps_the_evidence_locations():
    issue = rp.harness_issues([recorded(evidence="The kettle had gone cold")], CH, resolve, tpl())[0]
    built = {"chapter": CH, "prefix": "", "exact_quote": "She slept until four", "suffix": " and",
             "suggested_replacement": "She lay awake until four"}
    merged = rp.merge_composed(issue, built)
    assert [a["role"] for a in merged["anchors"]] == ["primary", "evidence"]


def test_triage_see_reference_adds_the_named_sentence():
    chapter = number_sentences(CH, CHAPTER)
    by_text = {chapter.text[s.start:s.end]: s.sid for s in chapter.sentences}
    own = next(sid for text, sid in by_text.items() if text.startswith("She slept"))
    other = next(sid for text, sid in by_text.items() if text.startswith("\"I didn't"))
    line = f'{own} | continuity | major | "slept until four" | contradicts what she says later (see {other}).\nEND'

    findings = parse_triage_lines(line, chapter)

    assert findings[0].note == "contradicts what she says later"
    issue = rp.triage_issue(findings[0], chapter, tpl(), [])
    assert [a["role"] for a in issue["anchors"]] == ["primary", "evidence"]
    assert issue["anchors"][1]["exact_quote"].startswith("\"I didn't sleep,\"")


def test_triage_see_reference_to_itself_or_unknown_ids_is_ignored():
    chapter = number_sentences(CH, CHAPTER)
    sid = chapter.sentences[1].sid
    quote = chapter.text[chapter.sentences[1].start:chapter.sentences[1].end].split()[0]
    findings = parse_triage_lines(f'{sid} | style | minor | "{quote}" | odd (see {sid}, S999)\nEND', chapter)
    assert findings[0].evidence == [] and findings[0].note == "odd"


def test_bridge_keeps_evidence_as_file_and_quote():
    from margin_mcp_server import _review_evidence
    assert _review_evidence([
        {"file": "chapters/01.md", "exact_quote": " I never slept. "},
        "Same chapter line",
        {"quote": "x" * 601},
        "[INTIMATE SCENE: redacted]",
        42,
    ]) == [{"file": "chapters/01.md", "exact_quote": "I never slept."}, {"exact_quote": "Same chapter line"}]
