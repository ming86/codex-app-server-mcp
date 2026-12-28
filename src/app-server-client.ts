import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** Supported sandbox modes accepted by `codex app-server` `thread/start`. */
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

/** Supported approval policies accepted by `codex app-server` `thread/start`. */
export type ApprovalPolicy = "untrusted" | "on-request" | "never";

/** Supported approval decisions returned to server-initiated approval requests. */
export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

/** Server-defined reasoning effort values returned by the model catalog. */
export type ReasoningEffort = string;

/** JSON-RPC request id type used by `codex app-server`. */
export type RpcId = number | string;

/** Structured JSON-RPC error returned by `codex app-server`. */
export class RpcError extends Error {
  /** Method associated with the failed request. */
  readonly method: string;
  /** JSON-RPC error code when the server provides one. */
  readonly code: number | undefined;
  /** Original message returned by the server. */
  readonly rpcMessage: string;
  /** Optional JSON-RPC error data returned by the server. */
  readonly data?: unknown;

  /** Preserves the app-server error details and the bridge's existing display format. */
  constructor(method: string, code: number | undefined, rpcMessage: string, data?: unknown) {
    super(`codex app-server RPC error on ${method} (${code ?? "unknown"}): ${rpcMessage}`);
    this.name = "RpcError";
    this.method = method;
    this.code = code;
    this.rpcMessage = rpcMessage;
    this.data = data;
  }
}

/** Identifies only the app-server response for a missing active `turn/steer` target. */
export function isNoActiveTurnError(error: unknown): boolean {
  return (
    error instanceof RpcError &&
    error.method === "turn/steer" &&
    error.code === -32600 &&
    error.rpcMessage === "no active turn to steer"
  );
}

/** Incoming JSON-RPC notification emitted by `codex app-server`. */
export interface AppServerNotification {
  method: string;
  params?: Record<string, unknown>;
}

/** Incoming server-initiated JSON-RPC request (for example command or file approval). */
export interface AppServerRequest {
  id: RpcId;
  method: string;
  params?: Record<string, unknown>;
}

/** Parameters for `thread/start` against `codex app-server` v2 protocol. */
export interface ThreadStartOptions {
  cwd: string;
  model?: string;
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  developerInstructions?: string;
}

/** Minimal `thread/start` response shape needed by the bridge. */
export interface ThreadStartResult {
  thread: {
    id: string;
    cwd?: string;
    model?: string | null;
  };
  model?: string;
  cwd?: string;
}

/** Minimal `thread/resume` response shape needed by the bridge. */
export interface ThreadResumeResult {
  thread: {
    id: string;
    cwd?: string;
    turns?: Array<{
      id?: string;
      status?: string;
      error?: { message?: string } | null;
      items?: Array<Record<string, unknown>>;
    }>;
  };
  model?: string;
  cwd?: string;
  sandbox?: unknown;
}

/** Minimal `turn/start` response shape needed by the bridge. */
export interface TurnStartResult {
  turn: {
    id: string;
    status?: string;
  };
}

/** Compact model catalog entry returned by `model/list`. */
export interface AvailableModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: ReasoningEffort;
  supportedReasoningEfforts: ReasoningEffort[];
}

/** Callbacks invoked by `CodexAppServerClient` for asynchronous protocol events. */
export interface AppServerEventHandlers {
  onNotification: (notification: AppServerNotification) => void;
  onServerRequest: (request: AppServerRequest) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

interface PendingRpc {
  method: string;
  timer: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000;

/**
 * Isolated JSON-RPC client owning a single long-lived `codex app-server` child process.
 *
 * Isolating wire framing, handshake, per-RPC timeouts, and process-group teardown here
 * keeps schema updates across `codex-cli` releases localized to one module.
 */
export class CodexAppServerClient {
  private readonly codexBin: string;
  private readonly rpcTimeoutMs: number;
  private readonly handlers: AppServerEventHandlers;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<RpcId, PendingRpc>();
  private shuttingDown = false;

  constructor(
    handlers: AppServerEventHandlers,
    codexBin = process.env.CODEX_BIN || "codex",
    rpcTimeoutMs = Number(process.env.CODEX_RPC_TIMEOUT_MS) || DEFAULT_RPC_TIMEOUT_MS,
  ) {
    this.handlers = handlers;
    this.codexBin = codexBin;
    this.rpcTimeoutMs = rpcTimeoutMs > 0 ? rpcTimeoutMs : DEFAULT_RPC_TIMEOUT_MS;
  }

