"""Commit-message generation when a thinking model returns no text (it spent its budget thinking)."""
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

from api.routers.workspace import GenerateCommitMessageRequest, generate_commit_message
from api.services.file_storage import FileStorageService

GOOD = '{"title": "edit(ch01): sharpen the opening", "comment": "Tightens the first scene."}'


def fake_client(*replies, finish_reasons=None):
    """A client whose generate returns `replies` in turn and records what each call asked for."""
    client = MagicMock()
    client.model = "glm"
    client.last_model_used = "glm"
    client.last_usage = {"prompt_tokens": 100, "completion_tokens": 1500, "total_tokens": 1600}
    client.last_thinking_output = None
    reasons = list(finish_reasons or ["stop"] * len(replies))
    outputs = list(replies)

    def generate(*_args, **_kwargs):
        client.last_finish_reason = reasons.pop(0)
        client.last_thinking_output = "Let me think about the changes..." if not outputs[0] else None
        return outputs.pop(0)

    client.generate.side_effect = generate
    return client


class EmptyCommitMessageTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.storage = FileStorageService(base_dir=Path(self.temp_dir))
        self.storage.workspace_dir = Path(self.temp_dir) / "workspace"
        (self.storage.workspace_dir / "chapters").mkdir(parents=True)
        (self.storage.workspace_dir / "chapters" / "chapter-1.md").write_text("Night.", encoding="utf-8")
        self.req = GenerateCommitMessageRequest(path="chapters/chapter-1.md", base_content="Day.", current_content="Night.")

    def tearDown(self):
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    async def run_with(self, client):
        with patch("api.routers.workspace.storage", self.storage), \
             patch("api.routers.assist.resolve_simple_assist_client", return_value=client):
            return await generate_commit_message(self.req)

    async def test_asks_for_no_thinking(self):
        client = fake_client(GOOD)
        res = await self.run_with(client)
        self.assertEqual(res["title"], "edit(ch01): sharpen the opening")
        self.assertEqual(client.generate.call_args.kwargs.get("reasoning"), "off")
        self.assertEqual(res["telemetry"]["finish_reason"], "stop")

    async def test_retries_once_with_more_room_when_the_reply_is_empty(self):
        client = fake_client("", GOOD, finish_reasons=["length", "stop"])
        res = await self.run_with(client)
        self.assertEqual(res["title"], "edit(ch01): sharpen the opening")
        budgets = [c.kwargs["max_tokens"] for c in client.generate.call_args_list]
        self.assertEqual(len(budgets), 2)
        self.assertGreater(budgets[1], budgets[0])
        self.assertEqual([a["finish_reason"] for a in res["telemetry"]["attempts"]], ["length", "stop"])

    async def test_an_empty_reply_is_reported_not_replaced_by_a_placeholder(self):
        client = fake_client("", "  ", finish_reasons=["length", "length"])
        with self.assertRaises(HTTPException) as ctx:
            await self.run_with(client)
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("no text", ctx.exception.detail)
        self.assertIn("length", ctx.exception.detail)

    async def test_manifest_summaries_ask_for_no_thinking(self):
        from api.routers.workspace import GenerateManifestSummaryRequest, generate_manifest_summary
        client = fake_client('{"title": "Night", "summary": "Day turns to night."}')
        with patch("api.routers.workspace.storage", self.storage), \
             patch("api.routers.assist.resolve_simple_assist_client", return_value=client):
            await generate_manifest_summary(GenerateManifestSummaryRequest(path="chapters/chapter-1.md"))
        self.assertEqual(client.generate.call_args.kwargs.get("reasoning"), "off")


if __name__ == "__main__":
    unittest.main()
