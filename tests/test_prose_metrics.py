"""prose_metrics: mechanical checks against synthetic fixtures with known answers."""
import pytest

from api.services import prose_metrics as pm


def occurrences(text: str, needle: str):
    out, start = [], text.find(needle)
    while start >= 0:
        out.append((start, start + len(needle)))
        start = text.find(needle, start + 1)
    return out


def test_word_count_and_target():
    assert pm.word_count("One two three. Don't stop — it's 4 o'clock.") == 8
    m = pm.compute_metrics("word " * 100, target_words="2,500–3,500")
    assert m.words == 100
    assert m.target == {"spec": "2,500–3,500", "min": 2500, "max": 3500, "status": "under"}


@pytest.mark.parametrize("spec,bounds", [
    ("2500-3500", (2500, 3500)),
    ("3500 to 2500", (2500, 3500)),
    ("3000", (2700, 3300)),
    ("<4000", (0, 4000)),
    ("> 2000 words", (2000, 10 ** 9)),
    ("", None),
    ("about three thousand", None),
])
def test_parse_target_words(spec, bounds):
    assert pm.parse_target_words(spec) == bounds


def test_repeated_word_with_exact_offsets():
    text = "She held the phone. The phone buzzed. A phone, a phone, another phone. The lamp was dark."
    m = pm.compute_metrics(text)
    words = {i.text: i for i in m.repeated_words}
    assert set(words) == {"phone"}
    assert words["phone"].count == 5
    assert words["phone"].occurrences == occurrences(text, "phone")


def test_stop_words_and_names_are_not_counted():
    text = " ".join(["Then Lena said that she would go there with Lena."] * 6)
    m = pm.compute_metrics(text)
    assert all(i.text not in ("lena", "said", "that", "there", "would") for i in m.repeated_words)


def test_threshold_scales_with_length():
    short = "The lamp flickered. " * 5
    long = short + "Waves rolled over cold stones near quiet harbors. " * 500
    assert any(i.text == "lamp" for i in pm.compute_metrics(short).repeated_words)
    assert not any(i.text == "lamp" for i in pm.compute_metrics(long).repeated_words)


def test_baseline_raises_threshold_for_habitual_words():
    text = "The pool shimmered. " * 6 + "Wind moved. " * 10
    assert any(i.text == "pool" for i in pm.compute_metrics(text).repeated_words)
    m = pm.compute_metrics(text, baseline={"pool": 150.0})
    assert not any(i.text == "pool" for i in m.repeated_words)
    assert m.rates["pool"] == pytest.approx(6 * 1000 / m.words, rel=0.01)


def test_repeated_phrase_keeps_inner_stop_word_and_drops_subsumed_bigram():
    text = "Half a beat passed. She waited half a beat. Then half a beat more."
    m = pm.compute_metrics(text)
    phrases = {i.text: i for i in m.repeated_phrases}
    assert "half a beat" in phrases
    assert phrases["half a beat"].count == 3
    assert phrases["half a beat"].occurrences[1] == (text.find("half a beat"), text.find("half a beat") + 11)
    assert not any(p in phrases for p in ("half a", "a beat"))


def test_repeated_openings_and_same_start_runs():
    text = ("She looked away. She looked back. She looked down. The door opened. "
            "He ran. He fell. He rose. He laughed.")
    m = pm.compute_metrics(text)
    assert [(i.text, i.count) for i in m.repeated_openings] == [("she looked", 3)]
    runs = {i.text: i.count for i in m.same_start_runs}
    assert runs == {"she": 3, "he": 4}


def test_punctuation_density():
    text = "Wait — no — stop — now. Well... maybe... later..." + " Calm words here." * 3
    m = pm.compute_metrics(text)
    assert m.em_dash["count"] == 3 and m.em_dash["flagged"] is True
    assert m.ellipsis["count"] == 3 and m.ellipsis["flagged"] is True
    calm = pm.compute_metrics("A sentence — with one dash. " + "Plain text runs on. " * 100)
    assert calm.em_dash["flagged"] is False


def test_hedges_from_template_list():
    text = "She almost laughed. He somehow knew. It almost worked. They almost won. She began to run."
    m = pm.compute_metrics(text, hedge_words=["almost", "somehow", "began to"])
    assert [(i.text, i.count) for i in m.hedges] == [("almost", 3)]


def test_known_tics_flag_single_use_and_win_over_phrases():
    text = "It took half a beat. All the way down, half a beat later, half a beat again."
    m = pm.compute_metrics(text, known_tics=["half a beat", "all the way", "never used"])
    assert {i.text: i.count for i in m.tics} == {"half a beat": 3, "all the way": 1}
    assert not any(i.text == "half a beat" for i in m.repeated_phrases)