  /** Returns true when the underlying `codex app-server` child process is alive. */
  isRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  /**
   * Ensures `codex app-server` is spawned and has completed the `initialize` -> `initialized`
   * handshake. Concurrent callers share a single startup promise.
   */
  async ensureStarted(): Promise<void> {
    if (this.shuttingDown) {
      throw new Error("codex app-server client is shutting down");
    }
    if (this.isRunning() && !this.startPromise) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.spawnAndInitialize().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  /** Starts a new persistent thread in `codex app-server`. */
  async threadStart(options: ThreadStartOptions): Promise<ThreadStartResult> {
    await this.ensureStarted();
    return (await this.request("thread/start", {
      cwd: options.cwd,
      model: options.model ?? null,
      sandbox: options.sandbox ?? "workspace-write",
      approvalPolicy: options.approvalPolicy ?? "never",
      developerInstructions: options.developerInstructions ?? null,
    })) as ThreadStartResult;
  }

  /** Resumes an existing thread, optionally restoring its known sandbox mode. */
  async threadResume(threadId: string, sandbox?: SandboxMode): Promise<ThreadResumeResult> {
    await this.ensureStarted();
    return (await this.request("thread/resume", {
      threadId,
      excludeTurns: false,
      approvalPolicy: "never",
      sandbox,
    })) as ThreadResumeResult;
  }

  /** Lists non-hidden models and their supported reasoning efforts from `codex app-server`. */
  async modelList(): Promise<AvailableModel[]> {
    await this.ensureStarted();
    const res = (await this.request("model/list", { includeHidden: false })) as {
      data?: Array<{
        id: string;
        model: string;
        displayName?: string;
        description?: string;
        isDefault?: boolean;
        defaultReasoningEffort?: ReasoningEffort;
        supportedReasoningEfforts?: Array<{ reasoningEffort: ReasoningEffort }>;
      }>;
    };

    return (res?.data ?? []).map((m) => ({
      id: m.id,
      model: m.model,
      displayName: m.displayName ?? m.model,
      description: m.description ?? "",
      isDefault: Boolean(m.isDefault),
      defaultReasoningEffort: m.defaultReasoningEffort ?? "medium",
      supportedReasoningEfforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort),
    }));
  }

  /** Starts a new asynchronous turn on an existing thread. */
  async turnStart(
    threadId: string,
    text: string,
    effort?: ReasoningEffort,
  ): Promise<TurnStartResult> {
    await this.ensureStarted();
    return (await this.request("turn/start", {
      threadId,
      input: [{ type: "text", text, text_elements: [] }],
      effort: effort ?? null,
    })) as TurnStartResult;
  }

  /**
   * Injects a follow-up message into an already running turn.
   * `expectedTurnId` is required by `codex app-server` (0.173.0+) as an active-turn precondition.
   */
  async turnSteer(threadId: string, expectedTurnId: string, text: string): Promise<void> {
    await this.ensureStarted();
    await this.request("turn/steer", {
      threadId,
      expectedTurnId,
      input: [{ type: "text", text, text_elements: [] }],
    });
  }

  /** Cancels an active turn cleanly while leaving the thread resumable. */
  async turnInterrupt(threadId: string, turnId: string): Promise<void> {
    await this.ensureStarted();
    await this.request("turn/interrupt", { threadId, turnId });
  }

  /** Archives a finished thread inside `codex app-server`. */
  async threadArchive(threadId: string): Promise<void> {
    await this.ensureStarted();
    await this.request("thread/archive", { threadId });
  }

  /** Sends a JSON-RPC response back to a server-initiated request (such as approval prompts). */
  respondToServerRequest(id: RpcId, result: Record<string, unknown>): void {
    this.sendRaw({ id, result });
  }

  /** Sends a JSON-RPC error response back to an unsupported server-initiated request. */
  respondErrorToServerRequest(id: RpcId, code: number, message: string): void {
    this.sendRaw({ id, error: { code, message } });
  }

  /**
   * Cleanly terminates the `codex app-server` child process group to prevent leaked nested
   * helper processes when the MCP server exits.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const child = this.proc;
    this.proc = null;

    this.rejectAllPending(new Error("codex app-server shutting down"));

    if (!child || child.exitCode !== null) {
      return;
    }

    await this.terminateChild(child);
  }

  // --- Internal process lifecycle and JSONL transport ---

  /** Attach the transport handlers before starting the app-server handshake. */
  private async spawnAndInitialize(): Promise<void> {
    if (this.shuttingDown) {
      throw new Error("codex app-server client is shutting down");
    }

    this.log("info", `spawning ${this.codexBin} app-server --listen stdio://`);

    const child = spawn(this.codexBin, ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group on POSIX so SIGTERM/SIGKILL reaps nested helper trees together.
      detached: process.platform !== "win32",
    });

