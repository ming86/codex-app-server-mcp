#!/usr/bin/env node
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadAgentProfiles, resolveAgentProfile } from "./agent-profiles.js";
import {
  CodexAppServerClient,
  isNoActiveTurnError,
  type SandboxMode,
} from "./app-server-client.js";
import { ThreadStore } from "./thread-store.js";

const store = new ThreadStore();

/** Effort labels come from each model's catalog entry and may change with the provider. */
const reasoningEffortSchema = z.string().trim().min(1).optional();

const appServer = new CodexAppServerClient({
  onNotification: (notification) => {
    store.handleNotification(notification);
  },
  onServerRequest: (request) => {
    // Prompts can request access beyond the sandbox. Resolve them without granting it.
    switch (request.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        appServer.respondToServerRequest(request.id, { decision: "decline" });
        break;
      case "item/permissions/requestApproval":
        appServer.respondToServerRequest(request.id, { permissions: {}, scope: "turn" });
        break;
      default:
        appServer.respondErrorToServerRequest(
          request.id,
          -32601,
          `Unsupported server request in codex-app-server-mcp: ${request.method}`,
        );
        return;
    }
    process.stderr.write(
      `[codex-app-server-mcp] [warn] declined unexpected ${request.method} (id=${String(request.id)})\n`,
    );
  },
  onExit: (code, signal) => {
    store.handleAppServerExit(code, signal);
  },
});

const server = new McpServer({
  name: "codex-app-server-mcp",
  version: "0.2.0",
});

