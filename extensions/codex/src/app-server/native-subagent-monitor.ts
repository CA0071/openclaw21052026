import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createRunningTaskRun,
  deliverCodexNativeSubagentCompletion,
  finalizeTaskRunByRunId,
  listTaskRecords,
  recordTaskRunProgressByRunId,
  setDetachedTaskDeliveryStatusByRunId,
  type CodexNativeTaskRecord,
} from "openclaw/plugin-sdk/codex-native-task-runtime";
import type { CodexAppServerClient } from "./client.js";
import {
  extractCodexNativeSubagentCompletions,
  type CodexNativeSubagentCompletion,
} from "./native-subagent-notification.js";
import {
  codexNativeSubagentRunId,
  CodexNativeSubagentTaskMirror,
  type TaskLifecycleRuntime,
} from "./native-subagent-task-mirror.js";
import type { CodexServerNotification, JsonObject, JsonValue } from "./protocol.js";
import { isJsonObject } from "./protocol.js";

type NativeSubagentMonitorRuntime = TaskLifecycleRuntime & {
  listTaskRecords: typeof listTaskRecords;
  deliverCodexNativeSubagentCompletion: typeof deliverCodexNativeSubagentCompletion;
  setDetachedTaskDeliveryStatusByRunId: typeof setDetachedTaskDeliveryStatusByRunId;
};

type ParentState = {
  parentThreadId: string;
  requesterSessionKey?: string;
  agentId?: string;
  mirror: CodexNativeSubagentTaskMirror;
  deliveredCompletionKeys: Set<string>;
};

type ChildState = {
  childThreadId: string;
  parentThreadId: string;
  transcriptPath?: string;
  transcriptPollAttempt: number;
  transcriptPollTimer?: ReturnType<typeof setTimeout>;
  transcriptTerminal: boolean;
  pendingCompletion?: CodexNativeSubagentCompletion;
  pendingCompletionEventAt?: number;
  completionDeliveryAttempt: number;
  completionDeliveryTimer?: ReturnType<typeof setTimeout>;
  deliveringCompletionKey?: string;
};

type TranscriptCompletion = CodexNativeSubagentCompletion & {
  parentThreadId?: string;
  completedAt?: number;
};

type MonitorOptions = {
  codexHome?: string;
  transcriptPollDelaysMs?: readonly number[];
  completionDeliveryRetryDelaysMs?: readonly number[];
  taskRowReconcileIntervalMs?: number;
};

const DEFAULT_TRANSCRIPT_POLL_DELAYS_MS = [
  2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000,
];
const DEFAULT_COMPLETION_DELIVERY_RETRY_DELAYS_MS = [
  5_000, 15_000, 30_000, 60_000, 120_000, 300_000,
];
const DEFAULT_TASK_ROW_RECONCILE_INTERVAL_MS = 10_000;
const RECENT_TERMINAL_TASK_RECONCILE_GRACE_MS = 60_000;

const defaultRuntime: NativeSubagentMonitorRuntime = {
  createRunningTaskRun,
  recordTaskRunProgressByRunId,
  finalizeTaskRunByRunId,
  listTaskRecords,
  deliverCodexNativeSubagentCompletion,
  setDetachedTaskDeliveryStatusByRunId,
};

const monitors = new WeakMap<CodexAppServerClient, CodexNativeSubagentMonitor>();

export function registerCodexNativeSubagentMonitor(params: {
  client: CodexAppServerClient;
  parentThreadId: string;
  requesterSessionKey?: string;
  agentId?: string;
  codexHome?: string;
  runtime?: NativeSubagentMonitorRuntime;
}): void {
  let monitor = monitors.get(params.client);
  if (!monitor) {
    monitor = new CodexNativeSubagentMonitor(params.client, params.runtime ?? defaultRuntime, {
      codexHome: params.codexHome,
    });
    monitors.set(params.client, monitor);
  } else {
    monitor.configure({ codexHome: params.codexHome });
  }
  monitor.registerParent({
    parentThreadId: params.parentThreadId,
    requesterSessionKey: params.requesterSessionKey,
    agentId: params.agentId,
  });
}

