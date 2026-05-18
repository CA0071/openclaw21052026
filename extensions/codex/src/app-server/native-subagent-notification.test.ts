import { describe, expect, it } from "vitest";
import {
  extractCodexNativeSubagentCompletions,
  extractCodexNativeSubagentCompletionsFromText,
} from "./native-subagent-notification.js";

describe("Codex native subagent notifications", () => {
  it("parses completed child results from Codex notification XML", () => {
    expect(
      extractCodexNativeSubagentCompletionsFromText(
        '<subagent_notification>{"agent_path":"child-thread","status":{"completed":"done"}}' +
          "</subagent_notification>",
      ),
    ).toEqual([
      {
        childThreadId: "child-thread",
        status: "succeeded",
        statusLabel: "completed",
        result: "done",
      },
    ]);
  });

  it("normalizes failed and cancelled status keys", () => {
    expect(
      extractCodexNativeSubagentCompletionsFromText(
        '<subagent_notification>{"agent_path":"failed-child","status":{"system_error":"boom"}}' +
          "</subagent_notification>\n" +
          '<subagent_notification>{"agent_path":"cancelled-child","status":{"canceled":null}}' +
          "</subagent_notification>",
      ),
    ).toEqual([
      {
        childThreadId: "failed-child",
        status: "failed",
        statusLabel: "system_error",
        result: "boom",
      },
      {
        childThreadId: "cancelled-child",
        status: "cancelled",
        statusLabel: "canceled",
        result: "(no output)",
      },
    ]);
  });

  it("extracts user message completions from raw app-server items", () => {
    expect(
      extractCodexNativeSubagentCompletions({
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
                  '<subagent_notification>{"agent_path":"child-thread","status":{"success":"ok"}}' +
                  "</subagent_notification>",
              },
            ],
          },
        },
      }),
    ).toEqual([
      {
        childThreadId: "child-thread",
        status: "succeeded",
        statusLabel: "success",
        result: "ok",
      },
    ]);
  });

  it("ignores malformed payloads and non-user messages", () => {
    expect(
      extractCodexNativeSubagentCompletionsFromText(
        "<subagent_notification>{not-json}</subagent_notification>",
      ),
    ).toEqual([]);
    expect(
      extractCodexNativeSubagentCompletions({
        method: "rawResponseItem/completed",
        params: {
          item: {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "text",
                text:
                  '<subagent_notification>{"agent_path":"child","status":{"completed":"done"}}' +
                  "</subagent_notification>",
              },
            ],
          },
        },
      }),
    ).toEqual([]);
  });
});
