"""Central registry of supported agent-harness CLIs.

Both `api/routers/assist.py` (execution) and `api/routers/harnesses.py`
(discovery) import from here — descriptors live in exactly one place.
"""

from typing import Dict, List, Optional, TypedDict


class HarnessDescriptor(TypedDict, total=False):
    name: str
    command: str
    version_args: List[str]
    models_args: List[str]
    static_models: List[str]
    subcommand: str
    workspace_flag: str
    # The prompt always goes on stdin, never argv: Windows caps a command line at
    # 32,767 chars (WinError 206 "The filename or extension is too long"), and review
    # / revision prompts with chapter text exceed it. prompt_args come last in argv
    # and tell the CLI to read stdin; prompt_stdin is how the prompt is encoded
    # ("text" = raw UTF-8, "agy_stream_json" = one agy stream-json user message).
    prompt_args: List[str]
    prompt_stdin: str
    model_flag: str
    cwd_flag: str
    agent_flag: str
    mode_agents: dict
    extra_args: List[str]
    # Used instead of extra_args for a call that only replies, so that the CLI itself refuses file edits
    read_only_args: List[str]
    # Resume: continue a previous conversation instead of starting cold.
    # Most CLIs take a flag (opencode --session, claude --resume,
    # agy --conversation); codex takes a subcommand (exec resume <id>).
    # Verified by spike 2026-09-07: opencode + agy resumed end-to-end
    # (same session id, follow-up knew prior files); claude/codex auth
    # was unavailable in this environment so their resume shape follows
    # official docs and is untested live.
    resume_flag: str
    resume_subcommand: str
    # Optional flag to fork an existing session instead of appending to it (e.g. claude --fork-session)
    fork_flag: str
    # Stream format: which line parser normalizes this CLI's stdout into
    # queue items (chunk/thinking/tool/usage/error_text). "text" = raw
    # human output, no structured events. format_args enables the stream.
    stream: str
    format_args: List[str]
    # How the ephemeral MCP bridge reaches the CLI. Only claude takes a config file
    # flag; codex exec rejects unknown flags and opencode run has none, per their docs
    # (2026-11-01). "codex_overrides" = -c mcp_servers.<name>.* overrides,
    # "opencode_env" = OPENCODE_CONFIG_CONTENT inline config. agy reads .agents/.
    mcp_config_flag: str
    mcp_transport: str
    # Flag that pre-approves the bridge's tools for CLIs that prompt per MCP tool
    mcp_allow_flag: str
    # Extra env for runs with the bridge active (see claude-code)
    mcp_env: Dict[str, str]
    context_window: int