export class CodexNativeSubagentMonitor {
  private readonly startedAt = Date.now();
  private readonly parentStates = new Map<string, ParentState>();
  private readonly childThreadParents = new Map<string, string>();
  private readonly childStates = new Map<string, ChildState>();
  private codexHome?: string;
  private transcriptPollDelaysMs: readonly number[];
  private completionDeliveryRetryDelaysMs: readonly number[];
  private taskRowReconcileTimer?: ReturnType<typeof setInterval>;

  constructor(
    client: Pick<CodexAppServerClient, "addNotificationHandler" | "addCloseHandler">,
    private readonly runtime: NativeSubagentMonitorRuntime = defaultRuntime,
    options: MonitorOptions = {},
  ) {
    this.codexHome = normalizeOptionalString(options.codexHome);
    this.transcriptPollDelaysMs =
      options.transcriptPollDelaysMs ?? DEFAULT_TRANSCRIPT_POLL_DELAYS_MS;
    this.completionDeliveryRetryDelaysMs =
      options.completionDeliveryRetryDelaysMs ?? DEFAULT_COMPLETION_DELIVERY_RETRY_DELAYS_MS;
    this.startTaskRowReconciler(
      options.taskRowReconcileIntervalMs ?? DEFAULT_TASK_ROW_RECONCILE_INTERVAL_MS,
    );
    client.addNotificationHandler((notification) => this.handleNotification(notification));
    client.addCloseHandler?.(() => this.dispose());
  }

  dispose(): void {
    this.clearTimers();
    this.parentStates.clear();
    this.childThreadParents.clear();
    this.childStates.clear();
  }

  configure(options: MonitorOptions): void {
    const codexHome = normalizeOptionalString(options.codexHome);
    if (codexHome) {
      this.codexHome = codexHome;
    }
  }

  registerParent(params: {
    parentThreadId: string;
    requesterSessionKey?: string;
    agentId?: string;
  }): void {
    const parentThreadId = params.parentThreadId.trim();
    if (!parentThreadId) {
      return;
    }
    const existing = this.parentStates.get(parentThreadId);
    if (existing) {
      existing.requesterSessionKey = params.requesterSessionKey ?? existing.requesterSessionKey;
      existing.agentId = params.agentId ?? existing.agentId;
    } else {
      this.parentStates.set(parentThreadId, {
        parentThreadId,
        requesterSessionKey: params.requesterSessionKey,
        agentId: params.agentId,
        mirror: new CodexNativeSubagentTaskMirror(
          {
            parentThreadId,
            requesterSessionKey: params.requesterSessionKey,
            agentId: params.agentId,
          },
          this.runtime,
        ),
        deliveredCompletionKeys: new Set<string>(),
      });
    }
    const state = this.parentStates.get(parentThreadId);
    if (state) {
      void this.reconcileExistingRunningTasksForParent(state);
    }
  }

  async handleNotification(notification: CodexServerNotification): Promise<void> {
    const state = this.resolveMirrorState(notification);
    if (state) {
      try {
        state.mirror.handleNotification(notification);
      } catch (error) {
        embeddedAgentLog.warn("Failed to mirror Codex native subagent lifecycle event", {
          method: notification.method,
          error: formatErrorMessage(error),
        });
      }
    }
    await this.handleCompletionNotification(notification);
  }

