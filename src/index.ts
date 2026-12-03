#!/usr/bin/env node
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  CodexAppServerClient,
  type ApprovalDecision,
  type ApprovalPolicy,
  type ReasoningEffort,
  type SandboxMode,
} from "./app-server-client.js";
import { ThreadStore } from "./thread-store.js";

/** Verified `codex-cli 0.173.0` v2 approval request methods expecting `{ decision }`. */
const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);

const store = new ThreadStore();

const appServer = new CodexAppServerClient({
  onNotification: (notification) => {
    store.handleNotification(notification);
  },
  onServerRequest: (request) => {
    if (APPROVAL_METHODS.has(request.method)) {
      const { attached } = store.recordApprovalRequest(request);
      if (!attached) {
        // Never leave `codex app-server` hanging when an approval targets an untracked thread.
        appServer.respondToServerRequest(request.id, { decision: "decline" });
      }
      return;
    }
    // Reject unsupported interactive server requests cleanly instead of letting Codex hang.
    appServer.respondErrorToServerRequest(
      request.id,
      -32601,
      `Unsupported server request in codex-app-server-mcp: ${request.method}`,
    );
  },
  onExit: (code, signal) => {
    store.handleAppServerExit(code, signal);
  },
});

const server = new McpServer({
  name: "codex-app-server-mcp",
  version: "0.1.0",
});

/** Helper formatting structured JSON responses for MCP tool outputs. */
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

