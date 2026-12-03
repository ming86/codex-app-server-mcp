import type {
  AppServerNotification,
  AppServerRequest,
  ApprovalPolicy,
  RpcId,
  SandboxMode,
} from "./app-server-client.js";

/** High-level lifecycle state of a managed Codex subagent thread. */
export type ManagedThreadStatus = "running" | "standby" | "needs_approval" | "closed";

/** Pending server-initiated v2 approval captured from `codex app-server`. */
export interface PendingApproval {
  requestId: RpcId;
  method: string;
  turnId?: string;
  itemId?: string;
  kind?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  grantRoot?: string;
  receivedAt: string;
}

/** Compact summary of an observed `item/started` or `item/completed` event. */
export interface ActivitySummary {
  itemId: string;
  type: string;
  phase: "started" | "completed";
  summary: string;
  timestamp: string;
}

/** In-memory state tracked per `threadId`. */
export interface ManagedThread {
  threadId: string;
  cwd: string;
  model: string | null;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  status: ManagedThreadStatus;
  activeTurnId: string | null;
  lastTurnId: string | null;
  lastTurnStatus: string | null;
  lastTurnError: string | null;
  latestAgentMessage: string | null;
  streamingAgentBuffer: string;
  activeActivity: string | null;
  fileChanges: string[];
  recentItems: ActivitySummary[];
  pendingApprovals: Map<string, PendingApproval>;
  settledTurnIds: Set<string>;
  createdAt: string;
  updatedAt: string;
}

/** Serializable status snapshot returned by `codex_status` and `codex_wait`. */
export interface ThreadSnapshot {
  threadId: string;
  status: ManagedThreadStatus;
  cwd: string;
  model: string | null;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  activeTurnId: string | null;
  lastTurnId: string | null;
  lastTurnStatus: string | null;
  lastTurnError: string | null;
  activeActivity: string | null;
  latestAgentMessage: string | null;
  fileChanges: string[];
  pendingApprovals: PendingApproval[];
  recentItems: ActivitySummary[];
  updatedAt: string;
}

/** Saved fields used to roll back `prepareTurnStart` if `turn/start` fails. */
export interface TurnStartRollback {
  status: ManagedThreadStatus;
  activeTurnId: string | null;
  lastTurnStatus: string | null;
  lastTurnError: string | null;
  activeActivity: string | null;
  fileChanges: string[];
}

interface TurnWaiter {
  resolve: (snapshot: ThreadSnapshot) => void;
  timer: NodeJS.Timeout;
}

const MAX_RECENT_ITEMS = 20;

/**
 * Caches asynchronous `codex app-server` notifications in memory per `threadId`
 * so synchronous MCP tool calls can inspect live state or wait for turn completion.
 */
export class ThreadStore {
  private readonly threads = new Map<string, ManagedThread>();
  private readonly waiters = new Map<string, Set<TurnWaiter>>();

  /**
   * Registers a newly created thread BEFORE `turn/start` is sent so no early
   * notifications (`turn/started`, `item/*`, approvals, or fast `turn/completed`) are dropped.
   */
  registerThread(params: {
    threadId: string;
    cwd: string;
    model: string | null;
    sandbox: SandboxMode;
    approvalPolicy: ApprovalPolicy;
  }): ManagedThread {
    const now = new Date().toISOString();
    const thread: ManagedThread = {
      threadId: params.threadId,
      cwd: params.cwd,
      model: params.model,
      sandbox: params.sandbox,
      approvalPolicy: params.approvalPolicy,
      status: "running",
      activeTurnId: null,
      lastTurnId: null,
      lastTurnStatus: "inProgress",
      lastTurnError: null,
      latestAgentMessage: null,
      streamingAgentBuffer: "",
      activeActivity: "Starting turn",
      fileChanges: [],
      recentItems: [],
      pendingApprovals: new Map(),
      settledTurnIds: new Set(),
      createdAt: now,
      updatedAt: now,
    };
    this.threads.set(params.threadId, thread);
    return thread;
  }