  private resolveMirrorState(notification: CodexServerNotification): ParentState | undefined {
    const params = isJsonObject(notification.params) ? notification.params : undefined;
    if (!params) {
      return undefined;
    }
    if (notification.method === "thread/started") {
      const thread = isJsonObject(params.thread) ? params.thread : undefined;
      const parentThreadId = readSpawnParentThreadId(thread);
      const childThreadId = thread ? readString(thread, "id")?.trim() : undefined;
      const state = parentThreadId ? this.parentStates.get(parentThreadId) : undefined;
      if (state && childThreadId && parentThreadId) {
        this.registerChildThread(parentThreadId, childThreadId);
      }
      return state;
    }
    if (notification.method === "thread/status/changed") {
      const childThreadId = readString(params, "threadId")?.trim();
      const parentThreadId = childThreadId ? this.childThreadParents.get(childThreadId) : undefined;
      return parentThreadId ? this.parentStates.get(parentThreadId) : undefined;
    }
    if (notification.method === "item/started" || notification.method === "item/completed") {
      const item = isJsonObject(params.item) ? params.item : undefined;
      const parentThreadId = item ? readString(item, "senderThreadId")?.trim() : undefined;
      const state = parentThreadId ? this.parentStates.get(parentThreadId) : undefined;
      if (state && parentThreadId) {
        for (const childThreadId of readStringArray(item?.receiverThreadIds)) {
          this.registerChildThread(parentThreadId, childThreadId);
        }
      }
      return state;
    }
    return undefined;
  }

  private async handleCompletionNotification(notification: CodexServerNotification): Promise<void> {
    const params = isJsonObject(notification.params) ? notification.params : undefined;
    const parentThreadId = params ? readString(params, "threadId")?.trim() : undefined;
    const state = parentThreadId ? this.parentStates.get(parentThreadId) : undefined;
    if (!state) {
      return;
    }
    const completions = extractCodexNativeSubagentCompletions(notification);
    for (const completion of completions) {
      this.registerChildThread(state.parentThreadId, completion.childThreadId);
      await this.processCompletion(state, completion);
    }
  }

  async reconcileChildTranscript(childThreadId: string): Promise<boolean> {
    const childState = this.childStates.get(childThreadId.trim());
    const state = childState ? this.parentStates.get(childState.parentThreadId) : undefined;
    if (!childState || !state || childState.transcriptTerminal) {
      return false;
    }
    const codexHome = this.codexHome;
    if (!codexHome) {
      return false;
    }
    const completion = await findTranscriptCompletion({
      codexHome,
      childThreadId: childState.childThreadId,
      transcriptPath: childState.transcriptPath,
    });
    if (!completion) {
      return false;
    }
    childState.transcriptTerminal = true;
    childState.transcriptPath = completion.transcriptPath;
    if (childState.transcriptPollTimer) {
      clearTimeout(childState.transcriptPollTimer);
      childState.transcriptPollTimer = undefined;
    }
    const transcriptParentThreadId = completion.completion.parentThreadId;
    if (transcriptParentThreadId && transcriptParentThreadId !== state.parentThreadId) {
      embeddedAgentLog.warn("Codex native subagent transcript parent did not match monitor state", {
        childThreadId: childState.childThreadId,
        expectedParentThreadId: state.parentThreadId,
        transcriptParentThreadId,
      });
      return false;
    }
    await this.processCompletion(state, completion.completion, completion.completion.completedAt);
    return true;
  }

  private async processCompletion(
    state: ParentState,
    completion: CodexNativeSubagentCompletion,
    eventAt: number = Date.now(),
  ): Promise<void> {
    this.finalizeCompletionTask(completion, eventAt);
    const childState = this.childStates.get(completion.childThreadId);
    if (childState) {
      childState.transcriptTerminal = true;
      if (childState.transcriptPollTimer) {
        clearTimeout(childState.transcriptPollTimer);
        childState.transcriptPollTimer = undefined;
      }
    }
    if (!state.requesterSessionKey) {
      return;
    }
    const completionKey = buildCompletionDedupeKey(state.parentThreadId, completion);
    if (state.deliveredCompletionKeys.has(completionKey)) {
      return;
    }
    const deliveryState =
      childState ?? this.ensureChildState(state.parentThreadId, completion.childThreadId);
    deliveryState.pendingCompletion = completion;
    deliveryState.pendingCompletionEventAt = eventAt;
    this.markCompletionDeliveryPending(completion);
    await this.deliverPendingCompletion(state, deliveryState);
  }

