"""PUT /api/workspace/files refuses to blank a non-empty file unless asked to.

Regression: a page loaded while the backend was down saved its empty,
never-loaded editor text over chapters/CHAPTERS.md on window blur.
"""
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from api.routers import workspace as workspace_router
from api.services.file_storage import BlankOverwriteRejected, FileStorageService


class TestBlankOverwrite(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.storage = FileStorageService(base_dir=self.temp_dir)
        self.storage.create_workspace(parent_path=self.temp_dir, name="novel", init_git=False)
        self.storage.workspace_dir = Path(self.temp_dir) / "novel"
        self.manifest = self.storage.workspace_dir / "chapters" / "CHAPTERS.md"
        self.manifest.write_text("- 01.md — Opening\n", encoding="utf-8")

    def tearDown(self):
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_blank_text_over_a_non_empty_file_is_refused(self):
        for blank in ("", "  \n\n"):
            with self.assertRaises(BlankOverwriteRejected):
                self.storage.update_input_file("chapters/CHAPTERS.md", blank)
        self.assertEqual(self.manifest.read_text(encoding="utf-8"), "- 01.md — Opening\n")

    def test_allow_empty_clears_the_file(self):
        self.storage.update_input_file("chapters/CHAPTERS.md", "", allow_empty=True)
        self.assertEqual(self.manifest.read_text(encoding="utf-8"), "")

    def test_blank_text_over_an_empty_file_is_fine(self):
        self.manifest.write_text("", encoding="utf-8")
        self.storage.update_input_file("chapters/CHAPTERS.md", "")
        self.assertEqual(self.manifest.read_text(encoding="utf-8"), "")

    def test_non_blank_text_still_saves(self):
        self.storage.update_input_file("chapters/CHAPTERS.md", "- 02.md — Next\n")
        self.assertEqual(self.manifest.read_text(encoding="utf-8"), "- 02.md — Next\n")

    def test_route_answers_409_and_honours_allow_empty(self):
        with patch.object(workspace_router, "storage", self.storage):
            with self.assertRaises(HTTPException) as ctx:
                workspace_router.update_input_file(
                    "chapters/CHAPTERS.md", workspace_router.UpdateFileRequest(content="")
                )
            self.assertEqual(ctx.exception.status_code, 409)
            self.assertEqual(self.manifest.read_text(encoding="utf-8"), "- 01.md — Opening\n")
            workspace_router.update_input_file(
                "chapters/CHAPTERS.md", workspace_router.UpdateFileRequest(content="", allow_empty=True)
            )
        self.assertEqual(self.manifest.read_text(encoding="utf-8"), "")


if __name__ == "__main__":
    unittest.main()
