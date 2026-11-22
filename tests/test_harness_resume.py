import asyncio
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from api.routers import assist
from api.services.file_storage import FileStorageService


def _subseq(argv, seq):
    """True when seq appears in argv in order (not necessarily adjacent)."""
    it = iter(argv)
    return all(any(item == want for item in it) for want in seq)


class TestResumeArgv(unittest.TestCase):
    """Argv construction only — never depends on the host's harness CLIs.

    _resolve_harness_argv resolves a real executable and reads the saved
    settings, so without both patched this class passes on a machine with
    OpenCode/Claude/Codex/Agy installed and fails everywhere else, CI
    included.
    """

    def setUp(self):
        for patcher in (
            mock.patch.object(assist.harness_env, "which_harness",
                              return_value="/usr/bin/harness"),
            mock.patch.object(assist.storage, "get_settings", return_value={}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_opencode_resume_flag(self):
        argv = assist._resolve_harness_argv(
            "opencode", "do it", "/tmp/w", mode="edit", resume_id="ses_abc")
        self.assertTrue(_subseq(argv, ["run", "--session", "ses_abc"]))
        self.assertEqual(argv.stdin_data, b"do it")

    def test_opencode_fresh_has_no_resume(self):
        argv = assist._resolve_harness_argv("opencode", "do it", "/tmp/w")
        self.assertNotIn("--session", argv)

    def test_claude_resume_flag(self):
        argv = assist._resolve_harness_argv(
            "claude-code", "do it", "/tmp/w", mode="chat", resume_id="sid-1")
        self.assertTrue(_subseq(argv, ["--resume", "sid-1"]))
        # -p with no positional: the prompt comes from stdin
        self.assertEqual(argv[-1], "-p")
        self.assertEqual(argv.stdin_data, b"do it")

    def test_codex_resume_subcommand(self):
        argv = assist._resolve_harness_argv(
            "codex", "do it", "/tmp/w", mode="edit", resume_id="tid-1")
        self.assertTrue(_subseq(argv, ["exec", "resume", "tid-1"]))
        self.assertEqual(argv[-1], "-")
        self.assertEqual(argv.stdin_data, b"do it")

    def test_agy_resume_flag_before_print(self):
        argv = assist._resolve_harness_argv(
            "agy", "do it", "/tmp/w", mode="edit", resume_id="cid-1")
        self.assertTrue(_subseq(argv, ["--conversation", "cid-1"]))
        # agy's --print swallows the next arg, so it stays last (with an empty value)
        self.assertEqual(argv[-4:], ["--input-format", "stream-json", "--print", ""])
        self.assertIn("--output-format", argv)  # stream-json input requires it
        self.assertEqual(json.loads(argv.stdin_data.decode("utf-8")),
                         {"event": "user", "message": {"content": "do it"}})


class TestPromptNeverInArgv(unittest.TestCase):
    """Regression: the prompt went in argv, and on Windows a command line over 32,767
    chars fails with WinError 206 "The filename or extension is too long"."""

    HARNESSES = ("opencode", "claude-code", "codex", "agy")

    def setUp(self):
        for patcher in (
            mock.patch.object(assist.harness_env, "which_harness",
                              return_value="/usr/bin/harness"),
            mock.patch.object(assist.storage, "get_settings", return_value={}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_long_prompt_keeps_command_line_short(self):
        prompt = "--- MARGIN DIRECTIVE ---\n" + ("Chapter text. " * 5000) + "\nsmart “quotes” é"
        self.assertGreater(len(prompt), 40000)
        for harness in self.HARNESSES:
            argv = assist._resolve_harness_argv(harness, prompt, "/tmp/w", mode="review")
            self.assertLess(len(subprocess.list2cmdline(argv)), 2000, harness)
            self.assertFalse(any("Chapter text." in a for a in argv), harness)

    def test_stdin_round_trips_prompt(self):
        prompt = "--- MARGIN ---\nline two\n“é”"
        for harness in self.HARNESSES:
            data = assist._resolve_harness_argv(harness, prompt, "/tmp/w").stdin_data.decode("utf-8")
            if harness == "agy":
                self.assertEqual(data.count("\n"), 1)  # exactly one NDJSON turn
                data = json.loads(data)["message"]["content"]
            self.assertEqual(data, prompt, harness)


class TestRunHarnessFeedsStdin(unittest.TestCase):

    def test_large_prompt_reaches_child_stdin(self):
        # A real child that echoes stdin's length; the prompt exceeds both the Windows
        # command-line cap and a pipe buffer, so it also guards the writer-thread deadlock.
        script = "import sys; d = sys.stdin.buffer.read(); sys.stdout.write(str(len(d)))"
        argv = assist.HarnessArgv([sys.executable, "-c", script])
        argv.stdin_data = b"x" * 200_000

        async def run():
            queue: asyncio.Queue = asyncio.Queue()
            await asyncio.wait_for(
                assist.run_harness(argv, tempfile.gettempdir(), threading.Event(), queue), timeout=30)
            out, rc = "", None
            while not queue.empty():
                kind, val = queue.get_nowait()
                if kind == "chunk":
                    out += val
                elif kind == "done":
                    rc = val
                elif kind == "error":
                    raise val
            return out, rc

        out, rc = asyncio.run(run())
        self.assertEqual(rc, 0)
        self.assertEqual(out.strip(), "200000")

    def test_unknown_harness_raises(self):
        with self.assertRaises(ValueError):
            assist._resolve_harness_argv("nope", "do it", "/tmp/w")


class TestSessionCapture(unittest.TestCase):

    def test_opencode_session_id(self):
        line = json.dumps({"type": "text", "sessionID": "ses_X",
                           "part": {"type": "text", "text": "yo"}})
        events = assist._parse_opencode_line(line)
        self.assertIn(("session", "ses_X"), events)
        self.assertIn(("chunk", "yo"), events)

    def test_claude_session_id(self):
        line = json.dumps({"type": "result", "session_id": "cl-1",
                           "usage": {}})
        events = assist._parse_claude_line(line)
        self.assertIn(("session", "cl-1"), events)

    def test_codex_thread_id(self):
        line = json.dumps({"type": "thread.started",
                           "thread_id": "tid-9"})
        events = assist._parse_codex_line(line, {})
        self.assertIn(("session", "tid-9"), events)

    def test_agy_conversation_id(self):
        events = assist._parse_agy_line(
            json.dumps({"event": "init", "conversation_id": "cid-7"}))
        self.assertIn(("session", "cid-7"), events)
        events = assist._parse_agy_line(json.dumps(
            {"event": "result",
             "result": {"conversation_id": "cid-7", "status": "SUCCESS"}}))
        self.assertIn(("session", "cid-7"), events)


class TestRunOutcome(unittest.TestCase):

    def test_write_tool_counts(self):
        self.assertTrue(assist._is_write_tool("write", "a/b.md"))
        self.assertTrue(assist._is_write_tool("replace_file_content", "/x/y.md"))
        self.assertTrue(assist._is_write_tool("edit", "CHAPTERS.md"))

    def test_reads_and_pathless_do_not_count(self):
        self.assertFalse(assist._is_write_tool("read", "a/b.md"))
        self.assertFalse(assist._is_write_tool("glob", "a/*.md"))
        self.assertFalse(assist._is_write_tool("grep", "pattern"))
        self.assertFalse(assist._is_write_tool("bash", None))
        self.assertFalse(assist._is_write_tool("mcp", None))

    def test_mutating_shell_counts_as_write(self):
        self.assertTrue(assist._is_write_tool(
            "bash", None, "rm chapters/chapter-3.md"))
        self.assertTrue(assist._is_write_tool(
            "bash", None, "git status; rm -f tmp.md"))
        self.assertTrue(assist._is_write_tool(
            "bash", None, "mv a.md b.md"))
        self.assertFalse(assist._is_write_tool(
            "bash", None, "git status; ls -la"))
        self.assertFalse(assist._is_write_tool(
            "bash", None, "echo hello"))

    def test_error_without_writes_fails(self):
        self.assertFalse(assist._harness_run_ok(True, False))

    def test_error_with_writes_succeeds(self):
        self.assertTrue(assist._harness_run_ok(True, True))

    def test_clean_run_succeeds(self):
        self.assertTrue(assist._harness_run_ok(False, False))
        self.assertTrue(assist._harness_run_ok(False, True))


class TestHarnessSessionMap(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.storage = FileStorageService(base_dir=self.tmp.name)
        # Isolate settings so load_settings() never follows the developer's
        # real linked workspace — otherwise these tests read/write it.
        self.storage.settings_path = Path(self.tmp.name) / "settings.json"
        self.storage.load_settings()

    def tearDown(self):
        self.tmp.cleanup()

    def test_round_trip(self):
        self.assertIsNone(self.storage.get_harness_session("m1", "opencode"))
        self.storage.set_harness_session("m1", "opencode", "ses_1")
        self.assertEqual(
            self.storage.get_harness_session("m1", "opencode"), "ses_1")
        # Other harnesses/sessions are independent.
        self.assertIsNone(self.storage.get_harness_session("m1", "agy"))
        self.assertIsNone(self.storage.get_harness_session("m2", "opencode"))

    def test_clear_single_harness(self):
        self.storage.set_harness_session("m1", "opencode", "ses_1")
        self.storage.set_harness_session("m1", "agy", "cid_1")
        self.storage.clear_harness_session("m1", "opencode")
        self.assertIsNone(self.storage.get_harness_session("m1", "opencode"))
        self.assertEqual(
            self.storage.get_harness_session("m1", "agy"), "cid_1")

    def test_map_file_lives_in_workspace_outputs(self):
        self.storage.set_harness_session("m1", "opencode", "ses_1")
        path = Path(self.tmp.name) / "sample-workspace" / "outputs" \
            / "harness_sessions.json"
        self.assertTrue(path.exists())


if __name__ == "__main__":
    unittest.main()