  private async deliverPendingCompletion(
    state: ParentState,
    childState: ChildState,
  ): Promise<void> {
    const completion = childState.pendingCompletion;
    if (!completion || !state.requesterSessionKey) {
      return;
    }
    const completionKey = buildCompletionDedupeKey(state.parentThreadId, completion);
    if (
      state.deliveredCompletionKeys.has(completionKey) ||
      childState.deliveringCompletionKey === completionKey
    ) {
      return;
    }
    childState.deliveringCompletionKey = completionKey;
    try {
      const delivery = await this.runtime.deliverCodexNativeSubagentCompletion({
        requesterSessionKey: state.requesterSessionKey,
        parentThreadId: state.parentThreadId,
        childThreadId: completion.childThreadId,
        status: completion.status,
        statusLabel: completion.statusLabel,
        result: completion.result,
      });
      if (isDurableParentCompletionDelivery(delivery)) {
        state.deliveredCompletionKeys.add(completionKey);
        childState.pendingCompletion = undefined;
        childState.pendingCompletionEventAt = undefined;
        childState.completionDeliveryAttempt = 0;
        if (childState.completionDeliveryTimer) {
          clearTimeout(childState.completionDeliveryTimer);
          childState.completionDeliveryTimer = undefined;
        }
        this.markCompletionDeliveryDelivered(completion);
        return;
      }
      const error = delivery.error ?? "completion delivery did not produce a parent response";
      this.markCompletionDeliveryPending(completion, error);
      this.scheduleCompletionDeliveryRetry(childState);
    } catch (error) {
      this.markCompletionDeliveryPending(completion, formatErrorMessage(error));
      this.scheduleCompletionDeliveryRetry(childState);
      embeddedAgentLog.warn("Failed to deliver Codex native subagent completion", {
        parentThreadId: state.parentThreadId,
        childThreadId: completion.childThreadId,
        error: formatErrorMessage(error),
      });
    } finally {
      childState.deliveringCompletionKey = undefined;
    }
  }

  private markCompletionDeliveryPending(
    completion: CodexNativeSubagentCompletion,
    error?: string,
  ): void {
    this.runtime.setDetachedTaskDeliveryStatusByRunId({
      runId: codexNativeSubagentRunId(completion.childThreadId),
      runtime: "subagent",
      deliveryStatus: "pending",
      ...(error ? { error } : {}),
    });
  }

  private markCompletionDeliveryDelivered(completion: CodexNativeSubagentCompletion): void {
    this.runtime.setDetachedTaskDeliveryStatusByRunId({
      runId: codexNativeSubagentRunId(completion.childThreadId),
      runtime: "subagent",
      deliveryStatus: "delivered",
    });
  }

  private scheduleCompletionDeliveryRetry(childState: ChildState): void {
    if (!childState.pendingCompletion || childState.completionDeliveryTimer) {
      return;
    }
    const attempt = childState.completionDeliveryAttempt;
    const delayMs =
      this.completionDeliveryRetryDelaysMs[
        Math.min(attempt, this.completionDeliveryRetryDelaysMs.length - 1)
      ];
    childState.completionDeliveryAttempt += 1;
    childState.completionDeliveryTimer = setTimeout(() => {
      childState.completionDeliveryTimer = undefined;
      const state = this.parentStates.get(childState.parentThreadId);
      if (!state) {
        return;
      }
      void this.deliverPendingCompletion(state, childState);
    }, delayMs);
    unrefTimer(childState.completionDeliveryTimer);
  }

  private finalizeCompletionTask(completion: CodexNativeSubagentCompletion, eventAt: number): void {
    this.runtime.finalizeTaskRunByRunId({
      runId: codexNativeSubagentRunId(completion.childThreadId),
      runtime: "subagent",
      status: completion.status,
      endedAt: eventAt,
      lastEventAt: eventAt,
      ...(completion.status === "succeeded" ? {} : { error: completion.result }),
      progressSummary: completion.result,
      terminalSummary: completion.result,
    });
  }

