"""Review templates: front matter, rendering, folder roles, template values and validation.

Every test builds a synthetic workspace under tmp_path and points $MARGIN_PROMPTS_DIR at a
temp copy of the app prompts it needs; the repository's prompts are only read (never written).
"""
import json
import re
import shutil
from pathlib import Path

import pytest

from api.services import prompt_files
from api.services import review_templates as rt
from api.services.file_storage import FileStorageService

REPO_REVIEWS = Path(__file__).resolve().parents[1] / "prompts" / "reviews"
ALLOWED_VARIABLES = {
    "target", "target_title", "target_summary", "previous_summary", "characters", "reference",
    "genre", "target_words", "author_focus", "known_tics", "craft",
}


def write(root: Path, rel: str, text: str) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


@pytest.fixture
def app_prompts(tmp_path, monkeypatch):
    """A temp copy of the app's prompts/reviews, used through $MARGIN_PROMPTS_DIR."""
    prompts = tmp_path / "app-prompts"
    shutil.copytree(REPO_REVIEWS, prompts / "reviews")
    monkeypatch.setenv(prompt_files.PROMPTS_DIR_ENV, str(prompts))
    return prompts / "reviews"


@pytest.fixture
def ws(tmp_path):
    """Standard folders plus manifests, characters and one draft missing from CHAPTERS.md."""
    root = tmp_path / "ws"
    write(root, "chapters/CHAPTERS.md",
          "- 02-storm.md — The storm hits; Nora finds the logbook.\n- 01-arrival.md — Nora arrives.\n")
    write(root, "chapters/01-arrival.md", "# Arrival\n\nNora climbed the stairs.\n")
    write(root, "chapters/02-storm.md", "# The Storm\n\nNora found the logbook under the stairs while Tom waited.\n")
    write(root, "chapters/x03-draft.md", "A draft.\n")
    write(root, "characters/CHARACTERS.md", "- nora.md — Nora Pell, the keeper's niece.\n- ivy.md — Ivy Marsh, a rival.\n")
    write(root, "characters/nora.md", "# Nora Pell\nStubborn and precise.\n")
    write(root, "characters/ivy.md", "# Ivy Marsh\nSharp-tongued.\n")
    write(root, "styles/STYLES.md", "- plain.md — A plain voice.\n")
    write(root, "styles/plain.md", "Short sentences.\n")
    return root


def settings(**kw):
    base = {"ignored_ref_files": [], "pinned_ref_files": []}
    base.update(kw)
    return base


# ---------------------------------------------------------------------------
# Front matter
# ---------------------------------------------------------------------------

def test_front_matter_supported_subset():
    front = (
        "id: line-edit   # comment\n"
        "name: \"Line # edit\"\n"
        "show: 12\n"
        "weight: 1.5\n"
        "flag: true\n"
        "empty: null\n"
        "includes: [craft/{{genre}}.md, 'a, b']\n"
        "context:\n"
        "  characters: mentioned\n"
        "  neighbors: { before: 1 }\n"
        "sections:\n"
        "  - { key: ai_patterns, to: issues, kind: span, weight: 2 }\n"
        "  - { key: word_count, to: summary, mechanical: true }\n"
    )
    data, warnings = rt.parse_front_matter(front)
    assert warnings == []
    assert data["id"] == "line-edit"
    assert data["name"] == "Line # edit"
    assert data["show"] == 12 and data["weight"] == 1.5 and data["flag"] is True and data["empty"] is None
    assert data["includes"] == ["craft/{{genre}}.md", "a, b"]
    assert data["context"] == {"characters": "mentioned", "neighbors": {"before": 1}}
    assert data["sections"][1] == {"key": "word_count", "to": "summary", "mechanical": True}


@pytest.mark.parametrize("front", [
    "body: |\n  text\n",
    "context:\n  deep:\n    deeper: 1\n",
    "  stray: indented\n",
    "list: [unterminated\n",
    "anchor: &a value\n",
])
def test_front_matter_rejects_unsupported_with_warning(front):
    _data, warnings = rt.parse_front_matter(front)
    assert warnings


