import { describe, expect, it, vi } from "vitest";
import { createNativeTelegramAnswerDraftStream } from "./native-answer-draft.js";

describe("createNativeTelegramAnswerDraftStream", () => {
  const createMockApi = () => {
    const sendMessageDraft = vi.fn(
      async (_chatId: unknown, _draftId: number, _text: string, _params?: unknown) => {},
    );
    const sendMessage = vi.fn(async (_chatId: unknown, _text: string, _params?: unknown) => ({
      message_id: 42,
    }));
    return { sendMessageDraft, sendMessage, api: { sendMessageDraft, sendMessage } };
  };

  it("returns undefined when sendMessageDraft is not available", () => {
    const stream = createNativeTelegramAnswerDraftStream({
      api: { sendMessage: vi.fn() } as never,
      chatId: 123,
    });
    expect(stream).toBeUndefined();
  });

  it("sends draft updates via sendMessageDraft", async () => {
    const { api, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    expect(stream).toBeDefined();
    stream.update("Hello");
    await stream.flush();

    expect(sendMessageDraft).toHaveBeenCalledTimes(1);
    expect(sendMessageDraft).toHaveBeenCalledWith(123, expect.any(Number), "Hello", undefined);
  });

  it("messageId remains undefined after stop (no finalize), set after materialize", async () => {
    const { api } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    expect(stream.messageId()).toBeUndefined();

    stream.update("Hello world text");
    await stream.flush();
    expect(stream.messageId()).toBeUndefined();

    await stream.stop();
    expect(stream.messageId()).toBeUndefined();

    const messageId = await stream.materialize?.();
    expect(messageId).toBe(42);
    expect(stream.messageId()).toBe(42);
  });

  it("stop without finalize does not call sendMessage", async () => {
    const { api, sendMessage, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    stream.update("Partial answer");
    await stream.flush();
    expect(sendMessageDraft).toHaveBeenCalledTimes(1);

    await stream.stop();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(stream.messageId()).toBeUndefined();
  });

  it("materialize calls sendMessage to persist the final message", async () => {
    const { api, sendMessage, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    stream.update("Final answer");
    await stream.flush();
    expect(sendMessageDraft).toHaveBeenCalledTimes(1);

    const messageId = await stream.materialize?.();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(123, "Final answer", undefined);
    expect(messageId).toBe(42);
    expect(stream.messageId()).toBe(42);
  });

  it("clear does not call deleteMessage (drafts are ephemeral)", async () => {
    const { api } = createMockApi();
    const deleteMessage = vi.fn();
    (api as Record<string, unknown>).deleteMessage = deleteMessage;
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    stream.update("Some text");
    await stream.flush();
    await stream.clear();

    expect(deleteMessage).not.toHaveBeenCalled();
  });

  it("forceNewMessage allocates a new draftId", async () => {
    const { api, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    stream.update("First draft");
    await stream.flush();
    const firstDraftId = sendMessageDraft.mock.calls[0][1];

    stream.forceNewMessage();

    stream.update("Second draft");
    await stream.flush();
    const secondDraftId = sendMessageDraft.mock.calls[1][1];

    expect(firstDraftId).not.toBe(secondDraftId);
    expect(stream.messageId()).toBeUndefined();
  });

  it("truncates draft text exceeding 4096 chars", async () => {
    const { api, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    const longText = "x".repeat(5000);
    stream.update(longText);
    await stream.flush();

    const sentText = sendMessageDraft.mock.calls[0][2];
    expect(sentText.length).toBe(4096);
  });

  it("stops after sendMessageDraft error and falls back silently", async () => {
    const sendMessageDraft = vi.fn(async () => {
      throw new Error("Bad Request: method is unavailable");
    });
    const warn = vi.fn();
    const stream = createNativeTelegramAnswerDraftStream({
      api: { sendMessageDraft, sendMessage: vi.fn() } as never,
      chatId: 123,
      warn,
    })!;

    stream.update("Failing draft");
    await stream.flush();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("native answer draft failed"));

    sendMessageDraft.mockClear();
    stream.update("After failure");
    await stream.flush();
    expect(sendMessageDraft).not.toHaveBeenCalled();
  });

  it("sendMayHaveLanded returns false during streaming", async () => {
    const { api } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    stream.update("Text");
    await stream.flush();
    expect(stream.sendMayHaveLanded?.()).toBe(false);
  });

  it("passes thread params to sendMessageDraft", async () => {
    const { api, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
      thread: { id: 456, scope: "dm" },
    })!;

    stream.update("Threaded text");
    await stream.flush();

    expect(sendMessageDraft).toHaveBeenCalledWith(123, expect.any(Number), "Threaded text", {
      message_thread_id: 456,
    });
  });

  it("passes reply params to final sendMessage", async () => {
    const { api, sendMessage } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
      thread: { id: 456, scope: "dm" },
      replyToMessageId: 789,
    })!;

    stream.update("Reply text");
    await stream.materialize?.();

    expect(sendMessage).toHaveBeenCalledWith(
      123,
      "Reply text",
      expect.objectContaining({
        message_thread_id: 456,
        reply_to_message_id: 789,
        allow_sending_without_reply: true,
      }),
    );
  });

  it("deduplicates identical draft updates", async () => {
    const { api, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    stream.update("Same text");
    await stream.flush();
    stream.update("Same text");
    await stream.flush();

    expect(sendMessageDraft).toHaveBeenCalledTimes(1);
  });

  it("respects minInitialChars debounce", async () => {
    const { api, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
      minInitialChars: 20,
    })!;

    stream.update("short");
    await stream.flush();
    expect(sendMessageDraft).not.toHaveBeenCalled();

    stream.update("this is long enough text");
    await stream.flush();
    expect(sendMessageDraft).toHaveBeenCalledTimes(1);
  });

  it("materialize calls stop and returns messageId", async () => {
    const { api } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    stream.update("Materialize test");
    const messageId = await stream.materialize?.();
    expect(messageId).toBe(42);
  });

  it("applies renderText for parse mode on draft and final", async () => {
    const { api, sendMessageDraft, sendMessage } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
      renderText: (text) => ({ text: `<b>${text}</b>`, parseMode: "HTML" }),
    })!;

    stream.update("bold");
    await stream.flush();

    expect(sendMessageDraft).toHaveBeenCalledWith(123, expect.any(Number), "<b>bold</b>", {
      parse_mode: "HTML",
    });

    await stream.materialize?.();
    expect(sendMessage).toHaveBeenCalledWith(
      123,
      "<b>bold</b>",
      expect.objectContaining({ parse_mode: "HTML" }),
    );
  });

  it("lastDeliveredText returns raw text after formatted finalization", async () => {
    const { api } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
      renderText: (text) => ({ text: `<b>${text}</b>`, parseMode: "HTML" }),
    })!;

    stream.update("answer text");
    await stream.flush();
    await stream.materialize?.();

    expect(stream.messageId()).toBe(42);
    expect(stream.lastDeliveredText?.()).toBe("answer text");
  });

  it("sendMayHaveLanded returns false after definitive sendMessage rejection", async () => {
    const sendMessageDraft = vi.fn(
      async (_chatId: unknown, _draftId: number, _text: string, _params?: unknown) => {},
    );
    const sendMessage = vi.fn(async () => {
      throw Object.assign(new Error("400: Bad Request: chat not found"), { error_code: 400 });
    });
    const warn = vi.fn();
    const stream = createNativeTelegramAnswerDraftStream({
      api: { sendMessageDraft, sendMessage } as never,
      chatId: 123,
      warn,
    })!;

    stream.update("Text for failed final");
    await stream.materialize?.();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("final sendMessage failed"));
    expect(stream.sendMayHaveLanded?.()).toBe(false);
    expect(stream.messageId()).toBeUndefined();
  });

  it("sendMayHaveLanded returns true after ambiguous network failure", async () => {
    const sendMessageDraft = vi.fn(
      async (_chatId: unknown, _draftId: number, _text: string, _params?: unknown) => {},
    );
    const sendMessage = vi.fn(async () => {
      throw new Error("ETIMEDOUT");
    });
    const warn = vi.fn();
    const stream = createNativeTelegramAnswerDraftStream({
      api: { sendMessageDraft, sendMessage } as never,
      chatId: 123,
      warn,
    })!;

    stream.update("Text for ambiguous final");
    await stream.materialize?.();

    expect(stream.sendMayHaveLanded?.()).toBe(true);
    expect(stream.messageId()).toBeUndefined();
  });

  it("isActive returns true while streaming, false after stop", async () => {
    const { api } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    expect(stream.isActive?.()).toBe(true);

    stream.update("Some text");
    await stream.flush();
    expect(stream.isActive?.()).toBe(true);

    await stream.stop();
    expect(stream.isActive?.()).toBe(false);
  });

  it("isActive returns false after materialize", async () => {
    const { api } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    expect(stream.isActive?.()).toBe(true);

    stream.update("Final text");
    await stream.materialize?.();
    expect(stream.isActive?.()).toBe(false);
  });

  it("materialize sends full text to sendMessage even when draft was truncated to 4096", async () => {
    const { api, sendMessage, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
    })!;

    const longText = "x".repeat(5000);
    stream.update(longText);
    await stream.flush();

    const draftText = sendMessageDraft.mock.calls[0][2];
    expect(draftText.length).toBe(4096);

    await stream.materialize?.();
    const finalText = sendMessage.mock.calls[0][1];
    expect(finalText.length).toBe(5000);
    expect(stream.messageId()).toBe(42);
  });

  it("materialize with renderText sends full rendered text even when draft was truncated", async () => {
    const { api, sendMessage, sendMessageDraft } = createMockApi();
    const stream = createNativeTelegramAnswerDraftStream({
      api: api as never,
      chatId: 123,
      renderText: (text) => ({ text: `<b>${text}</b>`, parseMode: "HTML" as const }),
    })!;

    const longText = "y".repeat(5000);
    stream.update(longText);
    await stream.flush();

    const draftText = sendMessageDraft.mock.calls[0][2];
    expect(draftText.length).toBe(4096);

    await stream.materialize?.();
    const finalText = sendMessage.mock.calls[0][1];
    expect(finalText).toBe(`<b>${longText}</b>`);
    expect(finalText.length).toBe(5007);
  });

  it("draft error mid-stream does not prevent materialize from persisting via sendMessage", async () => {
    let draftCallCount = 0;
    const sendMessageDraft = vi.fn(async () => {
      draftCallCount++;
      if (draftCallCount > 1) {
        throw new Error("Bad Request: draft expired");
      }
    });
    const sendMessage = vi.fn(async () => ({ message_id: 99 }));
    const warn = vi.fn();
    const stream = createNativeTelegramAnswerDraftStream({
      api: { sendMessageDraft, sendMessage } as never,
      chatId: 123,
      warn,
    })!;

    stream.update("First chunk");
    await stream.flush();
    expect(sendMessageDraft).toHaveBeenCalledTimes(1);
    expect(stream.previewRevision?.()).toBe(1);

    stream.update("First chunk plus more text after expiry");
    await stream.flush();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("native answer draft failed"));
    expect(stream.isActive?.()).toBe(false);

    const messageId = await stream.materialize?.();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      123,
      "First chunk plus more text after expiry",
      undefined,
    );
    expect(messageId).toBe(99);
  });

  it("sendMayHaveLanded is false and messageId undefined when sendMessage rejects on materialize after draft expiry", async () => {
    let draftCallCount = 0;
    const sendMessageDraft = vi.fn(async () => {
      draftCallCount++;
      if (draftCallCount > 1) {
        throw new Error("Bad Request: draft expired");
      }
    });
    const sendMessage = vi.fn(async () => {
      throw Object.assign(new Error("403: Forbidden: bot was blocked by the user"), {
        error_code: 403,
      });
    });
    const warn = vi.fn();
    const stream = createNativeTelegramAnswerDraftStream({
      api: { sendMessageDraft, sendMessage } as never,
      chatId: 123,
      warn,
    })!;

    stream.update("Text before expiry");
    await stream.flush();
    stream.update("Text after expiry triggers error");
    await stream.flush();

    await stream.materialize?.();
    expect(stream.messageId()).toBeUndefined();
    expect(stream.sendMayHaveLanded?.()).toBe(false);
  });
});
