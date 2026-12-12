"""The harness command line as telemetry shows it: paths and flag values in full."""
import unittest

from api.services.harness_turn import command_for_log, LOGGED_ARG_LIMIT


class CommandForLogTest(unittest.TestCase):
    def test_long_paths_and_flag_values_are_shown_in_full(self):
        cfg = r"C:\Users\someone\AppData\Local\Temp\margin_mcp\margin_nsfw_bridge_rev_20261209_abcdef.json"
        tools = "mcp__margin-nsfw-bridge__margin_search,mcp__margin-nsfw-bridge__margin_manifest,Read,Grep,Glob"
        line = command_for_log(["claude", "-p", "--mcp-config", cfg, "--allowedTools", tools])
        self.assertEqual(line, f"claude -p --mcp-config {cfg} --allowedTools {tools}")
        self.assertNotIn("…", line)

    def test_arguments_with_spaces_are_quoted(self):
        line = command_for_log(["claude", "--add-dir", r"C:\My Stories\Book One", ""])
        self.assertEqual(line, 'claude --add-dir "C:\\My Stories\\Book One" ""')

    def test_only_long_text_is_shortened(self):
        prompt = "Line one of a prompt\nline two"
        line = command_for_log(["codex", "exec", prompt])
        self.assertEqual(line, 'codex exec "Line one of a prompt… (+9 characters)"')
        huge = "x" * (LOGGED_ARG_LIMIT + 50)
        shown = command_for_log(["tool", huge])
        self.assertTrue(shown.startswith('tool "' + "x" * LOGGED_ARG_LIMIT + "…"))
        self.assertIn("(+50 characters)", shown)


if __name__ == "__main__":
    unittest.main()
