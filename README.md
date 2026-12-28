# codex-app-server-mcp

Minimal, single-direction stdio MCP bridge that wraps OpenAI `codex app-server` as persistent, steerable Codex subagents for Antigravity CLI (or any MCP client).

- **4-tool surface** modeled after GitHub Copilot CLI (`codex_spawn`, `codex_read`, `codex_send`, `codex_stop`).
- **Agent and model discovery.** Call `codex_read` without a thread ID to list custom agents and models. Choose a `reasoning_effort` from the model's `supportedReasoningEfforts`. The bridge passes nonempty effort labels through to Codex for validation.
- **Noninteractive execution.** The bridge sets `approvalPolicy: "never"` on start and resume. It declines unexpected command and file approvals and grants no additional permissions when Codex requests them.
- **Restart recovery.** The bridge resumes persisted threads by ID. If the app-server child exits, `codex_read` retains the last snapshot, including any interrupted turn's failure. The next follow-up resumes the thread with its known sandbox.
- **Bounded waits and messages.** Waits default to 45 seconds. If a snapshot truncates a reply, use `codex_read` with `full_message: true` to retrieve the full text.

## Agent selection and permissions

Omit `agent` for general Codex. To include profiles from `<cwd>/.codex/agents/*.toml`, call `codex_read` with `cwd` and no `thread_id`. Global profiles from `~/.codex/agents/*.toml` take precedence when names match, ignoring case. The bridge skips invalid profiles and logs a warning to stderr.

The default sandbox is `workspace-write`. Workspace profiles can narrow it to `read-only`. The bridge caps a workspace profile's `danger-full-access` setting at `workspace-write`. Global profiles may select any supported mode. An explicit `sandbox` argument to `codex_spawn` overrides the profile, including the workspace cap. Use `danger-full-access` only when you intend to disable sandbox restrictions.

## Prerequisites

- Node.js 22+
- `codex` CLI (`0.173.0+`) installed and logged in (`codex login`)

## Build

```bash
npm install
npm run build
```

## Tools

| Tool | `codex app-server` Mapping | Purpose |
| :--- | :--- | :--- |
| `codex_spawn` | `thread/start` + `turn/start` | Start general Codex or a `~/.codex/agents/*.toml` custom agent (`model`, `reasoning_effort`, `sandbox`, `mode: "background" \| "sync"`). |
| `codex_read` | Cache + `model/list` + `thread/resume` | Omit `thread_id` to list threads, available custom agents, and models; pass `thread_id` to inspect (`wait=false`) or block (`wait=true`, default 45s). |
| `codex_send` | `turn/steer` / `turn/start` / `thread/resume` | Steer an active turn mid-flight or send a follow-up to a standby thread (auto-resumes after restarts). |
| `codex_stop` | `turn/interrupt` / `thread/archive` | Interrupt an active turn (`archive=false`, default) or archive and close the thread (`archive=true`). |

If a `codex_send` steering request times out, check `codex_read` before sending the instruction again. The turn may already have received it. The bridge retries as a new turn only when Codex explicitly rejects the steer because the active turn has ended and the bridge has observed that turn settle.

## Register in Antigravity CLI

Add to `~/.gemini/config/mcp_config.json` (global) or `<workspace>/.agents/mcp_config.json` (workspace-scoped):

```json
{
  "mcpServers": {
    "codex-subagent": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/ming/GitRepos/github-ming86/codex-app-server-mcp/dist/index.js"],
      "env": {
        "CODEX_BIN": "/opt/homebrew/bin/codex"
      }
    }
  }
}
```

Then open a new `agy` session and verify with `/mcp`.

## Environment Variables

- `CODEX_BIN`: Path to the `codex` executable (defaults to `codex` on `PATH`).
- `CODEX_AGENTS_DIR`: Override directory for global custom agent `.toml` files (defaults to `~/.codex/agents`).
- `CODEX_BRIDGE_DEBUG`: Set to `1` to mirror `codex app-server` stderr diagnostics.