HARNESS_DESCRIPTORS: Dict[str, HarnessDescriptor] = {
    "opencode": {
        "name": "OpenCode",
        "command": "opencode",
        "version_args": ["--version"],
        "models_args": ["models"],
        "subcommand": "run",
        # --dir pins the project root: `run` otherwise resolves it
        # itself (and created files outside the workspace).
        "workspace_flag": "--dir",
        "model_flag": "-m",
        # Margin chat → plan (read-only), Margin edit → build (edits files).
        "agent_flag": "--agent",
        "mode_agents": {"chat": "plan", "edit": "build"},
        # Structured stdout: `run --format json` emits raw JSON events
        # (text/reasoning/tool_use/step_finish).
        "stream": "opencode",
        "format_args": ["--format", "json"],
        # Non-interactive `run` auto-rejects every permission.asked event
        # (bash/edit) unless --auto is passed — stdin carries only the prompt
        # and then closes, so nothing can ever be approved. Explicit deny rules still hold.
        "extra_args": ["--auto"],
        # `run` with no message appends piped stdin as the message (per its source;
        # not verified live, opencode was not installed 2026-11-12).
        "prompt_stdin": "text",
        # Every `run --format json` event carries a top-level sessionID;
        # `run --session <id>` continues it with full context.
        "resume_flag": "--session",
        "mcp_transport": "opencode_env",
        "context_window": 200000,
    },
    "claude-code": {
        "name": "Claude Code",
        "command": "claude",
        "version_args": ["--version"],
        "models_args": [],
        "static_models": [
            "claude-fable-5-1",
            "claude-opus-5",
            "claude-opus-5-5",
            "claude-sonnet-5",
            "claude-haiku-4-5-20251001",
        ],
        # -p with no positional reads the prompt from stdin, so a prompt that starts
        # with "-" is never parsed as an option. Verified 2026-11-12.
        "prompt_args": ["-p"],
        "prompt_stdin": "text",
        "model_flag": "--model",
        # JSONL events: assistant frames carry text/thinking/tool_use blocks,
        # the result frame carries final usage. stream-json with -p requires
        # --verbose or the CLI refuses. Verified against 2.1.236.
        "stream": "claude",
        "format_args": ["--output-format", "stream-json", "--verbose"],
        # Headless default permission mode denies Edit/Write outright;
        # acceptEdits auto-approves file edits under the run cwd.
        "extra_args": ["--permission-mode", "acceptEdits"],
        "read_only_args": ["--permission-mode", "default"],
        # session_id arrives in init + result frames; -p --resume <id>
        # continues with full history including tool calls/results.
        "resume_flag": "--resume",
        "fork_flag": "--fork-session",
        "mcp_config_flag": "--mcp-config",
        # -p has no one to approve an MCP tool prompt, so unlisted bridge tools are denied
        # (acceptEdits covers file edits only). Verified 2026-11-03 (2.1.316).
        "mcp_allow_flag": "--allowedTools",
        # Claude Code defers MCP tools behind ToolSearch once tool definitions get large,
        # so the model sees only bridge tool names and works around them with Read/Edit.
        # Verified 2026-11-02 (2.1.316): 21 bridge tools deferred by default, none with this.
        "mcp_env": {"ENABLE_TOOL_SEARCH": "false"},
        "context_window": 200000,
    },
    "codex": {
        "name": "Codex",
        "command": "codex",
        "version_args": ["--version"],
        "models_args": [],
        # Codex offers no list-models command: built-in list, updated
        # with Margin releases. Custom IDs always typeable in Settings.
        "static_models": [
            "gpt-6-astra",
            "gpt-6-sol",
            "gpt-6-luna",
        ],
        "subcommand": "exec",
        "workspace_flag": "-C",
        "model_flag": "-m",
        # JSONL ThreadEvents: agent_message/reasoning items,
        # turn.completed usage, error/turn.failed messages.
        "stream": "codex",
        "format_args": ["--json"],
        # exec's default sandbox is read-only; workspace-write is the
        # documented non-interactive mode that allows file edits.
        "extra_args": ["-s", "workspace-write"],
        "read_only_args": ["-s", "read-only"],
        # A "-" prompt makes exec (and exec resume) read it from stdin, per the docs
        # (not verified live, codex was not installed 2026-11-12).
        "prompt_args": ["-"],
        "prompt_stdin": "text",
        # thread_id arrives in the thread.started event; exec resume <id>
        # reopens with full conversational context (reads, tools, reasoning).
        "resume_subcommand": "resume",
        "mcp_transport": "codex_overrides",
        "context_window": 200000,
    },
    "agy": {
        "name": "Antigravity",
        "command": "agy",
        "version_args": ["--version"],
        "models_args": ["models"],
        "workspace_flag": "--add-dir",
        # --print requires a value but plain text mode never reads stdin; stream-json
        # input reads one NDJSON message per line and runs a turn for each, so the
        # prompt goes as a single {"event":"user","message":{"content":...}} line.
        # Needs --output-format stream-json (format_args). Verified 2026-11-12.
        "prompt_args": ["--input-format", "stream-json", "--print", ""],
        "prompt_stdin": "agy_stream_json",
        "model_flag": "--model",
        # Headless print mode auto-denies permission prompts; accept-edits
        # alone is NOT enough — write_file is still denied and edits either
        # fail or get parked in ~/.gemini/antigravity-cli/scratch. Verified:
        # skip-permissions + an ABSOLUTE --add-dir is what makes agy edit the
        # workspace in place (the router resolves the workspace to absolute).
        "extra_args": ["--mode", "accept-edits", "--dangerously-skip-permissions"],
        # stream-json: step_update frames stream text deltas and tool steps;
        # the result frame carries usage. NOTE: --print takes a value, so all
        # flags must precede it (prompt_args come last in argv).
        "stream": "agy",
        "format_args": ["--output-format", "stream-json"],
        # conversation_id arrives in init + result frames; --print
        # --conversation <id> resumes with prior context, no re-reads.
        "resume_flag": "--conversation",
        "context_window": 1048576,
    },
}


def get_descriptor(harness_id: str) -> Optional[HarnessDescriptor]:
    return HARNESS_DESCRIPTORS.get(harness_id)