def test_parse_template_requires_front_matter():
    assert rt.parse_template("No front matter here", "x.md", "workspace") is None
    tpl = rt.parse_template("---\nname: X\n---\nBody\n", "my-review.md", "workspace")
    assert tpl.id == "my-review" and tpl.body == "Body\n"


def test_crlf_template_is_normalized():
    tpl = rt.parse_template("---\r\nid: crlf\r\n---\r\nLine one\r\nLine two\r\n", "c.md", "app")
    assert tpl.id == "crlf" and "\r" not in tpl.body and "\r" not in tpl.raw


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

def test_render_variables_and_missing_if_blocks():
    body = "Review {{target}}.\n{{#if target_summary}}\n\nSummary: {{target_summary}}\n{{/if}}\n\nFocus: {{author_focus}}{{unknown}}\n"
    out = rt.render_template(body, {"target": "chapters/01.md", "target_summary": "", "author_focus": "pace"})
    assert "Summary:" not in out
    assert out == "Review chapters/01.md.\n\nFocus: pace\n"


def test_render_never_interprets_values():
    out = rt.render_template("A {{x}} B {{#if y}}Y{{/if}}", {"x": "{{y}} {{#if y}}leak{{/if}}", "y": ""})
    assert out == "A {{y}} {{#if y}}leak{{/if}} B\n"


def test_render_appends_craft_when_template_has_no_slot():
    tpl = rt.parse_template("---\nid: t\nincludes: [craft/{{genre}}.md]\n---\nBody\n", "t.md", "workspace")
    assert rt.render_template(tpl, {"craft": "- check"}).endswith("Body\n\n- check\n")
    assert rt.render_template("X {{craft}} Y", {"craft": "C"}) == "X C Y\n"


# ---------------------------------------------------------------------------
# Loading and merging
# ---------------------------------------------------------------------------

def test_workspace_template_overrides_app_template_by_id(app_prompts, ws):
    write(ws, "prompts/reviews/mine.md", "---\nid: line-edit\nname: My line edit\n---\nCustom {{target}}\n")
    write(ws, "prompts/reviews/extra.md", "---\nid: beat-check\nname: Beat check\n---\nBeats\n")
    write(ws, "prompts/reviews/known-tics.md", "- half a beat\n")
    write(ws, "prompts/reviews/notes.md", "no front matter, not a template\n")
    templates = {t.id: t for t in rt.load_templates(rt.app_reviews_dir(), ws)}
    assert templates["line-edit"].source == "workspace"
    assert templates["line-edit"].name == "My line edit"
    assert any("overrides" in w for w in templates["line-edit"].warnings)
    assert templates["beat-check"].source == "workspace"
    assert templates["continuity"].source == "app"
    assert "known-tics" not in templates and "notes" not in templates
    assert rt.get_template("line-edit", rt.app_reviews_dir(), ws).source == "workspace"
    assert rt.get_template("missing", rt.app_reviews_dir(), ws) is None


def test_template_order_and_defaults(app_prompts, tmp_path):
    templates = rt.load_templates(rt.app_reviews_dir(), tmp_path / "empty-ws")
    # The recommended review sequence: largest changes first, repetition last, Freeform at the end
    assert [t.id for t in templates] == ["developmental", "continuity", "character-voice", "line-edit",
                                         "repetition", "freeform"]
    depths = {t.id: t.defaults["depth"] for t in templates}
    assert depths == {"developmental": "quick", "continuity": "quick", "character-voice": "full",
                      "line-edit": "full", "repetition": "full", "freeform": "full"}
    line = next(t for t in templates if t.id == "line-edit")
    assert line.defaults == {"show": 12, "min_severity": "minor", "depth": "full"}
    sections = {s["key"]: s for s in line.sections}
    # Repetition is left to the Repetition & tics template so the two don't report the same echoes
    assert "repetition" not in sections and not any(c["section"] == "repetition" for c in line.criteria)
    assert "known_tics" not in line.body and "Repetition:" not in line.body
    rep = {s["key"]: s for s in next(t for t in templates if t.id == "repetition").sections}
    assert rep["repetition"]["mechanical"] is True and rep["repetition"]["kind"] == "chapter"
    assert sections["word_count"]["mechanical"] is True and sections["word_count"]["to"] == "summary"
    assert sections["top_revisions"]["to"] == "priority"
    assert sections["ai_patterns"]["label"] == "AI & formula patterns"


