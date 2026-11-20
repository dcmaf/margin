import unittest
import unittest.mock
import tempfile
import shutil
import os
import subprocess
from pathlib import Path

from api.services.file_storage import FileStorageService, BlankOverwriteRejected, is_git_available
from api.services.git_service import commit_git_changes
from api.routers.workspace import (
    _parse_commit_message_output,
    _compute_unified_diff,
    _truncate_diff_cleanly,
    generate_commit_message,
    GenerateCommitMessageRequest,
    commit_candidate_snapshot,
)


class TestGitCommitWorkflow(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.storage = FileStorageService(base_dir=self.temp_dir)
        self.git_check = is_git_available()

        self.non_git_workspace = Path(self.temp_dir) / "non_git_novel"
        self.storage.create_workspace(parent_path=self.temp_dir, name="non_git_novel", init_git=False)

        self.git_workspace = Path(self.temp_dir) / "git_novel"
        if self.git_check["available"]:
            self.storage.create_workspace(parent_path=self.temp_dir, name="git_novel", init_git=True)

    def tearDown(self):
        if os.path.exists(self.temp_dir):
            shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_commit_non_git_raises_value_error(self):
        self.storage.workspace_dir = self.non_git_workspace
        with self.assertRaises(ValueError) as ctx:
            self.storage.commit_changes("chapters/chapter-1.md", "My title")
        self.assertIn("Not a git repository", str(ctx.exception))

    def test_commit_missing_title_raises_value_error(self):
        if not self.git_check["available"]:
            self.skipTest("Git not available")

        self.storage.workspace_dir = self.git_workspace
        with self.assertRaises(ValueError) as ctx:
            self.storage.commit_changes("chapters/chapter-1.md", "   ")
        self.assertIn("Commit title is required", str(ctx.exception))

    def test_scoped_single_file_commit(self):
        if not self.git_check["available"]:
            self.skipTest("Git not available")

        self.storage.workspace_dir = self.git_workspace

        ch1 = self.git_workspace / "chapters" / "chapter-1.md"
        ch2 = self.git_workspace / "chapters" / "chapter-2.md"
        ch2.write_text("Chapter 2 initial content", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=str(self.git_workspace), capture_output=True, check=True)
        subprocess.run(["git", "commit", "-m", "Initial chapters"], cwd=str(self.git_workspace), capture_output=True, check=True)

        # Modify both files and stage both
        ch1.write_text("Chapter 1 new content", encoding="utf-8")
        ch2.write_text("Chapter 2 new content", encoding="utf-8")
        self.storage.stage_file("chapters/chapter-1.md")
        self.storage.stage_file("chapters/chapter-2.md")

        # Commit scoped to chapter-1 only
        res = self.storage.commit_changes("chapters/chapter-1.md", "feat(ch01): update ch1")
        self.assertTrue(res["success"])
        self.assertTrue(res["commit_hash"])
        self.assertEqual(res["base_content"], "Chapter 1 new content")

        # Verify chapter-2 remains staged
        status = self.storage.get_workspace_status()
        self.assertEqual(status["statuses"].get("chapters/chapter-1.md"), "clean")
        self.assertEqual(status["statuses"].get("chapters/chapter-2.md"), "staged")

    def test_scoped_multi_file_commit_with_paths(self):
        if not self.git_check["available"]:
            self.skipTest("Git not available")

        self.storage.workspace_dir = self.git_workspace

        ch1 = self.git_workspace / "chapters" / "chapter-1.md"
        manifest = self.git_workspace / "chapters" / "CHAPTERS.md"
        ch2 = self.git_workspace / "chapters" / "chapter-2.md"
        ch2.write_text("Chapter 2 initial", encoding="utf-8")

        subprocess.run(["git", "add", "."], cwd=str(self.git_workspace), capture_output=True, check=True)
        subprocess.run(["git", "commit", "-m", "Initial"], cwd=str(self.git_workspace), capture_output=True, check=True)

        # Modify ch1, manifest, and ch2
        ch1.write_text("Chapter 1 edit", encoding="utf-8")
        manifest.write_text("- chapter-1.md — Updated summary\n", encoding="utf-8")
        ch2.write_text("Chapter 2 edit", encoding="utf-8")

        self.storage.stage_file("chapters/chapter-1.md")
        self.storage.stage_file("chapters/CHAPTERS.md")
        self.storage.stage_file("chapters/chapter-2.md")

        # Commit chapter-1 and its associated manifest together using paths
        res = self.storage.commit_changes(
            path="chapters/chapter-1.md",
            title="feat(ch01): update chapter and manifest",
            paths=["chapters/chapter-1.md", "chapters/CHAPTERS.md"],
        )
        self.assertTrue(res["success"])

        # ch1 and manifest should now be clean, while ch2 remains staged
        status = self.storage.get_workspace_status()
        self.assertEqual(status["statuses"].get("chapters/chapter-1.md"), "clean")
        self.assertEqual(status["statuses"].get("chapters/CHAPTERS.md"), "clean")
        self.assertEqual(status["statuses"].get("chapters/chapter-2.md"), "staged")

    def test_stage_refuses_to_empty_a_non_empty_file(self):
        """Regression: an unloaded editor entry sent '' and wiped CHAPTERS.md."""
        for workspace in (self.non_git_workspace, self.git_workspace):
            if workspace == self.git_workspace and not self.git_check["available"]:
                continue
            self.storage.workspace_dir = workspace
            manifest = workspace / "chapters" / "CHAPTERS.md"
            manifest.write_text("- chapter-1.md — Summary\n", encoding="utf-8")
            for empty in ("", "  \n"):
                with self.assertRaises(BlankOverwriteRejected):
                    self.storage.stage_file("chapters/CHAPTERS.md", empty)
                self.assertEqual(manifest.read_text(encoding="utf-8"), "- chapter-1.md — Summary\n")

    def test_stage_allows_empty_content_for_an_already_empty_file(self):
        self.storage.workspace_dir = self.non_git_workspace
        manifest = self.non_git_workspace / "chapters" / "CHAPTERS.md"
        manifest.write_text("", encoding="utf-8")
        res = self.storage.stage_file("chapters/CHAPTERS.md", "")
        self.assertTrue(res["success"])

    def test_stage_route_reports_rejected_empty_content(self):
        from fastapi import HTTPException
        from unittest.mock import patch
        from api.routers import git as git_router
        self.storage.workspace_dir = self.non_git_workspace
        (self.non_git_workspace / "chapters" / "CHAPTERS.md").write_text("| row |\n", encoding="utf-8")
        with patch.object(git_router, "storage", self.storage):
            with self.assertRaises(HTTPException) as ctx:
                git_router.stage_file(git_router.StageFileRequest(path="chapters/CHAPTERS.md", content=""))
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("empty", ctx.exception.detail)

    def test_commit_git_changes_direct(self):
        if not self.git_check["available"]:
            self.skipTest("Git not available")

        ch1 = self.git_workspace / "chapters" / "chapter-1.md"
        manifest = self.git_workspace / "chapters" / "CHAPTERS.md"
        ch1.write_text("Chapter 1 direct git_service test", encoding="utf-8")
        manifest.write_text("- chapter-1.md — Direct git_service summary\n", encoding="utf-8")

        self.storage.workspace_dir = self.git_workspace
        self.storage.stage_file("chapters/chapter-1.md")
        self.storage.stage_file("chapters/CHAPTERS.md")

        res = commit_git_changes(
            self.git_workspace,
            path="chapters/chapter-1.md",
            title="feat(git): test commit_git_changes directly",
            paths=["chapters/chapter-1.md", "chapters/CHAPTERS.md"],
        )
        self.assertTrue(res["success"])
        self.assertTrue(res["commit_hash"])
        self.assertEqual(res["base_content"], "Chapter 1 direct git_service test")

        status = self.storage.get_workspace_status()
        self.assertEqual(status["statuses"].get("chapters/chapter-1.md"), "clean")
        self.assertEqual(status["statuses"].get("chapters/CHAPTERS.md"), "clean")

    def test_parse_commit_message_output(self):
        # 1. Clean JSON
        raw = '{"title": "feat(ch01): add dialogue", "comment": "Refined pacing and tension."}'
        t, c = _parse_commit_message_output(raw, "chapters/ch1.md")
        self.assertEqual(t, "feat(ch01): add dialogue")
        self.assertEqual(c, "Refined pacing and tension.")

        # 2. JSON in code fence
        raw_fence = '```json\n{"title": "fix(plot): correct continuity error", "comment": "Fixed timestamp"}\n```'
        t, c = _parse_commit_message_output(raw_fence, "chapters/ch1.md")
        self.assertEqual(t, "fix(plot): correct continuity error")
        self.assertEqual(c, "Fixed timestamp")

        # 3. Output with reasoning think tag
        raw_think = '<think>Let me formulate a good title</think>{"title": "style(dialogue): improve prose", "comment": "Polished word choices."}'
        t, c = _parse_commit_message_output(raw_think, "chapters/ch1.md")
        self.assertEqual(t, "style(dialogue): improve prose")
        self.assertEqual(c, "Polished word choices.")

        # 4. Text with Title: and Comment: labels
        raw_labeled = "Title: edit(lore): expand world history\nComment: Detailed the second age."
        t, c = _parse_commit_message_output(raw_labeled, "chapters/lore.md")
        self.assertEqual(t, "edit(lore): expand world history")
        self.assertEqual(c, "Detailed the second age.")

        # 5. Empty or fallback
        t, c = _parse_commit_message_output("", "chapters/opening.md")
        self.assertEqual(t, "edit(opening.md): update content")
        self.assertEqual(c, "")

    def test_compute_unified_diff(self):
        old = "Line 1\nLine 2\nLine 3\n"
        new = "Line 1\nModified Line 2\nLine 3\nLine 4\n"
        diff = _compute_unified_diff("chapters/chapter-1.md", old, new)
        self.assertIn("--- a/chapters/chapter-1.md", diff)
        self.assertIn("+++ b/chapters/chapter-1.md", diff)
        self.assertIn("-Line 2", diff)
        self.assertIn("+Modified Line 2", diff)
        self.assertIn("+Line 4", diff)

        # Identical text produces empty diff
        same_diff = _compute_unified_diff("chapters/chapter-1.md", old, old)
        self.assertEqual(same_diff, "")

    def test_truncate_diff_cleanly(self):
        text = "line 1\nline 2\nline 3\nline 4\n"
        # Fits within budget
        self.assertEqual(_truncate_diff_cleanly(text, 50), text)

        # Truncates cleanly at newline boundary
        truncated = _truncate_diff_cleanly(text, 15)
        self.assertTrue(truncated.startswith("line 1\nline 2"))
        self.assertIn("... [diff truncated to fit model context window] ...", truncated)
        self.assertNotIn("line 3", truncated)

    def test_generate_commit_message_prioritizes_active_diff(self):
        from unittest.mock import MagicMock, patch
        import asyncio

        if not self.git_check["available"]:
            self.skipTest("Git not available")

        self.storage.workspace_dir = self.git_workspace
        ch1 = self.git_workspace / "chapters" / "chapter-1.md"
        ch1.write_text("New active chapter content", encoding="utf-8")

        mock_client = MagicMock()
        mock_client.generate.return_value = '{"title": "feat(ch01): add chapter", "comment": "Active file update"}'

        # Large staged diff that would exceed a small hardcoded slice
        huge_staged = "\n".join([f"+staged line {i}" for i in range(1000)])

        with patch("api.routers.workspace.storage", self.storage), \
             patch("api.routers.assist.resolve_simple_assist_client", return_value=mock_client), \
             patch("subprocess.run") as mock_subp:

            mock_res = MagicMock()
            mock_res.returncode = 0
            mock_res.stdout = huge_staged
            mock_subp.return_value = mock_res

            req = GenerateCommitMessageRequest(
                path="chapters/chapter-1.md",
                base_content="Old chapter content",
                current_content="New active chapter content",
            )
            res = asyncio.run(generate_commit_message(req))
            self.assertEqual(res["title"], "feat(ch01): add chapter")

            call_args = mock_client.generate.call_args
            user_prompt = call_args[0][1]
            self.assertIn("AUTO-STAGE CHANGES FOR ACTIVE FILE (chapters/chapter-1.md):", user_prompt)
            self.assertIn("-Old chapter content", user_prompt)
            self.assertIn("+New active chapter content", user_prompt)


class TestSelectiveCommit(unittest.TestCase):
    """Only selected files are committed; assets and the image-group JSON auto-stage."""

    def setUp(self):
        self.git_check = is_git_available()
        if not self.git_check["available"]:
            self.skipTest("Git not available")
        self.temp_dir = tempfile.mkdtemp()
        self.storage = FileStorageService(base_dir=self.temp_dir)
        self.ws = Path(self.temp_dir) / "git_novel"
        self.storage.create_workspace(parent_path=self.temp_dir, name="git_novel", init_git=True)
        self.storage.workspace_dir = self.ws
        (self.ws / "chapters" / "chapter-2.md").write_text("Chapter 2 initial", encoding="utf-8")
        self._git("add", ".")
        self._git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "Initial")

    def tearDown(self):
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def _git(self, *args: str) -> str:
        res = subprocess.run(["git", *args], cwd=str(self.ws), capture_output=True, text=True, timeout=15, check=True)
        return res.stdout

    def _write(self, rel: str, text: str = "", data: bytes = b"") -> None:
        target = self.ws / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        if data:
            target.write_bytes(data)
        else:
            target.write_text(text, encoding="utf-8")

    def _head_files(self) -> set:
        return set(self._git("show", "--no-renames", "--name-only", "--format=", "HEAD").split())

    def test_commits_staged_content_of_selection_only(self):
        self._write("chapters/chapter-1.md", "ch1 staged")
        self._git("add", "chapters/chapter-1.md")
        self._write("chapters/chapter-1.md", "ch1 unstaged follow-up")
        self._write("chapters/chapter-2.md", "ch2 staged")
        self._git("add", "chapters/chapter-2.md")

        res = self.storage.commit_changes(title="edit: ch1", paths=["chapters/chapter-1.md"])

        self.assertEqual(res["committed_paths"], ["chapters/chapter-1.md"])
        self.assertEqual(self._head_files(), {"chapters/chapter-1.md"})
        self.assertEqual(self._git("show", "HEAD:chapters/chapter-1.md"), "ch1 staged")
        self.assertEqual(self._git("diff", "--cached", "--name-only").split(), ["chapters/chapter-2.md"])
        self.assertEqual(self._git("diff", "--name-only").split(), ["chapters/chapter-1.md"])

    def test_unselected_new_file_stays_staged_and_out_of_commit(self):
        self._write("chapters/chapter-1.md", "ch1 edit")
        self._write("chapters/chapter-3.md", "brand new")
        self._git("add", "chapters/chapter-1.md", "chapters/chapter-3.md")

        self.storage.commit_changes(title="edit: ch1", paths=["chapters/chapter-1.md"])

        self.assertNotIn("chapters/chapter-3.md", self._head_files())
        self.assertIn("A\tchapters/chapter-3.md", self._git("diff", "--cached", "--name-status"))

    def test_selected_rename_commits_both_sides(self):
        self._git("mv", "chapters/chapter-2.md", "chapters/chapter-two.md")
        self.storage.commit_changes(title="rename", paths=["chapters/chapter-two.md"])
        self.assertEqual(self._git("diff", "--cached", "--name-only").strip(), "")
        self.assertEqual(self._head_files(), {"chapters/chapter-2.md", "chapters/chapter-two.md"})

    def test_selection_without_staged_changes_is_rejected(self):
        self._write("chapters/chapter-2.md", "ch2 staged")
        self._git("add", "chapters/chapter-2.md")
        head_before = self._git("rev-parse", "HEAD")
        with self.assertRaises(ValueError):
            self.storage.commit_changes(title="nothing", paths=["chapters/chapter-1.md"])
        self.assertEqual(self._git("rev-parse", "HEAD"), head_before)

    def test_empty_selection_is_rejected(self):
        with self.assertRaises(ValueError):
            self.storage.commit_changes(title="nothing", paths=[])

    def test_lists_untracked_assets_and_image_group_json(self):
        self._write("assets/generated/variants.json", '{"groups": []}')
        self._write("assets/old.png", data=b"\x89PNG old")
        self._git("add", "assets")
        self._git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "assets")

        self._write("assets/generated/variants.json", '{"groups": [1]}')
        self._write("assets/generated/new.png", data=b"\x89PNG new")
        self._write("assets/notes.txt", "not an image")
        (self.ws / "assets" / "old.png").unlink()
        self._write("assets/staged.webp", data=b"RIFFwebp")
        self._git("add", "assets/staged.webp")

        found = {c["path"]: c["status"] for c in self.storage.list_asset_commit_candidates()}
        self.assertEqual(found, {
            "assets/generated/new.png": "untracked",
            "assets/generated/variants.json": "modified",
            "assets/old.png": "deleted",
            "assets/staged.webp": "staged",
        })

    def test_commit_auto_stages_selected_assets_only(self):
        self._write("chapters/chapter-1.md", "ch1 with image")
        self._git("add", "chapters/chapter-1.md")
        self._write("assets/generated/a.png", data=b"\x89PNG a")
        self._write("assets/generated/variants.json", '{"groups": ["a"]}')
        self._write("assets/generated/b.png", data=b"\x89PNG b")

        selected = ["chapters/chapter-1.md", "assets/generated/a.png", "assets/generated/variants.json"]
        self.storage.commit_changes(
            title="feat: image", paths=selected,
            auto_stage_paths=["assets/generated/a.png", "assets/generated/variants.json"],
        )

        self.assertEqual(self._head_files(), set(selected))
        self.assertIn("?? assets/generated/b.png", self._git("status", "--porcelain", "--untracked-files=all"))

    def test_auto_stage_rejects_files_without_unstaged_changes(self):
        # chapter-2 is committed and unchanged: nothing to stage, so refused.
        self._write("chapters/chapter-1.md", "ch1 edit")
        self._git("add", "chapters/chapter-1.md")
        head_before = self._git("rev-parse", "HEAD")
        with self.assertRaises(ValueError):
            self.storage.commit_changes(
                title="x", paths=["chapters/chapter-1.md", "chapters/chapter-2.md"],
                auto_stage_paths=["chapters/chapter-2.md"],
            )
        self.assertEqual(self._git("rev-parse", "HEAD"), head_before)

    def test_lists_new_and_modified_unstaged_files(self):
        self._write("chapters/chapter-2.md", "ch2 edited, not staged")
        self._write("notes/idea.md", "a new note")
        self._write("chapters/chapter-1.md", "staged only")
        self._git("add", "chapters/chapter-1.md")
        self._write("assets/generated/new.png", data=b"\x89PNG n")  # assets are listed separately
        self._write("outputs/run.md", "output")  # never offered

        found = {c["path"]: c["change"] for c in self.storage.list_unstaged_commit_candidates()}
        self.assertEqual(found, {"chapters/chapter-2.md": "modified", "notes/idea.md": "new"})

    def test_staged_file_with_later_edits_counts_as_modified(self):
        self._write("chapters/chapter-2.md", "staged")
        self._git("add", "chapters/chapter-2.md")
        self._write("chapters/chapter-2.md", "staged, then edited")
        found = {c["path"]: c["change"] for c in self.storage.list_unstaged_commit_candidates()}
        self.assertEqual(found, {"chapters/chapter-2.md": "modified"})

    def test_commit_stages_selected_new_and_modified_files(self):
        self._write("chapters/chapter-1.md", "ch1 staged")
        self._git("add", "chapters/chapter-1.md")
        self._write("chapters/chapter-2.md", "ch2 edited on disk")
        self._write("notes/idea.md", "a new note")
        self._write("notes/left-out.md", "not selected")

        self.storage.commit_changes(
            title="edit: several",
            paths=["chapters/chapter-1.md", "chapters/chapter-2.md", "notes/idea.md"],
            auto_stage_paths=["chapters/chapter-2.md", "notes/idea.md"],
        )

        self.assertEqual(self._head_files(), {"chapters/chapter-1.md", "chapters/chapter-2.md", "notes/idea.md"})
        self.assertEqual(self._git("show", "HEAD:chapters/chapter-2.md"), "ch2 edited on disk")
        self.assertIn("?? notes/left-out.md", self._git("status", "--porcelain", "--untracked-files=all"))

    def test_candidates_report_documents_referencing_each_asset(self):
        self._write("assets/generated/used.png", data=b"\x89PNG u")
        self._write("assets/generated/spaced name.png", data=b"\x89PNG s")
        self._write("assets/generated/unused.png", data=b"\x89PNG x")
        self._write("chapters/chapter-1.md", "![a](assets/generated/used.png)\n![b](./assets/generated/spaced%20name.png)")
        self._write("notes/scene.md", "Also uses ![a](assets/generated/used.png)")

        found = {c["path"]: sorted(c["referenced_by"]) for c in self.storage.list_asset_commit_candidates()}
        self.assertEqual(found["assets/generated/used.png"], ["chapters/chapter-1.md", "notes/scene.md"])
        self.assertEqual(found["assets/generated/spaced name.png"], ["chapters/chapter-1.md"])
        self.assertEqual(found["assets/generated/unused.png"], [])

    def test_auto_stage_paths_must_be_selected(self):
        self._write("assets/a.png", data=b"\x89PNG a")
        self._write("chapters/chapter-1.md", "ch1 edit")
        self._git("add", "chapters/chapter-1.md")
        with self.assertRaises(ValueError):
            self.storage.commit_changes(
                title="x", paths=["chapters/chapter-1.md"], auto_stage_paths=["assets/a.png"]
            )

    def test_commit_paths_outside_workspace_are_rejected(self):
        with self.assertRaises(ValueError):
            self.storage.commit_changes(title="x", paths=["../outside.md"])

    def _prompt_for(self, paths, active="chapters/chapter-1.md", current="ch1"):
        from unittest.mock import MagicMock, patch
        import asyncio

        mock_client = MagicMock()
        mock_client.generate.return_value = '{"title": "edit: update", "comment": ""}'
        with patch("api.routers.workspace.storage", self.storage), \
             patch("api.routers.assist.resolve_simple_assist_client", return_value=mock_client):
            req = GenerateCommitMessageRequest(path=active, base_content="", current_content=current, paths=paths)
            asyncio.run(generate_commit_message(req))
        return mock_client.generate.call_args[0][1]

    def _groups(self, *groups) -> str:
        import json
        return json.dumps({"version": 1, "groups": {
            gid: {"variants": [{"path": f"assets/generated/{p}", "kind": k, "prompt": pr} for p, k, pr in variants]}
            for gid, variants in groups
        }}, indent=2)

    def test_generate_message_describes_selected_files_only(self):
        self._write("chapters/chapter-1.md", "ch1 ACTIVE-ONLY text")
        self._write("chapters/chapter-2.md", "ch2 SELECTED text")
        self._git("add", "chapters")
        self._write("assets/generated/new.png", data=b"\x89PNG n")

        user_prompt = self._prompt_for(
            ["chapters/chapter-2.md", "assets/generated/new.png"], current="ch1 ACTIVE-ONLY text"
        )
        self.assertIn("ch2 SELECTED text", user_prompt)
        self.assertIn("- Added image: assets/generated/new.png", user_prompt)
        self.assertNotIn("ACTIVE-ONLY", user_prompt)

    def test_generate_message_describes_selected_unstaged_files(self):
        self._write("chapters/chapter-2.md", "ch2 MODIFIED-ON-DISK text")
        self._write("notes/idea.md", "NEW-NOTE text")
        self._write("notes/skipped.md", "NOT-SELECTED text")

        user_prompt = self._prompt_for(["chapters/chapter-2.md", "notes/idea.md"])
        self.assertIn("NEW AND MODIFIED FILES (STAGED ON COMMIT):", user_prompt)
        self.assertIn("ch2 MODIFIED-ON-DISK text", user_prompt)
        self.assertIn("New file notes/idea.md:", user_prompt)
        self.assertIn("NEW-NOTE text", user_prompt)
        self.assertNotIn("NOT-SELECTED", user_prompt)

    def test_image_groups_are_summarized_after_prose_without_raw_json(self):
        self._write("chapters/chapter-2.md", "ch2 prose edit")
        self._git("add", "chapters/chapter-2.md")
        self._write("assets/generated/a.png", data=b"\x89PNG a")
        self._write("assets/generated/b.png", data=b"\x89PNG b")
        self._write("assets/generated/variants.json", self._groups(
            ("g1", [("a.png", "generate", "harbor at dawn"), ("b.png", "edit", "add fog")]),
        ))

        prompt = self._prompt_for([
            "chapters/chapter-2.md", "assets/generated/a.png",
            "assets/generated/b.png", "assets/generated/variants.json",
        ])

        self.assertIn("- Added image: assets/generated/a.png", prompt)
        self.assertIn('- New image group for a.png (2 variants): a.png (generate, prompt: "harbor at dawn"); '
                      'b.png (edit, prompt: "add fog")', prompt)
        self.assertNotIn('"groups"', prompt)
        self.assertNotIn("Binary files", prompt)
        self.assertLess(prompt.index("STAGED CHANGES IN SELECTED FILES:"), prompt.index("IMAGES AND IMAGE GROUPS:"))

    def test_image_group_summary_compares_committed_version_with_head(self):
        self._write("assets/generated/variants.json", self._groups(("g1", [("a.png", "generate", ""), ("b.png", "edit", "")])))
        self._git("add", "assets")
        self._git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "groups")

        # Staged: c.png joins the group. Unstaged follow-up (not committed): d.png too.
        staged = self._groups(("g1", [("a.png", "generate", ""), ("b.png", "edit", ""), ("c.png", "reimagine", "")]))
        self._write("assets/generated/variants.json", staged)
        self._git("add", "assets/generated/variants.json")
        self._write("assets/generated/variants.json", self._groups(
            ("g1", [("a.png", "generate", ""), ("b.png", "edit", ""), ("c.png", "reimagine", ""), ("d.png", "edit", "")]),
        ))
        # The dialog lists a staged file with further edits as "modified" and auto-stages
        # the working copy, so the committed version is the latest one.
        prompt = self._prompt_for(["assets/generated/variants.json"])
        self.assertIn("- Image group for a.png: added c.png (reimagine); d.png (edit) (now 4 variants)", prompt)

        # Once only the staged version remains, that is what is described.
        self._write("assets/generated/variants.json", staged)
        prompt = self._prompt_for(["assets/generated/variants.json"])
        self.assertIn("- Image group for a.png: added c.png (reimagine) (now 3 variants)", prompt)
        self.assertNotIn("d.png", prompt)

    def test_deleted_image_and_dissolved_group(self):
        self._write("assets/generated/a.png", data=b"\x89PNG a")
        self._write("assets/generated/variants.json", self._groups(("g1", [("a.png", "generate", ""), ("b.png", "edit", "")])))
        self._git("add", "assets")
        self._git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "groups")

        (self.ws / "assets" / "generated" / "a.png").unlink()
        self._write("assets/generated/variants.json", self._groups())
        prompt = self._prompt_for(["assets/generated/a.png", "assets/generated/variants.json"])
        self.assertIn("- Deleted image: assets/generated/a.png", prompt)
        self.assertIn("- Image group for a.png dissolved (2 variants ungrouped)", prompt)

    # ── image previews: change type and HEAD / index snapshots ────────────

    def _commit_all(self, msg="snap"):
        self._git("add", "assets")
        self._git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg)

    def _snapshot(self, path, rev="head"):
        from unittest.mock import patch
        with patch("api.routers.workspace.storage", self.storage):
            return commit_candidate_snapshot(path=path, rev=rev)

    def test_candidates_report_change_relative_to_head(self):
        self._write("assets/old.png", data=b"\x89PNG old")
        self._write("assets/swap.png", data=b"\x89PNG v1")
        self._write("assets/staged-gone.png", data=b"\x89PNG sg")
        self._commit_all()

        (self.ws / "assets" / "old.png").unlink()
        self._write("assets/swap.png", data=b"\x89PNG v2")
        self._git("rm", "-q", "assets/staged-gone.png")
        self._write("assets/new.png", data=b"\x89PNG new")
        self._write("assets/staged-new.png", data=b"\x89PNG sn")
        self._git("add", "assets/staged-new.png")
        self._write("assets/staged-new.png", data=b"\x89PNG sn2")  # staged new + further edit

        found = {c["path"]: (c["status"], c["change"]) for c in self.storage.list_asset_commit_candidates()}
        self.assertEqual(found, {
            "assets/old.png": ("deleted", "deleted"),
            "assets/swap.png": ("modified", "modified"),
            "assets/staged-gone.png": ("staged", "deleted"),
            "assets/new.png": ("untracked", "added"),
            "assets/staged-new.png": ("modified", "added"),
        })

    def test_snapshot_returns_head_and_index_versions(self):
        self._write("assets/swap.png", data=b"\x89PNG v1")
        self._commit_all()
        self._write("assets/swap.png", data=b"\x89PNG v2")
        self._git("add", "assets/swap.png")
        self._write("assets/swap.png", data=b"\x89PNG v3-unstaged")

        head = self._snapshot("assets/swap.png", "head")
        index = self._snapshot("assets/swap.png", "index")
        self.assertEqual(head.body, b"\x89PNG v1")
        self.assertEqual(index.body, b"\x89PNG v2")
        self.assertEqual(head.media_type, "image/png")
        self.assertEqual(head.headers["cache-control"], "no-store")

    def test_snapshot_of_deleted_image_comes_from_head(self):
        self._write("assets/gone.jpg", data=b"\xff\xd8 jpeg bytes")
        self._commit_all()
        (self.ws / "assets" / "gone.jpg").unlink()
        res = self._snapshot("assets/gone.jpg", "head")
        self.assertEqual(res.body, b"\xff\xd8 jpeg bytes")
        self.assertEqual(res.media_type, "image/jpeg")

    def test_snapshot_missing_from_revision_is_404(self):
        from fastapi import HTTPException
        self._write("assets/new.png", data=b"\x89PNG new")
        with self.assertRaises(HTTPException) as ctx:
            self._snapshot("assets/new.png", "head")
        self.assertEqual(ctx.exception.status_code, 404)

    def test_snapshot_rejects_non_images_traversal_and_bad_revisions(self):
        from fastapi import HTTPException
        cases = [
            ("assets/generated/variants.json", "head", 400),
            ("chapters/chapter-2.md", "head", 400),
            ("assets/a.png", "HEAD~1", 400),
            ("../outside/assets/a.png", "head", 403),
        ]
        for path, rev, status in cases:
            with self.subTest(path=path, rev=rev):
                with self.assertRaises(HTTPException) as ctx:
                    self._snapshot(path, rev)
                self.assertEqual(ctx.exception.status_code, status)

    def test_snapshot_size_cap(self):
        from unittest.mock import patch
        from fastapi import HTTPException
        self._write("assets/big.png", data=b"\x89PNG" + b"x" * 64)
        self._commit_all()
        with patch("api.services.git_service.SNAPSHOT_MAX_BYTES", 16):
            with self.assertRaises(HTTPException) as ctx:
                self._snapshot("assets/big.png", "head")
        self.assertEqual(ctx.exception.status_code, 413)


