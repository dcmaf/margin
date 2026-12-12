import unittest
from unittest.mock import MagicMock, patch
import json
import tempfile
import shutil
from pathlib import Path

from fastapi.testclient import TestClient
from api.main import app
from api.services.file_storage import FileStorageService
from api.services.review_service import (
    run_review_planner,
    RepetitionDetector,
    ThinkingGuard,
    number_sentences,
    render_numbered,
    plan_chunks,
    parse_triage_lines,
    derive_prefix_suffix,
    parse_compose_output,
    diff_revision,
    build_issue,
    compose_story_context,
    build_compose_user_prompt,
    goal_needs_whole_chapter,
    completion_headroom,
    TriageFinding,
    ReviewContextError,
    compose_allowance,
    compose_plan,
    compose_think_tokens,
    story_floor_chars,
    findings_text,
    COMPOSE_OPTION_STEPS,
    estimate_tokens,
    fit_manifests,
    fit_reference_chapters,
    fit_triage_chunks,
    planner_budget,
    story_windows,
    build_refine_target,
    build_refine_user_prompt,
    refine_option_count,
    refine_think_tokens,
    REFINE_OPTION_STEPS,
    STORY_FLOOR_SENTENCES,
)


def run_log_calls(mock_log):
    """Run-level telemetry entries: Phase 3a also logs computed steps (metrics, rank) separately."""
    return [c for c in mock_log.call_args_list if c.kwargs.get("mode") != "review_computed"]