def test_template_hash_tracks_text():
    a = rt.parse_template("---\nid: a\n---\nOne\n", "a.md", "app")
    b = rt.parse_template("---\nid: a\n---\nTwo\n", "a.md", "app")
    assert rt.template_hash(a) == rt.template_hash(rt.parse_template(a.raw, "a.md", "app"))
    assert rt.template_hash(a) != rt.template_hash(b)


# ---------------------------------------------------------------------------
# App templates (the real repository files)
# ---------------------------------------------------------------------------

def _real_templates():
    return rt._load_folder(REPO_REVIEWS, "app")


def test_app_templates_ship_and_parse_cleanly():
    templates = _real_templates()
    assert set(templates) >= {"freeform", "line-edit", "continuity", "character-voice", "repetition", "developmental"}
    for tpl in templates.values():
        assert tpl.warnings == [], (tpl.id, tpl.warnings)
    assert (REPO_REVIEWS / "craft" / "fiction.md").is_file()
    assert (REPO_REVIEWS / "craft" / "romance.md").is_file()


def test_app_templates_contain_no_literal_nonstandard_paths():
    for tpl in _real_templates().values():
        assert rt.validate_template(tpl, is_app=True) == [], tpl.id
    for craft in (REPO_REVIEWS / "craft").glob("*.md"):
        text = craft.read_text(encoding="utf-8")
        fake = rt.parse_template(f"---\nid: craft\n---\n{rt.split_front_matter(text)[1]}", craft.name, "app")
        assert rt.validate_template(fake, is_app=True) == [], craft.name


def test_app_templates_use_only_known_variables():
    files = list(REPO_REVIEWS.glob("*.md")) + list((REPO_REVIEWS / "craft").glob("*.md"))
    for f in files:
        used = set(re.findall(r"\{\{\s*(?:#if\s+)?([A-Za-z_]\w*)\s*\}\}", f.read_text(encoding="utf-8")))
        assert used <= ALLOWED_VARIABLES, (f.name, used - ALLOWED_VARIABLES)


def test_app_templates_are_lf():
    for f in list(REPO_REVIEWS.glob("*.md")) + list((REPO_REVIEWS / "craft").glob("*.md")):
        assert b"\r" not in f.read_bytes(), f.name


def test_line_edit_states_margin_supplies_facts():
    body = _real_templates()["line-edit"].body.lower()
    assert "do not recount" in body and "re-rank" in body and "measure" in body


def test_validate_template_workspace_warns_and_app_errors():
    tpl = rt.parse_template(
        "---\nid: t\ncontext:\n  reference: lore/LORE.md\n---\nRead lore/ and research/notes.md, and/or chapters/CHAPTERS.md.\n",
        "t.md", "workspace")
    warnings = rt.validate_template(tpl, is_app=False)
    assert all(w.startswith("warning:") for w in warnings)
    joined = " ".join(warnings)
    assert "`lore/`" in joined and "`research/notes.md`" in joined and "`lore/LORE.md`" in joined
    assert "chapters/CHAPTERS.md" not in joined and "and/or" not in joined
    assert all(w.startswith("error:") for w in rt.validate_template(tpl, is_app=True))


# ---------------------------------------------------------------------------
# Folder roles and reading order
# ---------------------------------------------------------------------------

def test_roles_standard_folders_only(ws):
    write(ws, "outputs/ai_logs/x.md", "log")
    write(ws, "assets/a.md", "asset")
    write(ws, "prompts/reviews/x.md", "tpl")
    write(ws, ".git/notes.md", "hidden")
    roles = rt.classify_workspace_folders(ws, set())
    assert roles["characters"] == {"folder": "characters", "manifest": "characters/CHARACTERS.md"}
    assert roles["styles"]["manifest"] == "styles/STYLES.md"
    assert roles["reference"] == []
    assert set(roles["excluded"]) == {"outputs", "assets", "prompts", ".git"}
    assert roles["target"]["manifest"] == "chapters/CHAPTERS.md"


