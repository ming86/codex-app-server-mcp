import type {
  AppServerNotification,
  ReasoningEffort,
  SandboxMode,
  ThreadResumeResult,
} from "./app-server-client.js";

/** High-level lifecycle state of a managed Codex subagent thread. */
export type ManagedThreadStatus = "running" | "standby" | "closed";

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
  agent: string | null;
  cwd: string;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  sandbox: SandboxMode | null;
  status: ManagedThreadStatus;
  /** True when the current app-server process has not resumed this cached thread yet. */
  needsResume: boolean;
  activeTurnId: string | null;
  lastTurnId: string | null;
  lastTurnStatus: string | null;
  lastTurnError: string | null;
  latestAgentMessage: string | null;
  /** Identifies which item's deltas belong to latestAgentMessage. */
  latestAgentMessageId: string | null;
  activeActivity: string | null;
  fileChanges: string[];
  recentItems: ActivitySummary[];
  settledTurnIds: Set<string>;
  createdAt: string;
  updatedAt: string;
}

/** Serializable status snapshot returned by `codex_read` and `codex_send`. */
export interface ThreadSnapshot {
  threadId: string;
  agent: string | null;
  status: ManagedThreadStatus;
  cwd: string;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  sandbox: SandboxMode | null;
  activeTurnId: string | null;
  lastTurnId: string | null;
  lastTurnStatus: string | null;
  lastTurnError: string | null;
  activeActivity: string | null;
  latestAgentMessage: string | null;
  messageTruncated?: boolean;
  totalMessageChars?: number;
  fileChanges: string[];
  recentItems: ActivitySummary[];
  updatedAt: string;
}

/** Saved fields used to roll back `prepareTurnStart` if `turn/start` fails. */
export interface TurnStartRollback {
  status: ManagedThreadStatus;
  activeTurnId: string | null;
  reasoningEffort: ReasoningEffort | null;
  lastTurnStatus: string | null;
  lastTurnError: string | null;
  latestAgentMessage: string | null;
  /** Restores the item identity alongside the saved message text. */
  latestAgentMessageId: string | null;
  activeActivity: string | null;
  fileChanges: string[];
}

interface TurnWaiter {
  resolve: (snapshot: ThreadSnapshot) => void;
  timer: NodeJS.Timeout;
}

const MAX_STORED_ITEMS = 20;
const DEFAULT_SNAPSHOT_ITEMS = 8;
const DEFAULT_MAX_MESSAGE_CHARS = 12_000;

/** Maps `ThreadResumeResponse.sandbox` (SandboxPolicy object or string) into `SandboxMode | null`. */
function parseResumedSandbox(raw: unknown): SandboxMode | null {
  if (raw === "read-only" || raw === "workspace-write" || raw === "danger-full-access") {
    return raw;
  }
  if (raw && typeof raw === "object" && typeof (raw as { type?: unknown }).type === "string") {
    const t = (raw as { type: string }).type;
    if (t === "readOnly" || t === "read-only") return "read-only";
    if (t === "workspaceWrite" || t === "workspace-write") return "workspace-write";
    if (t === "dangerFullAccess" || t === "danger-full-access") return "danger-full-access";
  }
  return null;
}

/**
 * Caches asynchronous `codex app-server` notifications in memory per `threadId`
 * so synchronous MCP tool calls can inspect live state or wait for turn completion.
 */
export class ThreadStore {
  private readonly threads = new Map<string, ManagedThread>();
  private readonly waiters = new Map<string, Set<TurnWaiter>>();

  /**
   * Registers a newly created thread BEFORE `turn/start` is sent so no early
   * notifications (`turn/started`, `item/*`, or fast `turn/completed`) are dropped.
   */
  registerThread(params: {
    threadId: string;
    agent: string | null;
    cwd: string;
    model: string | null;
    reasoningEffort: ReasoningEffort | null;
    sandbox: SandboxMode;
  }): ManagedThread {
    const now = new Date().toISOString();
    const thread: ManagedThread = {
      threadId: params.threadId,
      agent: params.agent,
      cwd: params.cwd,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
      sandbox: params.sandbox,
      status: "running",
      needsResume: false,
      activeTurnId: null,
      lastTurnId: null,
      lastTurnStatus: "inProgress",
      lastTurnError: null,
      latestAgentMessage: null,
      latestAgentMessageId: null,
      activeActivity: "Starting turn",
      fileChanges: [],
      recentItems: [],
      settledTurnIds: new Set(),
      createdAt: now,
      updatedAt: now,
    };
    this.threads.set(params.threadId, thread);
    return thread;
  }