class TestReviewModeBackend(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.workspace_path = Path(self.temp_dir) / "workspace"
        self.workspace_path.mkdir(parents=True)
        self.storage = FileStorageService()
        self.storage.workspace_dir = self.workspace_path
        self.storage.outputs_dir = self.workspace_path / "outputs"

        # Create chapters
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        self.ch1 = chapters_dir / "01-arrival.md"
        self.ch1.write_text("She arrived at nine sharp.", encoding="utf-8")
        self.ch2 = chapters_dir / "02-investigation.md"
        self.ch2.write_text("Miller asked her what time she came in. She said nine sharp.", encoding="utf-8")

        # Create manifests
        self.ch_manifest = chapters_dir / "CHAPTERS.md"
        self.ch_manifest.write_text("01-arrival.md | Arrival at the station\n02-investigation.md | Miller investigates", encoding="utf-8")

        # Create character sheet
        char_dir = self.workspace_path / "characters"
        char_dir.mkdir(parents=True)
        self.elena = char_dir / "elena.md"
        self.elena.write_text("# Elena Vance\nFormer detective with quiet speech.", encoding="utf-8")

        self.char_manifest = char_dir / "CHARACTERS.md"
        self.char_manifest.write_text("elena.md | Elena Vance, protagonist", encoding="utf-8")

        # Configure fake settings
        self.mock_settings = {
            "active_endpoint": "local_llm",
            "endpoints": {
                "local_llm": {
                    "url": "http://localhost:1234",
                    "model": "qwen2.5-7b",
                    "context_window": 8192,
                }
            },
            "default_context_window": 8192,
        }

        self.client = TestClient(app)
        self._p_assist_storage = patch("api.routers.assist.storage", self.storage)
        self._p_review_storage = patch("api.routers.review.storage", self.storage)
        self._p_service_storage = patch("api.services.review_service.storage", self.storage)
        # Phase 3a: every review persists a run under the workspace's outputs/reviews/
        patch("api.services.review_runs.storage", self.storage).start()
        self._p_assist_storage.start()
        self._p_review_storage.start()
        self._p_service_storage.start()
        self.addCleanup(patch.stopall)

    def tearDown(self):
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_number_sentences_ids_offsets_and_dialogue_tags(self):
        text = '**Title**\n\nShe ran. "Wait?" he asked. Mr. Smith left!\n\nNext line.'
        ch = number_sentences("chapters/x.md", text)
        self.assertEqual(
            [ch.sentence_text(s) for s in ch.sentences],
            ["**Title**", "She ran.", '"Wait?" he asked.', "Mr. Smith left!", "Next line."],
        )
        self.assertEqual([s.sid for s in ch.sentences], ["S1", "S2", "S3", "S4", "S5"])
        self.assertEqual(ch.sentences[1].line, ch.sentences[3].line)
        rendered = render_numbered(ch, ch.sentences)
        self.assertIn('[S2] She ran. [S3] "Wait?" he asked. [S4] Mr. Smith left!', rendered)
        self.assertIn("\n\n[S5] Next line.", rendered)

    def test_plan_chunks_splits_long_chapters_and_shares_quota(self):
        para = " ".join(f"Sentence number {i} has exactly seven words." for i in range(20))
        text = "\n\n".join([para] * 15)  # ~2,100 words over 15 paragraphs
        ch = number_sentences("c.md", text)

        chunks = plan_chunks(ch, max_issues=10)
        self.assertGreater(len(chunks), 1)
        self.assertEqual(sum(c.quota for c in chunks), 10)
        self.assertEqual(sum(len(c.sentences) for c in chunks), len(ch.sentences))
        for c in chunks[1:]:
            # Chunks start on a paragraph boundary
            self.assertEqual(c.sentences[0].start, ch.lines[c.sentences[0].line][0])

        whole = plan_chunks(ch, max_issues=10, whole_chapter=True)
        self.assertEqual(len(whole), 1)
        self.assertEqual(whole[0].quota, 10)
        self.assertTrue(goal_needs_whole_chapter("Check continuity with chapter 2"))
        self.assertFalse(goal_needs_whole_chapter("Tighten purple prose"))

    def test_parse_triage_lines_anchors_quotes_and_rejects_bad_lines(self):
        text = "She said “no” — twice. Miller frowned at the *old* clock.\nElena left."
        ch = number_sentences("c.md", text)
        output = "\n".join([
            'S1 | Dialogue | "She said "no" - twice" | dash and quote normalised',
            '- S2 | style | "frowned at the" | weak verb',
            'S2 | style | "at the" | overlaps previous finding',
            'S9 | style | "Elena left." | unknown sentence id',
            'S3 | style | "not in the text" | unanchorable',
            "Some commentary line",
            "END",
        ])
        findings = parse_triage_lines(output, ch)
        self.assertEqual([f.sid for f in findings], ["S1", "S2"])
        self.assertEqual(findings[0].quote, "She said “no” — twice")
        self.assertEqual(findings[0].category, "dialogue")
        self.assertEqual(text[findings[1].start:findings[1].end], "frowned at the")

        only_s3 = parse_triage_lines('S3 | pacing | "Elena left." | abrupt', ch, allowed_sids={"S1"})
        self.assertEqual(only_s3, [])

    def test_derive_prefix_suffix_stays_in_line_and_avoids_markdown(self):
        text = "First line ends.\nShe crossed the *wide* room and sat down by the fire quietly.\nLast."
        ch = number_sentences("c.md", text)
        start = text.index("room and sat")
        end = start + len("room and sat")
        prefix, suffix = derive_prefix_suffix(ch, start, end)
        self.assertEqual(prefix, " ")  # cut at the '*' marker so the editor text still matches
        self.assertEqual(suffix, " down by the fire quietly.")
        self.assertTrue(text[:start].endswith(prefix))
        self.assertTrue(text[end:].startswith(suffix))

        start = text.index("by the fire")
        prefix, _ = derive_prefix_suffix(ch, start, start + 3)
        self.assertEqual(prefix, "room and sat down ")

    def test_parse_compose_output_handles_fences_and_truncation(self):
        full = '```json\n{"issues": [{"ref": "F1", "diagnosis": "d1", "suggested_replacement": "r1"}]}\n```'
        self.assertEqual(parse_compose_output(full), {"F1": {"diagnosis": "d1", "suggested_replacement": "r1"}})

        truncated = '{"issues": [{"ref": "F1", "diagnosis": "d1", "suggested_replacement": "r1"}, {"ref": "F2", "diagn'
        self.assertEqual(list(parse_compose_output(truncated)), ["F1"])

        revised = '{"issues": [{"ref": "F2", "diagnosis": "d", "revised_passage": "She said \u27e6it\u27e7 was."}]}'
        self.assertEqual(parse_compose_output(revised), {"F2": {"diagnosis": "d", "revised_passage": "She said it was."}})

    def test_diff_revision_takes_grammar_neighbours_and_rejects_fragments(self):
        original = (
            "She told herself the message had been delivered; the retreat was discipline, "
            "not flight from an obsession she could neither tame nor afford."
        )
        start, end, replacement = diff_revision(original, original.replace("an obsession she could neither tame nor afford", "her longing for the sea"))
        self.assertEqual(original[start:end], "an obsession she could neither tame nor afford")
        self.assertEqual(replacement, "her longing for the sea")

        # A bare fragment instead of the rewritten sentence is rejected, as is no change
        self.assertIsNone(diff_revision(original, "Elara"))
        self.assertIsNone(diff_revision(original, original))

        # Pure deletions and insertions are widened to a visible word
        start, end, replacement = diff_revision("It was very big.", "It was big.")
        self.assertEqual(("It was very big."[start:end], replacement), ("very big", "big"))
        start, end, replacement = diff_revision("She ran home.", "She ran home quickly.")
        self.assertEqual(("She ran home."[start:end], replacement), ("home.", "home quickly."))

    def test_build_issue_anchors_the_changed_span(self):
        text = "Miller frowned. She fled from an obsession she could not afford. Rain fell."
        ch = number_sentences("c.md", text)
        finding = parse_triage_lines('S2 | style | "obsession she could not afford" | abstract', ch)[0]
        finding.ref = "F1"
        issue = build_issue(ch, finding, {"diagnosis": "d", "revised_passage": "She fled from her longing for the sea."})
        self.assertEqual(issue["exact_quote"], "an obsession she could not afford")
        self.assertEqual(issue["suggested_replacement"], "her longing for the sea")
        self.assertEqual(issue["prefix"], "Miller frowned. She fled from ")
        self.assertEqual(issue["suffix"], ". Rain fell.")
        self.assertIsNone(build_issue(ch, finding, {"diagnosis": "d", "revised_passage": "Elara"}))

    def test_compose_alternatives_come_back_in_order_with_their_own_spans(self):
        text = "Miller frowned. She fled from an obsession she could not afford. Rain fell."
        ch = number_sentences("c.md", text)
        finding = parse_triage_lines('S2 | style | "obsession she could not afford" | abstract', ch)[0]
        finding.ref = "F1"
        composed = parse_compose_output(json.dumps({"issues": [{
            "ref": "F1",
            "diagnosis": "d",
            "revised_passage": "She fled from her longing for the sea.",
            "alternatives": [
                "She ran from an obsession she could not afford.",
                "She fled from her longing for the sea.",  # the pick again
                "She fled from an obsession she could not afford.",  # no change
                "Elara",  # not a revision of the sentence
                "She fled from a want she could not pay for.",
                42,
            ],
        }]}))["F1"]
        issue = build_issue(ch, finding, composed)
        self.assertEqual(issue["suggested_replacement"], "her longing for the sea")
        self.assertEqual(
            [(a["exact_quote"], a["suggested_replacement"]) for a in issue["alternatives"]],
            [("fled", "ran"), ("an obsession she could not afford", "a want she could not pay for")],
        )
        self.assertEqual(issue["alternatives"][0]["prefix"], "Miller frowned. She ")
        # No alternatives kept: the key is left out
        self.assertNotIn("alternatives", build_issue(ch, finding, {"diagnosis": "d", "revised_passage": "She fled from her hunger."}))

    def test_compose_output_allowance_grows_with_the_alternatives(self):
        one, _, _, _ = compose_allowance(32000, 20000, 5, 4000, thinking=True)
        four, _, _, _ = compose_allowance(32000, 20000, 5, 4000, thinking=True, options=4)
        self.assertEqual(four - one, 5 * 3 * 90)

    def test_compose_story_context_prefers_whole_chapter_then_windows(self):
        text = "\n\n".join(f"Elara swam lap {i}. Ada watched from the bench." for i in range(40))
        ch = number_sentences("chapters/swim.md", text)
        finding = parse_triage_lines('S41 | style | "Elara swam lap 20" | flat', ch)[0]
        finding.ref = "F1"

        chapter_text, refs = compose_story_context(ch, [finding], "<chapter>earlier</chapter>", budget_chars=100000)
        self.assertTrue(chapter_text.startswith("[S1] Elara swam lap 0."))
        self.assertIn("[S80] Ada watched", chapter_text)
        self.assertEqual(refs, "<chapter>earlier</chapter>")

        chapter_text, refs = compose_story_context(ch, [finding], "<chapter>" + "earlier " * 200 + "</chapter>", budget_chars=1500)
        self.assertNotIn("[S1] ", chapter_text)
        self.assertIn("[S41] Elara swam lap 20.", chapter_text)
        self.assertTrue(chapter_text.startswith("[…]") and chapter_text.endswith("[…]"))
        self.assertEqual(refs, "")

        prompt = build_compose_user_prompt("goal", "", ch, [finding], chapter_text=chapter_text)
        self.assertIn("CHAPTER_TEXT (chapters/swim.md):", prompt)
        self.assertIn("[F1] sentence: S41", prompt)
        self.assertLess(prompt.index("CHAPTER_TEXT"), prompt.index("FINDINGS:"))

    def test_completion_headroom_uses_real_context(self):
        # 40k window with ~3k tokens of input leaves far more than the old fixed ~9k completion cap
        self.assertGreater(completion_headroom(40000, input_chars=12000), 30000)
        self.assertEqual(completion_headroom(8192, input_chars=40000), 1024)

    def test_echo_detector_catches_single_pass_manuscript_copying(self):
        manuscript = " ".join(
            f"Ada tracked the swimmer through lane {i} with a cold appraising stare." for i in range(40)
        )
        detector = RepetitionDetector(target_chapter_text=manuscript)
        copied = "Let me read the chapter.\n" + manuscript[:3000]
        is_loop, reason = detector.check(copied)
        self.assertTrue(is_loop)
        self.assertIn("copying manuscript text", reason)

        own_words = "S3 style weak verb. S7 pacing slow opening, consider trimming the scene setup. " * 30
        self.assertEqual(detector.echo_ratio(own_words), 0.0)

        guard = ThinkingGuard(detector, max_chars=100000)
        self.assertIn("copying manuscript text", guard.check(copied))
        self.assertIn("allowance reached", ThinkingGuard(detector, max_chars=10).check("x" * 20))

    def test_llm_reasoning_params_and_fallback_on_rejection(self):
        import llm

        venice = llm.LLMClient(model="m", base_url="https://api.venice.ai/api/v1")
        payload = {"venice_parameters": {"include_venice_system_prompt": False}}
        self.assertTrue(venice._apply_reasoning(payload, "off"))
        self.assertTrue(payload["venice_parameters"]["disable_thinking"])

        generic = llm.LLMClient(model="m", base_url="http://localhost:1234")
        payload = {}
        self.assertTrue(generic._apply_reasoning(payload, "off"))
        self.assertEqual(payload["chat_template_kwargs"]["enable_thinking"], False)
        self.assertFalse(generic._apply_reasoning({}, None))

        rejected, accepted = MagicMock(status_code=400), MagicMock(status_code=200)
        with patch("llm.requests.post", side_effect=[rejected, accepted]) as post:
            payload = {"model": "m"}
            generic._apply_reasoning(payload, "low")
            self.assertIs(generic._post("u", {}, payload, True, timeout=5), accepted)
        self.assertEqual(post.call_count, 2)
        self.assertNotIn("reasoning_effort", post.call_args_list[1].kwargs["json"])
        self.assertTrue(generic.reasoning_params_unsupported)
        self.assertFalse(generic._apply_reasoning({}, "off"))

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.services.review_service.load_simple_prompt")
    def test_stage1_review_planner_discovers_chapters_and_context(self, mock_load_prompt, mock_resolve_client):
        mock_load_prompt.return_value = "System prompt planner"
        mock_llm = MagicMock()
        mock_llm.generate_to_completion.return_value = json.dumps({
            "chapters_needed": ["chapters/01-arrival.md", "chapters/02-investigation.md"],
            "context_needed": ["characters/elena.md"],
            "reasoning": "Need Chapter 1 and Elena's sheet to check arrival timeline and voice.",
        })
        mock_resolve_client.return_value = mock_llm

        with patch("api.services.review_service.storage", self.storage):
            plan, sys_prompt, user_prompt, duration, tokens = run_review_planner(
                active_file="chapters/02-investigation.md",
                message="Check continuity with arrival",
                client=mock_llm,
            )

            self.assertIn("chapters/01-arrival.md", plan["chapters_needed"])
            self.assertIn("chapters/02-investigation.md", plan["chapters_needed"])
            self.assertIn("characters/elena.md", plan["context_needed"])
            self.assertIn("timeline", plan["reasoning"])

    @patch("api.services.review_service.load_simple_prompt")
    def test_review_planner_simple_filenames_and_style_minimization(self, mock_load_prompt):
        mock_load_prompt.return_value = "System prompt planner"
        mock_llm = MagicMock()
        mock_llm.generate_to_completion.return_value = json.dumps({
            "chapters_needed": ["01-arrival.md"],
            "context_needed": ["elena.md", "styles/noir.md", "styles/cyberpunk.md"],
            "reasoning": "Check arrival and style",
        })

        with patch("api.services.review_service.storage", self.storage):
            plan, sys_prompt, user_prompt, duration, tokens = run_review_planner(
                active_file="chapters/01-arrival.md",
                message="Review chapter for style",
                client=mock_llm,
            )

            # Simple filename for chapter is accepted
            self.assertIn("01-arrival.md", plan["chapters_needed"])
            # Multiple styles pruned to at most 1
            self.assertEqual(len([c for c in plan["context_needed"] if "style" in c.lower() or c.startswith("styles/")]), 1)
            # AVAILABLE_CONTEXT header is used in prompt
            self.assertIn("AVAILABLE_CONTEXT:", user_prompt)

    def _post_revision(self, route, payload):
        with patch.object(self.storage, "get_settings", return_value=self.mock_settings), \
                patch("api.routers.review.storage", self.storage), \
                patch("api.services.review_service.storage", self.storage):
            return self.client.post(f"/api/assist/review/{route}", json=payload)

    @patch("api.routers.review.resolve_simple_assist_client")
    def test_review_regenerate_endpoint(self, mock_resolve_client):
        mock_llm = MagicMock()
        mock_llm.generate_to_completion.return_value = json.dumps({
            "revised_passage": "She said eleven sharp."
        })
        mock_resolve_client.return_value = mock_llm

        res = self._post_revision("regenerate", {
            "active_file": "chapters/02-investigation.md",
            "quote": "nine sharp",
            "diagnosis": "She arrived at eleven in chapter 1",
            "prefix": "She said ",
            "suffix": ".",
            "previous_replacement": "ten sharp",
            "user_guidance": "Make it precise",
        })
        self.assertEqual(res.status_code, 200)
        data = res.json()
        # Only the word the revision changed is replaced, and the span moves to it
        self.assertEqual(data["suggested_replacement"], "eleven")
        self.assertEqual(data["exact_quote"], "nine")
        self.assertEqual(data["prefix"], "she came in. She said ")

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_post_review_sse_stream_and_telemetry(self, mock_log_assist, mock_resolve_client):
        mock_llm = MagicMock()
        mock_llm.model = "qwen2.5-7b"
        mock_llm.last_model_used = "qwen2.5-7b"
        mock_llm.last_usage = {"prompt_tokens": 150, "completion_tokens": 50, "total_tokens": 200}

        prompts_seen = []

        def mock_generate(system_prompt, user_prompt, temperature=0.1, **kwargs):
            prompts_seen.append((user_prompt, kwargs.get("reasoning")))
            if "USER_INSTRUCTION" in user_prompt:
                return json.dumps({
                    "chapters_needed": ["chapters/01-arrival.md", "chapters/02-investigation.md"],
                    "context_needed": ["characters/elena.md"],
                    "reasoning": "Verify timeline against chapter 1 arrival.",
                })
            if "TARGET_TEXT" in user_prompt:
                return 'S2 | continuity | "nine sharp" | conflicts with chapter 1 arrival\nEND'
            return json.dumps({
                "issues": [
                    {"ref": "F1", "diagnosis": "Timeline discrepancy with Chapter 1.", "revised_passage": "She said it was eleven sharp."}
                ]
            })

        mock_llm.generate_to_completion.side_effect = mock_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={
                            "active_file": "chapters/02-investigation.md",
                            "message": "Audit continuity",
                            "max_issues": 10,
                            "session_id": "session-test-123",
                        },
                    )
                    self.assertEqual(res.status_code, 200)
                    self.assertIn("text/event-stream", res.headers.get("content-type", ""))

                    # Parse SSE lines
                    body_text = res.text
                    self.assertIn("planning", body_text)
                    self.assertIn("plan_resolved", body_text)
                    self.assertIn("generating", body_text)
                    self.assertIn("complete", body_text)

                    # Analysis pane: stage 2 shows what it is doing and each finding, stage 3 labels batches
                    pane = "".join(
                        json.loads(line[6:])["chunk"]
                        for line in body_text.splitlines()
                        if line.startswith("data: ") and '"status": "thinking_chunk"' in line
                    )
                    self.assertIn("Identifying issues in chapters/02-investigation.md...", pane)
                    self.assertIn("- **S2** · continuity: “nine sharp” — conflicts with chapter 1 arrival", pane)
                    self.assertIn("Identified 1 issue to address.", pane)
                    self.assertIn('"status": "findings", "total": 1', body_text)
                    self.assertIn("#### Batch 1 of 1: F1 (S2)", pane)
                    self.assertIn("1 suggestion added to the queue.", pane)
                    self.assertIn("Stage 2: Identifying issues (1 found)...", body_text)

                    issues = []
                    for line in body_text.splitlines():
                        if line.startswith("data: ") and '"status": "issues"' in line:
                            issues.extend(json.loads(line[6:])["issues"])
                    self.assertEqual(len(issues), 1)
                    # The highlight is the span the revised sentence changed, not the triage quote
                    self.assertEqual(issues[0]["exact_quote"], "nine")
                    self.assertEqual(issues[0]["prefix"], "she came in. She said ")
                    self.assertEqual(issues[0]["suffix"], " sharp.")
                    self.assertEqual(issues[0]["chapter"], "chapters/02-investigation.md")
                    self.assertEqual(issues[0]["suggested_replacement"], "it was eleven")

                    # Triage cites numbered sentences; chapter 1 is reference-only context
                    triage_prompt = next(p for p, _ in prompts_seen if "TARGET_TEXT" in p)
                    self.assertIn("[S1] Miller asked her what time she came in. [S2] She said nine sharp.", triage_prompt)
                    self.assertIn('<chapter file="chapters/01-arrival.md">', triage_prompt)
                    compose_prompt = next(p for p, _ in prompts_seen if p.lstrip().startswith("AUTHOR_GOAL") and "TARGET_TEXT" not in p)
                    self.assertIn("passage: She said \u27e6nine sharp\u27e7.", compose_prompt)
                    self.assertIn("CHAPTER_TEXT (chapters/02-investigation.md):", compose_prompt)
                    self.assertIn('<chapter file="chapters/01-arrival.md">', compose_prompt)
                    # Triage answers without thinking; compose thinks (at low effort)
                    self.assertEqual({r for p, r in prompts_seen if "TARGET_TEXT" in p}, {"off"})
                    self.assertEqual({r for p, r in prompts_seen if p is compose_prompt}, {"low"})

                    # Telemetry check
                    self.assertEqual(len(run_log_calls(mock_log_assist)), 1)
                    call_kwargs = run_log_calls(mock_log_assist)[0].kwargs
                    self.assertEqual(call_kwargs["mode"], "review")
                    self.assertEqual(call_kwargs["instruction"], "Audit continuity")
                    self.assertEqual(call_kwargs["session_id"], "session-test-123")
                    self.assertEqual(call_kwargs["prompt_tokens"], 300)  # triage + compose
                    self.assertIsNone(call_kwargs.get("ref_files"))
                    planner_data = json.loads(call_kwargs["planner_output"])
                    self.assertIn("characters/elena.md", planner_data.get("context_needed", []))

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_post_review_sse_timeout_error_handling(self, mock_log_assist, mock_resolve_client):
        import requests
        mock_llm = MagicMock()
        mock_llm.model = "venice/dolphin-2.9.2-qwen2-72b"
        mock_llm.last_model_used = "venice/dolphin-2.9.2-qwen2-72b"

        def mock_generate(system_prompt, user_prompt, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                return json.dumps({
                    "chapters_needed": ["chapters/01-arrival.md"],
                    "context_needed": [],
                    "reasoning": "Check arrival.",
                })
            else:
                raise requests.exceptions.ReadTimeout("HTTPSConnectionPool(host='api.venice.ai', port=443): Read timed out. (read timeout=300)")

        mock_llm.generate_to_completion.side_effect = mock_generate
        mock_resolve_client.return_value = mock_llm
        mock_log_assist.return_value = {"id": "err-log-999"}

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={
                            "active_file": "chapters/01-arrival.md",
                            "message": "Audit continuity",
                            "max_issues": 5,
                            "session_id": "session-timeout-456",
                        },
                    )
                    self.assertEqual(res.status_code, 200)
                    self.assertIn("text/event-stream", res.headers.get("content-type", ""))

                    body_text = res.text
                    self.assertIn('"status": "error"', body_text)
                    self.assertIn("exceeded 300s", body_text)
                    self.assertIn("err-log-999", body_text)

                    self.assertEqual(len(run_log_calls(mock_log_assist)), 1)
                    call_kwargs = run_log_calls(mock_log_assist)[0].kwargs
                    self.assertEqual(call_kwargs["mode"], "review")
                    self.assertEqual(call_kwargs["success"], False)
                    self.assertEqual(call_kwargs["session_id"], "session-timeout-456")

    def test_resolve_file_with_path_variations(self):
        from api.services.review_service import resolve_file_with_path, load_workspace_manifests

        # Create a style in test workspace
        styles_dir = self.workspace_path / "styles"
        styles_dir.mkdir(parents=True, exist_ok=True)
        (styles_dir / "cinematic.md").write_text("# Cinematic Style\nRich descriptive prose.", encoding="utf-8")
        (styles_dir / "STYLES.md").write_text("- cinematic | Full cinematic scene", encoding="utf-8")

        with patch("api.services.review_service.storage", self.storage):
            # Test exact path
            res1 = resolve_file_with_path("styles/cinematic.md")
            self.assertIsNotNone(res1)
            self.assertEqual(res1[0], "styles/cinematic.md")
            self.assertIn("Cinematic Style", res1[1])

            # Test path without extension
            res2 = resolve_file_with_path("styles/cinematic")
            self.assertIsNotNone(res2)
            self.assertEqual(res2[0], "styles/cinematic.md")

            # Test bare name
            res3 = resolve_file_with_path("cinematic")
            self.assertIsNotNone(res3)
            self.assertEqual(res3[0], "styles/cinematic.md")

            # Test character bare name
            res4 = resolve_file_with_path("elena")
            self.assertIsNotNone(res4)
            self.assertEqual(res4[0], "characters/elena.md")

            # Test manifest loading returns styles and characters
            manifests = load_workspace_manifests()
            self.assertIn("--- CHARACTERS ---", manifests)
            self.assertIn("--- STYLES ---", manifests)
            self.assertIn("cinematic", manifests)

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review.load_simple_prompt")
    def test_review_regenerate_and_refine_endpoints(self, mock_load_prompt, mock_resolve_client):
        mock_load_prompt.return_value = "System prompt refine"
        (self.workspace_path / "chapters" / "03-door.md").write_text(
            "The floorboards creaked under Miller's weight. Quietly, the door opened into the hallway. "
            "Dust motes drifted across the empty corridor.",
            encoding="utf-8",
        )
        mock_llm = MagicMock()
        mock_llm.generate_to_completion.return_value = json.dumps({
            "revised_passage": "Quietly, Miller pushed the door open into the hallway."
        })
        mock_resolve_client.return_value = mock_llm
        issue = {
            "active_file": "chapters/03-door.md",
            "quote": "the door opened",
            "diagnosis": "Passive voice",
            "category": "Style",
            "prefix": "Quietly, ",
            "suffix": " into the hallway.",
        }

        # 1. Regenerate (unguided): compose-style context, and the span widens to the words changed
        res_regen = self._post_revision("regenerate", {
            **issue, "previous_replacement": "the door was opened", "user_guidance": "",
        })
        self.assertEqual(res_regen.status_code, 200)
        data = res_regen.json()
        self.assertEqual(data["exact_quote"], "the door opened")
        self.assertEqual(data["suggested_replacement"], "Miller pushed the door open")
        self.assertEqual(data["prefix"], "creaked under Miller's weight. Quietly, ")
        self.assertEqual(data["log"]["mode"], "review_regenerate")
        self.assertEqual(data["log"]["instruction"], "Regenerate alternative suggestion")
        call = mock_llm.generate_to_completion.call_args[1]
        user_prompt_regen = call["user_prompt"]
        self.assertIn("CHAPTER_TEXT (chapters/03-door.md):\n[S1] The floorboards creaked", user_prompt_regen)
        self.assertIn("category: style\ndiagnosis: Passive voice", user_prompt_regen)
        self.assertIn("passage: Quietly, ⟦the door opened⟧ into the hallway.", user_prompt_regen)
        self.assertIn("PREVIOUS_SUGGESTION:\nQuietly, the door was opened into the hallway.", user_prompt_regen)
        self.assertNotIn("AUTHOR_GUIDANCE", user_prompt_regen)
        self.assertIn("differently from PREVIOUS_SUGGESTION", user_prompt_regen)
        self.assertEqual(call["reasoning"], "low")
        self.assertEqual(call["temperature"], 0.8)
        self.assertRegex(user_prompt_regen, r"MAX_OPTIONS:\n[2-6]\n")

        # 2. Refine (guided) with context files and reference chapters
        mock_llm.generate_to_completion.return_value = json.dumps({
            "revised_passage": "Quietly, Miller shoved the door into the hallway."
        })
        res_refine = self._post_revision("refine", {
            **issue,
            "previous_replacement": "Miller pushed the door open",
            "user_guidance": "make it more aggressive and show determination",
            "author_goal": "Maintain gritty neo-noir atmosphere and fast pacing.",
            "context_files": ["characters/elena.md"],
            "reference_chapters": ["chapters/01-arrival.md", "chapters/03-door.md"],
            "session_id": "test-session-123",
        })
        self.assertEqual(res_refine.status_code, 200)
        self.assertEqual(res_refine.json()["suggested_replacement"], "Miller shoved the door")
        log = res_refine.json()["log"]
        self.assertEqual(log["mode"], "review_refine")
        self.assertEqual(log["session_id"], "test-session-123")
        self.assertEqual(log["instruction"], "make it more aggressive and show determination")
        call = mock_llm.generate_to_completion.call_args[1]
        user_prompt_refine = call["user_prompt"]
        self.assertIn("AUTHOR_GOAL:\nMaintain gritty neo-noir atmosphere and fast pacing.", user_prompt_refine)
        self.assertIn("--- REFERENCE FILE: characters/elena.md ---\n# Elena Vance", user_prompt_refine)
        # The chapter under review is not repeated as its own reference
        self.assertIn('<chapter file="chapters/01-arrival.md">', user_prompt_refine)
        self.assertNotIn('<chapter file="chapters/03-door.md">', user_prompt_refine)
        self.assertIn("PREVIOUS_SUGGESTION:\nQuietly, Miller pushed the door open into the hallway.", user_prompt_refine)
        self.assertIn("AUTHOR_GUIDANCE:\nmake it more aggressive and show determination", user_prompt_refine)
        self.assertIn("Revise the passage as AUTHOR_GUIDANCE asks", user_prompt_refine)
        self.assertEqual(call["temperature"], 0.5)

    @patch("api.routers.review.resolve_simple_assist_client")
    def test_refine_retries_without_thinking_from_its_options(self, mock_resolve_client):
        mock_llm = MagicMock()
        notes = (
            "The sentence shows Miller entering. A: Quietly, Miller eased the door open into the hallway.\n"
            "Pick: A"
        )
        calls = []

        def generate(**kwargs):
            calls.append(kwargs)
            if kwargs["reasoning"] == "low":
                mock_llm.last_thinking_output = notes
                mock_llm.last_finish_reason = "length"
                return ""
            mock_llm.last_thinking_output = ""
            mock_llm.last_finish_reason = "stop"
            return json.dumps({"revised_passage": "Quietly, Miller eased the door open into the hallway."})

        mock_llm.generate_to_completion.side_effect = generate
        mock_resolve_client.return_value = mock_llm
        (self.workspace_path / "chapters" / "03-door.md").write_text(
            "Quietly, the door opened into the hallway.", encoding="utf-8"
        )

        res = self._post_revision("regenerate", {
            "active_file": "chapters/03-door.md", "quote": "the door opened", "diagnosis": "Passive voice",
            "prefix": "Quietly, ", "suffix": " into", "previous_replacement": "the door was opened",
        })
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["suggested_replacement"], "Miller eased the door open")
        self.assertEqual([c["reasoning"] for c in calls], ["low", "off"])
        self.assertNotIn("YOUR_EARLIER_NOTES", calls[0]["user_prompt"])
        self.assertIn("YOUR_EARLIER_NOTES (cut off before the answer):\n" + notes, calls[1]["user_prompt"])

    @patch("api.routers.review.resolve_simple_assist_client")
    def test_refine_rejects_the_same_suggestion_again(self, mock_resolve_client):
        mock_llm = MagicMock()
        mock_llm.generate_to_completion.return_value = json.dumps({"revised_passage": "She said ten sharp."})
        mock_resolve_client.return_value = mock_llm
        res = self._post_revision("regenerate", {
            "active_file": "chapters/02-investigation.md", "quote": "nine", "diagnosis": "Wrong time",
            "prefix": "She said ", "suffix": " sharp.", "previous_replacement": "ten",
        })
        self.assertEqual(res.status_code, 500)
        self.assertIn("same suggestion again", res.json()["detail"])

    def _post_harness_revision(self, bridge_on, frames, returncode=0):
        """Regenerate in harness mode; returns (response, argv the harness ran with or None, endpoint client mock)."""
        (self.workspace_path / "chapters" / "03-door.md").write_text(
            "Quietly, the door opened into the hallway.", encoding="utf-8"
        )
        ran = {}

        async def fake_run_harness(argv, cwd, stop_event, queue, extra_env=None):
            ran["argv"] = argv
            for frame in frames:
                await queue.put(("chunk", json.dumps(frame) + "\n"))
            await queue.put(("done", returncode))

        endpoint_llm = MagicMock()
        endpoint_llm.generate_to_completion.return_value = json.dumps(
            {"revised_passage": "Quietly, Miller shoved the door open into the hallway."}
        )
        with patch("api.routers.review.run_harness", side_effect=fake_run_harness), \
                patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
                patch("api.routers.review.is_endpoint_configured", return_value=bridge_on), \
                patch("api.routers.review.resolve_simple_assist_client", return_value=endpoint_llm) as resolve:
            res = self._post_revision("regenerate", {
                "active_file": "chapters/03-door.md", "quote": "the door opened", "diagnosis": "Passive voice",
                "prefix": "Quietly, ", "suffix": " into", "previous_replacement": "the door was opened",
                "harness": "claude-code",
            })
        return res, ran.get("argv"), resolve

    def test_harness_revision_uses_the_harness_model_when_the_bridge_is_off(self):
        frames = [
            {"type": "assistant", "message": {"content": [{"type": "thinking", "thinking": "A: eased. Pick: A"}]}},
            {"type": "assistant", "message": {"content": [{"type": "text", "text": json.dumps(
                {"revised_passage": "Quietly, Miller eased the door open into the hallway."})}]}},
            {"type": "result", "usage": {"input_tokens": 900, "output_tokens": 40}},
        ]
        res, argv, resolve = self._post_harness_revision(False, frames)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["suggested_replacement"], "Miller eased the door open")
        resolve.assert_not_called()
        # one plain turn: the regenerate prompt, no MCP bridge
        self.assertIn("FINDING:", argv.stdin_data.decode("utf-8"))  # the prompt goes on stdin
        self.assertNotIn("--mcp-config", argv)
        log = res.json()["log"]
        self.assertTrue(log["model_used"].startswith("claude-code:"))
        self.assertIn("Regenerate (Claude Code)", log["user_prompt"])
        self.assertIn("Pick: A", log["thinking_output"])

    def test_harness_revision_uses_the_endpoint_when_the_bridge_is_on(self):
        res, argv, resolve = self._post_harness_revision(True, [])
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["suggested_replacement"], "Miller shoved the door open")
        self.assertIsNone(argv)
        resolve.assert_called_once()

    def test_harness_revision_reports_a_failed_cli(self):
        frames = [{"type": "result", "is_error": True, "result": "Not logged in"}]
        res, _, _ = self._post_harness_revision(False, frames, returncode=1)
        self.assertEqual(res.status_code, 500)
        self.assertIn("Claude Code exited with code 1", res.json()["detail"])

    def test_refine_target_uses_editor_text_when_the_saved_sentence_differs(self):
        saved = "Intro line here. She *said* nine sharp. The end."
        # Markdown markers and spacing differences still count as the same sentence
        chapter, finding = build_refine_target(
            "chapters/x.md", saved, "nine", "said ", " sharp", "Intro line here.\n\nShe said ", " sharp. The end.", "", "d",
        )
        self.assertEqual(chapter.text, saved)
        self.assertEqual(chapter.text[finding.start:finding.end], "nine")
        self.assertEqual(finding.sid, "S2")
        # Unsaved edits to the sentence: the editor text is used instead
        chapter, finding = build_refine_target(
            "chapters/x.md", saved, "nine", "said ", " sharp", "Intro line here.\n\nShe finally said ", " sharp.", "", "d",
        )
        self.assertEqual(chapter.text, "Intro line here.\n\nShe finally said nine sharp.")
        self.assertEqual(chapter.sentence_text(chapter.by_id()[finding.sid]), "She finally said nine sharp.")

    def test_detector_allows_one_round_of_options_but_not_rewriting_a_draft(self):
        detector = RepetitionDetector("Quietly, the door opened into the hallway.", cycle_limit=6)
        options = (
            "Miller is entering a room he dreads; the fix should make him act. " * 25 + "\n"
            "Candidate A: Quietly, Miller eased the door open into the hallway.\n"
            "Candidate B: Miller nudged the door, and it swung into the hallway without a sound.\n"
            "Candidate C: Quietly, Miller let himself into the hallway.\n"
            "A fits the cadence; B is wordy; C loses the door.\nPick: A\n"
        )
        self.assertEqual(detector.check(options), (False, ""))
        looping = options + (
            "Hmm, reconsider.\nA: Quietly, Miller eased the door open into the hallway.\n"
            "Option 1) quietly, Miller eased the door open into the hallway.\n"
        )
        self.assertEqual(detector.check(looping), (True, "Same draft written out repeatedly"))

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_post_review_sse_failure_logs_telemetry_on_stage2_timeout(self, mock_log_assist, mock_resolve_client):
        mock_log_assist.return_value = {"id": "simple_failure_123"}
        mock_llm = MagicMock()
        mock_llm.model = "qwen2.5-7b"
        mock_llm.last_model_used = "qwen2.5-7b"

        def mock_generate(system_prompt, user_prompt, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                return json.dumps({
                    "chapters_needed": ["chapters/01-arrival.md"],
                    "context_needed": ["characters/elena.md"],
                    "reasoning": "Plan chapters and characters.",
                })
            else:
                raise TimeoutError("LLM response timed out after 300 seconds")

        mock_llm.generate_to_completion.side_effect = mock_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={
                            "active_file": "chapters/01-arrival.md",
                            "message": "Audit continuity",
                            "session_id": "sess-timeout-test",
                        },
                    )
                    self.assertEqual(res.status_code, 200)
                    body_text = res.text
                    self.assertIn("planning", body_text)
                    self.assertIn("plan_resolved", body_text)
                    self.assertIn("generating", body_text)
                    self.assertIn('"status": "error"', body_text)
                    self.assertIn("timed out after 300", body_text)
                    self.assertIn("simple_failure_123", body_text)

                    # Verify failure telemetry was captured
                    self.assertEqual(len(run_log_calls(mock_log_assist)), 1)
                    call_kwargs = run_log_calls(mock_log_assist)[0].kwargs
                    self.assertEqual(call_kwargs["mode"], "review")
                    self.assertFalse(call_kwargs["success"])
                    self.assertEqual(call_kwargs["session_id"], "sess-timeout-test")
                    self.assertIn("timed out after 300", call_kwargs["response"])
                    self.assertIn("USER_INSTRUCTION:\nAudit continuity", call_kwargs["planner_user_prompt"])
                    self.assertIsNotNone(call_kwargs["planner_system_prompt"])
                    self.assertIn("characters/elena.md", call_kwargs["planner_output"])
                    self.assertIn("AUTHOR_GOAL:\nAudit continuity", call_kwargs["user_prompt"])
                    self.assertIn("TARGET_TEXT", call_kwargs["user_prompt"])

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_post_review_sse_failure_logs_telemetry_on_stage1_failure(self, mock_log_assist, mock_resolve_client):
        mock_log_assist.return_value = {"id": "simple_fail_stage1"}
        mock_llm = MagicMock()
        mock_llm.model = "qwen2.5-7b"
        mock_llm.generate_to_completion.side_effect = RuntimeError("Planner connection dropped")
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={
                            "active_file": "chapters/01-arrival.md",
                            "message": "Audit pacing",
                            "session_id": "sess-stage1-fail",
                        },
                    )
                    self.assertEqual(res.status_code, 200)
                    body_text = res.text
                    self.assertIn("planning", body_text)
                    self.assertIn('"status": "error"', body_text)
                    self.assertIn("Planner connection dropped", body_text)

                    self.assertEqual(len(run_log_calls(mock_log_assist)), 1)
                    call_kwargs = run_log_calls(mock_log_assist)[0].kwargs
                    self.assertEqual(call_kwargs["mode"], "review")
                    self.assertFalse(call_kwargs["success"])
                    self.assertEqual(call_kwargs["session_id"], "sess-stage1-fail")
                    self.assertIn("Planner connection dropped", call_kwargs["response"])
                    self.assertIn("USER_INSTRUCTION:\nAudit pacing", call_kwargs["planner_user_prompt"])
                    self.assertIsNotNone(call_kwargs["planner_system_prompt"])

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_post_review_token_limit_exhaustion_raises_clear_error(self, mock_log_assist, mock_resolve_client):
        mock_log_assist.return_value = {"id": "simple_fail_token_limit"}
        mock_llm = MagicMock()
        mock_llm.model = "qwen2.5-7b"
        mock_llm.last_model_used = "qwen2.5-7b"
        mock_llm.last_finish_reason = "length"
        mock_llm.last_usage = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}

        # Stage 1 streams plan, Stage 2 streams 2000 words of thinking and then ends with finish_reason length
        def fake_generate(system_prompt, user_prompt, stream=True, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                yield ("chunk", json.dumps({"chapters_needed": ["01-arrival.md"], "context_needed": []}))
            else:
                # Stage 2: simulate runaway thinking hitting token limit
                yield ("thinking", "I will analyze this scene deeply. " * 300)
                # No content chunk emitted because finish_reason was length

        mock_llm.generate.side_effect = fake_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={
                            "active_file": "chapters/01-arrival.md",
                            "message": "Full critique",
                            "session_id": "sess-token-limit",
                        },
                    )
                    self.assertEqual(res.status_code, 200)
                    body_text = res.text
                    self.assertIn('"status": "error"', body_text)
                    self.assertIn("exhausted token limits during internal reasoning", body_text)

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_post_review_salvages_issues_from_thinking_trace(self, mock_log_assist, mock_resolve_client):
        mock_log_assist.return_value = {"id": "simple_salvage"}
        mock_llm = MagicMock()
        mock_llm.model = "qwen2.5-7b"
        mock_llm.last_model_used = "qwen2.5-7b"
        mock_llm.last_finish_reason = "stop"
        mock_llm.last_usage = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}

        def fake_generate(system_prompt, user_prompt, stream=True, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                yield ("chunk", json.dumps({"chapters_needed": ["01-arrival.md"], "context_needed": []}))
            elif "TARGET_TEXT" in user_prompt:
                # Finding written in thinking, then the stream ends with no visible output
                yield ("thinking", 'Scanning.\nS1 | pacing | "She arrived at nine sharp." | abrupt opening\n')
            else:
                yield ("chunk", json.dumps({"issues": [
                    {"ref": "F1", "diagnosis": "Abrupt arrival statement.", "suggested_replacement": "She arrived promptly at nine."}
                ]}))

        mock_llm.generate.side_effect = fake_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={
                            "active_file": "chapters/01-arrival.md",
                            "message": "Full critique",
                            "session_id": "sess-salvage",
                        },
                    )
                    self.assertEqual(res.status_code, 200)
                    body_text = res.text
                    self.assertIn('"status": "issues"', body_text)
                    self.assertIn("She arrived promptly at nine.", body_text)
                    self.assertIn('"status": "complete"', body_text)

    def test_repetition_detector_lets_compose_requote_its_own_sentences(self):
        targets = [
            "She was staring openly and helplessly at the girl across the room.",
            "Her eyes went wide and round, caught staring with no excuse at all.",
        ]
        others = [
            "The fluorescent lamp above the lockers buzzed and flickered all afternoon.",
            "Somewhere a shower hissed on and a locker door banged shut behind them.",
        ]
        manuscript = " ".join(targets + others)
        filler = "Weighing whether the clause should move. " * 40
        # Quoting, drafting and re-checking the sentences it is revising
        requoting = filler + "".join(f" Re-read: {t} Fine." for t in targets for _ in range(4))

        plain = RepetitionDetector(target_chapter_text=manuscript)
        self.assertEqual(plain.check(requoting), (True, "Repeated sentence re-scanning loops detected"))
        compose = RepetitionDetector(target_chapter_text=manuscript, quoted_sentences=targets)
        self.assertEqual(compose.check(requoting), (False, ""))

        # Re-reading sentences it is not working on still counts as a loop
        walking = filler + "".join(f" Re-read: {o} Fine." for o in others for _ in range(3))
        self.assertEqual(compose.check(walking), (True, "Repeated sentence re-scanning loops detected"))

    def test_repetition_detector_catches_reranking_cycles(self):
        manuscript = (
            "She arrived at nine sharp in the morning. "
            "Miller asked her what time she came in yesterday. "
            "Elena adjusted her collar and stared at the flickering fluorescent lamp above them."
        )
        detector = RepetitionDetector(target_chapter_text=manuscript)

        # Short text should not trigger
        is_loop, reason = detector.check("Brief thinking analysis here.")
        self.assertFalse(is_loop)

        # Repetitive candidate list re-ranking passes
        looping_rerank_thinking = (
            "Let's see the candidates.\n"
            "Let me re-rank the issues here:\n"
            + ("Some issue note analyzing candidate words. " * 30)
            + "\nLet me select the top tier issues:\n"
            + ("Another note about candidates. " * 30)
            + "\nLet me finalize the list:\n"
            + ("Final sorting pass. " * 30)
        )
        is_loop, reason = detector.check(looping_rerank_thinking)
        self.assertTrue(is_loop)
        self.assertIn("re-ranking passes detected", reason)

        # Numbered list iteration loop
        looping_numbered_thinking = (
            "Candidates:\n"
            + ("1. Issue one\n2. Issue two\n" * 4)
            + ("Padding out thinking to exceed minimum threshold for length check. " * 30)
        )
        is_loop, reason = detector.check(looping_numbered_thinking)
        self.assertTrue(is_loop)
        self.assertIn("distinct numbered candidate lists", reason)

        # A compose batch numbers one list per finding (and may restate the prompt's steps)
        batch_lists = "".join(
            f"F{n} brief: keep the beat.\n1. A: \"Option one for finding {n}.\"\n2. B: \"Option two for finding {n}.\"\n"
            for n in range(1, 6)
        ) + ("Padding out thinking to exceed minimum threshold for length check. " * 30)
        self.assertFalse(RepetitionDetector(list_limit=5 + 3).check(batch_lists)[0])

        # Repeated sentence echo scan loop
        repeated_sentence = "Elena adjusted her collar and stared at the flickering fluorescent lamp above them."
        looping_echo_thinking = (
            f"Pass 1: checking {repeated_sentence} against character sheet. "
            + ("Analysis words here. " * 25)
            + f"Pass 2: re-reading {repeated_sentence} for rhythm. "
            + ("More analysis words. " * 25)
            + f"Pass 3: examining {repeated_sentence} again. "
            + ("Padding thoughts out. " * 25)
            + f"Miller asked her what time she came in yesterday. "
            + f"Miller asked her what time she came in yesterday. "
            + f"Miller asked her what time she came in yesterday. "
        )
        is_loop, reason = detector.check(looping_echo_thinking)
        self.assertTrue(is_loop)
        self.assertIn("re-scanning loops detected", reason)

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_review_endpoint_thinking_circuit_breaker_tripped_by_repetition(self, mock_log_assist, mock_resolve_client):
        mock_log_assist.return_value = {"id": "simple_circuit_breaker"}
        mock_llm = MagicMock()
        mock_llm.model = "qwen2.5-7b"
        mock_llm.last_model_used = "qwen2.5-7b"
        mock_llm.last_finish_reason = "stop"
        mock_llm.last_usage = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}

        consumed_after_trip = []

        def fake_generate(system_prompt, user_prompt, stream=True, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                yield ("chunk", json.dumps({"chapters_needed": ["01-arrival.md"], "context_needed": []}))
            elif "TARGET_TEXT" in user_prompt and "previous attempt ran out" not in user_prompt:
                # Triage attempt 1: repeating candidate re-ranking passes
                yield ("thinking", "Starting review.\n")
                yield ("thinking", "Let me re-rank candidates:\n" + ("Candidate analysis. " * 40) + "\n")
                yield ("thinking", "Let me select top candidates:\n" + ("Selecting priority. " * 40) + "\n")
                yield ("thinking", "Let me finalize the priority:\n" + ("Finalizing now. " * 40) + "\n")
                # The stream must be closed once the breaker trips, so this is never consumed
                consumed_after_trip.append(True)
                yield ("thinking", "More thinking that should never be read. " * 50)
            elif "TARGET_TEXT" in user_prompt:
                # Retry after the cut-off answers directly
                yield ("chunk", 'S1 | pacing | "nine sharp" | vague time\nEND')
            else:
                yield ("chunk", json.dumps({"issues": [
                    {"ref": "F1", "diagnosis": "Vague.", "suggested_replacement": "a quarter past nine"}
                ]}))

        mock_llm.generate.side_effect = fake_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={
                            "active_file": "chapters/01-arrival.md",
                            "message": "Full critique",
                            "session_id": "sess-circuit-breaker",
                        },
                    )
                    self.assertEqual(res.status_code, 200)
                    body_text = res.text
                    self.assertIn("Thinking cut off", body_text)
                    self.assertIn("Repeated candidate list re-ranking passes detected", body_text)
                    self.assertIn("a quarter past nine", body_text)
                    self.assertIn('"status": "complete"', body_text)
                    self.assertEqual(consumed_after_trip, [])

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_compose_thinking_cut_off_retries_without_thinking(self, mock_log_assist, mock_resolve_client):
        mock_log_assist.return_value = {"id": "compose_retry"}
        mock_llm = MagicMock()
        mock_llm.model = "m"
        mock_llm.last_model_used = "m"
        mock_llm.last_finish_reason = "stop"
        mock_llm.last_usage = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}
        compose_reasoning = []
        compose_prompts = []

        def fake_generate(system_prompt, user_prompt, stream=True, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                yield ("chunk", json.dumps({"chapters_needed": ["01-arrival.md"], "context_needed": []}))
            elif "TARGET_TEXT" in user_prompt:
                yield ("chunk", 'S1 | pacing | "nine sharp" | vague time\nEND')
            else:
                compose_reasoning.append(kwargs.get("reasoning"))
                compose_prompts.append(user_prompt)
                if kwargs.get("reasoning") == "low":
                    yield ("thinking", "F1: She arrived at a quarter past nine.\n")
                    for _ in range(4):
                        yield ("thinking", "Let me pick candidates:\n" + ("Weighing options. " * 40) + "\n")
                else:
                    yield ("chunk", json.dumps({"issues": [
                        {"ref": "F1", "diagnosis": "Vague.", "revised_passage": "She arrived at a quarter past nine."}
                    ]}))

        mock_llm.generate.side_effect = fake_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={"active_file": "chapters/01-arrival.md", "message": "Full critique", "session_id": "s"},
                    )
                    self.assertEqual(res.status_code, 200)
                    self.assertEqual(compose_reasoning, ["low", "off"])
                    self.assertIn("Retrying without thinking", res.text)
                    # The retry is handed the cut-off attempt's analysis
                    self.assertNotIn("YOUR_EARLIER_NOTES", compose_prompts[0])
                    self.assertIn("YOUR_EARLIER_NOTES", compose_prompts[1])
                    self.assertIn("F1: She arrived at a quarter past nine.", compose_prompts[1])
                    self.assertIn("a quarter past", res.text)
                    self.assertIn('"status": "complete"', res.text)

    def test_review_rejects_context_window_below_minimum(self):
        small = {**self.mock_settings, "endpoints": {"local_llm": {"url": "u", "model": "m", "context_window": 4096}}}
        with patch.object(self.storage, "get_settings", return_value=small):
            with patch("api.routers.review.resolve_simple_assist_client"):
                res = self.client.post(
                    "/api/assist/review",
                    json={"active_file": "chapters/01-arrival.md", "message": "Full critique", "session_id": "s"},
                )
        self.assertEqual(res.status_code, 400)
        self.assertIn("at least 8,000 tokens", res.json()["detail"])
        self.assertIn("4,096", res.json()["detail"])

    def test_review_stop_endpoint_signals_event(self):
        from api.routers.review import _active_stop_events, stop_review_generation
        import threading

        test_session = "sess-test-stop"
        evt = threading.Event()
        _active_stop_events[test_session] = evt
        try:
            self.assertFalse(evt.is_set())
            res = self.client.post(f"/api/assist/review/stop/{test_session}")
            self.assertEqual(res.status_code, 200)
            self.assertTrue(evt.is_set())
        finally:
            _active_stop_events.pop(test_session, None)

    @patch("api.routers.review.resolve_simple_assist_client")
    def test_review_regenerate_degenerate_output_fails_after_retry(self, mock_resolve_client):
        mock_llm = MagicMock()
        mock_llm.model = "qwen2.5-7b"
        mock_llm.last_model_used = "qwen2.5-7b"
        mock_llm.last_thinking_output = "I'll output ellipsis."
        # Return degenerate "..." output
        mock_llm.generate_to_completion.return_value = "..."
        mock_resolve_client.return_value = mock_llm

        res = self._post_revision("regenerate", {
            "active_file": "chapters/01-arrival.md",
            "quote": "She arrived at nine sharp.",
            "diagnosis": "Abrupt phrasing.",
            "previous_replacement": "She walked in promptly at nine o'clock.",
        })
        self.assertEqual(res.status_code, 500)
        self.assertIn("did not return a revision", res.json()["detail"])
        calls = mock_llm.generate_to_completion.call_args_list
        self.assertEqual([c[1]["reasoning"] for c in calls], ["low", "off"])
        # The first call gets room for the refine thinking allowance plus the answer
        self.assertGreaterEqual(calls[0][1]["max_tokens"], 2400)

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_review_regenerate_truncated_json_returns_500_and_logs_failure(self, mock_log_assist, mock_resolve_client):
        mock_llm = MagicMock()
        mock_llm.model = "qwen3.5"
        mock_llm.last_model_used = "qwen3.5"
        mock_llm.last_finish_reason = "length"
        mock_llm.last_usage = {"prompt_tokens": 1200, "completion_tokens": 800, "total_tokens": 2000}
        mock_llm.last_thinking_output = " ".join(["thinking"] * 570)
        # Simulate mid-JSON truncation after <think>
        mock_llm.generate_to_completion.return_value = (
            "<think>" + ("thinking " * 570) + "</think>\n{\n  \"suggested_replacement\": \"Legacy. It hung in the downstairs gallery"
        )
        mock_resolve_client.return_value = mock_llm
        mock_log_assist.return_value = {"id": "log-trunc-1", "success": False}

        res = self._post_revision("regenerate", {
            "active_file": "chapters/01-arrival.md",
            "quote": "She arrived at nine sharp.",
            "diagnosis": "Abrupt phrasing.",
            "previous_replacement": "She walked in promptly at nine o'clock.",
        })
        self.assertEqual(res.status_code, 500)
        data = res.json()
        self.assertIn("did not return a revision (ran out of tokens)", data["detail"])
        self.assertEqual(data.get("log_id"), "log-trunc-1")
        mock_log_assist.assert_called_once()
        self.assertFalse(mock_log_assist.call_args[1]["success"])
        self.assertIn("Failure: The model did not return a revision", mock_log_assist.call_args[1]["response"])
        # Both attempts are in the one telemetry entry
        self.assertIn("### Regenerate (retry without thinking)", mock_log_assist.call_args[1]["user_prompt"])

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_review_refine_unclosed_think_tag_returns_500_and_logs_failure(self, mock_log_assist, mock_resolve_client):
        mock_llm = MagicMock()
        mock_llm.model = "qwen3.5"
        mock_llm.last_model_used = "qwen3.5"
        mock_llm.last_finish_reason = "length"
        mock_llm.last_usage = {"prompt_tokens": 1200, "completion_tokens": 800, "total_tokens": 2000}
        unclosed_thoughts = " ".join(["considering"] * 577)
        mock_llm.last_thinking_output = unclosed_thoughts
        mock_llm.generate_to_completion.return_value = f"<think>{unclosed_thoughts}"
        mock_resolve_client.return_value = mock_llm
        mock_log_assist.return_value = {"id": "log-refine-fail", "success": False}

        res = self._post_revision("refine", {
            "active_file": "chapters/01-arrival.md",
            "quote": "She arrived at nine sharp.",
            "diagnosis": "Abrupt phrasing.",
            "previous_replacement": "She walked in promptly at nine o'clock.",
            "user_guidance": "Make it shorter",
        })
        self.assertEqual(res.status_code, 500)
        self.assertIn("did not return a revision", res.json()["detail"])
        mock_log_assist.assert_called_once()
        self.assertEqual(mock_log_assist.call_args[1]["mode"], "review_refine")
        self.assertFalse(mock_log_assist.call_args[1]["success"])

    def test_llm_extract_and_save_thinking_captures_unclosed_think_tag(self):
        from llm import LLMClient

        client = LLMClient(base_url="http://fake-host:1234", timeout=60)
        client._extract_and_save_thinking({"content": "<think>Unclosed reasoning block cut off at max_tokens"})
        self.assertEqual(client.last_thinking_output, "Unclosed reasoning block cut off at max_tokens")

    def test_llm_stream_inactivity_timeout_raises_clear_error(self):
        import requests
        from llm import LLMClient

        client = LLMClient(base_url="http://fake-host:1234", timeout=60)
        with patch("requests.post", side_effect=requests.exceptions.ReadTimeout("Read timed out")):
            with self.assertRaises(RuntimeError) as ctx:
                list(client.generate(system_prompt="sys", user_prompt="user", stream=True))
            self.assertIn("timed out after 60s of inactivity", str(ctx.exception))

    def test_llm_mid_stream_read_timeout_is_an_endpoint_timeout(self):
        import requests
        from llm import EndpointTimeout, LLMClient

        client = LLMClient(base_url="http://fake-host:1234", timeout=60)
        response = MagicMock(status_code=200)
        response.iter_lines.side_effect = requests.exceptions.ConnectionError("Read timed out. (read timeout=45)")
        with patch("requests.post", return_value=response):
            with self.assertRaises(EndpointTimeout):
                list(client.generate(system_prompt="sys", user_prompt="user", stream=True))

    def test_detector_ignores_restated_finding_notes_but_not_redrafts(self):
        chapter = number_sentences("chapters/c.md", "She was moving—walking past the bench. She stopped. She turned.")
        findings = [
            TriageFinding(ref=f"F{i}", sid=s.sid, category="style", quote=s.sid, note="em-dash prohibited by style guide",
                          start=s.start, end=s.start + 3)
            for i, s in enumerate(chapter.sentences, 1)
        ]
        detector = RepetitionDetector(target_chapter_text=chapter.text, input_text=findings_text(chapter, findings))
        restated = "".join(
            f"**[F{i}]**\n- Category: style\n- Note: em-dash prohibited by style guide\n"
            + f"Weighing how beat {i} moves the scene along. " * 30 + "\n"
            for i in (1, 2, 3)
        )
        self.assertEqual(detector.check(restated), (False, ""))
        redraft = "F1A: The girl was walking past the bench with her head down and her steps quick.\n"
        looped = restated + redraft + "F1B: different\n" + redraft.replace("F1A", "F1C") + redraft.replace("F1A", "F1D")
        self.assertEqual(detector.check(looped), (True, "Same draft written out repeatedly"))

    def test_llm_reads_reasoning_field_and_reports_idle_keepalives(self):
        from llm import LLMClient

        client = LLMClient(base_url="http://fake-host:1234", timeout=60)
        response = MagicMock(status_code=200)
        response.iter_lines.return_value = [
            b": PROCESSING",
            b'data: {"choices": [{"delta": {"reasoning": "Weighing A and B."}}]}',
            b'data: {"choices": [{"delta": {}}]}',
            b'data: {"choices": [{"delta": {"content": "{}"}, "finish_reason": "stop"}]}',
        ]
        with patch("requests.post", return_value=response):
            events = list(client.generate(system_prompt="sys", user_prompt="user", stream=True))
        self.assertEqual(events, [("idle", ""), ("thinking", "Weighing A and B."), ("idle", ""), ("chunk", "{}")])

    def test_cap_runs_on_idle_streams_but_spares_an_answer_under_way(self):
        from api.services.review_service import CallResult, stream_model_call

        client = MagicMock()
        client.generate.return_value = iter([("idle", ""), ("chunk", "{}")])
        with self.assertRaises(TimeoutError):
            list(stream_model_call(
                client, "sys", "user", CallResult(), max_tokens=100, temperature=0.4,
                reasoning="off", stop_event=None, timeout_s=-1.0,
            ))

        client.generate.return_value = iter([("chunk", '{"issues": '), ("chunk", "[]}")])
        result = CallResult()
        list(stream_model_call(
            client, "sys", "user", result, max_tokens=100, temperature=0.4,
            reasoning="off", stop_event=None, timeout_s=-1.0,
        ))
        self.assertEqual(result.content, '{"issues": []}')

    @patch("api.routers.review.HEARTBEAT_SECONDS", 0.05)
    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_triage_reports_progress_while_the_model_is_silent(self, mock_log_assist, mock_resolve_client):
        import time as _time

        mock_log_assist.return_value = {"id": "heartbeat"}
        mock_llm = MagicMock()
        mock_llm.model = "m"
        mock_llm.last_model_used = "m"
        mock_llm.last_finish_reason = "stop"
        mock_llm.last_usage = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}

        def fake_generate(system_prompt, user_prompt, stream=True, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                yield ("chunk", json.dumps({"chapters_needed": ["01-arrival.md"], "context_needed": []}))
            elif "TARGET_TEXT" in user_prompt:
                _time.sleep(0.3)  # reading the prompt
                yield ("chunk", 'S1 | pacing | "nine sharp" | vague time\n')
                _time.sleep(0.3)  # writing the next line
                yield ("chunk", "END")
            else:
                yield ("chunk", json.dumps({"issues": [
                    {"ref": "F1", "diagnosis": "Vague.", "revised_passage": "She arrived at a quarter past nine.",
                     "alternatives": ["She arrived at ten past nine."]}
                ]}))

        mock_llm.generate.side_effect = fake_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={"active_file": "chapters/01-arrival.md", "message": "Full critique", "session_id": "s"},
                    )
        self.assertEqual(res.status_code, 200)
        text = res.text
        self.assertIn("Waiting for the model to read the", text)
        self.assertEqual(text.count("Waiting for the model to read the"), 1)
        self.assertIn("Stage 2: Identifying issues \\u00b7 waiting for the model to read the prompt", text)
        self.assertIn("Stage 2: Identifying issues \\u00b7 1 found, writing more", text)
        # The waiting comes before the first finding, the progress after it
        self.assertLess(text.index("waiting for the model to read the prompt"), text.index("vague time"))
        # The other option the model kept rides along with the issue
        self.assertIn('"alternatives": [{', text)
        self.assertIn('"suggested_replacement": "ten past nine"', text)
        self.assertIn('"status": "complete"', text)

    def test_stream_timeout_is_not_retried_as_a_blocking_call(self):
        from llm import EndpointTimeout
        from api.services.review_service import CallResult, stream_model_call

        def silent(**kwargs):
            raise EndpointTimeout("AI endpoint timed out after 180s of inactivity")
            yield  # pragma: no cover

        client = MagicMock()
        client.generate.side_effect = lambda **kw: silent(**kw)
        with self.assertRaises(EndpointTimeout):
            list(stream_model_call(
                client, "sys", "user", CallResult(), max_tokens=100, temperature=0.4,
                reasoning="off", stop_event=None, timeout_s=300.0,
            ))
        client.generate_to_completion.assert_not_called()

    def test_blocking_fallback_only_gets_what_is_left_of_the_cap(self):
        import requests
        from api.services.review_service import CallResult, stream_model_call

        client = MagicMock()
        client.generate.return_value = iter([])
        client.generate_to_completion.return_value = '{"issues": []}'
        list(stream_model_call(
            client, "sys", "user", CallResult(), max_tokens=100, temperature=0.4,
            reasoning="off", stop_event=None, timeout_s=300.0,
        ))
        self.assertLessEqual(client.generate_to_completion.call_args[1]["timeout"], 300.0)

        client.generate_to_completion.side_effect = requests.exceptions.ReadTimeout("Read timed out")
        with self.assertRaises(TimeoutError):
            list(stream_model_call(
                client, "sys", "user", CallResult(), max_tokens=100, temperature=0.4,
                reasoning="off", stop_event=None, timeout_s=300.0,
            ))

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_compose_retry_timeout_ends_with_an_error_instead_of_hanging(self, mock_log_assist, mock_resolve_client):
        from llm import EndpointTimeout

        mock_log_assist.return_value = {"id": "compose_timeout"}
        mock_llm = MagicMock()
        mock_llm.model = "m"
        mock_llm.last_model_used = "m"
        mock_llm.last_finish_reason = "stop"
        mock_llm.last_usage = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}

        def fake_generate(system_prompt, user_prompt, stream=True, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                yield ("chunk", json.dumps({"chapters_needed": ["01-arrival.md"], "context_needed": []}))
            elif "TARGET_TEXT" in user_prompt:
                yield ("chunk", 'S1 | pacing | "nine sharp" | vague time\nEND')
            elif kwargs.get("reasoning") == "low":
                for _ in range(4):
                    yield ("thinking", "Let me pick candidates:\n" + ("Weighing options. " * 40) + "\n")
            else:
                raise EndpointTimeout("AI endpoint timed out after 180s of inactivity")

        mock_llm.generate.side_effect = fake_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={"active_file": "chapters/01-arrival.md", "message": "Full critique", "session_id": "s"},
                    )
        self.assertEqual(res.status_code, 200)
        self.assertIn("Compose batch 1/1 (retry) failed", res.text)
        self.assertIn('"status": "error"', res.text)
        self.assertIn("Request to AI endpoint timed out after inactivity", res.text)
        mock_llm.generate_to_completion.assert_not_called()
        # The failed retry is logged once, with the call that timed out
        self.assertEqual(len(run_log_calls(mock_log_assist)), 1)
        self.assertIn("### Compose batch 1/1 (retry)", run_log_calls(mock_log_assist)[0].kwargs["response"])

    @patch("api.routers.review.resolve_simple_assist_client")
    @patch("api.routers.review._log_simple_assist")
    def test_stopped_review_logs_the_calls_made_so_far(self, mock_log_assist, mock_resolve_client):
        from api.routers.review import _active_stop_events

        mock_log_assist.return_value = {"id": "stopped"}
        mock_llm = MagicMock()
        mock_llm.model = "m"
        mock_llm.last_model_used = "m"
        mock_llm.last_finish_reason = "stop"
        mock_llm.last_usage = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}

        def fake_generate(system_prompt, user_prompt, stream=True, temperature=0.1, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                yield ("chunk", json.dumps({"chapters_needed": ["01-arrival.md"], "context_needed": []}))
            elif "TARGET_TEXT" in user_prompt:
                yield ("chunk", 'S1 | pacing | "nine sharp" | vague time\nEND')
            else:
                yield ("thinking", "F1 brief: keep the time exact.\n")
                _active_stop_events["stop-me"].set()  # the user presses Stop mid-thought
                yield ("thinking", "F1A: She arrived at a quarter past nine.\n")
                yield ("chunk", "{}")

        mock_llm.generate.side_effect = fake_generate
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={"active_file": "chapters/01-arrival.md", "message": "Full critique", "session_id": "stop-me"},
                    )
        self.assertEqual(res.status_code, 200)
        self.assertNotIn('"status": "complete"', res.text)
        self.assertEqual(len(run_log_calls(mock_log_assist)), 1)
        kwargs = run_log_calls(mock_log_assist)[0].kwargs
        self.assertFalse(kwargs["success"])
        self.assertTrue(kwargs["response"].startswith("Stopped: stopped by user"))
        # Both the finished triage call and the compose call cut short are there
        self.assertIn("### Triage", kwargs["response"])
        self.assertIn("### Compose batch 1/1\n", kwargs["response"])
        self.assertIn("[cut off: stopped by user]", kwargs["response"])
        self.assertIn("F1 brief: keep the time exact.", kwargs["thinking_output"])
        self.assertIn("### Compose batch 1/1", kwargs["user_prompt"])
        self.assertNotIn("stop-me", _active_stop_events)

    @patch("llm.requests.post")
    def test_llm_stream_captures_post_finish_usage_and_fallback(self, mock_post):
        import llm

        # Case 1: Provider emits finish_reason="stop" in one SSE chunk and usage in the next chunk before [DONE]
        sse_lines_with_usage = [
            b'data: {"model":"aion-3.5","choices":[{"delta":{"reasoning_content":"Quick note. "},"finish_reason":null}]}',
            b'data: {"model":"aion-3.5","choices":[{"delta":{"content":"{\\"issues\\":[]}"},"finish_reason":"stop"}]}',
            b'data: {"model":"aion-3.5","choices":[],"usage":{"prompt_tokens":420,"completion_tokens":85,"total_tokens":505}}',
            b'data: [DONE]',
        ]
        mock_resp_1 = MagicMock()
        mock_resp_1.iter_lines.return_value = iter(sse_lines_with_usage)
        mock_post.return_value = mock_resp_1

        client = llm.LLMClient(base_url="http://localhost:1234", model="aion-3.5")
        chunks = list(client.generate(system_prompt="Sys", user_prompt="User", stream=True))
        self.assertTrue(any(k == "thinking" for k, _ in chunks))
        self.assertTrue(any(k == "chunk" for k, _ in chunks))
        self.assertEqual(client.last_usage["prompt_tokens"], 420)
        self.assertEqual(client.last_usage["completion_tokens"], 85)
        self.assertEqual(client.last_usage["total_tokens"], 505)

        # Case 2: Provider omits usage chunk entirely -> fallback estimation populates non-zero tokens
        sse_lines_no_usage = [
            b'data: {"model":"aion-3.5","choices":[{"delta":{"reasoning_content":"Thinking text here."},"finish_reason":null}]}',
            b'data: {"model":"aion-3.5","choices":[{"delta":{"content":"{\\"issues\\":[]}"},"finish_reason":"length"}]}',
            b'data: [DONE]',
        ]
        mock_resp_2 = MagicMock()
        mock_resp_2.iter_lines.return_value = iter(sse_lines_no_usage)
        mock_post.return_value = mock_resp_2

        chunks2 = list(client.generate(system_prompt="System prompt text", user_prompt="User prompt text", stream=True))
        self.assertGreaterEqual(len(chunks2), 2)
        self.assertGreater(client.last_usage["prompt_tokens"], 0)
        self.assertGreater(client.last_usage["completion_tokens"], 0)
        self.assertEqual(
            client.last_usage["total_tokens"],
            client.last_usage["prompt_tokens"] + client.last_usage["completion_tokens"],
        )

    @patch("api.routers.review.resolve_simple_assist_client")
    def test_post_review_stop_endpoint_signals_cancellation(self, mock_resolve_client):
        from api.routers.assist import _active_stop_events

        mock_llm = MagicMock()
        mock_llm.model = "qwen2.5-7b"
        mock_llm.last_model_used = "qwen2.5-7b"

        session_id = "test-stop-session-789"
        stop_signaled_chunks = []

        def fake_generate_with_stop(system_prompt, user_prompt, stream=True, temperature=0.1, stop_event=None, **kwargs):
            if "USER_INSTRUCTION" in user_prompt:
                yield ("chunk", json.dumps({"chapters_needed": ["01-arrival.md"], "context_needed": []}))
            else:
                # Stage 2: simulate an ongoing stream that terminates when stop_event is set
                for i in range(50):
                    if i == 2:
                        # Call stop endpoint via client while session is active
                        stop_res = self.client.post(f"/api/assist/review/stop/{session_id}")
                        self.assertEqual(stop_res.status_code, 200)
                        self.assertEqual(stop_res.json().get("status"), "ok")
                        if stop_event and stop_event.is_set():
                            stop_signaled_chunks.append("stopped")
                    yield ("thinking", f"Thinking iteration {i}. ")

        mock_llm.generate.side_effect = fake_generate_with_stop
        mock_resolve_client.return_value = mock_llm

        with patch.object(self.storage, "get_settings", return_value=self.mock_settings):
            with patch("api.routers.review.storage", self.storage):
                with patch("api.services.review_service.storage", self.storage):
                    res = self.client.post(
                        "/api/assist/review",
                        json={
                            "active_file": "chapters/01-arrival.md",
                            "message": "Full critique",
                            "session_id": session_id,
                        },
                    )
                    self.assertEqual(res.status_code, 200)
                    body_text = res.text
                    # Planning and generating were emitted
                    self.assertIn('"status": "planning"', body_text)
                    self.assertIn('"status": "generating"', body_text)
                    # Chunks up to iteration 1 were emitted, but stream aborted immediately when stop was signaled
                    self.assertIn("Thinking iteration 1.", body_text)
                    self.assertNotIn("Thinking iteration 2.", body_text)
                    self.assertNotIn("Thinking iteration 49.", body_text)
                    # No complete or error event was emitted because cancellation was graceful
                    self.assertNotIn('"status": "issues"', body_text)
                    self.assertNotIn('"status": "complete"', body_text)
                    self.assertNotIn('"status": "error"', body_text)
                    # Verify stop was detected
                    self.assertIn("stopped", stop_signaled_chunks)
                    # Verify session was cleaned up from _active_stop_events
                    self.assertNotIn(session_id, _active_stop_events)


