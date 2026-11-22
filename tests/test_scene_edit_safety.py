import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import margin_mcp_server as mms

SETTINGS = {
    "nsfw_mcp_enabled": True,
    "endpoints": {"e": {"url": "http://localhost:1/v1", "model": "m"}},
    "active_endpoint": "e",
}
P1 = "The first paragraph opens the chapter with some words."
P2 = "The second paragraph is the one that will be revised."
P3 = "The third paragraph closes the chapter with more words."
DOC = f"{P1}\n\n{P2}\n\n{P3}\n"


class SceneEditSafetyBase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        (self.tmp / "chapters").mkdir()
        self.path = self.tmp / "chapters" / "01.md"
        self.path.write_bytes(DOC.encode("utf-8"))
        self.before = self.path.read_bytes()
        for target, val in (
            ("get_margin_settings", SETTINGS),
            ("get_workspace_dir", self.tmp),
            ("log_mcp_delegation_event", None),
        ):
            p = patch.object(mms, target, return_value=val)
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_edit(self, reply, anchor=P2[:20], **kw):
        with patch.object(mms, "call_llm", return_value=reply) as m:
            res = mms.margin_edit_scene("chapters/01.md", anchor, "revise", **kw)
        return res, m

    def run_draft(self, reply, anchor="END"):
        with patch.object(mms, "call_llm", return_value=reply) as m:
            res = mms.margin_draft_scene("chapters/01.md", anchor, "beats")
        return res, m

    def assertUnchanged(self, res):
        self.assertTrue(res.startswith("Error"), res)
        self.assertEqual(self.path.read_bytes(), self.before)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["01.md"])


class RefusalTests(SceneEditSafetyBase):
    def test_blank_windowed_edit(self):
        res, _ = self.run_edit("  \n")
        self.assertUnchanged(res)
        self.assertIn("Nothing was changed", res)

    def test_blank_after_fence_stripping(self):
        res, _ = self.run_edit("```\n\n```")
        self.assertUnchanged(res)

    def test_blank_full_document_edit(self):
        res, _ = self.run_edit("", anchor="FULL_DOCUMENT")
        self.assertUnchanged(res)

    def test_blank_draft(self):
        res, _ = self.run_draft("```markdown\n \n```")
        self.assertUnchanged(res)

    def test_edit_anchor_not_found(self):
        res, m = self.run_edit("whole new text", anchor="zzz no such passage qqq")
        self.assertUnchanged(res)
        self.assertIn("anchor", res)
        self.assertIn("FULL_DOCUMENT", res)
        m.assert_not_called()

    def test_draft_anchor_not_found_and_empty(self):
        for anchor in ("zzz no such passage qqq", ""):
            res, m = self.run_draft("new scene", anchor=anchor)
            self.assertUnchanged(res)
            self.assertIn("END", res)
            m.assert_not_called()

    def test_full_document_short_reply_refused(self):
        res, _ = self.run_edit("Too short.", anchor="FULL_DOCUMENT")
        self.assertUnchanged(res)
        self.assertIn("section", res)

    def test_full_document_max_tokens(self):
        _, m = self.run_edit(DOC, anchor="FULL_DOCUMENT")
        self.assertEqual(m.call_args.kwargs["max_tokens"], 4000)
        self.assertTrue(m.call_args.kwargs["require_complete"])

    def test_cut_off_reply_error_leaves_file(self):
        with patch.object(mms, "call_llm", side_effect=RuntimeError("cut off")):
            self.assertUnchanged(mms.margin_edit_scene("chapters/01.md", P2[:20], "x"))
            self.assertUnchanged(mms.margin_draft_scene("chapters/01.md", "END", "x"))

    def test_file_changed_meanwhile(self):
        def fake(messages, **kw):
            self.path.write_bytes(b"edited by someone else\n")
            return "Replacement paragraph that is long enough."

        self.before = b"edited by someone else\n"
        with patch.object(mms, "call_llm", side_effect=fake):
            res = mms.margin_edit_scene("chapters/01.md", P2[:20], "x")
        self.assertUnchanged(res)
        self.assertIn("changed", res)


class GoodWriteTests(SceneEditSafetyBase):
    def test_windowed_edit(self):
        res, m = self.run_edit("A brand new second paragraph.")
        self.assertIn("Successfully updated", res)
        data = self.path.read_bytes()
        self.assertNotIn(b"\r", data)
        text = data.decode("utf-8")
        self.assertIn("A brand new second paragraph.", text)
        self.assertTrue(text.startswith(P1) and P3 in text)
        self.assertTrue(m.call_args.kwargs["require_complete"])
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["01.md"])

    def test_full_document_edit(self):
        new = DOC.replace("revised", "rewritten")
        res, _ = self.run_edit("```markdown\n" + new + "```", anchor="FULL_DOCUMENT")
        self.assertIn("Successfully updated", res)
        data = self.path.read_bytes()
        self.assertNotIn(b"\r", data)
        self.assertEqual(data.decode("utf-8"), new)

    def test_end_draft(self):
        res, m = self.run_draft("  A newly drafted scene.  ")
        self.assertIn("Successfully drafted", res)
        data = self.path.read_bytes()
        self.assertNotIn(b"\r", data)
        self.assertEqual(data.decode("utf-8"), DOC + "\n\nA newly drafted scene.\n")
        self.assertTrue(m.call_args.kwargs["require_complete"])


class FinishReasonTests(unittest.TestCase):
    def fake_response(self, finish_reason):
        body = {"choices": [{"message": {"content": "partial"}, "finish_reason": finish_reason}]}
        resp = MagicMock()
        resp.read.return_value = json.dumps(body).encode("utf-8")
        resp.__enter__.return_value = resp
        return resp

    def call(self, finish_reason, **kw):
        with patch.object(mms, "get_margin_settings", return_value=SETTINGS), \
             patch.object(mms, "log_mcp_delegation_event"), \
             patch("urllib.request.urlopen", return_value=self.fake_response(finish_reason)):
            return mms.call_llm([{"role": "user", "content": "hi"}], **kw)

    def test_length_raises_when_required(self):
        with self.assertRaises(RuntimeError) as cm:
            self.call("length", require_complete=True)
        self.assertIn("cut off", str(cm.exception))

    def test_length_allowed_by_default(self):
        self.assertEqual(self.call("length"), "partial")

    def test_stop_passes_when_required(self):
        self.assertEqual(self.call("stop", require_complete=True), "partial")


if __name__ == "__main__":
    unittest.main()