// --- 1. codex_spawn ---
server.registerTool(
  "codex_spawn",
  {
    title: "Spawn Codex Subagent Thread",
    description:
      "Start a new persistent Codex thread via codex app-server and kick off its first turn. Returns thread_id immediately when background=true (default) so the caller can continue working.",
    inputSchema: {
      prompt: z.string().min(1).describe("Task instruction for Codex."),
      cwd: z.string().min(1).describe("Absolute working directory for the Codex thread."),
      model: z.string().optional().describe("Optional Codex model override."),
      sandbox: z
        .enum(["read-only", "workspace-write", "danger-full-access"])
        .default("workspace-write")
        .describe("Sandbox mode for the thread."),
      approval_policy: z
        .enum(["untrusted", "on-request", "never"])
        .default("on-request")
        .describe("Approval policy for shell commands and file edits."),
      effort: z
        .enum(["minimal", "low", "medium", "high", "xhigh"])
        .optional()
        .describe("Optional reasoning effort override."),
      background: z
        .boolean()
        .default(true)
        .describe("If true, return immediately with thread_id; if false, wait for turn completion."),
      timeout_sec: z
        .number()
        .int()
        .min(5)
        .max(3600)
        .default(300)
        .describe("Wait timeout in seconds when background=false."),
    },
  },
  async ({ prompt, cwd, model, sandbox, approval_policy, effort, background, timeout_sec }) => {
    const resolvedCwd = resolve(cwd);
    let threadId: string | undefined;
    try {
      const threadRes = await appServer.threadStart({
        cwd: resolvedCwd,
        model,
        sandbox: sandbox as SandboxMode,
        approvalPolicy: approval_policy as ApprovalPolicy,
      });
      threadId = threadRes.thread.id;

      // Register BEFORE `turn/start` so early notifications or fast failures are never dropped.
      store.registerThread({
        threadId,
        cwd: threadRes.cwd ?? resolvedCwd,
        model: threadRes.model ?? model ?? null,
        sandbox: sandbox as SandboxMode,
        approvalPolicy: approval_policy as ApprovalPolicy,
      });

      const turnRes = await appServer.turnStart(
        threadId,
        prompt,
        effort as ReasoningEffort | undefined,
      );
      const turnId = turnRes.turn.id;
      store.bindTurnId(threadId, turnId);

      if (background) {
        return jsonResult({
          threadId,
          turnId,
          status: store.getSnapshot(threadId)?.status ?? "running",
          cwd: threadRes.cwd ?? resolvedCwd,
          model: threadRes.model ?? model ?? null,
        });
      }

      const settled = await store.waitForTurnSettlement(threadId, timeout_sec * 1000);
      return jsonResult(settled);
    } catch (err) {
      // Clean up orphaned thread if `turnStart` failed after `threadStart` succeeded.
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

// --- 2. codex_status ---
server.registerTool(
  "codex_status",
  {
    title: "Check Codex Thread Status",
    description:
      "Non-blocking snapshot of one Codex thread (or all managed threads if thread_id is omitted), including live activity, latest assistant message, file changes, and pending approvals.",
    inputSchema: {
      thread_id: z
        .string()
        .optional()
        .describe("Thread ID to inspect. Omit to list all tracked threads."),
    },
  },
  async ({ thread_id }) => {
    if (!thread_id) {
      return jsonResult({
        appServerRunning: appServer.isRunning(),
        threads: store.listSnapshots(),
      });
    }
    const snapshot = store.getSnapshot(thread_id);
    if (!snapshot) {
      return jsonResult({ error: `Unknown thread_id: ${thread_id}` }, true);
    }
    return jsonResult(snapshot);
  },
);

// --- 3. codex_wait ---
server.registerTool(
  "codex_wait",
  {
    title: "Wait for Codex Turn Completion",
    description:
      "Block until the active turn completes, fails, is interrupted, or pauses for approval (or timeout_sec elapses). Leaves completed threads on standby for follow-up messages.",
    inputSchema: {
      thread_id: z.string().min(1).describe("Thread ID to wait on."),
      timeout_sec: z
        .number()
        .int()
        .min(1)
        .max(3600)
        .default(300)
        .describe("Maximum seconds to wait before returning current progress."),
    },
  },
  async ({ thread_id, timeout_sec }) => {
    if (!store.get(thread_id)) {
      return jsonResult({ error: `Unknown thread_id: ${thread_id}` }, true);
    }
    try {
      const result = await store.waitForTurnSettlement(thread_id, timeout_sec * 1000);
      return jsonResult(result);
    } catch (err) {
      return errorResult(err, thread_id);
    }
  },
);

// --- 4. codex_send ---
server.registerTool(
  "codex_send",
  {
    title: "Send Follow-up or Steer Active Codex Thread",
    description:
      "Send a message to an existing thread: uses turn/steer mid-flight if the thread is currently running, or starts a new turn via turn/start if the thread is on standby.",
    inputSchema: {
      thread_id: z.string().min(1).describe("Target thread ID."),
      message: z.string().min(1).describe("Follow-up instruction or mid-flight steering message."),
      effort: z
        .enum(["minimal", "low", "medium", "high", "xhigh"])
        .optional()
        .describe("Optional reasoning effort override when starting a new turn on a standby thread."),
      wait: z
        .boolean()
        .default(false)
        .describe("If true, wait until the turn settles after sending."),
      timeout_sec: z
        .number()
        .int()
        .min(1)
        .max(3600)
        .default(300)
        .describe("Wait timeout in seconds when wait=true."),
    },
  },
  async ({ thread_id, message, effort, wait, timeout_sec }) => {
    const thread = store.get(thread_id);
    if (!thread) {
      return jsonResult({ error: `Unknown thread_id: ${thread_id}` }, true);
    }
    if (thread.status === "needs_approval") {
      return jsonResult(
        {
          error:
            "Thread is paused waiting for approval. Resolve pending approvals via codex_approve first.",
          snapshot: store.getSnapshot(thread_id),
        },
        true,
      );
    }

    const startNewTurn = async (): Promise<string> => {
      const rollback = store.prepareTurnStart(thread_id);
      try {
        const turnRes = await appServer.turnStart(
          thread_id,
          message,
          effort as ReasoningEffort | undefined,
        );
        store.bindTurnId(thread_id, turnRes.turn.id);
        return turnRes.turn.id;
      } catch (err) {
        store.rollbackTurnStart(thread_id, rollback);
        throw err;
      }
    };

    try {
      let mode: "steer" | "new_turn";
      let turnId: string;

      if (thread.status === "running" && thread.activeTurnId) {
        const activeTurnId = thread.activeTurnId;
        try {
          await appServer.turnSteer(thread_id, activeTurnId, message);
          mode = "steer";
          turnId = activeTurnId;
        } catch (steerErr) {
          // If the active turn finished just before `turn/steer` arrived, fall back to a new turn.
          const refreshed = store.get(thread_id);
          if (refreshed && refreshed.status === "standby") {
            mode = "new_turn";
            turnId = await startNewTurn();
          } else {
            throw steerErr;
          }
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

      const settled = await store.waitForTurnSettlement(thread_id, timeout_sec * 1000);
      return jsonResult({ mode, ...settled });
    } catch (err) {
      return errorResult(err, thread_id);
    }
  },
);

// --- 5. codex_approve ---
server.registerTool(
  "codex_approve",
  {
    title: "Respond to Pending Codex Approval",
    description:
      "Approve or decline a pending shell command or file edit approval surfaced by codex_status / codex_wait.",
    inputSchema: {
      thread_id: z.string().min(1).describe("Thread ID with the pending approval."),
      request_id: z
        .union([z.number(), z.string()])
        .describe("Exact requestId from pendingApprovals."),
      decision: z
        .enum(["accept", "acceptForSession", "decline", "cancel"])
        .describe("Decision sent back to codex app-server."),
    },
  },
  async ({ thread_id, request_id, decision }) => {
    const resolved = store.resolveApproval(thread_id, request_id);
    if (!resolved) {
      return jsonResult(
        { error: `No pending approval ${String(request_id)} found for thread ${thread_id}` },
        true,
      );
    }
    try {
      appServer.respondToServerRequest(resolved.requestId, {
        decision: decision as ApprovalDecision,
      });
      return jsonResult({
        threadId: thread_id,
        requestId: resolved.requestId,
        decision,
        snapshot: store.getSnapshot(thread_id),
      });
    } catch (err) {
      return errorResult(err, thread_id);
    }
  },
);

// --- 6. codex_interrupt ---
server.registerTool(
  "codex_interrupt",
  {
    title: "Interrupt Active Codex Turn",
    description:
      "Stop a runaway turn cleanly via turn/interrupt and wait briefly for it to settle back to standby.",
    inputSchema: {
      thread_id: z.string().min(1).describe("Thread ID to interrupt."),
    },
  },
  async ({ thread_id }) => {
    const thread = store.get(thread_id);
    if (!thread) {
      return jsonResult({ error: `Unknown thread_id: ${thread_id}` }, true);
    }
    const activeTurnId = thread.activeTurnId;
    if (!activeTurnId) {
      return jsonResult({
        threadId: thread_id,
        interrupted: false,
        reason: "No active turn to interrupt.",
        snapshot: store.getSnapshot(thread_id),
      });
    }
    try {
      await appServer.turnInterrupt(thread_id, activeTurnId);
      const settled = await store.waitForTurnSettlement(thread_id, 5000);
      return jsonResult({
        threadId: thread_id,
        turnId: activeTurnId,
        interrupted: true,
        ...settled,
      });
    } catch (err) {
      return errorResult(err, thread_id);
    }
  },
);

// --- 7. codex_close ---
server.registerTool(
  "codex_close",
  {
    title: "Archive and Close Codex Thread",
    description:
      "Archive a finished thread in codex app-server and clear its in-memory bridge state.",
    inputSchema: {
      thread_id: z.string().min(1).describe("Thread ID to archive and close."),
    },
  },
  async ({ thread_id }) => {
    const thread = store.get(thread_id);
    if (!thread) {
      return jsonResult({ error: `Unknown thread_id: ${thread_id}` }, true);
    }
    try {
      if (thread.activeTurnId) {
        try {
          await appServer.turnInterrupt(thread_id, thread.activeTurnId);
        } catch {
          // Proceed with archiving even if the turn already settled.
        }
      }
      await appServer.threadArchive(thread_id);
      store.remove(thread_id);
      return jsonResult({ threadId: thread_id, closed: true });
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