  private registerChildThread(parentThreadId: string, childThreadId: string): void {
    const normalizedParentThreadId = parentThreadId.trim();
    const normalizedChildThreadId = childThreadId.trim();
    if (!normalizedParentThreadId || !normalizedChildThreadId) {
      return;
    }
    this.childThreadParents.set(normalizedChildThreadId, normalizedParentThreadId);
    let childState = this.childStates.get(normalizedChildThreadId);
    if (!childState) {
      childState = {
        childThreadId: normalizedChildThreadId,
        parentThreadId: normalizedParentThreadId,
        transcriptPollAttempt: 0,
        transcriptTerminal: false,
        completionDeliveryAttempt: 0,
      };
      this.childStates.set(normalizedChildThreadId, childState);
    }
    this.scheduleTranscriptPoll(childState);
  }

  private ensureChildState(parentThreadId: string, childThreadId: string): ChildState {
    this.registerChildThread(parentThreadId, childThreadId);
    return this.childStates.get(childThreadId.trim())!;
  }

  private scheduleTranscriptPoll(childState: ChildState): void {
    if (!this.codexHome || childState.transcriptTerminal || childState.transcriptPollTimer) {
      return;
    }
    const attempt = childState.transcriptPollAttempt;
    const delayMs =
      this.transcriptPollDelaysMs[Math.min(attempt, this.transcriptPollDelaysMs.length - 1)];
    childState.transcriptPollAttempt += 1;
    childState.transcriptPollTimer = setTimeout(() => {
      childState.transcriptPollTimer = undefined;
      void this.reconcileChildTranscript(childState.childThreadId)
        .catch((error) => {
          embeddedAgentLog.warn("Failed to reconcile Codex native subagent transcript", {
            childThreadId: childState.childThreadId,
            error: formatErrorMessage(error),
          });
          return false;
        })
        .then((reconciled) => {
          if (!reconciled) {
            this.scheduleTranscriptPoll(childState);
          }
        });
    }, delayMs);
    unrefTimer(childState.transcriptPollTimer);
  }

  private clearTimers(): void {
    if (this.taskRowReconcileTimer) {
      clearInterval(this.taskRowReconcileTimer);
      this.taskRowReconcileTimer = undefined;
    }
    for (const childState of this.childStates.values()) {
      if (childState.transcriptPollTimer) {
        clearTimeout(childState.transcriptPollTimer);
        childState.transcriptPollTimer = undefined;
      }
      if (childState.completionDeliveryTimer) {
        clearTimeout(childState.completionDeliveryTimer);
        childState.completionDeliveryTimer = undefined;
      }
    }
  }