def test_roles_indexed_and_unindexed_reference(ws):
    write(ws, "lore/LORE.md", "- paths.md — Beach paths.\n")
    write(ws, "lore/paths.md", "The path.\n")
    write(ws, "research/storms.md", "Storm notes.\n")
    write(ws, "empty/readme.txt", "not markdown")
    roles = rt.classify_workspace_folders(ws, set())
    assert roles["reference"] == [
        {"folder": "lore", "manifest": "lore/LORE.md"},
        {"folder": "research", "manifest": None},
    ]
    summary = rt.folder_roles_summary(roles)
    assert "lore/ (lore/LORE.md)" in summary and "research/ (unindexed)" in summary


@pytest.mark.parametrize("ignored", [{"lore/LORE.md"}, {"lore/"}])
def test_roles_blocked_reference_folder(ws, ignored):
    write(ws, "lore/LORE.md", "- paths.md — Beach paths.\n")
    write(ws, "lore/paths.md", "The path.\n")
    roles = rt.classify_workspace_folders(ws, ignored)
    assert roles["reference"] == []
    assert roles["blocked"] == ["lore"]


def test_reading_order_follows_manifest_and_skips_drafts(ws):
    roles = rt.classify_workspace_folders(ws, set())
    assert roles["target"]["order"] == ["chapters/02-storm.md", "chapters/01-arrival.md"]
    assert roles["target"]["unlisted"] == ["chapters/x03-draft.md"]


def test_reading_order_natural_fallback_without_manifest(ws):
    (ws / "chapters" / "CHAPTERS.md").unlink()
    write(ws, "chapters/ch10.md", "ten")
    write(ws, "chapters/ch2.md", "two")
    order, unlisted = rt.reading_order(ws, "chapters", set())
    assert order.index("chapters/ch2.md") < order.index("chapters/ch10.md")
    assert unlisted == []


# ---------------------------------------------------------------------------
# Review settings, genre, known tics, craft modules
# ---------------------------------------------------------------------------

def test_review_settings_defaults(ws):
    rs = rt.load_review_settings(ws)
    assert rs["genre"] == "" and rs["genre_source"] == "default"
    assert rs["target_words"] == "" and rs["known_tics_file"] == "prompts/reviews/known-tics.md"


def test_review_settings_file_and_inferred_genre(ws):
    write(ws, "styles/STYLES.md", "- slow-burn.md — A slow-burn romance voice.\n")
    assert rt.load_review_settings(ws)["genre"] == "romance"
    assert rt.load_review_settings(ws)["genre_source"] == "inferred"
    write(ws, "prompts/reviews/settings.yaml", "genre: Thriller\ntarget_words: 2500-3500\n")
    rs = rt.load_review_settings(ws)
    assert rs["genre"] == "thriller" and rs["genre_source"] == "settings" and rs["target_words"] == "2500-3500"


def test_known_tics_list(ws):
    write(ws, "prompts/reviews/known-tics.md", "# Known tics\n\n- half a beat — new tic\n- \"all the way\"\n- half a beat\n")
    assert rt.load_known_tics(ws) == ["half a beat", "all the way"]


def test_known_tics_file_outside_workspace_is_ignored(ws, tmp_path):
    write(tmp_path, "outside.md", "- secret\n")
    write(ws, "prompts/reviews/settings.yaml", "known_tics_file: ../outside.md\n")
    assert rt.load_known_tics(ws) == []


def test_craft_include_genre_and_fallback(app_prompts, ws):
    tpl = rt.parse_template("---\nid: t\nincludes: [craft/{{genre}}.md, craft/missing.md]\n---\nB\n", "t.md", "app")
    assert "Consent and agency" in rt.load_includes(tpl, ws, "romance")
    neutral = rt.load_includes(tpl, ws, "")
    assert "Point of view" in neutral and "Consent" not in neutral
    assert rt.load_includes(tpl, ws, "western") == ""     # missing module is skipped


def test_workspace_craft_module_overrides_app(app_prompts, ws):
    write(ws, "prompts/reviews/craft/fiction.md", "- **Mine:** workspace check\n")
    tpl = rt.parse_template("---\nid: t\nincludes: [craft/{{genre}}.md]\n---\nB\n", "t.md", "app")
    assert rt.load_includes(tpl, ws, "") == "- **Mine:** workspace check"


