# codex-app-server-mcp

Minimal, single-direction stdio MCP bridge that wraps OpenAI `codex app-server` as persistent, steerable Codex subagents for Antigravity CLI, Claude Code, or any MCP client.

- **4-tool surface** modeled after GitHub Copilot CLI (`codex_spawn`, `codex_read`, `codex_send`, `codex_stop`).
- **Agent and model discovery.** Call `codex_read` without a thread ID to list custom agents and models. Choose a `reasoning_effort` from the model's `supportedReasoningEfforts`. The bridge passes nonempty effort labels through to Codex for validation.
- **Noninteractive execution.** The bridge sets `approvalPolicy: "never"` on start and resume. It declines unexpected command and file approvals and grants no additional permissions when Codex requests them.
- **Restart recovery.** The bridge resumes persisted threads by ID. If the app-server child exits, `codex_read` retains the last snapshot, including any interrupted turn's failure. The next follow-up resumes the thread with its known sandbox.
- **Bounded waits and messages.** Waits default to 45 seconds. If a snapshot truncates a reply, use `codex_read` with `full_message: true` to retrieve the full text.

## Agent selection and permissions

Omit `agent` for general Codex. To include profiles from `<cwd>/.codex/agents/*.toml`, call `codex_read` with `cwd` and no `thread_id`. Global profiles from `~/.codex/agents/*.toml` take precedence when names match, ignoring case. The bridge skips invalid profiles and logs a warning to stderr.

The default sandbox is `workspace-write`. Workspace profiles can narrow it to `read-only`. The bridge caps a workspace profile's `danger-full-access` setting at `workspace-write`. Global profiles may select any supported mode. An explicit `sandbox` argument to `codex_spawn` overrides the profile, including the workspace cap. Use `danger-full-access` only when you intend to disable sandbox restrictions.

## Prerequisites

- Node.js 22+ with npm and npx
- Git
- `codex` CLI (`0.173.0+`) installed and logged in (`codex login`)

The MCP client needs access to `npx`, `node`, `git`, and `codex`. Set `CODEX_BIN` if Codex is outside the server's `PATH`. For this private repository, make sure Git can read [ming86/codex-app-server-mcp](https://github.com/ming86/codex-app-server-mcp) without an interactive login in the client's environment.

## Register in Antigravity CLI

Run this command to add or update the server globally. When updating, `agy mcp add` replaces the entry's environment variables. Repeat `--env` before `codex-subagent` for each value you want to keep, such as `CODEX_BIN`.

```sh
agy mcp add codex-subagent -- npx -y --allow-git=root github:ming86/codex-app-server-mcp
```

**macOS with Homebrew.** If Antigravity reports that `npx` is missing even though it works in your terminal, Antigravity may have a different `PATH`. For Homebrew installed under `/opt/homebrew`, use this command instead. The absolute path lets Antigravity launch `npx`. The server's `PATH` lets `/usr/bin/env` find `node` and makes `git` and `codex` available.

```sh
agy mcp add \
  --env "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  codex-subagent -- \
  /opt/homebrew/bin/npx -y --allow-git=root github:ming86/codex-app-server-mcp
```

Run `agy mcp list` to confirm registration. Open a new `agy` session and run `/mcp` to verify that all four tools are available.

When Antigravity starts the server, `npx` fetches the bridge from GitHub, builds it on installation, and runs it over stdio. The `--allow-git=root` flag lets npm 12 fetch the bridge from Git while keeping Git dependencies disabled for nested packages.

### Manual JSON alternative

For manual setup, add this entry to `~/.gemini/config/mcp_config.json` for global use or `<workspace>/.agents/mcp_config.json` for one workspace.

```json
{
  "mcpServers": {
    "codex-subagent": {
      "command": "npx",
      "args": ["-y", "--allow-git=root", "github:ming86/codex-app-server-mcp"]
    }
  }
}
```

For the Homebrew setup above, use the following object as the value of `codex-subagent`. Keep any other environment variables you need in `env`.

```json
{
  "command": "/opt/homebrew/bin/npx",
  "args": ["-y", "--allow-git=root", "github:ming86/codex-app-server-mcp"],
  "env": {
    "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  }
}
```

## Register in Claude Code

Use `--scope user` to make the bridge available across all your Claude Code projects.

```sh
claude mcp add --scope user --transport stdio codex-subagent -- npx -y --allow-git=root github:ming86/codex-app-server-mcp
```

**macOS with Homebrew.** If Claude Code's `PATH` omits `/opt/homebrew/bin`, use this command instead. The absolute path starts `npx`, and the server's `PATH` lets it find `node`, `git`, and `codex`.

```sh
claude mcp add \
  --scope user \
  --env "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  --transport stdio codex-subagent -- \
  /opt/homebrew/bin/npx -y --allow-git=root github:ming86/codex-app-server-mcp
```

Run `claude mcp get codex-subagent` to check the connection. Open a new Claude Code session and run `/mcp` to verify that all four tools are available. To test the bridge, ask Claude to call `codex_read` without a `thread_id` to list custom agents and models.

## Local development

In a local checkout, run `npm ci` to install dependencies and build `dist/` through the `prepare` hook. Run `npm start` to launch that build. After editing TypeScript, run `npm run build` once or `npm run dev` to rebuild on changes.

## Tools

| Tool | `codex app-server` Mapping | Purpose |
| :--- | :--- | :--- |
| `codex_spawn` | `thread/start` + `turn/start` | Start general Codex or a `~/.codex/agents/*.toml` custom agent (`model`, `reasoning_effort`, `sandbox`, `mode: "background" \| "sync"`). |
| `codex_read` | Cache + `model/list` + `thread/resume` | Omit `thread_id` to list threads, available custom agents, and models; pass `thread_id` to inspect (`wait=false`) or block (`wait=true`, default 45s). |
| `codex_send` | `turn/steer` / `turn/start` / `thread/resume` | Steer an active turn mid-flight or send a follow-up to a standby thread (auto-resumes after restarts). |
| `codex_stop` | `turn/interrupt` / `thread/archive` | Interrupt an active turn (`archive=false`, default) or archive and close the thread (`archive=true`). |

If a `codex_send` steering request times out, check `codex_read` before sending the instruction again. The turn may already have received it. The bridge retries as a new turn only when Codex explicitly rejects the steer because the active turn has ended and the bridge has observed that turn settle.

## Environment Variables

- `CODEX_BIN`: Path to the `codex` executable (defaults to `codex` on `PATH`).
- `CODEX_AGENTS_DIR`: Override directory for global custom agent `.toml` files (defaults to `~/.codex/agents`).
- `CODEX_BRIDGE_DEBUG`: Set to `1` to mirror `codex app-server` stderr diagnostics.
