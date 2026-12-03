# codex-app-server-mcp

Minimal, single-direction stdio MCP bridge that wraps OpenAI `codex app-server` as persistent, steerable Codex subagents for Antigravity CLI (or any MCP client).

- No background daemons, no cross-client config mutations, no extra web/VNC dependencies.
- Isolated `codex app-server` JSON-RPC client (`src/app-server-client.ts`) targeting `codex-cli 0.173.0+`.
- Native mid-flight steering (`turn/steer`), persistent standby threads, approval pass-through, and POSIX process-group cleanup on exit.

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
| `codex_spawn` | `thread/start` + `turn/start` | Start a new persistent thread (`background=true` by default) |
| `codex_status` | In-memory `item/*` cache | Non-blocking snapshot of one thread or all tracked threads |
| `codex_wait` | Awaits `turn/completed` / approval | Wait until turn settles, leaving thread on `standby` |
| `codex_send` | `turn/steer` or `turn/start` | Steer an active turn mid-flight, or send a follow-up to a standby thread |
| `codex_approve` | Approval RPC response | Respond (`accept`, `acceptForSession`, `decline`, `cancel`) to pending approvals |
| `codex_interrupt` | `turn/interrupt` | Stop an active turn cleanly while keeping the thread resumable |
| `codex_close` | `thread/archive` | Archive thread and free bridge state |

## Register in Antigravity CLI

Add to `~/.gemini/config/mcp_config.json` (global) or `<workspace>/.agents/mcp_config.json` (workspace-scoped):

```json
{
  "mcpServers": {
    "codex-subagent": {
      "command": "node",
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
- `CODEX_BRIDGE_DEBUG`: Set to `1` to mirror `codex app-server` stderr diagnostics.