  /**
   * Transitions a standby thread into `running` BEFORE calling `turn/start` so
   * early streaming events are preserved instead of overwritten.
   */
  prepareTurnStart(threadId: string): TurnStartRollback | undefined {
    const thread = this.threads.get(threadId);
    if (!thread) return undefined;
    const rollback: TurnStartRollback = {
      status: thread.status,
      activeTurnId: thread.activeTurnId,
      lastTurnStatus: thread.lastTurnStatus,
      lastTurnError: thread.lastTurnError,
      activeActivity: thread.activeActivity,
      fileChanges: [...thread.fileChanges],
    };
    thread.status = "running";
    thread.activeTurnId = null;
    thread.lastTurnStatus = "inProgress";
    thread.lastTurnError = null;
    thread.streamingAgentBuffer = "";
    thread.fileChanges = [];
    thread.activeActivity = "Starting turn";
    thread.updatedAt = new Date().toISOString();
    return rollback;
  }

  /**
   * Records the `turnId` returned by `turn/start`, guarding against a fast `turn/completed`
   * notification that already settled this turn before the RPC response resolved.
   */
  bindTurnId(threadId: string, turnId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    thread.lastTurnId = turnId;
    if (thread.settledTurnIds.has(turnId)) {
      // Turn already finished before the RPC response returned; do not revert to running.
      return;
    }
    thread.activeTurnId = turnId;
    if (thread.status !== "needs_approval") {
      thread.status = "running";
    }
    thread.updatedAt = new Date().toISOString();
  }

  /** Restores prior standby state if `turn/start` rejects before starting a turn. */
  rollbackTurnStart(threadId: string, rollback: TurnStartRollback | undefined): void {
    const thread = this.threads.get(threadId);
    if (!thread || !rollback) return;
    thread.status = rollback.status;
    thread.activeTurnId = rollback.activeTurnId;
    thread.lastTurnStatus = rollback.lastTurnStatus;
    thread.lastTurnError = rollback.lastTurnError;
    thread.activeActivity = rollback.activeActivity;
    thread.fileChanges = rollback.fileChanges;
    thread.updatedAt = new Date().toISOString();
  }

  /** Returns the raw managed thread record, if tracked. */
  get(threadId: string): ManagedThread | undefined {
    return this.threads.get(threadId);
  }

  /** Removes a thread from the store and resolves any pending waiters. */
  remove(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (thread) {
      thread.status = "closed";
      thread.activeTurnId = null;
      thread.activeActivity = null;
      this.wakeWaiters(threadId, this.toSnapshot(thread));
      this.threads.delete(threadId);
    }
  }

  /** Returns a serializable snapshot for one thread. */
  getSnapshot(threadId: string): ThreadSnapshot | undefined {
    const thread = this.threads.get(threadId);
    return thread ? this.toSnapshot(thread) : undefined;
  }

  /** Returns serializable snapshots for all currently tracked threads. */
  listSnapshots(): ThreadSnapshot[] {
    return Array.from(this.threads.values()).map((t) => this.toSnapshot(t));
  }

  /**
   * Resolves when the thread exits `running` (enters `standby`, `needs_approval`, or `closed`),
   * or when `timeoutMs` elapses.
   */
  waitForTurnSettlement(
    threadId: string,
    timeoutMs: number,
  ): Promise<{ timedOut: boolean; snapshot: ThreadSnapshot }> {
    const thread = this.threads.get(threadId);
    if (!thread) {
      return Promise.reject(new Error(`Unknown thread_id: ${threadId}`));
    }
    if (thread.status !== "running") {
      return Promise.resolve({ timedOut: false, snapshot: this.toSnapshot(thread) });
    }

    return new Promise((resolve) => {
      const set = this.waiters.get(threadId) ?? new Set<TurnWaiter>();
      this.waiters.set(threadId, set);

      const waiter: TurnWaiter = {
        resolve: (snapshot) => {
          clearTimeout(waiter.timer);
          set.delete(waiter);
          resolve({ timedOut: false, snapshot });
        },
        timer: setTimeout(() => {
          set.delete(waiter);
          const current = this.threads.get(threadId);
          resolve({
            timedOut: true,
            snapshot: current ? this.toSnapshot(current) : this.toSnapshot(thread),
          });
        }, timeoutMs),
      };
      waiter.timer.unref();
      set.add(waiter);
    });
  }

