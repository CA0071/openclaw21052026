import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CodexNativeTaskRecord } from "openclaw/plugin-sdk/codex-native-task-runtime";
import { describe, expect, it, vi } from "vitest";
import {
  CodexNativeSubagentMonitor,
  registerCodexNativeSubagentMonitor,
} from "./native-subagent-monitor.js";
import type { CodexServerNotification } from "./protocol.js";

function createClient() {
  const handlers = new Set<(notification: CodexServerNotification) => Promise<void> | void>();
  const closeHandlers = new Set<() => void>();
  return {
    addNotificationHandler(
      handler: (notification: CodexServerNotification) => Promise<void> | void,
    ) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    addCloseHandler(handler: (client: never) => void) {
      const closeHandler = () => handler(undefined as never);
      closeHandlers.add(closeHandler);
      return () => {
        closeHandlers.delete(closeHandler);
      };
    },
    async notify(notification: CodexServerNotification) {
      await Promise.all([...handlers].map(async (handler) => await handler(notification)));
    },
    close() {
      for (const handler of closeHandlers) {
        handler();
      }
    },
  };
}

function createRuntime() {
  type DeliveryResult = {
    delivered: boolean;
    path: "direct" | "steered" | "none";
    error?: string;
    phases?: Array<{
      phase: "direct-primary" | "steer-primary" | "steer-fallback";
      delivered: boolean;
      path: "direct" | "steered" | "none";
      error?: string;
    }>;
  };
  return {
    createRunningTaskRun: vi.fn(),
    recordTaskRunProgressByRunId: vi.fn(() => []),
    finalizeTaskRunByRunId: vi.fn(() => []),
    listTaskRecords: vi.fn((): CodexNativeTaskRecord[] => []),
    setDetachedTaskDeliveryStatusByRunId: vi.fn(() => []),
    deliverCodexNativeSubagentCompletion: vi.fn(
      async (): Promise<DeliveryResult> => ({
        delivered: true,
        path: "direct" as const,
      }),
    ),
  };
}