/** Formats structured JSON responses for MCP tool outputs. */
function jsonResult(payload: unknown, isError = false) {
  return {
    isError,
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

/** Wraps RPC errors in a consistent structured MCP error payload with optional thread context. */
function errorResult(err: unknown, threadId?: string) {
  const message = err instanceof Error ? err.message : String(err);
  const snapshot = threadId ? store.getSnapshot(threadId) : undefined;
  return jsonResult(snapshot ? { error: message, snapshot } : { error: message }, true);
}

/** Resume persisted threads when either the bridge or its app-server child has restarted. */
async function ensureThreadLoaded(threadId: string) {
  const existing = store.get(threadId);
  if (existing && !existing.needsResume) return existing;
  const resumed = await appServer.threadResume(threadId, existing?.sandbox ?? undefined);
  return store.hydrateResumedThread(resumed);
}

// --- 1. codex_spawn ---
server.registerTool(
  "codex_spawn",
  {
    title: "Spawn Codex Subagent",
    description:
      "Start a persistent Codex subagent thread. Omit agent for general Codex. Global agents take precedence over workspace agents. Subagents run noninteractively and cannot obtain additional permissions through approval prompts. Use mode='sync' for quick tasks or mode='background' (default) for longer work, then poll/wait with codex_read.",
    inputSchema: {
      prompt: z.string().min(1).describe("Task instruction for Codex."),
      cwd: z.string().min(1).describe("Absolute working directory for the Codex thread."),
      agent: z
        .string()
        .optional()
        .describe(
          "Optional custom agent name from ~/.codex/agents/*.toml (or <cwd>/.codex/agents/*.toml). Omit for general Codex.",
        ),
      model: z
        .string()
        .optional()
        .describe("Optional model override (overrides the custom agent's model if set)."),
      reasoning_effort: reasoningEffortSchema.describe(
        "Override the agent's reasoning effort. Use a supportedReasoningEfforts value from codex_read for the selected model.",
      ),
      sandbox: z
        .enum(["read-only", "workspace-write", "danger-full-access"])
        .optional()
        .describe("Override the agent sandbox. Workspace profiles are capped at workspace-write unless explicitly overridden here. The default is workspace-write."),
      mode: z
        .enum(["background", "sync"])
        .default("background")
        .describe(
          "background (default) returns thread_id immediately; sync waits up to timeout_sec and returns the result.",
        ),
      developer_instructions: z
        .string()
        .optional()
        .describe("Optional extra role/output instructions appended after any custom agent instructions."),
      timeout_sec: z
        .number()
        .int()
        .min(5)
        .max(300)
        .default(45)
        .describe("Wait timeout in seconds when mode='sync' (keep <= 60s to avoid client timeouts)."),
    },
  },
  async ({
    prompt,
    cwd,
    agent,
    model,
    reasoning_effort,
    sandbox,
    mode,
    developer_instructions,
    timeout_sec,
  }) => {
    const resolvedCwd = resolve(cwd);
    const profile = agent ? resolveAgentProfile(agent, resolvedCwd) : undefined;

    if (agent && !profile) {
      const available = Array.from(loadAgentProfiles(resolvedCwd).values()).map((p) => p.name);
      return jsonResult(
        {
          error: `Unknown custom agent '${agent}'. Omit 'agent' for general Codex, or choose one of the available agents.`,
          availableAgents: available,
        },
        true,
      );
    }

    const effectiveModel = model ?? profile?.model;
    const effectiveEffort = reasoning_effort ?? profile?.reasoningEffort;
    const effectiveSandbox: SandboxMode = sandbox ?? profile?.sandbox ?? "workspace-write";
    const combinedInstructions = [profile?.developerInstructions, developer_instructions]
      .filter((s): s is string => Boolean(s && s.trim()))
      .join("\n\n");

    let threadId: string | undefined;
    try {
      const threadRes = await appServer.threadStart({
        cwd: resolvedCwd,
        model: effectiveModel,
        sandbox: effectiveSandbox,
        approvalPolicy: "never",
        developerInstructions: combinedInstructions || undefined,
      });
      threadId = threadRes.thread.id;

      // Register BEFORE `turn/start` so early notifications or fast completions are never dropped.
      store.registerThread({
        threadId,
        agent: profile?.name ?? null,
        cwd: threadRes.cwd ?? resolvedCwd,
        model: threadRes.model ?? effectiveModel ?? null,
        reasoningEffort: effectiveEffort ?? null,
        sandbox: effectiveSandbox,
      });

      const turnRes = await appServer.turnStart(threadId, prompt, effectiveEffort);
      const turnId = turnRes.turn.id;
      store.bindTurnId(threadId, turnId);

      if (mode === "background") {
        return jsonResult({
          threadId,
          turnId,
          agent: profile?.name ?? null,
          status: store.getSnapshot(threadId)?.status ?? "running",
          cwd: threadRes.cwd ?? resolvedCwd,
          model: threadRes.model ?? effectiveModel ?? null,
          reasoningEffort: effectiveEffort ?? null,
          sandbox: effectiveSandbox,
        });
      }

      const settled = await store.waitForTurnSettlement(threadId, timeout_sec * 1000);
      return jsonResult(settled);
    } catch (err) {
      if (threadId) {
        store.remove(threadId);
        try {
          await appServer.threadArchive(threadId);
        } catch {
          // Best-effort cleanup on failed spawn.
        }
      }
      return errorResult(err);
    }
  },
);

// --- 2. codex_read ---
server.registerTool(
  "codex_read",
  {
    title: "Read Codex Subagent Status, Result, or Capabilities",
    description:
      "Omit thread_id to list all tracked threads, available custom agents (~/.codex/agents/*.toml), and available Codex models with supported reasoning_effort levels. Provide thread_id to read a non-blocking snapshot (wait=false) or block until turn completion (wait=true). A timedOut=true response is normal for long tasks—call codex_read(wait=true) again rather than respawning.",
    inputSchema: {
      thread_id: z
        .string()
        .optional()
        .describe("Thread ID to inspect or wait on. Omit to list threads, agents, and models."),
      cwd: z
        .string()
        .optional()
        .describe("Optional workspace path when listing agents so <cwd>/.codex/agents/*.toml is included."),
      wait: z
        .boolean()
        .default(false)
        .describe("When true with thread_id, block until the active turn settles or timeout_sec elapses."),
      timeout_sec: z
        .number()
        .int()
        .min(1)
        .max(300)
        .default(45)
        .describe("Maximum seconds to wait when wait=true (keep <= 60s to avoid client timeouts)."),
      full_message: z
        .boolean()
        .default(false)
        .describe("If true, return the full untruncated latestAgentMessage."),
    },
  },
  async ({ thread_id, cwd, wait, timeout_sec, full_message }) => {
    if (!thread_id) {
      const resolvedCwd = cwd ? resolve(cwd) : undefined;
      const agents = Array.from(loadAgentProfiles(resolvedCwd).values()).map((a) => ({
        name: a.name,
        description: a.description ?? null,
        model: a.model ?? null,
        reasoningEffort: a.reasoningEffort ?? null,
        sandbox: a.sandbox ?? null,
      }));

      let availableModels: unknown[] = [];
      let modelsError: string | undefined;
      try {
        availableModels = await appServer.modelList();
      } catch (err) {
        modelsError = err instanceof Error ? err.message : String(err);
      }

      return jsonResult({
        appServerRunning: appServer.isRunning(),
        threads: store.listSnapshots(),
        availableAgents: agents,
        availableModels,
        ...(modelsError ? { modelsError } : {}),
      });
    }

    try {
      // Keep an interrupted turn's failure visible until a follow-up needs a live thread.
      if (!store.get(thread_id)) await ensureThreadLoaded(thread_id);
      if (!wait) {
        const snapshot = store.getSnapshot(thread_id, full_message);
        if (!snapshot) {
          return jsonResult({ error: `Unknown thread_id: ${thread_id}` }, true);
        }
        return jsonResult(snapshot);
      }
      const result = await store.waitForTurnSettlement(thread_id, timeout_sec * 1000, full_message);
      return jsonResult(result);
    } catch (err) {
      return errorResult(err, thread_id);
    }
  },
);

// --- 3. codex_send ---
server.registerTool(
  "codex_send",
  {
    title: "Send Follow-up or Steer Codex Subagent",
    description:
      "Send a message to an existing thread: steers mid-flight via turn/steer if running, or starts a new turn via turn/start if standby. Automatically resumes the thread via thread/resume if the MCP server was restarted.",
    inputSchema: {
      thread_id: z.string().min(1).describe("Target thread ID."),
      message: z.string().min(1).describe("Follow-up instruction or mid-flight steering message."),
      reasoning_effort: reasoningEffortSchema.describe(
        "Override reasoning effort for a new turn. Use a supportedReasoningEfforts value from codex_read for the selected model.",
      ),
      wait: z
        .boolean()
        .default(false)
        .describe("If true, wait up to timeout_sec until the turn settles after sending."),
      timeout_sec: z
        .number()
        .int()
        .min(1)
        .max(300)
        .default(45)
        .describe("Wait timeout in seconds when wait=true."),
      full_message: z
        .boolean()
        .default(false)
        .describe("If true with wait=true, return the full untruncated latestAgentMessage."),
    },
  },
  async ({ thread_id, message, reasoning_effort, wait, timeout_sec, full_message }) => {
    try {
      const thread = await ensureThreadLoaded(thread_id);
      /** Capture early notifications and restore the previous snapshot if the start fails. */
      const startNewTurn = async (): Promise<string> => {
        const rollback = store.prepareTurnStart(thread_id, reasoning_effort);
        try {
          const turnRes = await appServer.turnStart(thread_id, message, reasoning_effort);
          store.bindTurnId(thread_id, turnRes.turn.id);
          return turnRes.turn.id;
        } catch (err) {
          store.rollbackTurnStart(thread_id, rollback);
          throw err;
        }
      };

      let mode: "steer" | "new_turn";
      let turnId: string;

      if (thread.status === "running") {
        if (!thread.activeTurnId) {
          return jsonResult(
            {
              error:
                "Thread is starting a turn and does not have an active turnId yet. Retry shortly or call codex_read.",
              snapshot: store.getSnapshot(thread_id),
            },
            true,
          );
        }
        const activeTurnId = thread.activeTurnId;
        try {
          await appServer.turnSteer(thread_id, activeTurnId, message);
          mode = "steer";
          turnId = activeTurnId;
        } catch (steerErr) {
          // A timeout can follow successful delivery. Retry only a definitive rejection
          // for the turn that just settled, while the same thread is still loaded.
          const current = store.get(thread_id);
          if (
            !isNoActiveTurnError(steerErr) ||
            current?.status !== "standby" ||
            current.needsResume ||
            current.lastTurnId !== activeTurnId
          ) {
            throw steerErr;
          }
          mode = "new_turn";
          turnId = await startNewTurn();
        }
      } else {
        mode = "new_turn";
        turnId = await startNewTurn();
      }

      if (!wait) {
        return jsonResult({
          threadId: thread_id,
          turnId,
          mode,
          status: store.getSnapshot(thread_id)?.status ?? "running",
        });
      }

      const settled = await store.waitForTurnSettlement(thread_id, timeout_sec * 1000, full_message);
      return jsonResult({ mode, ...settled });
    } catch (err) {
      return errorResult(err, thread_id);
    }
  },
);

// --- 4. codex_stop ---
server.registerTool(
  "codex_stop",
  {
    title: "Interrupt or Archive Codex Subagent",
    description:
      "Interrupt an active turn (waiting briefly until standby) so the thread can be resumed later. Set archive=true to also archive and close the thread. Automatically resumes untracked threads after bridge restarts.",
    inputSchema: {
      thread_id: z.string().min(1).describe("Thread ID to interrupt or archive."),
      archive: z
        .boolean()
        .default(false)
        .describe("If false (default), only interrupts the active turn; if true, archives and closes the thread."),
    },
  },
  async ({ thread_id, archive }) => {
    try {
      let thread = store.get(thread_id);
      if (!thread || thread.needsResume) {
        try {
          thread = await ensureThreadLoaded(thread_id);
        } catch (resumeErr) {
          if (archive) {
            await appServer.threadArchive(thread_id);
            store.remove(thread_id);
            return jsonResult({ threadId: thread_id, interrupted: false, archived: true });
          }
          throw resumeErr;
        }
      }

      let interrupted = false;
      let timedOut = false;
      const activeTurnId = thread.activeTurnId;

      if (activeTurnId) {
        try {
          await appServer.turnInterrupt(thread_id, activeTurnId);
          interrupted = true;
          const settled = await store.waitForTurnSettlement(thread_id, 5000);
          timedOut = settled.timedOut;
        } catch (err) {
          if (!archive) throw err;
        }
      }

      if (archive) {
        await appServer.threadArchive(thread_id);
        store.remove(thread_id);
        return jsonResult({ threadId: thread_id, interrupted, archived: true });
      }

      return jsonResult({
        threadId: thread_id,
        turnId: activeTurnId,
        interrupted,
        timedOut,
        archived: false,
        snapshot: store.getSnapshot(thread_id),
      });
    } catch (err) {
      return errorResult(err, thread_id);
    }
  },
);

// --- Graceful shutdown & process-group cleanup ---
let exiting = false;
async function handleShutdown(reason: string): Promise<void> {
  if (exiting) return;
  exiting = true;
  process.stderr.write(`[codex-app-server-mcp] [info] shutting down (${reason})\n`);
  await appServer.shutdown();
  process.exit(0);
}

process.on("SIGINT", () => void handleShutdown("SIGINT"));
process.on("SIGTERM", () => void handleShutdown("SIGTERM"));
process.stdin.on("close", () => void handleShutdown("stdin_close"));

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[codex-app-server-mcp] [info] MCP server listening on stdio\n");
}

main().catch(async (err) => {
  process.stderr.write(
    `[codex-app-server-mcp] [error] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  await appServer.shutdown();
  process.exit(1);
});