class TestReviewContextScaling(unittest.TestCase):
    """Each stage sizes its calls to the endpoint's context window."""

    def setUp(self):
        paragraphs = []
        for p in range(60):
            paragraphs.append(" ".join(
                f"Elara counted lap {p * 8 + i} while Ada watched from the bench and said nothing."
                for i in range(8)
            ))
        self.chapter = number_sentences("chapters/long.md", "\n\n".join(paragraphs))
        self.findings = []
        n = len(self.chapter.sentences)
        for i in range(10):
            s = self.chapter.sentences[(i * n) // 10]
            self.findings.append(TriageFinding(
                ref=f"F{i + 1}", sid=s.sid, category="style", quote="lap", note="flat", start=s.start, end=s.start + 5,
            ))
        self.context_text = "--- REFERENCE FILE: styles/guide.md ---\n" + ("No em-dashes. Plain before purple. " * 100)

    def test_refine_options_grow_with_the_window_after_the_story_floor(self):
        finding = self.findings[5]
        # A longer style guide, so an 8k window has room only for the story floor and the fewest options
        prompt_chars = len(build_refine_user_prompt("goal", self.context_text * 3, self.chapter, finding))
        counts = {cw: refine_option_count(cw, prompt_chars, self.chapter, finding) for cw in (8000, 16000, 40000, 200000)}
        self.assertEqual(counts[200000], REFINE_OPTION_STEPS[0])
        self.assertEqual(counts[8000], REFINE_OPTION_STEPS[-1])
        self.assertTrue(counts[8000] <= counts[16000] <= counts[40000] <= counts[200000])
        # Whatever the count, thinking gets its full allowance and the story keeps its floor
        floor = len(story_windows(self.chapter, [finding], STORY_FLOOR_SENTENCES))
        for cw, options in counts.items():
            if options == REFINE_OPTION_STEPS[-1]:
                continue
            _, think, full, story = compose_allowance(
                cw, prompt_chars, 1, len(story_windows(self.chapter, [finding], 0)),
                thinking=True, think_tokens=refine_think_tokens(options),
            )
            self.assertEqual(think, full)
            self.assertGreaterEqual(story, floor)
        prompt = build_refine_user_prompt("goal", self.context_text, self.chapter, finding, max_options=5)
        self.assertIn("MAX_OPTIONS:\n5\n", prompt)

    def test_planner_manifests_shrink_to_titles_then_truncate(self):
        entries = "\n".join(
            f"- {i:04d}-Chapter.md — Chapter {i}. " + ("A long synopsis of events. " * 20) for i in range(30)
        )
        self.assertEqual(fit_manifests(entries, None), entries)
        trimmed = fit_manifests(entries, 8000)
        self.assertLessEqual(len(trimmed), 8000)
        self.assertIn("- 0029-Chapter.md — Chapter 29.", trimmed)
        titles = fit_manifests(entries, 1200)
        self.assertIn("- 0000-Chapter.md — Chapter 0.", titles)
        self.assertNotIn("synopsis", titles)
        self.assertTrue(fit_manifests(entries, 300).endswith("[list truncated]"))

    def test_planner_budget_grows_with_the_window(self):
        small_tokens, small_chars = planner_budget(8000)
        large_tokens, large_chars = planner_budget(200000)
        self.assertEqual(small_tokens, 2048)
        self.assertEqual(large_tokens, 4096)
        self.assertGreater(small_chars, 5000)
        self.assertGreater(large_chars, 100000)

    def test_triage_chunks_shrink_for_small_windows_and_large_windows_stay_default(self):
        # Instructions plus a long style guide, so default 1,200-word chunks overflow 8k
        fixed = 14000
        large, large_spare = fit_triage_chunks(self.chapter, 20, False, 200000, fixed, "ep")
        small, small_spare = fit_triage_chunks(self.chapter, 20, False, 8000, fixed, "ep")
        self.assertEqual(len(large), len(plan_chunks(self.chapter, 20)))
        self.assertGreater(len(small), len(large))
        self.assertGreaterEqual(small_spare, 0)
        self.assertGreater(large_spare, 400000)
        self.assertEqual(sum(c.quota for c in small), 20)

        # A whole-chapter goal keeps one pass only when the window can hold it
        whole, _ = fit_triage_chunks(self.chapter, 20, True, 200000, fixed, "ep")
        self.assertEqual(len(whole), 1)
        self.assertGreater(len(fit_triage_chunks(self.chapter, 20, True, 8000, fixed, "ep")[0]), 1)

    def test_triage_reports_context_files_too_large_for_window(self):
        with self.assertRaises(ReviewContextError) as ctx:
            fit_triage_chunks(self.chapter, 20, False, 8000, 26000, "local")
        self.assertIn("context files", str(ctx.exception))
        self.assertIn("8,000", str(ctx.exception))

    def test_reference_chapters_kept_whole_in_order_when_they_fit(self):
        refs = [("a.md", "x" * 5000), ("b.md", "y" * 500), ("c.md", "z" * 500)]
        self.assertEqual(fit_reference_chapters(refs, 0), "")
        text = fit_reference_chapters(refs, 1500)
        self.assertNotIn('file="a.md"', text)
        self.assertIn('file="b.md"', text)
        self.assertIn('file="c.md"', text)
        self.assertLess(text.index("b.md"), text.index("c.md"))

    def test_compose_batch_and_story_scale_with_the_window(self):
        system_chars = 2600
        small, small_options = compose_plan(8000, system_chars, "goal", self.context_text, self.chapter, self.findings)
        large, large_options = compose_plan(200000, system_chars, "goal", self.context_text, self.chapter, self.findings)
        self.assertEqual((large, large_options), (5, COMPOSE_OPTION_STEPS[0]))
        self.assertLess(small, large)
        self.assertEqual(small_options, COMPOSE_OPTION_STEPS[-1])

        batch = self.findings[:small]
        prompt = build_compose_user_prompt("goal", self.context_text, self.chapter, batch)
        narrow = len(story_windows(self.chapter, batch, 0))
        out, think, full, story = compose_allowance(8000, system_chars + len(prompt), small, narrow, True)
        self.assertGreaterEqual(think, full * 0.75)
        view, _ = compose_story_context(self.chapter, batch, "", story)
        self.assertTrue(view.endswith("[…]"))
        self.assertLess(len(view), len(render_numbered(self.chapter, self.chapter.sentences)))
        total = estimate_tokens(system_chars + len(prompt) + len(view) + 300) + out + think
        self.assertLessEqual(total, int(8000 * 0.95))

        _, think, full, story = compose_allowance(200000, system_chars + len(prompt), small, narrow, True)
        self.assertEqual(think, full)
        view, _ = compose_story_context(self.chapter, batch, "", story)
        self.assertEqual(view, render_numbered(self.chapter, self.chapter.sentences))

    def test_compose_options_only_grow_with_full_thinking_and_the_story_floor(self):
        system_chars = 2600
        plans = {
            cw: compose_plan(cw, system_chars, "goal", self.context_text, self.chapter, self.findings)
            for cw in (8000, 16000, 24000, 40000, 200000)
        }
        options = [plans[cw][1] for cw in sorted(plans)]
        self.assertEqual(options, sorted(options))
        for cw, (size, opts) in plans.items():
            if opts == COMPOSE_OPTION_STEPS[-1]:
                continue
            # Extra options never cost the batch its minimum size, its thinking or its story
            self.assertGreaterEqual(size, 3)
            batch = self.findings[:size]
            prompt = build_compose_user_prompt("goal", self.context_text, self.chapter, batch, max_options=opts)
            self.assertIn(f"MAX_OPTIONS (per finding):\n{opts}\n", prompt)
            _, think, full, story = compose_allowance(
                cw, system_chars + len(prompt), size, len(story_windows(self.chapter, batch, 0)),
                thinking=True, think_tokens=compose_think_tokens(size, opts),
            )
            self.assertEqual(think, full)
            self.assertGreaterEqual(story, story_floor_chars(self.chapter, batch))
        # Two options keep the earlier per-finding allowance
        self.assertEqual(compose_think_tokens(5, 2), 800 + 5 * 900)

    def test_detector_matches_compose_option_labels(self):
        detector = RepetitionDetector("Quietly, the door opened into the hallway.")
        draft = "Quietly, Miller eased the door open into the hallway with care."
        notes = ("Scene notes for the batch, kept short. " * 45) + (
            f"\nF3A: {draft}\nF3B: Quietly, he let himself in.\nF3: pick A\n"
        )
        self.assertEqual(detector.check(notes), (False, ""))
        # The same draft relabelled as another option, then again as a numbered item
        self.assertEqual(
            detector.check(notes + f"F3C: {draft}\n3) {draft}\n"), (True, "Same draft written out repeatedly")
        )

    def test_compose_story_context_narrows_windows_before_dropping_them(self):
        batch = self.findings[:2]
        wide = story_windows(self.chapter, batch, 12)
        mid = story_windows(self.chapter, batch, 6)
        view, _ = compose_story_context(self.chapter, batch, "", len(wide) - 1)
        self.assertEqual(view, mid)
        view, _ = compose_story_context(self.chapter, batch, "", 10)
        self.assertEqual(view, story_windows(self.chapter, batch, 0))

    def test_retry_notes_respect_the_room_given(self):
        notes = "F1: decided. " * 2000
        roomy = build_compose_user_prompt("g", "", self.chapter, self.findings[:1], earlier_notes=notes)
        tight = build_compose_user_prompt(
            "g", "", self.chapter, self.findings[:1], earlier_notes=notes, notes_max_chars=1000
        )
        none = build_compose_user_prompt(
            "g", "", self.chapter, self.findings[:1], earlier_notes=notes, notes_max_chars=100
        )
        self.assertIn("YOUR_EARLIER_NOTES", tight)
        self.assertLess(len(tight), len(roomy))
        self.assertLess(len(tight.split("YOUR_EARLIER_NOTES")[1]), 1200)
        self.assertNotIn("YOUR_EARLIER_NOTES", none)
