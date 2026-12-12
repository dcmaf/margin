"""rank_findings: determinism, severity floor, diversity, dedupe/merge and the funnel."""
import copy
import random

from api.services.review_rank import rank_findings

TEXT = (
    "Para one has a stock phrase and a broken image and some telling.\n\n"
    "Para two repeats a breath she didn't know she was holding.\n\n"
    "Para three repeats a breath she didn't know she was holding again.\n\n"
    "Para four is quiet."
)
CH = "chapters/01.md"


def finding(fid, quote, severity="minor", category="ai_pattern", section="ai_patterns", **kw):
    issue = {"id": fid, "title": kw.pop("title", fid), "category": category, "section": section,
             "severity": severity, "diagnosis": kw.pop("diagnosis", ""), "kind": kw.pop("kind", "span"),
             "anchors": [{"file": CH, "prefix": kw.pop("prefix", ""), "exact_quote": quote,
                          "suffix": kw.pop("suffix", ""), "role": "primary"}]}
    issue.update(kw)
    return issue


def ids(items):
    return [i["id"] for i in items]


def test_orders_by_severity_then_weight_and_sets_priority():
    findings = [
        finding("a", "stock phrase", "minor", section="ai_patterns"),
        finding("b", "Para two", "major", category="craft", section="craft"),
        finding("c", "Para four", "critical", category="continuity", section="continuity"),
        finding("d", "Para three", "minor", category="craft", section="craft"),
    ]
    res = rank_findings(findings, show=10, min_severity="minor", section_weights={"craft": 3, "ai_patterns": 2}, text=TEXT)
    assert ids(res.presented) == ["c", "b", "d", "a"]
    assert [i["priority"] for i in res.presented] == [1, 2, 3, 4]
    assert all(i["placement"] == "queue" for i in res.presented)


def test_deterministic_regardless_of_input_order():
    findings = [finding(f"f{i}", q, sev) for i, (q, sev) in enumerate([
        ("stock phrase", "minor"), ("broken image", "major"), ("Para two", "minor"),
        ("Para three", "major"), ("Para four", "minor"), ("some telling", "minor")])]
    first = rank_findings(findings, show=3, min_severity="minor", section_weights={}, text=TEXT)
    for seed in range(5):
        shuffled = findings[:]
        random.Random(seed).shuffle(shuffled)
        again = rank_findings(shuffled, show=3, min_severity="minor", section_weights={}, text=TEXT)
        assert ids(again.presented) == ids(first.presented)
        assert ids(again.held) == ids(first.held)


def test_focus_overlap_breaks_ties():
    findings = [
        finding("pace", "Para four", diagnosis="pacing drags here"),
        finding("time", "Para two", diagnosis="the timeline slips between scenes"),
    ]
    res = rank_findings(findings, show=5, min_severity="minor", section_weights={}, focus_text="Watch the timeline", text=TEXT)
    assert ids(res.presented)[0] == "time"


def test_severity_floor_holds_findings():
    findings = [finding("lo", "stock phrase", "minor"), finding("hi", "Para four", "major", category="craft")]
    res = rank_findings(findings, show=5, min_severity="major", section_weights={}, text=TEXT)
    assert ids(res.presented) == ["hi"]
    assert ids(res.held) == ["lo"] and res.held[0]["held_reason"] == "below_severity"
    assert res.held[0]["placement"] == "held" and "priority" not in res.held[0]
    assert res.funnel["below_severity"] == 1


def test_show_limit_holds_the_rest_by_rank():
    findings = [finding(f"f{i}", q, "major" if i == 3 else "minor", category=f"c{i}")
                for i, q in enumerate(["stock phrase", "Para two", "Para three", "Para four"])]
    res = rank_findings(findings, show=2, min_severity="minor", section_weights={}, text=TEXT)
    assert ids(res.presented) == ["f3", "f0"]
    assert ids(res.held) == ["f1", "f2"]
    assert all(h["held_reason"] == "rank" for h in res.held)


def test_diversity_at_most_two_per_paragraph_and_one_per_category():
    findings = [
        finding("p1", "stock phrase", "critical", category="style"),
        finding("p2", "broken image", "major", category="style"),     # same paragraph, same category
        finding("p3", "some telling", "major", category="telling"),
        finding("p4", "Para one", "minor", category="grammar"),        # third in the paragraph
        finding("q1", "Para four", "minor", category="style"),
    ]
    res = rank_findings(findings, show=10, min_severity="minor", section_weights={}, text=TEXT)
    assert ids(res.presented) == ["p1", "p3", "q1"]
    held = {h["id"]: h["held_reason"] for h in res.held}
    assert held == {"p2": "diversity", "p4": "diversity"}


