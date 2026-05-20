import fs from "node:fs/promises";
import path from "node:path";
import { buildAnnounceIdempotencyKey } from "../agents/announce-idempotency.js";
import {
  AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION,
  type AgentInternalEventStatus,
} from "../agents/internal-event-contract.js";
import {
  formatAgentInternalEventsForPrompt,
  type AgentInternalEvent,
} from "../agents/internal-events.js";
import {
  deliverSubagentAnnouncement,
  isInternalAnnounceRequesterSession,
  loadRequesterSessionEntry,
  resolveSubagentCompletionOrigin,
} from "../agents/subagent-announce-delivery.js";
import { resolveAnnounceOrigin, type DeliveryContext } from "../agents/subagent-announce-origin.js";
import { resolveStateDir } from "../config/paths.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import {
  createRunningTaskRun,
  finalizeTaskRunByRunId,
  recordTaskRunProgressByRunId,
  setDetachedTaskDeliveryStatusByRunId,
} from "../tasks/detached-task-runtime.js";
import { listTaskRecords, type TaskRecord } from "../tasks/runtime-internal.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";

// Private helper surface for the bundled Codex plugin. This is intentionally
// local-only so Codex can mirror app-server native subagents into OpenClaw's
// task registry without promoting detached task mutation helpers to the public
// plugin SDK.

export {
  CODEX_NATIVE_SUBAGENT_RUN_ID_PREFIX,
  CODEX_NATIVE_SUBAGENT_RUNTIME,
  CODEX_NATIVE_SUBAGENT_STALE_ERROR,
  CODEX_NATIVE_SUBAGENT_TASK_KIND,
} from "../tasks/codex-native-subagent-task.js";

export {
  createRunningTaskRun,
  finalizeTaskRunByRunId,
  listTaskRecords,
  recordTaskRunProgressByRunId,
  setDetachedTaskDeliveryStatusByRunId,
};
export type { TaskRecord as CodexNativeTaskRecord };

export type CodexNativeSubagentCompletionStatus = "succeeded" | "failed" | "cancelled";

type CodexNativeTranscriptCompletion = {
  childThreadId: string;
  parentThreadId?: string;
  status: CodexNativeSubagentCompletionStatus;
  statusLabel: string;
  result: string;
  completedAt?: number;
};

type CodexNativeTaskReconcilerDeps = {
  listTaskRecords: typeof listTaskRecords;
  finalizeTaskRunByRunId: typeof finalizeTaskRunByRunId;
  setDetachedTaskDeliveryStatusByRunId: typeof setDetachedTaskDeliveryStatusByRunId;
  deliverCodexNativeSubagentCompletion: typeof deliverCodexNativeSubagentCompletion;
  now: () => number;
};

type CodexNativeTaskReconcilerOptions = {
  stateDir?: string;
  intervalMs?: number;
  maxTaskAgeMs?: number;
  deps?: Partial<CodexNativeTaskReconcilerDeps>;
};

const CODEX_NATIVE_RUN_ID_PREFIX = "codex-thread:";
const DEFAULT_CODEX_NATIVE_TASK_RECONCILE_INTERVAL_MS = 10_000;
const DEFAULT_CODEX_NATIVE_TASK_RECONCILE_MAX_TASK_AGE_MS = 24 * 60 * 60 * 1_000;

const log = createSubsystemLogger("codex-native-subagent-reconciler");

let codexNativeSubagentTaskReconcilerTimer: ReturnType<typeof setInterval> | undefined;
let codexNativeSubagentTaskReconcileInFlight = false;

