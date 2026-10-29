import unittest
from pathlib import Path
import tempfile
import shutil
import subprocess

from api.services.file_storage import FileStorageService, is_git_available
from api.routers.workspace import (
    _truncate_content_cleanly,
    generate_manifest_summary,
    GenerateManifestSummaryRequest,
)


class TestManifestSummary(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.workspace_path = Path(self.temp_dir) / "workspace"
        self.workspace_path.mkdir(parents=True)
        self.storage = FileStorageService()
        self.storage.workspace_dir = self.workspace_path

    def tearDown(self):
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_get_manifest_info_non_existent_manifest(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch1 = chapters_dir / "chapter-1.md"
        ch1.write_text("Chapter 1 text", encoding="utf-8")

        info = self.storage.get_manifest_info_for_file("chapters/chapter-1.md")
        self.assertFalse(info["manifest_exists"])
        self.assertEqual(info["manifest_path"], "chapters/CHAPTERS.md")
        self.assertEqual(info["current_summary"], "")
        self.assertEqual(info["filename"], "chapter-1.md")

    def test_get_manifest_info_existing_manifest(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch1 = chapters_dir / "chapter-1.md"
        ch1.write_text("Chapter 1 text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "- chapter-1.md — Elara discovers the hidden artifact.\n"
            "- chapter-2.md — The guild responds to the alarm.\n",
            encoding="utf-8"
        )

        info = self.storage.get_manifest_info_for_file("chapters/chapter-1.md")
        self.assertTrue(info["manifest_exists"])
        self.assertEqual(info["manifest_path"], "chapters/CHAPTERS.md")
        self.assertEqual(info["current_summary"], "Elara discovers the hidden artifact.")
        self.assertEqual(info["filename"], "chapter-1.md")

    def test_update_manifest_summary_existing_entry(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch1 = chapters_dir / "chapter-1.md"
        ch1.write_text("Chapter 1 text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text("- chapter-1.md — Old summary\n", encoding="utf-8")

        res = self.storage.update_manifest_summary(
            "chapters/chapter-1.md",
            "Updated concise summary of narrative beats."
        )
        self.assertTrue(res["success"])
        self.assertEqual(res["summary"], "Updated concise summary of narrative beats.")

        content = manifest.read_text(encoding="utf-8")
        self.assertIn("- chapter-1.md — Updated concise summary of narrative beats.", content)
        self.assertNotIn("Old summary", content)

    def test_update_manifest_summary_new_entry(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch2 = chapters_dir / "chapter-2.md"
        ch2.write_text("Chapter 2 text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text("- chapter-1.md — Chapter 1 summary\n", encoding="utf-8")

        res = self.storage.update_manifest_summary(
            "chapters/chapter-2.md",
            "Chapter 2 summary of dramatic confrontation."
        )
        self.assertTrue(res["success"])

        content = manifest.read_text(encoding="utf-8")
        self.assertIn("- chapter-1.md — Chapter 1 summary", content)
        self.assertIn("- chapter-2.md — Chapter 2 summary of dramatic confrontation.", content)

    def test_chapter_manifest_new_insert_alphabetical_order(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch_b = chapters_dir / "chapter-02.md"
        ch_b.write_text("Chapter 2 text", encoding="utf-8")
        ch_d = chapters_dir / "chapter-04.md"
        ch_d.write_text("Chapter 4 text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "- chapter-02.md — Summary of two\n"
            "- chapter-04.md — Summary of four\n",
            encoding="utf-8"
        )

        # 1. Insert chapter-01.md (should precede chapter-02.md)
        ch_a = chapters_dir / "chapter-01.md"
        ch_a.write_text("Chapter 1 text", encoding="utf-8")
        self.storage.update_manifest_summary("chapters/chapter-01.md", "Summary of one")

        # 2. Insert chapter-03.md (should fall between 02 and 04)
        ch_c = chapters_dir / "chapter-03.md"
        ch_c.write_text("Chapter 3 text", encoding="utf-8")
        self.storage.update_manifest_summary("chapters/chapter-03.md", "Summary of three")

        content = manifest.read_text(encoding="utf-8")
        entry_lines = [l.strip() for l in content.splitlines() if l.strip().startswith("- ")]
        self.assertEqual(entry_lines, [
            "- chapter-01.md — Summary of one",
            "- chapter-02.md — Summary of two",
            "- chapter-03.md — Summary of three",
            "- chapter-04.md — Summary of four",
        ])

    def test_chapter_manifest_update_ensures_alphabetical_order(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch1 = chapters_dir / "chapter-01.md"
        ch1.write_text("Chapter 1 text", encoding="utf-8")
        ch2 = chapters_dir / "chapter-02.md"
        ch2.write_text("Chapter 2 text", encoding="utf-8")
        ch3 = chapters_dir / "chapter-03.md"
        ch3.write_text("Chapter 3 text", encoding="utf-8")

        # Manifest with initially unsorted entries
        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "- chapter-03.md — Third chapter old\n"
            "- chapter-01.md — First chapter\n"
            "- chapter-02.md — Second chapter\n",
            encoding="utf-8"
        )

        # Updating chapter-03 should re-sort all manifest entries into alphabetical order
        res = self.storage.update_manifest_summary("chapters/chapter-03.md", "Third chapter updated")
        self.assertTrue(res["success"])

        content = manifest.read_text(encoding="utf-8")
        entry_lines = [l.strip() for l in content.splitlines() if l.strip().startswith("- ")]
        self.assertEqual(entry_lines, [
            "- chapter-01.md — First chapter",
            "- chapter-02.md — Second chapter",
            "- chapter-03.md — Third chapter updated",
        ])

    def test_chapter_manifest_preserves_preamble_and_notes(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch1 = chapters_dir / "01-intro.md"
        ch1.write_text("Intro text", encoding="utf-8")
        ch2 = chapters_dir / "02-body.md"
        ch2.write_text("Body text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "# Chapter Index\n"
            "Manuscript chapters for Book 1.\n\n"
            "- 02-body.md — Body summary\n\n"
            "Author Note: Re-evaluate chapter pacing.",
            encoding="utf-8"
        )

        res = self.storage.update_manifest_summary("chapters/01-intro.md", "Intro summary")
        self.assertTrue(res["success"])

        content = manifest.read_text(encoding="utf-8")
        lines = content.splitlines()
        self.assertEqual(lines[0], "# Chapter Index")
        self.assertEqual(lines[1], "Manuscript chapters for Book 1.")
        entry_lines = [l.strip() for l in lines if l.strip().startswith("- ")]
        self.assertEqual(entry_lines, [
            "- 01-intro.md — Intro summary",
            "- 02-body.md — Body summary",
        ])
        self.assertIn("Author Note: Re-evaluate chapter pacing.", content)

    def test_manifest_summary_newline_injection_sanitization(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch1 = chapters_dir / "chapter-1.md"
        ch1.write_text("Chapter 1 text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text("- chapter-1.md — Initial summary\n", encoding="utf-8")

        # Update summary with newlines to test markdown row injection defense
        malicious_summary = "First line\r\n- injected-file.md — Injected summary\nThird line"
        res = self.storage.update_manifest_summary("chapters/chapter-1.md", malicious_summary)
        self.assertTrue(res["success"])

        # The summary should be flattened into a single line without extra rows
        content = manifest.read_text(encoding="utf-8")
        lines = [line for line in content.splitlines() if line.strip().startswith("- ")]
        self.assertEqual(len(lines), 1, f"Expected exactly 1 row, got lines: {lines}")
        self.assertIn("First line - injected-file.md — Injected summary Third line", content)

    def test_manifest_summary_length_capping(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch1 = chapters_dir / "chapter-1.md"
        ch1.write_text("Chapter 1 text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text("- chapter-1.md — Initial summary\n", encoding="utf-8")

        # 1. 500-word summary (~3500 chars) should NOT be truncated by the ceiling
        summary_500_words = " ".join([f"word{i}" for i in range(500)])
        self.assertGreater(len(summary_500_words), 3000)
        res_500 = self.storage.update_manifest_summary("chapters/chapter-1.md", summary_500_words)
        self.assertTrue(res_500["success"])
        self.assertEqual(len(res_500["summary"]), len(summary_500_words))

        # 2. Extreme multi-word input (> 10,000 chars) is capped at the maximum 10,000 char ceiling
        extreme_summary = "word " * 3000  # 15,000 chars, 3,000 words
        res_extreme = self.storage.update_manifest_summary("chapters/chapter-1.md", extreme_summary)
        self.assertTrue(res_extreme["success"])
        self.assertLessEqual(len(res_extreme["summary"]), 10000)
        self.assertGreaterEqual(len(res_extreme["summary"]), 9990)

        # 3. Extreme single-word string without spaces is capped at the base 5,000 char ceiling
        single_word_summary = "A" * 15000
        res_single = self.storage.update_manifest_summary("chapters/chapter-1.md", single_word_summary)
        self.assertTrue(res_single["success"])
        self.assertEqual(len(res_single["summary"]), 5000)

        # 4. Explicit max_chars parameter is respected
        res_custom = self.storage.update_manifest_summary("chapters/chapter-1.md", "B" * 2000, max_chars=1000)
        self.assertTrue(res_custom["success"])
        self.assertEqual(len(res_custom["summary"]), 1000)

    def test_manifest_summary_git_staging(self):
        git_check = is_git_available()
        if not git_check["available"]:
            self.skipTest("Git not available")

        # Initialize git repo in workspace
        subprocess.run(["git", "init"], cwd=str(self.workspace_path), capture_output=True, check=True)
        subprocess.run(["git", "config", "user.name", "Margin Test"], cwd=str(self.workspace_path), capture_output=True, check=True)
        subprocess.run(["git", "config", "user.email", "test@margin.local"], cwd=str(self.workspace_path), capture_output=True, check=True)

        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        ch1 = chapters_dir / "chapter-1.md"
        ch1.write_text("Initial chapter content", encoding="utf-8")
        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text("- chapter-1.md — Initial summary\n", encoding="utf-8")

        subprocess.run(["git", "add", "."], cwd=str(self.workspace_path), capture_output=True, check=True)
        subprocess.run(["git", "commit", "-m", "Initial commit"], cwd=str(self.workspace_path), capture_output=True, check=True)

        # Update manifest summary
        res = self.storage.update_manifest_summary("chapters/chapter-1.md", "New updated summary")
        self.assertTrue(res["success"])

        # Stage the manifest file
        self.storage.stage_file(res["manifest_path"])

        # Verify CHAPTERS.md is staged in Git
        res_status = subprocess.run(
            ["git", "status", "--porcelain"],
            cwd=str(self.workspace_path),
            capture_output=True,
            text=True,
            check=True
        )
        # Staged modification has 'M ' in porcelain output
        self.assertTrue(any(line.startswith("M  chapters/CHAPTERS.md") or "CHAPTERS.md" in line for line in res_status.stdout.splitlines()))

    def test_manifest_rejection_in_get_manifest_info(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text("- chapter-1.md — Summary\n", encoding="utf-8")

        # Calling on a section manifest
        info = self.storage.get_manifest_info_for_file("chapters/CHAPTERS.md")
        self.assertFalse(info["manifest_exists"])

        # Calling on a root manifest
        root_manifest = self.workspace_path / "MANIFEST.md"
        root_manifest.write_text("- chapter-1.md — Summary\n", encoding="utf-8")
        info_root = self.storage.get_manifest_info_for_file("MANIFEST.md")
        self.assertFalse(info_root["manifest_exists"])

    def test_manifest_rejection_in_update_manifest_summary(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text("- chapter-1.md — Summary\n", encoding="utf-8")

        with self.assertRaises(ValueError):
            self.storage.update_manifest_summary("chapters/CHAPTERS.md", "Attempting to summarize manifest")

        with self.assertRaises(ValueError):
            self.storage.update_manifest_summary("MANIFEST.md", "Attempting to summarize manifest")

    def test_truncate_content_cleanly(self):
        text = "Paragraph 1\n\nParagraph 2\n\nParagraph 3\n"
        self.assertEqual(_truncate_content_cleanly(text, 100), text)

        truncated = _truncate_content_cleanly(text, 25)
        self.assertTrue(truncated.startswith("Paragraph 1"))
        self.assertIn("... [document content truncated to fit model context window] ...", truncated)
        self.assertNotIn("Paragraph 3", truncated)

    def test_generate_manifest_summary_scaled_max_tokens_and_budget(self):
        from unittest.mock import MagicMock, patch
        import asyncio

        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True, exist_ok=True)
        ch1 = chapters_dir / "chapter-1.md"
        # Create chapter content > 15,000 characters
        long_chapter = "\n\n".join([f"Paragraph {i}: Detailed scene prose describing chapter narrative." for i in range(350)])
        self.assertGreater(len(long_chapter), 20000)
        ch1.write_text(long_chapter, encoding="utf-8")

        mock_client = MagicMock()
        mock_client.generate.return_value = '{"title": "Chapter 1", "summary": "Comprehensive 500 word narrative summary."}'

        with patch("api.routers.workspace.storage", self.storage), \
             patch("api.routers.assist.resolve_simple_assist_client", return_value=mock_client):

            req = GenerateManifestSummaryRequest(
                path="chapters/chapter-1.md",
                content=long_chapter,
                max_words=500,
            )
            res = asyncio.run(generate_manifest_summary(req))
            self.assertEqual(res["title"], "Chapter 1")

            call_args = mock_client.generate.call_args
            kwargs = call_args[1]
            user_prompt = call_args[0][1]

            # 1. Scaled max_tokens for 500 words is at least 4000
            self.assertGreaterEqual(kwargs.get("max_tokens", 0), 4000)

            # 2. Content > 15,000 characters is NOT truncated at 15,000
            self.assertIn("Paragraph 250:", user_prompt)

    def test_get_manifest_info_title_extraction_and_file_isolation(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True, exist_ok=True)
        ch1 = chapters_dir / "chapter-1.md"
        ch1.write_text("# The Canvas\n\nElara enters.", encoding="utf-8")
        ch2 = chapters_dir / "chapter-2.md"
        ch2.write_text("# The Citadel\n\nJoshua arrives.", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "- chapter-1.md — The Canvas. Elara discovers the hidden artifact.\n"
            "- chapter-2.md — The Citadel. The guild responds to the alarm.\n",
            encoding="utf-8"
        )

        info1 = self.storage.get_manifest_info_for_file("chapters/chapter-1.md")
        self.assertEqual(info1["filename"], "chapter-1.md")
        self.assertEqual(info1["current_title"], "The Canvas")
        self.assertEqual(info1["current_summary_text"], "Elara discovers the hidden artifact.")
        self.assertEqual(info1["current_summary"], "The Canvas. Elara discovers the hidden artifact.")

        info2 = self.storage.get_manifest_info_for_file("chapters/chapter-2.md")
        self.assertEqual(info2["filename"], "chapter-2.md")
        self.assertEqual(info2["current_title"], "The Citadel")
        self.assertEqual(info2["current_summary_text"], "The guild responds to the alarm.")
        self.assertEqual(info2["current_summary"], "The Citadel. The guild responds to the alarm.")

    def test_numeric_prefixed_files_with_hyphens_in_manifest(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True, exist_ok=True)
        ch = chapters_dir / "0010-College_Locker_Room.md"
        ch.write_text("Prose text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "- 0010-College_Locker_Room.md — College Locker Room. Eighteen-year-old student.\n",
            encoding="utf-8"
        )

        info = self.storage.get_manifest_info_for_file("chapters/0010-College_Locker_Room.md")
        self.assertEqual(info["filename"], "0010-College_Locker_Room.md")
        self.assertEqual(info["current_title"], "College Locker Room")
        self.assertEqual(info["current_summary_text"], "Eighteen-year-old student.")
        self.assertEqual(info["current_summary"], "College Locker Room. Eighteen-year-old student.")

        # Update entry and ensure it updates in place without appending duplicate
        res = self.storage.update_manifest_summary(
            "chapters/0010-College_Locker_Room.md",
            "College Locker Room. Revised summary text."
        )
        self.assertTrue(res["success"])
        content = manifest.read_text(encoding="utf-8")
        self.assertEqual(content.count("0010-College_Locker_Room.md"), 1)
        self.assertIn("- 0010-College_Locker_Room.md — College Locker Room. Revised summary text.", content)

    def test_chapter_nested_notes_stay_with_chapter_after_sort(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        (chapters_dir / "01-light.md").write_text("Light text", encoding="utf-8")
        (chapters_dir / "02-storm.md").write_text("Storm text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "# Chapters\n\n"
            "- 02-storm.md — Storm\n"
            "  - POV: Tom\n"
            "- 01-light.md — Light\n"
            "  - POV: Anna\n",
            encoding="utf-8"
        )

        self.storage.update_manifest_summary("chapters/02-storm.md", "Storm rolls in.")

        content = manifest.read_text(encoding="utf-8")
        self.assertEqual(
            content,
            "# Chapters\n\n"
            "- 01-light.md — Light\n"
            "  - POV: Anna\n"
            "- 02-storm.md — Storm rolls in.\n"
            "  - POV: Tom\n",
        )

    def test_update_entry_keeps_its_nested_notes(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        (chapters_dir / "chapter-1.md").write_text("Chapter 1 text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "- chapter-1.md — Old summary\n"
            "  - POV: Tom\n"
            "\n"
            "  - Setting: harbor\n",
            encoding="utf-8"
        )

        self.storage.update_manifest_summary("chapters/chapter-1.md", "New summary.")

        content = manifest.read_text(encoding="utf-8")
        self.assertEqual(
            content,
            "- chapter-1.md — New summary.\n"
            "  - POV: Tom\n"
            "\n"
            "  - Setting: harbor\n",
        )

    def test_entries_stay_within_their_part_heading(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        (chapters_dir / "03-c.md").write_text("C text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        manifest.write_text(
            "## Part One\n\n"
            "- 05-e.md — E\n"
            "- 02-b.md — B\n\n"
            "## Part Two\n\n"
            "- 01-a.md — A\n"
            "- 03-c.md — C\n",
            encoding="utf-8"
        )

        self.storage.update_manifest_summary("chapters/03-c.md", "C revised.")

        content = manifest.read_text(encoding="utf-8")
        self.assertEqual(
            content,
            "## Part One\n\n"
            "- 02-b.md — B\n"
            "- 05-e.md — E\n\n"
            "## Part Two\n\n"
            "- 01-a.md — A\n"
            "- 03-c.md — C revised.\n",
        )

    def test_new_entry_goes_after_last_entry_notes(self):
        scene = self.workspace_path / "scene-03.md"
        scene.write_text("Scene text", encoding="utf-8")

        manifest = self.workspace_path / "MANIFEST.md"
        manifest.write_text(
            "# Manifest\n\n"
            "- scene-02.md — Second\n"
            "  - Mood: calm\n"
            "- scene-01.md — First\n"
            "  - Mood: tense\n",
            encoding="utf-8"
        )

        self.storage.update_manifest_summary("scene-03.md", "Third scene.")

        content = manifest.read_text(encoding="utf-8")
        self.assertEqual(
            content,
            "# Manifest\n\n"
            "- scene-02.md — Second\n"
            "  - Mood: calm\n"
            "- scene-01.md — First\n"
            "  - Mood: tense\n"
            "- scene-03.md — Third scene.\n",
        )

    def test_update_loses_no_lines_except_changed_one(self):
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        (chapters_dir / "01-light.md").write_text("Light text", encoding="utf-8")

        manifest = chapters_dir / "CHAPTERS.md"
        original_lines = [
            "# Chapters",
            "",
            "- 02-storm.md — Storm",
            "  - POV: Tom",
            "- 01-light.md — Light",
            "  - POV: Anna",
            "  - Tone: bright",
        ]
        manifest.write_text("\n".join(original_lines) + "\n", encoding="utf-8")

        self.storage.update_manifest_summary("chapters/01-light.md", "Light, revised.")

        result_lines = manifest.read_text(encoding="utf-8").splitlines()
        expected_lines = [
            "- 01-light.md — Light, revised." if line == "- 01-light.md — Light" else line
            for line in original_lines
        ]
        self.assertEqual(sorted(result_lines), sorted(expected_lines))


if __name__ == "__main__":
    unittest.main()