  /** Applies an incoming `codex app-server` notification to the corresponding thread state. */
  handleNotification(notification: AppServerNotification): void {
    const params = notification.params ?? {};
    const threadId = typeof params.threadId === "string" ? params.threadId : null;
    if (!threadId) return;

    const thread = this.threads.get(threadId);
    if (!thread) return;

    const now = new Date().toISOString();
    thread.updatedAt = now;

    switch (notification.method) {
      case "turn/started": {
        const turn = params.turn as { id?: string } | undefined;
        if (turn?.id) {
          thread.activeTurnId = turn.id;
          thread.lastTurnId = turn.id;
        }
        thread.status = thread.pendingApprovals.size > 0 ? "needs_approval" : "running";
        thread.lastTurnStatus = "inProgress";
        break;
      }

      case "turn/completed": {
        const turn = params.turn as
          | { id?: string; status?: string; error?: { message?: string } | null }
          | undefined;
        if (turn?.id) {
          thread.settledTurnIds.add(turn.id);
          thread.lastTurnId = turn.id;
        }
        thread.activeTurnId = null;
        thread.lastTurnStatus = turn?.status ?? "completed";
        thread.lastTurnError = turn?.error?.message ?? null;
        if (!thread.latestAgentMessage && thread.streamingAgentBuffer.trim()) {
          thread.latestAgentMessage = thread.streamingAgentBuffer;
        }
        thread.activeActivity = null;
        thread.pendingApprovals.clear();
        thread.status = "standby";
        this.wakeWaiters(threadId, this.toSnapshot(thread));
        break;
      }

      case "item/agentMessage/delta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (delta) {
          thread.streamingAgentBuffer += delta;
          thread.latestAgentMessage = thread.streamingAgentBuffer;
        }
        break;
      }

      case "item/started":
      case "item/completed": {
        const item = params.item as Record<string, unknown> | undefined;
        if (!item || typeof item.type !== "string") break;
        const phase = notification.method === "item/started" ? "started" : "completed";
        this.recordItem(thread, item, phase, now);
        break;
      }

