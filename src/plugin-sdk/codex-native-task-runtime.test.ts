import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TaskRecord } from "../tasks/task-registry.types.js";
import { reconcileCodexNativeSubagentTaskRows } from "./codex-native-task-runtime.js";

function makeCodexNativeTask(partial: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: "task-1",
    runtime: "subagent",
    taskKind: "codex-native",
    requesterSessionKey: "agent:main:discord:channel:C123",
    ownerKey: "agent:main:discord:channel:C123",
    scopeKind: "session",
    agentId: "main",
    runId: "codex-thread:child-thread",
    task: "check weather",
    status: "running",
    deliveryStatus: "not_applicable",
    notifyPolicy: "silent",
    createdAt: Date.now(),
    ...partial,
  };
}

describe("codex-native-task-runtime reconciler", () => {
  it("finalizes active native Codex task rows from child transcripts and delivers to the parent", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-codex-reconcile-"));
    const transcriptDir = path.join(
      stateDir,
      "agents",
      "main",
      "agent",
      "codex-home",
      "sessions",
      "2026",
      "05",
      "17",
    );
    await fs.mkdir(transcriptDir, { recursive: true });
    await fs.writeFile(
      path.join(transcriptDir, "rollout-2026-05-17T20-10-37-child-thread.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: {
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: "parent-thread",
                },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-18T03:11:12.008Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            last_agent_message: "child final answer",
            completed_at: 1779073872,
          },
        }),
        "",
      ].join("\n"),
    );

    const finalizeTaskRunByRunId = vi.fn();
    const setDetachedTaskDeliveryStatusByRunId = vi.fn();
    const deliverCodexNativeSubagentCompletion = vi.fn(async () => ({
      delivered: true,
      path: "direct" as const,
    }));

    const count = await reconcileCodexNativeSubagentTaskRows({
      stateDir,
      deps: {
        listTaskRecords: vi.fn(() => [makeCodexNativeTask()]),
        finalizeTaskRunByRunId,
        setDetachedTaskDeliveryStatusByRunId,
        deliverCodexNativeSubagentCompletion,
        now: () => Date.parse("2026-05-18T03:11:20.000Z"),
      },
    });

    expect(count).toBe(1);
    expect(finalizeTaskRunByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:child-thread",
        runtime: "subagent",
        status: "succeeded",
        terminalSummary: "child final answer",
      }),
    );
    expect(deliverCodexNativeSubagentCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterSessionKey: "agent:main:discord:channel:C123",
        parentThreadId: "parent-thread",
        childThreadId: "child-thread",
        result: "child final answer",
      }),
    );
    expect(setDetachedTaskDeliveryStatusByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:child-thread",
        runtime: "subagent",
        deliveryStatus: "delivered",
      }),
    );
  });
});
