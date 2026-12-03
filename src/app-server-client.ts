import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** Supported sandbox modes accepted by `codex app-server` `thread/start`. */
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

/** Supported approval policies accepted by `codex app-server` `thread/start`. */
export type ApprovalPolicy = "untrusted" | "on-request" | "never";

/** Supported approval decisions returned to server-initiated approval requests. */
export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

/** Reasoning effort levels accepted by `codex app-server` `turn/start`. */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

/** JSON-RPC request id type used by `codex app-server`. */
export type RpcId = number | string;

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

/** Minimal `turn/start` response shape needed by the bridge. */
export interface TurnStartResult {
  turn: {
    id: string;
    status?: string;
  };
}

/** Callbacks invoked by `CodexAppServerClient` for asynchronous protocol events. */
export interface AppServerEventHandlers {
  onNotification: (notification: AppServerNotification) => void;
  onServerRequest: (request: AppServerRequest) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Isolated JSON-RPC client owning a single long-lived `codex app-server` child process.
 *
 * Isolating wire framing, handshake, and process-group teardown here keeps schema updates
 * across `codex-cli` releases localized to one module.
 */
export class CodexAppServerClient {
  private readonly codexBin: string;
  private readonly handlers: AppServerEventHandlers;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<RpcId, PendingRpc>();
  private shuttingDown = false;

  constructor(handlers: AppServerEventHandlers, codexBin = process.env.CODEX_BIN || "codex") {
    this.handlers = handlers;
    this.codexBin = codexBin;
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
      approvalPolicy: options.approvalPolicy ?? "on-request",
    })) as ThreadStartResult;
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

    for (const [id, pending] of this.pending.entries()) {
      pending.reject(new Error(`codex app-server shutting down before ${pending.method} resolved`));
      this.pending.delete(id);
    }

    if (!child || child.exitCode !== null) {
      return;
    }

    const pid = child.pid;
    this.log("info", `stopping codex app-server process group (pid=${pid ?? "unknown"})`);

    const killGroup = (signal: NodeJS.Signals): void => {
      if (!pid) return;
      try {
        // Negative PID targets the entire process group created via `detached: true`.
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

  // --- Internal process lifecycle and JSONL transport ---

  private async spawnAndInitialize(): Promise<void> {
    this.shuttingDown = false;
    this.log("info", `spawning ${this.codexBin} app-server --listen stdio://`);

    const child = spawn(this.codexBin, ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group on POSIX so SIGTERM/SIGKILL reaps nested helper trees together.
      detached: process.platform !== "win32",
    });

    this.proc = child;

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      this.handleLine(line);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        this.log("debug", `app-server stderr: ${text}`);
      }
    });

    child.on("error", (err) => {
      this.log("error", `codex app-server spawn error: ${err.message}`);
      this.rejectAllPending(new Error(`codex app-server error: ${err.message}`));
    });

    child.on("exit", (code, signal) => {
      this.log("info", `codex app-server exited (code=${code}, signal=${signal})`);
      if (this.proc === child) {
        this.proc = null;
      }
      this.rejectAllPending(
        new Error(`codex app-server exited unexpectedly (code=${code}, signal=${signal})`),
      );
      if (!this.shuttingDown) {
        this.handlers.onExit(code, signal);
      }
    });

    // Perform JSON-RPC handshake before issuing any thread/turn requests.
    await this.request("initialize", {
      clientInfo: {
        name: "codex-app-server-mcp",
        title: "Codex App-Server MCP Bridge",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: false,
        requestAttestation: false,
      },
    });
    this.notify("initialized", {});
    this.log("info", "codex app-server initialized");
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try {
        // Codex app-server omits `"jsonrpc": "2.0"` on the wire.
        this.sendRaw({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.sendRaw({ method, params });
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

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
      this.pending.delete(id);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: number; message?: string };
        pending.reject(
          new Error(
            `codex app-server RPC error on ${pending.method} (${errObj.code ?? "unknown"}): ${errObj.message ?? JSON.stringify(msg.error)}`,
          ),
        );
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