  private startTaskRowReconciler(intervalMs: number): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    this.taskRowReconcileTimer = setInterval(
      () => {
        void this.reconcileKnownTaskRows().catch((error) => {
          embeddedAgentLog.warn("Failed to reconcile Codex native subagent task rows", {
            error: formatErrorMessage(error),
          });
        });
      },
      Math.max(1, Math.floor(intervalMs)),
    );
    unrefTimer(this.taskRowReconcileTimer);
  }

  async reconcileKnownTaskRows(): Promise<void> {
    if (!this.codexHome) {
      return;
    }
    const tasks = this.runtime.listTaskRecords();
    for (const task of tasks) {
      if (!this.shouldReconcileCodexNativeTask(task)) {
        continue;
      }
      const childThreadId = task.runId!.slice("codex-thread:".length).trim();
      if (!childThreadId) {
        continue;
      }
      const transcriptCompletion = await findTranscriptCompletion({
        codexHome: this.codexHome,
        childThreadId,
      });
      if (!transcriptCompletion) {
        continue;
      }
      const parentThreadId =
        transcriptCompletion.completion.parentThreadId ??
        this.childThreadParents.get(childThreadId);
      if (!parentThreadId) {
        embeddedAgentLog.warn("Codex native subagent transcript did not include a parent thread", {
          childThreadId,
          transcriptPath: transcriptCompletion.transcriptPath,
        });
        continue;
      }
      let state = this.parentStates.get(parentThreadId);
      if (!state) {
        if (!task.requesterSessionKey) {
          continue;
        }
        this.registerParent({
          parentThreadId,
          requesterSessionKey: task.requesterSessionKey,
          agentId: task.agentId,
        });
        state = this.parentStates.get(parentThreadId);
      } else {
        state.requesterSessionKey = state.requesterSessionKey ?? task.requesterSessionKey;
        state.agentId = state.agentId ?? task.agentId;
      }
      if (!state) {
        continue;
      }
      this.registerChildThread(parentThreadId, childThreadId);
      const childState = this.childStates.get(childThreadId);
      if (childState) {
        childState.transcriptPath = transcriptCompletion.transcriptPath;
      }
      await this.processCompletion(
        state,
        transcriptCompletion.completion,
        transcriptCompletion.completion.completedAt,
      );
    }
  }

  private async reconcileExistingRunningTasksForParent(state: ParentState): Promise<void> {
    if (!this.codexHome) {
      return;
    }
    const tasks = this.runtime.listTaskRecords();
    for (const task of tasks) {
      if (!this.shouldReconcileCodexNativeTask(task)) {
        continue;
      }
      if (state.requesterSessionKey && task.requesterSessionKey !== state.requesterSessionKey) {
        continue;
      }
      const childThreadId = task.runId!.slice("codex-thread:".length).trim();
      if (!childThreadId) {
        continue;
      }
      this.registerChildThread(state.parentThreadId, childThreadId);
      await this.reconcileChildTranscript(childThreadId);
    }
  }

  private shouldReconcileCodexNativeTask(task: CodexNativeTaskRecord): boolean {
    if (
      task.runtime !== "subagent" ||
      task.taskKind !== "codex-native" ||
      !task.runId?.startsWith("codex-thread:")
    ) {
      return false;
    }
    if (
      task.status === "running" ||
      task.status === "queued" ||
      task.deliveryStatus === "pending"
    ) {
      return true;
    }
    return task.deliveryStatus === "not_applicable" && this.isRecentTerminalTask(task);
  }

  private isRecentTerminalTask(task: CodexNativeTaskRecord): boolean {
    if (
      task.status !== "succeeded" &&
      task.status !== "failed" &&
      task.status !== "timed_out" &&
      task.status !== "cancelled" &&
      task.status !== "lost"
    ) {
      return false;
    }
    const earliestRelevantAt = this.startedAt - RECENT_TERMINAL_TASK_RECONCILE_GRACE_MS;
    return [task.createdAt, task.startedAt, task.endedAt, task.lastEventAt].some(
      (timestamp) => typeof timestamp === "number" && timestamp >= earliestRelevantAt,
    );
  }
}

function buildCompletionDedupeKey(
  parentThreadId: string,
  completion: CodexNativeSubagentCompletion,
): string {
  const hash = createHash("sha256").update(completion.result).digest("hex").slice(0, 16);
  return `${parentThreadId}:${completion.childThreadId}:${completion.status}:${hash}`;
}

function isDurableParentCompletionDelivery(delivery: unknown): boolean {
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) {
    return false;
  }
  const record = delivery as Record<string, unknown>;
  if (record.delivered !== true) {
    return false;
  }
  if (record.path === "steered") {
    return true;
  }
  if (record.path !== "direct") {
    return false;
  }
  const phases = Array.isArray(record.phases) ? record.phases : undefined;
  if (!phases) {
    return true;
  }
  return phases.some(
    (phase) =>
      isJsonObject(phase) &&
      phase.phase === "direct-primary" &&
      phase.delivered === true &&
      phase.path === "direct",
  );
}