    this.proc = child;

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (this.proc === child && line.trim()) this.handleLine(line);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        this.log("debug", `app-server stderr: ${text}`);
      }
    });

    // A broken pipe reports errors on stdin independently of the child's exit.
    child.stdin.on("error", (err) => {
      this.failChild(child, new Error(`codex app-server stdin error: ${err.message}`, { cause: err }));
    });
    child.on("error", (err) => {
      this.failChild(child, new Error(`codex app-server error: ${err.message}`, { cause: err }));
    });

    child.on("exit", (code, signal) => {
      this.log("info", `codex app-server exited (code=${code}, signal=${signal})`);
      this.failChild(
        child,
        new Error(`codex app-server exited unexpectedly (code=${code}, signal=${signal})`),
      );
    });

    try {
      await this.request("initialize", {
        clientInfo: {
          name: "codex-app-server-mcp",
          title: "Codex App-Server MCP Bridge",
          version: "0.2.0",
        },
        capabilities: {
          experimentalApi: false,
          requestAttestation: false,
        },
      });
      if (this.shuttingDown || this.proc !== child) {
        throw new Error("codex app-server client shut down during initialization");
      }
      this.notify("initialized", {});
      this.log("info", "codex app-server initialized");
    } catch (err) {
      if (this.proc === child) {
        this.proc = null;
        await this.terminateChild(child);
      }
      throw err;
    }
  }

  /** Disconnect once so a late exit from an old child cannot reject the replacement's RPCs. */
  private failChild(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.proc !== child) return;

    this.proc = null;
    this.log("error", error.message);
    this.rejectAllPending(error);
    const { exitCode, signalCode } = child;
    if (child.pid && exitCode === null && signalCode === null) {
      void this.terminateChild(child);
    }
    this.handlers.onExit(exitCode, signalCode);
  }

  private async terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null) return;

    const pid = child.pid;
    this.log("info", `stopping codex app-server process group (pid=${pid ?? "unknown"})`);

    const killGroup = (signal: NodeJS.Signals): void => {
      if (!pid) return;
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Process already exited.
        }
      }
    };

    try {
      child.stdin.end();
    } catch {
      // Ignore broken pipe during teardown.
    }

    killGroup("SIGTERM");

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killGroup("SIGKILL");
        resolve();
      }, 2500);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Track an outbound request until its response, timeout, or transport failure. */
  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(
          new Error(`codex app-server RPC '${method}' timed out after ${this.rpcTimeoutMs}ms`),
        );
      }, this.rpcTimeoutMs);
      timer.unref();

      this.pending.set(id, { method, timer, resolve, reject });
      try {
        // Codex app-server omits `"jsonrpc": "2.0"` on the wire.
        this.sendRaw({ id, method, params });
      } catch (err) {
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.sendRaw({ method, params });
  }

  /** Write one JSONL frame and invalidate the connection if the pipe has closed. */
  private sendRaw(payload: Record<string, unknown>): void {
    const child = this.proc;
    if (!child) throw new Error("codex app-server is not running");
    const frame = `${JSON.stringify(payload)}\n`;
    try {
      if (!child.stdin.writable) throw new Error("codex app-server stdin is not writable");
      child.stdin.write(frame);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.failChild(child, error);
      // Replies run inside the stdout event handler. A failed reply has no caller
      // to catch an exception, and failChild already notified the thread store.
      if ("method" in payload) throw error;
    }
  }

  /** Dispatch a JSONL frame to its pending RPC, server-request handler, or notification handler. */
  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.log("warn", `ignored non-JSON line from app-server: ${line.slice(0, 200)}`);
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Case 1: Response to a client-initiated request.
    if (hasId && !hasMethod) {
      const id = msg.id as RpcId;
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: unknown; message?: unknown; data?: unknown };
        const code = typeof errObj.code === "number" ? errObj.code : undefined;
        const message =
          typeof errObj.message === "string" ? errObj.message : JSON.stringify(msg.error);
        pending.reject(new RpcError(pending.method, code, message, errObj.data));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Case 2: Server-initiated request (for example approval prompts).
    if (hasId && hasMethod) {
      this.handlers.onServerRequest({
        id: msg.id as RpcId,
        method: msg.method as string,
        params: (msg.params as Record<string, unknown> | undefined) ?? {},
      });
      return;
    }

    // Case 3: Server-initiated notification (turn/*, item/*, thread/*).
    if (hasMethod) {
      this.handlers.onNotification({
        method: msg.method as string,
        params: (msg.params as Record<string, unknown> | undefined) ?? {},
      });
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private log(level: "info" | "warn" | "error" | "debug", message: string): void {
    if (level === "debug" && process.env.CODEX_BRIDGE_DEBUG !== "1") {
      return;
    }
    process.stderr.write(`[codex-app-server-mcp] [${level}] ${message}\n`);
  }
}