def test_romance_module_drops_book_wide_check_below_windowed(app_prompts, ws):
    tpl = rt.parse_template("---\nid: t\nincludes: [craft/{{genre}}.md]\n---\nB\n", "t.md", "app")
    assert "Heat-level consistency" in rt.load_includes(tpl, ws, "romance", tier="windowed")
    chunked = rt.load_includes(tpl, ws, "romance", tier="chunked")
    assert "Heat-level consistency" not in chunked and "Consent and agency" in chunked


def test_triage_criteria_follow_focus_sections(app_prompts):
    tpl = rt._load_folder(rt.app_reviews_dir(), "app")["line-edit"]
    everything = rt.triage_criteria(tpl, [], "- **Hook:** ending pull")
    only_craft = rt.triage_criteria(tpl, ["craft"], "- **Hook:** ending pull")
    only_patterns = rt.triage_criteria(tpl, ["ai_patterns"], "- **Hook:** ending pull")
    assert any(c.startswith("Stock phrasing") for c in everything) and "Hook: ending pull" in everything
    assert all(not c.startswith("Stock phrasing") for c in only_craft) and "Hook: ending pull" in only_craft
    assert any(c.startswith("Stock phrasing") for c in only_patterns) and "Hook: ending pull" not in only_patterns


# ---------------------------------------------------------------------------
# Template values
# ---------------------------------------------------------------------------

def _line_edit(app_prompts):
    return rt._load_folder(rt.app_reviews_dir(), "app")["line-edit"]


def test_values_summaries_and_characters(app_prompts, ws):
    values = rt.build_template_values(_line_edit(app_prompts), "chapters/01-arrival.md", " focus ", ws, None,
                                      settings=settings())
    assert values["target"] == "chapters/01-arrival.md"
    assert values["target_title"] == "Arrival"
    assert values["target_summary"] == "Nora arrives."
    assert values["previous_summary"] == "The storm hits; Nora finds the logbook."
    assert values["author_focus"] == "focus"
    assert "characters/nora.md — Nora Pell" in values["characters"] and "Stubborn and precise" in values["characters"]
    assert "ivy" not in values["characters"]
    assert "Point of view" in values["craft"]


def test_values_missing_manifest_entries_drop_their_blocks(app_prompts, ws):
    tpl = _line_edit(app_prompts)
    values = rt.build_template_values(tpl, "chapters/x03-draft.md", "", ws, None, settings=settings())
    assert values["target_summary"] == "" and values["previous_summary"] == ""
    rendered = rt.render_template(tpl, values)
    assert "CHAPTER SUMMARY" not in rendered and "PREVIOUS CHAPTER" not in rendered and "AUTHOR FOCUS" not in rendered
    assert "{{" not in rendered


def test_values_first_chapter_has_no_previous(app_prompts, ws):
    values = rt.build_template_values(_line_edit(app_prompts), "chapters/02-storm.md", "", ws, None, settings=settings())
    assert values["previous_summary"] == ""


def test_values_reference_is_relevant_and_respects_blocking(app_prompts, ws):
    write(ws, "lore/LORE.md", "- logbook.md — Where the logbook is kept.\n- fish.md — Fishing quotas.\n")
    write(ws, "lore/logbook.md", "The logbook sits in a tin under the stairs.\n\nNothing else.\n")
    write(ws, "lore/fish.md", "Quotas for cod.\n")
    write(ws, "secret/SECRET.md", "- plan.md — The logbook plan.\n")
    write(ws, "secret/plan.md", "The logbook plan, with Nora.\n")
    tpl = _line_edit(app_prompts)
    values = rt.build_template_values(tpl, "chapters/02-storm.md", "", ws, None,
                                      settings=settings(ignored_ref_files=["secret/SECRET.md"]))
    assert "### lore/logbook.md — Where the logbook is kept." in values["reference"]
    assert "a tin under the stairs" in values["reference"]
    assert "fish.md" not in values["reference"] and "secret" not in values["reference"]


