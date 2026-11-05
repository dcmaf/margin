import unittest
from unittest.mock import MagicMock, patch
import tempfile
import shutil
from pathlib import Path

from api.services.file_storage import FileStorageService
from api.routers.workspace import (
    generate_commit_message,
    GenerateCommitMessageRequest,
    generate_manifest_summary,
    GenerateManifestSummaryRequest,
)
from api.routers.assist import _log_simple_assist


class TestTelemetryCapture(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.workspace_path = Path(self.temp_dir) / "workspace"
        self.workspace_path.mkdir(parents=True)
        self.storage = FileStorageService()
        self.storage.workspace_dir = self.workspace_path

        # Create sample chapter
        chapters_dir = self.workspace_path / "chapters"
        chapters_dir.mkdir(parents=True)
        self.ch1 = chapters_dir / "chapter-1.md"
        self.ch1.write_text("# The Beginning\n\nIt was a quiet night in the valley.", encoding="utf-8")

    def tearDown(self):
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    @patch("api.routers.assist.resolve_simple_assist_client")
    async def test_generate_commit_message_returns_telemetry(self, mock_resolve_client):
        mock_client = MagicMock()
        mock_client.model = "gpt-4o-mini"
        mock_client.last_model_used = "gpt-4o-mini"
        mock_client.last_usage = {
            "prompt_tokens": 150,
            "completion_tokens": 30,
            "total_tokens": 180,
        }
        mock_client.generate.return_value = '{"title": "feat(ch01): begin journey", "comment": "Add opening valley scene"}'
        mock_resolve_client.return_value = mock_client

        with patch("api.routers.workspace.storage", self.storage):
            req = GenerateCommitMessageRequest(
                path="chapters/chapter-1.md",
                base_content="",
                current_content="# The Beginning\n\nIt was a quiet night in the valley.",
            )
            res = await generate_commit_message(req)

            self.assertIn("title", res)
            self.assertIn("comment", res)
            self.assertIn("telemetry", res)

            telemetry = res["telemetry"]
            self.assertEqual(telemetry["model"], "gpt-4o-mini")
            self.assertEqual(telemetry["usage"]["total_tokens"], 180)
            self.assertIsInstance(telemetry["duration_s"], float)
            self.assertGreaterEqual(telemetry["duration_s"], 0.0)
            self.assertIn("system_prompt", telemetry)
            self.assertIn("user_prompt", telemetry)
            self.assertIn("raw_output", telemetry)

    @patch("api.routers.assist.resolve_simple_assist_client")
    async def test_generate_manifest_summary_returns_telemetry(self, mock_resolve_client):
        mock_client = MagicMock()
        mock_client.model = "claude-3-5-sonnet"
        mock_client.last_model_used = "claude-3-5-sonnet"
        mock_client.last_usage = {
            "prompt_tokens": 300,
            "completion_tokens": 60,
            "total_tokens": 360,
        }
        mock_client.generate.return_value = '{"title": "The Beginning", "summary": "Elara rests in the quiet valley before the journey begins."}'
        mock_resolve_client.return_value = mock_client

        with patch("api.routers.workspace.storage", self.storage):
            req = GenerateManifestSummaryRequest(
                path="chapters/chapter-1.md",
                content="# The Beginning\n\nIt was a quiet night in the valley.",
                max_words=50,
            )
            res = await generate_manifest_summary(req)

            self.assertIn("summary", res)
            self.assertIn("telemetry", res)

            telemetry = res["telemetry"]
            self.assertEqual(telemetry["model"], "claude-3-5-sonnet")
            self.assertEqual(telemetry["usage"]["prompt_tokens"], 300)
            self.assertEqual(telemetry["usage"]["completion_tokens"], 60)
            self.assertEqual(telemetry["usage"]["total_tokens"], 360)
            self.assertIsInstance(telemetry["duration_s"], float)
            self.assertGreaterEqual(telemetry["duration_s"], 0.0)
            self.assertIn("system_prompt", telemetry)
            self.assertIn("user_prompt", telemetry)
            self.assertIn("raw_output", telemetry)

    def test_log_simple_assist_persists_latency_and_planner_telemetry(self):
        saved_logs = []
        with patch.object(self.storage, "save_simple_ai_log", side_effect=lambda log: saved_logs.append(log)):
            with patch("api.routers.assist.storage", self.storage):
                _log_simple_assist(
                    mode="edit_write",
                    system_prompt="Generator system prompt",
                    user_prompt="Generator user prompt",
                    response="Final draft text",
                    instruction="Improve dialogue",
                    duration_s=2.45,
                    planner_duration_s=1.10,
                    writer_duration_s=1.35,
                    planner_tokens={"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150},
                    planner_model="gemini-1.5-flash",
                    model_used="claude-3-5-sonnet",
                    prompt_tokens=400,
                    completion_tokens=80,
                    total_tokens=480,
                )

        self.assertEqual(len(saved_logs), 1)
        entry = saved_logs[0]
        self.assertEqual(entry["duration_s"], 2.45)
        self.assertEqual(entry["planner_duration_s"], 1.10)
        self.assertEqual(entry["writer_duration_s"], 1.35)
        self.assertEqual(entry["planner_model"], "gemini-1.5-flash")
        self.assertEqual(entry["planner_tokens"]["total_tokens"], 150)
        self.assertEqual(entry["model_used"], "claude-3-5-sonnet")
        self.assertEqual(entry["total_tokens"], 480)