export async function deliverCodexNativeSubagentCompletion(params: {
  requesterSessionKey: string;
  parentThreadId: string;
  childThreadId: string;
  status: CodexNativeSubagentCompletionStatus;
  statusLabel?: string;
  result: string;
  taskLabel?: string;
  requesterOrigin?: DeliveryContext;
  signal?: AbortSignal;
}): Promise<Awaited<ReturnType<typeof deliverSubagentAnnouncement>>> {
  const childSessionKey = `codex-thread:${params.childThreadId}`;
  const childRunId = childSessionKey;
  const taskLabel = params.taskLabel?.trim() || "Codex native subagent";
  const statusLabel = params.statusLabel?.trim() || params.status;
  const eventStatus = mapCodexCompletionStatus(params.status);
  const requesterIsSubagent = isInternalAnnounceRequesterSession(params.requesterSessionKey);
  let directOrigin = params.requesterOrigin;
  if (!requesterIsSubagent) {
    const { entry } = loadRequesterSessionEntry(params.requesterSessionKey);
    directOrigin = resolveAnnounceOrigin(entry, params.requesterOrigin);
  }
  const completionDirectOrigin =
    requesterIsSubagent || !directOrigin
      ? directOrigin
      : await resolveSubagentCompletionOrigin({
          childSessionKey,
          requesterSessionKey: params.requesterSessionKey,
          requesterOrigin: directOrigin,
          childRunId,
          spawnMode: "run",
          expectsCompletionMessage: true,
        });
  const internalEvents: AgentInternalEvent[] = [
    {
      type: AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION,
      source: "subagent",
      childSessionKey,
      childSessionId: params.childThreadId,
      announceType: "Codex native subagent",
      taskLabel,
      status: eventStatus,
      statusLabel,
      result: params.result,
      replyInstruction:
        "Use the Codex native subagent result to continue or wrap up the parent task. If this is a Discord/channel session, send the visible response with the message tool instead of only writing a transcript final answer. Reply in your normal assistant voice and do not expose internal notification markup.",
    },
  ];
  const prompt = formatAgentInternalEventsForPrompt(internalEvents);
  const announceId = `codex-native:${params.parentThreadId}:${params.childThreadId}:${params.status}`;
  return await deliverSubagentAnnouncement({
    requesterSessionKey: params.requesterSessionKey,
    announceId,
    triggerMessage: prompt,
    steerMessage: prompt,
    internalEvents,
    summaryLine: taskLabel,
    requesterSessionOrigin: params.requesterOrigin,
    requesterOrigin: completionDirectOrigin ?? directOrigin,
    completionDirectOrigin: completionDirectOrigin ?? directOrigin,
    directOrigin,
    sourceSessionKey: childSessionKey,
    sourceChannel: INTERNAL_MESSAGE_CHANNEL,
    sourceTool: "codex_native_subagent",
    targetRequesterSessionKey: params.requesterSessionKey,
    requesterIsSubagent,
    expectsCompletionMessage: true,
    bestEffortDeliver: true,
    directIdempotencyKey: buildAnnounceIdempotencyKey(announceId),
    signal: params.signal,
  });
}

export function startCodexNativeSubagentTaskReconciler(
  options: CodexNativeTaskReconcilerOptions = {},
): void {
  if (codexNativeSubagentTaskReconcilerTimer) {
    return;
  }
  const intervalMs = normalizePositiveInteger(
    options.intervalMs,
    DEFAULT_CODEX_NATIVE_TASK_RECONCILE_INTERVAL_MS,
  );
  const run = () => {
    if (codexNativeSubagentTaskReconcileInFlight) {
      return;
    }
    codexNativeSubagentTaskReconcileInFlight = true;
    void reconcileCodexNativeSubagentTaskRows(options)
      .catch((error) => {
        log.warn(
          `failed to reconcile Codex native subagent task rows: ${formatErrorMessage(error)}`,
        );
      })
      .finally(() => {
        codexNativeSubagentTaskReconcileInFlight = false;
      });
  };
  codexNativeSubagentTaskReconcilerTimer = setInterval(run, intervalMs);
  codexNativeSubagentTaskReconcilerTimer.unref?.();
  run();
}

export function stopCodexNativeSubagentTaskReconcilerForTest(): void {
  if (codexNativeSubagentTaskReconcilerTimer) {
    clearInterval(codexNativeSubagentTaskReconcilerTimer);
    codexNativeSubagentTaskReconcilerTimer = undefined;
  }
  codexNativeSubagentTaskReconcileInFlight = false;
}