def test_values_reference_shrinks_with_budget(app_prompts, ws):
    write(ws, "lore/LORE.md", "- logbook.md — Where the logbook is kept.\n")
    write(ws, "lore/logbook.md", "The logbook sits under the stairs. " * 200)
    tpl = _line_edit(app_prompts)
    small = rt.build_template_values(tpl, "chapters/02-storm.md", "", ws, 1000, settings=settings())
    assert small["reference"] == "- lore/logbook.md — Where the logbook is kept."
    tiny = rt.build_template_values(tpl, "chapters/02-storm.md", "", ws, 200, settings=settings())
    assert tiny["characters"] == "- characters/nora.md — Nora Pell, the keeper's niece."
    nothing = rt.build_template_values(tpl, "chapters/02-storm.md", "", ws, 0, settings=settings())
    assert nothing["reference"] == "" and nothing["characters"] == ""
    roomy = rt.build_template_values(tpl, "chapters/02-storm.md", "", ws, 8000, settings=settings())
    assert roomy["reference"].startswith("### lore/logbook.md") and len(roomy["reference"]) <= 3200


def test_values_pinned_reference_always_included(app_prompts, ws):
    write(ws, "research/unrelated.md", "Tide tables.\n")
    values = rt.build_template_values(_line_edit(app_prompts), "chapters/02-storm.md", "", ws, None,
                                      settings=settings(pinned_ref_files=["research/unrelated.md"]))
    assert "research/unrelated.md" in values["reference"]


def test_values_known_tics_genre_and_selection_text(app_prompts, ws):
    write(ws, "prompts/reviews/known-tics.md", "- half a beat\n")
    write(ws, "prompts/reviews/settings.yaml", "genre: romance\ntarget_words: '3000'\n")
    values = rt.build_template_values(_line_edit(app_prompts), "chapters/02-storm.md", "", ws, None,
                                      settings=settings(), target_text="Ivy smiled.")
    assert values["known_tics"] == "- half a beat"
    assert values["genre"] == "romance" and values["target_words"] == "3000"
    assert "Consent and agency" in values["craft"]
    assert "ivy.md" in values["characters"] and "nora.md" not in values["characters"]


def test_values_use_storage_settings_when_not_given(app_prompts, ws, tmp_path, monkeypatch):
    st = FileStorageService.__new__(FileStorageService)
    st.workspace_dir = ws
    st.settings_path = tmp_path / "settings.json"
    st.settings_path.write_text(json.dumps(settings(ignored_ref_files=["characters/CHARACTERS.md"])), encoding="utf-8")
    monkeypatch.setattr(rt, "storage", st)
    values = rt.build_template_values(_line_edit(app_prompts), "chapters/02-storm.md", "", ws, None)
    assert values["characters"] == ""


def test_template_show_default_is_clamped_and_bools_are_not_ints():
    def tpl(front: str):
        return rt.parse_template(f"---\nid: a\n{front}\n---\nBody\n", "a.md", "app")

    assert tpl("show: 500").defaults["show"] == 50
    assert tpl("show: 7").defaults["show"] == 7
    assert tpl("show: 0").defaults["show"] == rt.DEFAULT_SHOW
    assert tpl("show: -4").defaults["show"] == rt.DEFAULT_SHOW
    assert tpl("show: true").defaults["show"] == rt.DEFAULT_SHOW
    assert tpl("order: true").order == 100 and tpl("order: 3").order == 3


def test_only_repetition_templates_get_repetition_facts(app_prompts):
    """The line edit leaves repetition to Repetition & tics, so it isn't handed the counts either."""
    from api.services.prose_metrics import compute_metrics, metrics_facts
    folder = rt._load_folder(rt.app_reviews_dir(), "app")
    assert folder["repetition"].counts_repetition is True
    assert folder["line-edit"].counts_repetition is False
    text = " ".join(["The lamp glowed and the lamp flickered and the lamp went dark."] * 6)
    metrics = compute_metrics(text, hedge_words=["somehow"], known_tics=["the lamp"])
    full = metrics_facts(metrics)
    trimmed = metrics_facts(metrics, repetition=False)
    assert "Repeated" in full or "Known tics" in full
    assert "Repeated" not in trimmed and "Known tics" not in trimmed
    assert trimmed.startswith("- Length:")