def test_sentence_length_runs():
    flat = " ".join(["The cat sat on the mat today."] * 6)
    m = pm.compute_metrics(flat + " Then, after a very long pause in which nothing at all happened, the dog barked loudly.")
    assert len(m.sentence_runs) == 1 and m.sentence_runs[0].count == 6
    varied = "Go. The cat sat on the long warm mat by the fire. Stop. It rained all night over the old harbor town and its boats."
    assert pm.compute_metrics(varied).sentence_runs == []


def test_crlf_input_is_normalized():
    text_lf = "The phone rang.\nThe phone rang.\n\nThe phone rang.\nThe phone rang. The phone rang."
    m = pm.compute_metrics(text_lf.replace("\n", "\r\n"))
    phone = next(i for i in m.repeated_words if i.text == "phone")
    assert phone.occurrences == occurrences(text_lf, "phone")
    assert m.paragraphs == 2


def test_headings_are_not_sentences():
    m = pm.compute_metrics("# Chapter One\n\nShe ran.\n\n---\n\nHe ran.")
    assert m.sentences == 2


def test_findings_shape_and_anchors():
    text = "Intro line here.\n\nShe picked up the *phone* again. The phone was cold. A phone, a phone, the last phone."
    m = pm.compute_metrics(text)
    findings = pm.metrics_to_findings(m, "chapters/01.md", text)
    issue = next(f for f in findings if f["metric"].get("text") == "phone")
    assert issue["origin"] == "mechanical" and issue["kind"] == "chapter" and issue["placement"] == "queue"
    assert issue["status"] == "pending" and issue["category"] == "repetition" and issue["section"] == "repetition"
    assert len(issue["anchors"]) == 5
    assert [a["role"] for a in issue["anchors"]] == ["primary"] + ["occurrence"] * 4
    for anchor, (start, end) in zip(issue["anchors"], occurrences(text, "phone")):
        assert anchor["file"] == "chapters/01.md"
        assert anchor["exact_quote"] == text[start:end] and anchor["offset"] == start
        assert len(anchor["prefix"].split()) <= 5 and len(anchor["suffix"].split()) <= 5
        assert "\n" not in anchor["prefix"] + anchor["suffix"]
        assert "*" not in anchor["prefix"] + anchor["suffix"]
    assert issue["anchors"][0]["prefix"] == ""            # cut at the markdown emphasis marker
    assert issue["anchors"][1]["prefix"] == "again. The "
    assert issue["anchors"][1]["suffix"] == " was cold. A phone, a"
    assert issue["exact_quote"] == "phone" and issue["chapter"] == "chapters/01.md"
    assert issue["id"] == pm.metrics_to_findings(m, "chapters/01.md", text)[findings.index(issue)]["id"]


def test_prefix_suffix_five_words_each_side():
    text = "one two three four five six seven TARGET eight nine ten eleven twelve thirteen"
    start = text.find("TARGET")
    assert pm.anchor_context(text, start, start + 6) == ("three four five six seven ", " eight nine ten eleven twelve")


def test_findings_cover_each_kind_and_skip_word_count():
    text = ("Half a beat. " * 2 + "She looked away. She looked back. She looked down. "
            + "It almost worked — almost — almost — he almost won... somehow... again... ")
    m = pm.compute_metrics(text, target_words="3000", hedge_words=["almost"], known_tics=["half a beat"])
    findings = pm.metrics_to_findings(m, "chapters/x.md", text)
    categories = {f["category"] for f in findings}
    assert {"known_tic", "repetition", "ai_pattern", "punctuation"} <= categories
    assert not any("word count" in f["title"].lower() for f in findings)


def test_metrics_facts_states_numbers():
    text = "The phone rang. " * 6
    facts = pm.metrics_facts(pm.compute_metrics(text, target_words="2500-3500"))
    assert "Length: 18 words" in facts and "2,500–3,500" in facts and "under" in facts
    assert "“phone” ×6" in facts


# ---------------------------------------------------------------------------
# New wording against the text around it
# ---------------------------------------------------------------------------

def repeats(before, old, new, after=""):
    text = f"{before}{old}{after}"
    return pm.nearby_repeats(text, len(before), len(before) + len(old), new)


def test_nearby_repeats_finds_a_phrase_the_text_uses_close_by():
    before = "He let out a slow breath and sat. "
    assert repeats(before, "She waited.", "She let out a slow breath.") == ["let out a slow breath"]


def test_nearby_repeats_ignores_wording_that_was_already_there_and_names():
    before = "Tomas Varga counted boats all day. Ask Tomas Varga. "
    assert repeats(before, "He counted boats all day again.", "He counted boats all day.") == []
    assert repeats(before, "He left.", "Then Tomas Varga left.") == []


def test_nearby_repeats_needs_several_uses_of_a_single_word_and_only_looks_close_by():
    lantern = "The lantern swung. "
    assert repeats(lantern * 2, "It was dark.", "The lantern guttered.") == []
    assert "lantern" in repeats(lantern * 3, "It was dark.", "The lantern guttered.")
    far = "Plain words follow here and on. " * 60
    assert repeats(lantern * 3 + far, "It was dark.", "The lantern guttered.") == []