export async function reconcileCodexNativeSubagentTaskRows(
  options: CodexNativeTaskReconcilerOptions = {},
): Promise<number> {
  const deps = resolveCodexNativeTaskReconcilerDeps(options.deps);
  const now = deps.now();
  const maxTaskAgeMs = normalizePositiveInteger(
    options.maxTaskAgeMs,
    DEFAULT_CODEX_NATIVE_TASK_RECONCILE_MAX_TASK_AGE_MS,
  );
  let reconciled = 0;
  for (const task of deps.listTaskRecords()) {
    if (!shouldReconcileCodexNativeTask(task, now, maxTaskAgeMs)) {
      continue;
    }
    const childThreadId = task.runId!.slice(CODEX_NATIVE_RUN_ID_PREFIX.length).trim();
    if (!childThreadId) {
      continue;
    }
    const completion = await findCodexNativeTranscriptCompletion({
      childThreadId,
      codexHomes: resolveCodexNativeCodexHomes({
        stateDir: options.stateDir,
        task,
      }),
    });
    if (!completion) {
      continue;
    }
    const parentThreadId = completion.parentThreadId;
    if (!parentThreadId) {
      log.warn(
        `Codex native subagent transcript did not include a parent thread: ${childThreadId}`,
      );
      continue;
    }
    deps.finalizeTaskRunByRunId({
      runId: task.runId!,
      runtime: "subagent",
      status: completion.status,
      endedAt: completion.completedAt ?? now,
      lastEventAt: completion.completedAt ?? now,
      ...(completion.status === "succeeded" ? {} : { error: completion.result }),
      progressSummary: completion.result,
      terminalSummary: completion.result,
    });
    deps.setDetachedTaskDeliveryStatusByRunId({
      runId: task.runId!,
      runtime: "subagent",
      deliveryStatus: "pending",
    });
    const delivery = await deps.deliverCodexNativeSubagentCompletion({
      requesterSessionKey: task.requesterSessionKey,
      parentThreadId,
      childThreadId,
      status: completion.status,
      statusLabel: completion.statusLabel,
      result: completion.result,
      taskLabel: task.label || task.task,
    });
    if (isDurableCodexNativeParentCompletionDelivery(delivery)) {
      deps.setDetachedTaskDeliveryStatusByRunId({
        runId: task.runId!,
        runtime: "subagent",
        deliveryStatus: "delivered",
      });
    } else {
      deps.setDetachedTaskDeliveryStatusByRunId({
        runId: task.runId!,
        runtime: "subagent",
        deliveryStatus: "pending",
        ...(delivery.error ? { error: delivery.error } : {}),
      });
    }
    reconciled += 1;
  }
  return reconciled;
}

function mapCodexCompletionStatus(
  status: CodexNativeSubagentCompletionStatus,
): AgentInternalEventStatus {
  if (status === "succeeded") {
    return "ok";
  }
  return "error";
}

function resolveCodexNativeTaskReconcilerDeps(
  overrides: Partial<CodexNativeTaskReconcilerDeps> | undefined,
): CodexNativeTaskReconcilerDeps {
  return {
    listTaskRecords,
    finalizeTaskRunByRunId,
    setDetachedTaskDeliveryStatusByRunId,
    deliverCodexNativeSubagentCompletion,
    now: () => Date.now(),
    ...overrides,
  };
}

function shouldReconcileCodexNativeTask(
  task: TaskRecord,
  now: number,
  maxTaskAgeMs: number,
): boolean {
  if (
    task.runtime !== "subagent" ||
    task.taskKind !== "codex-native" ||
    !task.runId?.startsWith(CODEX_NATIVE_RUN_ID_PREFIX) ||
    task.deliveryStatus === "delivered" ||
    task.deliveryStatus === "failed"
  ) {
    return false;
  }
  if (now - task.createdAt > maxTaskAgeMs) {
    return false;
  }
  if (task.status === "running" || task.status === "queued" || task.deliveryStatus === "pending") {
    return true;
  }
  return false;
}