def test_overlapping_spans_merge():
    findings = [
        finding("wide", "a stock phrase and", "minor", category="style"),
        finding("narrow", "stock phrase", "major", category="cliche"),
    ]
    res = rank_findings(findings, show=5, min_severity="minor", section_weights={}, text=TEXT)
    assert ids(res.presented) == ["narrow"]
    assert res.presented[0]["merged_ids"] == ["wide"]
    assert res.funnel == {"found": 2, "deduped": 1, "presented": 1, "held": 0, "below_severity": 0}


def test_same_pattern_across_spans_becomes_one_chapter_issue():
    quote = "a breath she didn't know she was holding"
    findings = [
        finding("x", quote, "minor", title="Stock phrasing", prefix="Para two repeats ", suffix="."),
        finding("y", quote, "major", title="Stock phrasing", prefix="Para three repeats ", suffix=" again."),
    ]
    res = rank_findings(findings, show=5, min_severity="minor", section_weights={}, text=TEXT)
    assert len(res.presented) == 1
    issue = res.presented[0]
    assert issue["kind"] == "chapter" and issue["severity"] == "major"
    assert [a["role"] for a in issue["anchors"]] == ["primary", "occurrence"]
    assert [a["prefix"] for a in issue["anchors"]] == ["Para two repeats ", "Para three repeats "]
    assert issue["title"] == "Stock phrasing (×2)"
    assert issue["exact_quote"] == quote and issue["chapter"] == CH
    assert res.funnel["found"] == 2 and res.funnel["deduped"] == 1


def test_without_text_falls_back_to_quotes():
    findings = [
        finding("a", "stock phrase", "minor", prefix="has a ", suffix=" and a"),
        finding("b", "stock phrase", "minor", prefix="has a ", suffix=" and a"),   # same place
        finding("c", "other words", "minor", category="x", prefix="p ", suffix=" s"),
    ]
    res = rank_findings(findings, show=5, min_severity="minor", section_weights={})
    assert sorted(ids(res.presented)) == ["a", "c"]
    assert res.funnel["deduped"] == 2


def test_mechanical_chapter_issues_skip_diversity_and_offsets_are_used():
    rep = {"id": "mech", "title": "Repeated word", "category": "repetition", "section": "repetition",
           "severity": "major", "kind": "chapter", "origin": "mechanical",
           "anchors": [{"file": CH, "exact_quote": "Para", "offset": 0, "role": "primary"},
                       {"file": CH, "exact_quote": "Para", "offset": 67, "role": "occurrence"}]}
    findings = [rep, finding("s1", "stock phrase", "critical", category="a"), finding("s2", "broken image", "critical", category="b")]
    res = rank_findings(findings, show=5, min_severity="minor", section_weights={"repetition": 1}, text=TEXT)
    assert ids(res.presented) == ["s1", "s2", "mech"]
    assert len(res.presented[2]["anchors"]) == 2


def test_inputs_are_not_modified_and_legacy_issues_work():
    legacy = {"id": "old", "chapter": CH, "prefix": "", "exact_quote": "Para four", "suffix": "",
              "category": "style", "diagnosis": "d"}
    before = copy.deepcopy(legacy)
    res = rank_findings([legacy], show=1, min_severity="minor", section_weights={}, text=TEXT)
    assert legacy == before
    issue = res.presented[0]
    assert issue["anchors"][0]["exact_quote"] == "Para four" and issue["severity"] == "minor" and issue["kind"] == "span"


def test_funnel_counts():
    findings = [finding(f"f{i}", q, sev, category=f"c{i}") for i, (q, sev) in enumerate([
        ("stock phrase", "minor"), ("stock phrase", "major"), ("Para two", "minor"),
        ("Para three", "major"), ("Para four", "minor")])]
    res = rank_findings(findings, show=1, min_severity="major", section_weights={}, text=TEXT)
    assert res.funnel == {"found": 5, "deduped": 4, "presented": 1, "held": 3, "below_severity": 2}
    assert res.to_dict()["funnel"] == res.funnel