  /** Refreshes a stale record from `thread/resume`, including the last turn's latest agent message. */
  hydrateResumedThread(res: ThreadResumeResult): ManagedThread {
    const existing = this.threads.get(res.thread.id);
    if (existing && !existing.needsResume) return existing;

    const now = new Date().toISOString();
    const turns = res.thread.turns ?? [];
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
    const lastTurnItems = lastTurn?.items ?? [];

    let latestAgentMessage: string | null = null;
    let latestAgentMessageId: string | null = null;
    for (let i = lastTurnItems.length - 1; i >= 0; i--) {
      const item = lastTurnItems[i];
      if (item?.type === "agentMessage") {
        latestAgentMessage = typeof item.text === "string" ? item.text : null;
        latestAgentMessageId = typeof item.id === "string" ? item.id : null;
        break;
      }
    }

    const inProgress = lastTurn?.status === "inProgress";
    const thread: ManagedThread = {
      threadId: res.thread.id,
      agent: existing?.agent ?? null,
      cwd: res.cwd ?? res.thread.cwd ?? "",
      model: res.model ?? null,
      reasoningEffort: existing?.reasoningEffort ?? null,
      sandbox: parseResumedSandbox(res.sandbox) ?? existing?.sandbox ?? null,
      status: inProgress ? "running" : "standby",
      needsResume: false,
      activeTurnId: inProgress ? (lastTurn?.id ?? null) : null,
      lastTurnId: lastTurn?.id ?? null,
      lastTurnStatus: lastTurn?.status ?? "completed",
      lastTurnError: lastTurn?.error?.message ?? null,
      latestAgentMessage,
      latestAgentMessageId,
      activeActivity: inProgress ? "Resumed in-progress turn" : null,
      fileChanges: [],
      recentItems: [],
      settledTurnIds: new Set(
        turns
          .filter((t) => t.id && t.status !== "inProgress")
          .map((t) => t.id as string),
      ),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.threads.set(thread.threadId, thread);
    return thread;
  }

  /**
   * Transitions a standby thread into `running` BEFORE calling `turn/start` so
   * early streaming events are preserved and the next message starts with a clean buffer.
   */
  prepareTurnStart(threadId: string, effort?: ReasoningEffort): TurnStartRollback | undefined {
    const thread = this.threads.get(threadId);
    if (!thread) return undefined;
    const rollback: TurnStartRollback = {
      status: thread.status,
      activeTurnId: thread.activeTurnId,
      reasoningEffort: thread.reasoningEffort,
      lastTurnStatus: thread.lastTurnStatus,
      lastTurnError: thread.lastTurnError,
      latestAgentMessage: thread.latestAgentMessage,
      latestAgentMessageId: thread.latestAgentMessageId,
      activeActivity: thread.activeActivity,
      fileChanges: [...thread.fileChanges],
    };
    thread.status = "running";
    thread.activeTurnId = null;
    if (effort) thread.reasoningEffort = effort;
    thread.lastTurnStatus = "inProgress";
    thread.lastTurnError = null;
    thread.latestAgentMessage = null;
    thread.latestAgentMessageId = null;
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
      return;
    }
    thread.activeTurnId = turnId;
    thread.status = "running";
    thread.updatedAt = new Date().toISOString();
  }