      default:
        break;
    }
  }

  /**
   * Records a v2 server-initiated approval request and transitions the thread to `needs_approval`
   * so any `codex_wait` caller wakes immediately instead of deadlocking.
   *
   * Returns `attached: false` if the thread is not tracked so the caller can safely decline
   * instead of leaving `codex app-server` waiting indefinitely.
   */
  recordApprovalRequest(request: AppServerRequest): {
    threadId: string | null;
    attached: boolean;
    approval: PendingApproval;
  } {
    const params = request.params ?? {};
    const threadId = typeof params.threadId === "string" ? params.threadId : null;

    const approval: PendingApproval = {
      requestId: request.id,
      method: request.method,
      turnId: typeof params.turnId === "string" ? params.turnId : undefined,
      itemId: typeof params.itemId === "string" ? params.itemId : undefined,
      kind: typeof params.kind === "string" ? params.kind : undefined,
      command: typeof params.command === "string" ? params.command : undefined,
      cwd: typeof params.cwd === "string" ? params.cwd : undefined,
      reason: typeof params.reason === "string" ? params.reason : undefined,
      grantRoot: typeof params.grantRoot === "string" ? params.grantRoot : undefined,
      receivedAt: new Date().toISOString(),
    };

    const thread = threadId ? this.threads.get(threadId) : undefined;
    if (!thread) {
      return { threadId, attached: false, approval };
    }

    thread.pendingApprovals.set(String(request.id), approval);
    thread.status = "needs_approval";
    thread.activeActivity = `Waiting for approval (${request.method})`;
    thread.updatedAt = approval.receivedAt;
    this.wakeWaiters(thread.threadId, this.toSnapshot(thread));
    return { threadId: thread.threadId, attached: true, approval };
  }

  /** Removes a resolved approval and returns the thread to `running` if no approvals remain. */
  resolveApproval(threadId: string, requestId: RpcId): PendingApproval | undefined {
    const thread = this.threads.get(threadId);
    if (!thread) return undefined;
    const key = String(requestId);
    const existing = thread.pendingApprovals.get(key);
    if (!existing) return undefined;

    thread.pendingApprovals.delete(key);
    if (thread.pendingApprovals.size === 0 && thread.activeTurnId) {
      thread.status = "running";
      thread.activeActivity = "Resumed after approval";
    }
    thread.updatedAt = new Date().toISOString();
    return existing;
  }

  /** Marks all active threads as failed/standby if `codex app-server` crashes unexpectedly. */
  handleAppServerExit(code: number | null, signal: NodeJS.Signals | null): void {
    const errorMsg = `codex app-server exited unexpectedly (code=${code}, signal=${signal})`;
    const now = new Date().toISOString();
    for (const thread of this.threads.values()) {
      if (thread.status === "running" || thread.status === "needs_approval") {
        thread.status = "standby";
        thread.activeTurnId = null;
        thread.lastTurnStatus = "failed";
        thread.lastTurnError = errorMsg;
        thread.activeActivity = null;
        thread.pendingApprovals.clear();
        thread.updatedAt = now;
        this.wakeWaiters(thread.threadId, this.toSnapshot(thread));
      }
    }
  }

  // --- Internal helpers ---

  private recordItem(
    thread: ManagedThread,
    item: Record<string, unknown>,
    phase: "started" | "completed",
    timestamp: string,
  ): void {
    const type = String(item.type);
    const itemId = typeof item.id === "string" ? item.id : `${type}-${timestamp}`;
    let summary = type;

    if (type === "agentMessage" && typeof item.text === "string") {
      if (phase === "completed" || !thread.latestAgentMessage) {
        thread.latestAgentMessage = item.text;
        thread.streamingAgentBuffer = item.text;
      }
      summary = item.text.slice(0, 140);
    } else if (type === "commandExecution") {
      const cmd = typeof item.command === "string" ? item.command : "(command)";
      const exit = typeof item.exitCode === "number" ? ` [exit ${item.exitCode}]` : "";
      summary = `${cmd}${exit}`;
      thread.activeActivity = phase === "started" ? `Running command: ${cmd}` : null;
    } else if (type === "fileChange") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((c) => (c && typeof c === "object" ? (c as { path?: string }).path : undefined))
        .filter((p): p is string => typeof p === "string");
      for (const p of paths) {
        if (!thread.fileChanges.includes(p)) {
          thread.fileChanges.push(p);
        }
      }
      summary = paths.length > 0 ? `Modified: ${paths.join(", ")}` : "File change";
      thread.activeActivity = phase === "started" ? summary : null;
    } else if (type === "reasoning") {
      const summaries = Array.isArray(item.summary)
        ? item.summary.filter((s): s is string => typeof s === "string")
        : [];
      summary = summaries.join(" ").slice(0, 140) || "Reasoning";
      if (phase === "started") thread.activeActivity = summary;
    } else if (type === "plan" && typeof item.text === "string") {
      summary = item.text.slice(0, 140);
      if (phase === "started") thread.activeActivity = "Updating plan";
    } else if (phase === "started") {
      thread.activeActivity = `Working (${type})`;
    }

    thread.recentItems.push({ itemId, type, phase, summary, timestamp });
    if (thread.recentItems.length > MAX_RECENT_ITEMS) {
      thread.recentItems.splice(0, thread.recentItems.length - MAX_RECENT_ITEMS);
    }
  }

  private wakeWaiters(threadId: string, snapshot: ThreadSnapshot): void {
    const set = this.waiters.get(threadId);
    if (!set || set.size === 0) return;
    for (const waiter of Array.from(set)) {
      waiter.resolve(snapshot);
    }
  }

  private toSnapshot(thread: ManagedThread): ThreadSnapshot {
    return {
      threadId: thread.threadId,
      status: thread.status,
      cwd: thread.cwd,
      model: thread.model,
      sandbox: thread.sandbox,
      approvalPolicy: thread.approvalPolicy,
      activeTurnId: thread.activeTurnId,
      lastTurnId: thread.lastTurnId,
      lastTurnStatus: thread.lastTurnStatus,
      lastTurnError: thread.lastTurnError,
      activeActivity: thread.activeActivity,
      latestAgentMessage: thread.latestAgentMessage,
      fileChanges: [...thread.fileChanges],
      pendingApprovals: Array.from(thread.pendingApprovals.values()),
      recentItems: [...thread.recentItems],
      updatedAt: thread.updatedAt,
    };
  }
}