describe("CodexNativeSubagentMonitor", () => {
  it("keeps native subagent task mirroring alive on the shared client", async () => {
    const client = createClient();
    const runtime = createRuntime();
    const monitor = new CodexNativeSubagentMonitor(client, runtime);
    monitor.registerParent({
      parentThreadId: "parent-thread",
      requesterSessionKey: "agent:main:main",
      agentId: "main",
    });

    await client.notify({
      method: "thread/started",
      params: {
        thread: {
          id: "child-thread",
          preview: "inspect the repo",
          source: {
            subAgent: {
              thread_spawn: {
                parent_thread_id: "parent-thread",
                depth: 1,
                agent_nickname: "Engineer",
              },
            },
          },
        },
      },
    });
    await client.notify({
      method: "thread/status/changed",
      params: {
        threadId: "child-thread",
        status: { type: "idle" },
      },
    });

    expect(runtime.createRunningTaskRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:child-thread",
        requesterSessionKey: "agent:main:main",
        label: "Engineer",
        task: "inspect the repo",
      }),
    );
    expect(runtime.finalizeTaskRunByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:child-thread",
        runtime: "subagent",
        status: "succeeded",
      }),
    );
  });

  it("delivers parent wakeups from Codex-native subagent completion notifications", async () => {
    const client = createClient();
    const runtime = createRuntime();
    const monitor = new CodexNativeSubagentMonitor(client, runtime);
    monitor.registerParent({
      parentThreadId: "parent-thread",
      requesterSessionKey: "agent:main:discord:channel:C123",
      agentId: "main",
    });

    const completion: CodexServerNotification = {
      method: "rawResponseItem/completed",
      params: {
        threadId: "parent-thread",
        item: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text:
                '<subagent_notification>{"agent_path":"child-thread","status":{"completed":"child final result"}}' +
                "</subagent_notification>",
            },
          ],
        },
      },
    };

    await client.notify(completion);
    await client.notify(completion);

    expect(runtime.finalizeTaskRunByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:child-thread",
        status: "succeeded",
        terminalSummary: "child final result",
      }),
    );
    expect(runtime.deliverCodexNativeSubagentCompletion).toHaveBeenCalledTimes(1);
    expect(runtime.deliverCodexNativeSubagentCompletion).toHaveBeenCalledWith({
      requesterSessionKey: "agent:main:discord:channel:C123",
      parentThreadId: "parent-thread",
      childThreadId: "child-thread",
      status: "succeeded",
      statusLabel: "completed",
      result: "child final result",
    });
    expect(runtime.setDetachedTaskDeliveryStatusByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:child-thread",
        runtime: "subagent",
        deliveryStatus: "pending",
      }),
    );
    expect(runtime.setDetachedTaskDeliveryStatusByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:child-thread",
        runtime: "subagent",
        deliveryStatus: "delivered",
      }),
    );
  });

  it("retries completion delivery until the parent handoff is durable", async () => {
    vi.useFakeTimers();
    try {
      const client = createClient();
      const runtime = createRuntime();
      runtime.deliverCodexNativeSubagentCompletion
        .mockResolvedValueOnce({
          delivered: false,
          path: "direct" as const,
          error: "completion handoff is still pending",
        })
        .mockResolvedValueOnce({
          delivered: true,
          path: "direct" as const,
          phases: [{ phase: "direct-primary" as const, delivered: true, path: "direct" as const }],
        });
      const monitor = new CodexNativeSubagentMonitor(client, runtime, {
        completionDeliveryRetryDelaysMs: [10],
      });
      monitor.registerParent({
        parentThreadId: "parent-thread",
        requesterSessionKey: "agent:main:discord:channel:C123",
        agentId: "main",
      });

      await client.notify({
        method: "rawResponseItem/completed",
        params: {
          threadId: "parent-thread",
          item: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text:
                  '<subagent_notification>{"agent_path":"child-thread","status":{"completed":"child final result"}}' +
                  "</subagent_notification>",
              },
            ],
          },
        },
      });

      expect(runtime.deliverCodexNativeSubagentCompletion).toHaveBeenCalledTimes(1);
      expect(runtime.setDetachedTaskDeliveryStatusByRunId).not.toHaveBeenCalledWith(
        expect.objectContaining({ deliveryStatus: "delivered" }),
      );

      await vi.advanceTimersByTimeAsync(10);

      expect(runtime.deliverCodexNativeSubagentCompletion).toHaveBeenCalledTimes(2);
      expect(runtime.setDetachedTaskDeliveryStatusByRunId).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "codex-thread:child-thread",
          runtime: "subagent",
          deliveryStatus: "delivered",
        }),
      );

      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles completed native subagents from child rollout transcripts", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-codex-subagent-"));
    const codexHome = path.join(tempDir, "codex-home");
    const transcriptDir = path.join(codexHome, "sessions", "2026", "05", "17");
    await fs.mkdir(transcriptDir, { recursive: true });
    await fs.writeFile(
      path.join(transcriptDir, "rollout-2026-05-17T17-14-08-child-thread.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-05-18T00:14:08.000Z",
          type: "session_meta",
          payload: {
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: "parent-thread",
                  depth: 1,
                },
              },
            },
            thread_source: "subagent",
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-18T00:14:48.094Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            last_agent_message: "child transcript final result",
            completed_at: 1779063288,
          },
        }),
        "",
      ].join("\n"),
    );
    const client = createClient();
    const runtime = createRuntime();
    const monitor = new CodexNativeSubagentMonitor(client, runtime, {
      codexHome,
      transcriptPollDelaysMs: [60_000],
    });
    monitor.registerParent({
      parentThreadId: "parent-thread",
      requesterSessionKey: "agent:main:discord:channel:C123",
      agentId: "main",
    });

    await client.notify({
      method: "item/started",
      params: {
        item: {
          type: "collabAgentToolCall",
          senderThreadId: "parent-thread",
          receiverThreadIds: ["child-thread"],
          tool: "spawn_agent",
          prompt: "check the weather",
        },
      },
    });

    await expect(monitor.reconcileChildTranscript("child-thread")).resolves.toBe(true);

    expect(runtime.finalizeTaskRunByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:child-thread",
        runtime: "subagent",
        status: "succeeded",
        endedAt: 1779063288000,
        terminalSummary: "child transcript final result",
      }),
    );
    expect(runtime.deliverCodexNativeSubagentCompletion).toHaveBeenCalledWith({
      requesterSessionKey: "agent:main:discord:channel:C123",
      parentThreadId: "parent-thread",
      childThreadId: "child-thread",
      status: "succeeded",
      statusLabel: "task_complete",
      result: "child transcript final result",
    });

    client.close();
  });

  it("reconciles existing running native subagent task rows when a parent registers", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-codex-subagent-"));
    const codexHome = path.join(tempDir, "codex-home");
    const transcriptDir = path.join(codexHome, "sessions", "2026", "05", "17");
    await fs.mkdir(transcriptDir, { recursive: true });
    await fs.writeFile(
      path.join(transcriptDir, "rollout-2026-05-17T17-14-08-stale-child.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: {
            source: {
              subagent: { thread_spawn: { parent_thread_id: "parent-thread" } },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-18T00:14:48.094Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            last_agent_message: "stale child final result",
            completed_at: 1779063288,
          },
        }),
        "",
      ].join("\n"),
    );
    const client = createClient();
    const runtime = createRuntime();
    runtime.listTaskRecords.mockReturnValue([
      {
        taskId: "task-1",
        runtime: "subagent",
        taskKind: "codex-native",
        requesterSessionKey: "agent:main:discord:channel:C123",
        ownerKey: "agent:main:discord:channel:C123",
        scopeKind: "session",
        runId: "codex-thread:stale-child",
        task: "check the weather",
        status: "running",
        deliveryStatus: "not_applicable",
        notifyPolicy: "silent",
        createdAt: 1,
      },
    ]);
    const monitor = new CodexNativeSubagentMonitor(client, runtime, {
      codexHome,
      transcriptPollDelaysMs: [60_000],
    });

    monitor.registerParent({
      parentThreadId: "parent-thread",
      requesterSessionKey: "agent:main:discord:channel:C123",
      agentId: "main",
    });
    await vi.waitFor(() => {
      expect(runtime.deliverCodexNativeSubagentCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          childThreadId: "stale-child",
          result: "stale child final result",
        }),
      );
    });

    client.close();
  });

  it("reconciles completed native subagent transcripts from task rows without live child registration", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-codex-subagent-"));
    const codexHome = path.join(tempDir, "codex-home");
    const transcriptDir = path.join(codexHome, "sessions", "2026", "05", "17");
    await fs.mkdir(transcriptDir, { recursive: true });
    await fs.writeFile(
      path.join(transcriptDir, "rollout-2026-05-17T19-35-43-unregistered-child.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-05-18T02:35:44.420Z",
          type: "session_meta",
          payload: {
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: "parent-thread",
                  depth: 1,
                },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-18T02:36:05.301Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            last_agent_message: "unregistered child final result",
            completed_at: 1779071765,
          },
        }),
        "",
      ].join("\n"),
    );
    const client = createClient();
    const runtime = createRuntime();
    runtime.listTaskRecords.mockReturnValue([
      {
        taskId: "task-1",
        runtime: "subagent",
        taskKind: "codex-native",
        requesterSessionKey: "agent:main:discord:channel:C123",
        ownerKey: "agent:main:discord:channel:C123",
        scopeKind: "session",
        runId: "codex-thread:unregistered-child",
        task: "check the weather",
        status: "running",
        deliveryStatus: "not_applicable",
        notifyPolicy: "silent",
        createdAt: 1,
      },
    ]);
    const monitor = new CodexNativeSubagentMonitor(client, runtime, {
      codexHome,
      taskRowReconcileIntervalMs: 0,
    });

    await monitor.reconcileKnownTaskRows();

    expect(runtime.finalizeTaskRunByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:unregistered-child",
        runtime: "subagent",
        status: "succeeded",
        terminalSummary: "unregistered child final result",
      }),
    );
    expect(runtime.deliverCodexNativeSubagentCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterSessionKey: "agent:main:discord:channel:C123",
        parentThreadId: "parent-thread",
        childThreadId: "unregistered-child",
        result: "unregistered child final result",
      }),
    );

    client.close();
  });

  it("reconciles recent terminal native subagent rows that still need parent delivery", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-codex-subagent-"));
    const codexHome = path.join(tempDir, "codex-home");
    const transcriptDir = path.join(codexHome, "sessions", "2026", "05", "17");
    await fs.mkdir(transcriptDir, { recursive: true });
    await fs.writeFile(
      path.join(transcriptDir, "rollout-2026-05-17T19-50-35-mirror-finalized-child.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-05-18T02:50:36.018Z",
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
          timestamp: "2026-05-18T02:57:07.752Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            last_agent_message: "mirror finalized child final result",
            completed_at: 1779073027,
          },
        }),
        "",
      ].join("\n"),
    );
    const client = createClient();
    const runtime = createRuntime();
    const now = Date.now();
    runtime.listTaskRecords.mockReturnValue([
      {
        taskId: "task-1",
        runtime: "subagent",
        taskKind: "codex-native",
        requesterSessionKey: "agent:main:discord:channel:C123",
        ownerKey: "agent:main:discord:channel:C123",
        scopeKind: "session",
        runId: "codex-thread:mirror-finalized-child",
        task: "check the weather",
        status: "succeeded",
        deliveryStatus: "not_applicable",
        notifyPolicy: "silent",
        createdAt: now,
        endedAt: now,
        lastEventAt: now,
      },
    ]);
    const monitor = new CodexNativeSubagentMonitor(client, runtime, {
      codexHome,
      taskRowReconcileIntervalMs: 0,
    });

    await monitor.reconcileKnownTaskRows();

    expect(runtime.setDetachedTaskDeliveryStatusByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:mirror-finalized-child",
        runtime: "subagent",
        deliveryStatus: "pending",
      }),
    );
    expect(runtime.deliverCodexNativeSubagentCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterSessionKey: "agent:main:discord:channel:C123",
        parentThreadId: "parent-thread",
        childThreadId: "mirror-finalized-child",
        result: "mirror finalized child final result",
      }),
    );
    expect(runtime.setDetachedTaskDeliveryStatusByRunId).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "codex-thread:mirror-finalized-child",
        runtime: "subagent",
        deliveryStatus: "delivered",
      }),
    );

    client.close();
  });

  it("registers one monitor per shared app-server client", async () => {
    const client = createClient();
    const runtime = createRuntime();
    registerCodexNativeSubagentMonitor({
      client: client as never,
      parentThreadId: "parent-1",
      requesterSessionKey: "agent:main:main",
      runtime,
    });
    registerCodexNativeSubagentMonitor({
      client: client as never,
      parentThreadId: "parent-2",
      requesterSessionKey: "agent:main:main",
      runtime,
    });

    await client.notify({
      method: "thread/started",
      params: {
        thread: {
          id: "child-2",
          source: {
            subAgent: {
              thread_spawn: {
                parent_thread_id: "parent-2",
                depth: 1,
              },
            },
          },
        },
      },
    });

    expect(runtime.createRunningTaskRun).toHaveBeenCalledTimes(1);
    expect(runtime.createRunningTaskRun).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "codex-thread:child-2" }),
    );
  });

  it("clears reconcile timers when the app-server client closes", async () => {
    vi.useFakeTimers();
    try {
      const client = createClient();
      const runtime = createRuntime();
      const monitor = new CodexNativeSubagentMonitor(client, runtime, {
        codexHome: "/tmp/codex-home",
        taskRowReconcileIntervalMs: 10,
      });

      client.close();
      await vi.advanceTimersByTimeAsync(30);

      expect(runtime.listTaskRecords).not.toHaveBeenCalled();
      monitor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