  /** Restores prior state and wakes readers when a rejected `turn/start` returns to standby. */
  rollbackTurnStart(threadId: string, rollback: TurnStartRollback | undefined): void {
    const thread = this.threads.get(threadId);
    if (!thread || !rollback || thread.needsResume) return;
    thread.status = rollback.status;
    thread.activeTurnId = rollback.activeTurnId;
    thread.reasoningEffort = rollback.reasoningEffort;
    thread.lastTurnStatus = rollback.lastTurnStatus;
    thread.lastTurnError = rollback.lastTurnError;
    thread.latestAgentMessage = rollback.latestAgentMessage;
    thread.latestAgentMessageId = rollback.latestAgentMessageId;
    thread.activeActivity = rollback.activeActivity;
    thread.fileChanges = rollback.fileChanges;
    thread.updatedAt = new Date().toISOString();
    if (thread.status !== "running") {
      this.wakeWaiters(threadId, this.toSnapshot(thread, false));
    }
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
      this.wakeWaiters(threadId, this.toSnapshot(thread, false));
      this.threads.delete(threadId);
    }
  }

  /** Returns a serializable snapshot for one thread (truncating oversized messages unless `fullMessage=true`). */
  getSnapshot(threadId: string, fullMessage = false): ThreadSnapshot | undefined {
    const thread = this.threads.get(threadId);
    return thread ? this.toSnapshot(thread, fullMessage) : undefined;
  }

  /** Returns compact snapshots for all currently tracked threads. */
  listSnapshots(): ThreadSnapshot[] {
    return Array.from(this.threads.values()).map((t) => this.toSnapshot(t, false));
  }

  /**
   * Resolves when the thread exits `running` (enters `standby` or `closed`),
   * or when `timeoutMs` elapses.
   */
  waitForTurnSettlement(
    threadId: string,
    timeoutMs: number,
    fullMessage = false,
  ): Promise<{ timedOut: boolean; snapshot: ThreadSnapshot }> {
    const thread = this.threads.get(threadId);
    if (!thread) {
      return Promise.reject(new Error(`Unknown thread_id: ${threadId}`));
    }
    if (thread.status !== "running") {
      return Promise.resolve({ timedOut: false, snapshot: this.toSnapshot(thread, fullMessage) });
    }

    return new Promise((resolve) => {
      const set = this.waiters.get(threadId) ?? new Set<TurnWaiter>();
      this.waiters.set(threadId, set);

      const waiter: TurnWaiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          set.delete(waiter);
          const current = this.threads.get(threadId);
          resolve({
            timedOut: false,
            snapshot: current
              ? this.toSnapshot(current, fullMessage)
              : this.toSnapshot(thread, fullMessage),
          });
        },
        timer: setTimeout(() => {
          set.delete(waiter);
          const current = this.threads.get(threadId);
          resolve({
            timedOut: true,
            snapshot: current
              ? this.toSnapshot(current, fullMessage)
              : this.toSnapshot(thread, fullMessage),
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
        thread.status = "running";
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
        thread.activeActivity = null;
        thread.status = "standby";
        this.wakeWaiters(threadId, this.toSnapshot(thread, false));
        break;
      }

      case "item/agentMessage/delta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        // A final answer can follow several commentary items in the same turn.
        if (typeof params.itemId === "string" && params.itemId !== thread.latestAgentMessageId) {
          thread.latestAgentMessageId = params.itemId;
          thread.latestAgentMessage = null;
        }
        if (delta) thread.latestAgentMessage = (thread.latestAgentMessage ?? "") + delta;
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

  /** Marks every cached thread for resume and settles active turns if `codex app-server` exits. */
  handleAppServerExit(code: number | null, signal: NodeJS.Signals | null): void {
    const errorMsg = `codex app-server exited unexpectedly (code=${code}, signal=${signal})`;
    const now = new Date().toISOString();
    for (const thread of this.threads.values()) {
      thread.needsResume = true;
      if (thread.status === "running") {
        thread.status = "standby";
        thread.activeTurnId = null;
        thread.lastTurnStatus = "failed";
        thread.lastTurnError = errorMsg;
        thread.activeActivity = null;
        thread.updatedAt = now;
        this.wakeWaiters(thread.threadId, this.toSnapshot(thread, false));
      }
    }
  }

  // --- Internal helpers ---

  /** Stores a compact item summary and records file paths only when changes applied successfully. */
  private recordItem(
    thread: ManagedThread,
    item: Record<string, unknown>,
    phase: "started" | "completed",
    timestamp: string,
  ): void {
    const type = String(item.type);
    const itemId = typeof item.id === "string" ? item.id : `${type}-${timestamp}`;
    let summary = type;

    if (type === "agentMessage") {
      const text = typeof item.text === "string" ? item.text : null;
      if (itemId !== thread.latestAgentMessageId || phase === "completed") {
        thread.latestAgentMessageId = itemId;
        thread.latestAgentMessage = text;
      }
      if (text !== null) summary = text.slice(0, 160);
    } else if (type === "commandExecution") {
      const cmd = typeof item.command === "string" ? item.command : "(command)";
      const exit = typeof item.exitCode === "number" ? ` [exit ${item.exitCode}]` : "";
      summary = `${cmd}${exit}`.slice(0, 160);
      thread.activeActivity = phase === "started" ? `Running command: ${cmd}` : null;
    } else if (type === "fileChange") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((c) => (c && typeof c === "object" ? (c as { path?: string }).path : undefined))
        .filter((p): p is string => typeof p === "string");
      let outcome = "File change";
      if (phase === "started") {
        outcome = "Proposed";
      } else if (item.status === "completed") {
        outcome = "Modified";
        for (const p of paths) {
          if (!thread.fileChanges.includes(p)) {
            thread.fileChanges.push(p);
          }
        }
      } else if (item.status === "failed") {
        outcome = "Failed";
      } else if (item.status === "declined") {
        outcome = "Declined";
      }
      summary = `${outcome}: ${paths.join(", ") || "file change"}`.slice(0, 160);
      thread.activeActivity = phase === "started" ? summary : null;
    } else if (type === "reasoning") {
      const summaries = Array.isArray(item.summary)
        ? item.summary.filter((s): s is string => typeof s === "string")
        : [];
      summary = summaries.join(" ").slice(0, 160) || "Reasoning";
      if (phase === "started") thread.activeActivity = summary;
    } else if (type === "plan" && typeof item.text === "string") {
      summary = item.text.slice(0, 160);
      if (phase === "started") thread.activeActivity = "Updating plan";
    } else if (phase === "started") {
      thread.activeActivity = `Working (${type})`;
    }

    thread.recentItems.push({ itemId, type, phase, summary, timestamp });
    if (thread.recentItems.length > MAX_STORED_ITEMS) {
      thread.recentItems.splice(0, thread.recentItems.length - MAX_STORED_ITEMS);
    }
  }

  private wakeWaiters(threadId: string, snapshot: ThreadSnapshot): void {
    const set = this.waiters.get(threadId);
    if (!set || set.size === 0) return;
    for (const waiter of Array.from(set)) {
      waiter.resolve(snapshot);
    }
  }

  private toSnapshot(thread: ManagedThread, fullMessage: boolean): ThreadSnapshot {
    let latestAgentMessage = thread.latestAgentMessage;
    let messageTruncated: boolean | undefined;
    let totalMessageChars: number | undefined;

    if (!fullMessage && latestAgentMessage && latestAgentMessage.length > DEFAULT_MAX_MESSAGE_CHARS) {
      totalMessageChars = latestAgentMessage.length;
      messageTruncated = true;
      latestAgentMessage = `${latestAgentMessage.slice(0, DEFAULT_MAX_MESSAGE_CHARS)}\n...[truncated; call codex_read with full_message=true for all ${totalMessageChars} chars]`;
    }

    return {
      threadId: thread.threadId,
      agent: thread.agent,
      status: thread.status,
      cwd: thread.cwd,
      model: thread.model,
      reasoningEffort: thread.reasoningEffort,
      sandbox: thread.sandbox,
      activeTurnId: thread.activeTurnId,
      lastTurnId: thread.lastTurnId,
      lastTurnStatus: thread.lastTurnStatus,
      lastTurnError: thread.lastTurnError,
      activeActivity: thread.activeActivity,
      latestAgentMessage,
      ...(messageTruncated ? { messageTruncated, totalMessageChars } : {}),
      fileChanges: [...thread.fileChanges],
      recentItems: thread.recentItems.slice(-DEFAULT_SNAPSHOT_ITEMS),
      updatedAt: thread.updatedAt,
    };
  }
}
