# codex-app-server-mcp

Minimal, single-direction stdio MCP bridge that wraps OpenAI `codex app-server` as persistent, steerable Codex subagents for Antigravity CLI (or any MCP client).

- **4-tool surface** modeled after GitHub Copilot CLI (`codex_spawn`, `codex_read`, `codex_send`, `codex_stop`).
- **Native custom agents, models, and reasoning effort:** loads `~/.codex/agents/*.toml` (and optional `<cwd>/.codex/agents/*.toml`), discovers live models & supported `reasoning_effort` via `model/list`, and lets omit-`agent` calls run the general Codex agent.
- **Auto-approve inside sandbox:** defaults to `approval_policy: "never"` (with automatic `accept` on any v2 approval prompt) so background subagents never silently hang.
- **Cold-restart recovery & context protection:** transparently resumes threads via `thread/resume`, uses 45s default wait timeouts to avoid MCP client timeouts, and truncates oversized outputs unless `full_message: true`.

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