function resolveCodexNativeCodexHomes(params: { stateDir?: string; task: TaskRecord }): string[] {
  const stateDir = path.resolve(params.stateDir?.trim() || resolveStateDir());
  const agentId =
    params.task.agentId?.trim() || resolveAgentIdFromSessionKey(params.task.requesterSessionKey);
  const agentRoot = path.join(stateDir, "agents", agentId);
  return [path.join(agentRoot, "agent", "codex-home"), path.join(agentRoot, "codex-home")];
}

async function findCodexNativeTranscriptCompletion(params: {
  codexHomes: readonly string[];
  childThreadId: string;
}): Promise<CodexNativeTranscriptCompletion | undefined> {
  for (const codexHome of params.codexHomes) {
    const transcriptPath = await findCodexNativeTranscriptPath({
      codexHome,
      childThreadId: params.childThreadId,
    });
    if (!transcriptPath) {
      continue;
    }
    const completion = await readCodexNativeTranscriptCompletion(
      transcriptPath,
      params.childThreadId,
    );
    if (completion) {
      return completion;
    }
  }
  return undefined;
}

async function findCodexNativeTranscriptPath(params: {
  codexHome: string;
  childThreadId: string;
}): Promise<string | undefined> {
  const stack = [path.join(params.codexHome, "sessions")];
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

async function readCodexNativeTranscriptCompletion(
  transcriptPath: string,
  childThreadId: string,
): Promise<CodexNativeTranscriptCompletion | undefined> {
  let contents: string;
  try {
    contents = await fs.readFile(transcriptPath, "utf8");
  } catch {
    return undefined;
  }
  let parentThreadId: string | undefined;
  let completion: CodexNativeTranscriptCompletion | undefined;
  for (const line of contents.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const payload = isRecord(record.payload) ? record.payload : undefined;
    if (!payload) {
      continue;
    }
    if (record.type === "session_meta") {
      parentThreadId = readCodexNativeTranscriptParentThreadId(payload) ?? parentThreadId;
      continue;
    }
    if (record.type !== "event_msg") {
      continue;
    }
    if (payload.type === "task_complete") {
      completion = {
        childThreadId,
        parentThreadId,
        status: "succeeded",
        statusLabel: "task_complete",
        result: readOptionalString(payload.last_agent_message)?.trim() || "(no output)",
        completedAt:
          secondsToMillis(readOptionalNumber(payload.completed_at)) ?? readTimestamp(record),
      };
    } else if (payload.type === "task_failed") {
      completion = {
        childThreadId,
        parentThreadId,
        status: "failed",
        statusLabel: "task_failed",
        result:
          readOptionalString(payload.last_agent_message)?.trim() ||
          readOptionalString(payload.error)?.trim() ||
          "Codex native subagent failed.",
        completedAt: readTimestamp(record),
      };
    }
  }
  return completion;
}

function readCodexNativeTranscriptParentThreadId(
  payload: Record<string, unknown>,
): string | undefined {
  const source = isRecord(payload.source) ? payload.source : undefined;
  const subagent =
    (isRecord(source?.subagent) ? source.subagent : undefined) ??
    (isRecord(source?.subAgent) ? source.subAgent : undefined);
  const spawn = isRecord(subagent?.thread_spawn) ? subagent.thread_spawn : undefined;
  return readOptionalString(spawn?.parent_thread_id)?.trim();
}

function isDurableCodexNativeParentCompletionDelivery(
  delivery: Awaited<ReturnType<typeof deliverSubagentAnnouncement>>,
): boolean {
  if (!delivery.delivered) {
    return false;
  }
  if (delivery.path === "steered") {
    return true;
  }
  if (delivery.path !== "direct") {
    return false;
  }
  const phases = Array.isArray(delivery.phases) ? delivery.phases : undefined;
  if (!phases) {
    return true;
  }
  return phases.some(
    (phase) => phase.phase === "direct-primary" && phase.delivered && phase.path === "direct",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function secondsToMillis(value: number | undefined): number | undefined {
  return typeof value === "number" ? value * 1_000 : undefined;
}

function readTimestamp(record: Record<string, unknown>): number | undefined {
  const timestamp = readOptionalString(record.timestamp);
  if (!timestamp) {
    return undefined;
  }
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}