class TestCommitAuthorIdentity(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.repo = Path(self.temp_dir) / "identity_repo"
        self.repo.mkdir()
        self.git_check = is_git_available()

    def tearDown(self):
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def _git(self, *args, env=None):
        return subprocess.run(
            ["git", *args],
            cwd=str(self.repo),
            capture_output=True,
            text=True,
            timeout=10,
            env=env,
        )

    def _stage_and_commit(self):
        (self.repo / "chapter.md").write_text("Identity test content", encoding="utf-8")
        self.assertEqual(self._git("init", "-q").returncode, 0)
        self.assertEqual(self._git("add", "--", "chapter.md").returncode, 0)
        return commit_git_changes(
            self.repo,
            path="chapter.md",
            title="feat(identity): commit with own identity",
            paths=["chapter.md"],
        )

    def test_commit_uses_repo_local_identity(self):
        if not self.git_check["available"]:
            self.skipTest("Git not available")

        self._git("init", "-q")
        self._git("config", "user.name", "Local Author")
        self._git("config", "user.email", "local@example.com")
        self._stage_and_commit()

        res = self._git("log", "-1", "--format=%an|%ae")
        self.assertEqual(res.stdout.strip(), "Local Author|local@example.com")

    def test_commit_succeeds_without_any_configured_identity(self):
        if not self.git_check["available"]:
            self.skipTest("Git not available")

        isolated_env = {
            **os.environ,
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_SYSTEM": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        with unittest.mock.patch.dict(os.environ, isolated_env, clear=True):
            res = self._stage_and_commit()

        self.assertTrue(res)
        author = self._git("log", "-1", "--format=%an").stdout.strip()
        self.assertTrue(author)


if __name__ == "__main__":
    unittest.main()