function readSpawnParentThreadId(thread: JsonObject | undefined): string | undefined {
  const source = isJsonObject(thread?.source) ? thread.source : undefined;
  const subAgent = isJsonObject(source?.subAgent) ? source.subAgent : undefined;
  const spawn = isJsonObject(subAgent?.thread_spawn) ? subAgent.thread_spawn : undefined;
  return readString(spawn, "parent_thread_id")?.trim();
}

function readString(record: JsonObject | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
}

async function findTranscriptCompletion(params: {
  codexHome: string;
  childThreadId: string;
  transcriptPath?: string;
}): Promise<
  | {
      transcriptPath: string;
      completion: TranscriptCompletion;
    }
  | undefined
> {
  const transcriptPath =
    params.transcriptPath ??
    (await findTranscriptPath({
      codexHome: params.codexHome,
      childThreadId: params.childThreadId,
    }));
  if (!transcriptPath) {
    return undefined;
  }
  const completion = await readTranscriptCompletion(transcriptPath, params.childThreadId);
  return completion ? { transcriptPath, completion } : undefined;
}

async function findTranscriptPath(params: {
  codexHome: string;
  childThreadId: string;
}): Promise<string | undefined> {
  const sessionsDir = path.join(params.codexHome, "sessions");
  const stack = [sessionsDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
        continue;
      }
      if (
        entry.isFile() &&
        entry.name.endsWith(".jsonl") &&
        entry.name.includes(params.childThreadId)
      ) {
        return entryPath;
      }
    }
  }
  return undefined;
}

async function readTranscriptCompletion(
  transcriptPath: string,
  childThreadId: string,
): Promise<TranscriptCompletion | undefined> {
  let contents: string;
  try {
    contents = await fs.readFile(transcriptPath, "utf8");
  } catch {
    return undefined;
  }
  let parentThreadId: string | undefined;
  let completion: TranscriptCompletion | undefined;
  for (const line of contents.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let entry: JsonValue;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isJsonObject(entry)) {
      continue;
    }
    const payload = isJsonObject(entry.payload) ? entry.payload : undefined;
    if (!payload) {
      continue;
    }
    if (readString(entry, "type") === "session_meta") {
      parentThreadId = readTranscriptParentThreadId(payload) ?? parentThreadId;
      continue;
    }
    if (readString(entry, "type") !== "event_msg") {
      continue;
    }
    const payloadType = readString(payload, "type");
    if (payloadType === "task_complete") {
      completion = {
        childThreadId,
        parentThreadId,
        status: "succeeded",
        statusLabel: "task_complete",
        result:
          readString(payload, "last_agent_message")?.trim() ||
          readString(payload, "message")?.trim() ||
          "(no output)",
        completedAt: secondsToMillis(readNumber(payload, "completed_at")) ?? readTimestamp(entry),
      };
    } else if (payloadType === "task_failed") {
      const result =
        readString(payload, "last_agent_message")?.trim() ||
        readString(payload, "error")?.trim() ||
        readString(payload, "message")?.trim() ||
        "Codex native subagent failed.";
      completion = {
        childThreadId,
        parentThreadId,
        status: "failed",
        statusLabel: "task_failed",
        result,
        completedAt: readTimestamp(entry),
      };
    }
  }
  return completion;
}

function readTranscriptParentThreadId(payload: JsonObject): string | undefined {
  const source = isJsonObject(payload.source) ? payload.source : undefined;
  const subagent =
    (isJsonObject(source?.subagent) ? source.subagent : undefined) ??
    (isJsonObject(source?.subAgent) ? source.subAgent : undefined);
  const spawn = isJsonObject(subagent?.thread_spawn) ? subagent.thread_spawn : undefined;
  return readString(spawn, "parent_thread_id")?.trim();
}

function readNumber(record: JsonObject, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function secondsToMillis(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Math.round(value * 1000);
}

function readTimestamp(entry: JsonObject): number | undefined {
  const timestamp = readString(entry, "timestamp");
  if (!timestamp) {
    return undefined;
  }
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}
