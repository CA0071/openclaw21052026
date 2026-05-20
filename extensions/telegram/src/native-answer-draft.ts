import type { Bot } from "grammy";
import { createFinalizableDraftStreamControlsForState } from "openclaw/plugin-sdk/channel-lifecycle";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { buildTelegramThreadParams, type TelegramThreadSpec } from "./bot/helpers.js";
import type { TelegramDraftStream } from "./draft-stream.js";
import {
  allocateTelegramDraftId,
  normalizeDraftText,
  resolveSendMessageDraftApi,
} from "./native-draft-api.js";
import { isSafeToRetrySendError, isTelegramClientRejection } from "./network-errors.js";
import { normalizeTelegramReplyToMessageId } from "./outbound-params.js";

const DEFAULT_THROTTLE_MS = 1000;

type TelegramDraftPreview = {
  text: string;
  parseMode?: "HTML";
};

type SupersededTelegramPreview = {
  messageId: number;
  textSnapshot: string;
  parseMode?: "HTML";
  visibleSinceMs?: number;
  retain?: boolean;
};

export function createNativeTelegramAnswerDraftStream(params: {
  api: Bot["api"];
  chatId: Parameters<Bot["api"]["sendMessage"]>[0];
  maxChars?: number;
  thread?: TelegramThreadSpec | null;
  replyToMessageId?: number;
  throttleMs?: number;
  minInitialChars?: number;
  renderText?: (text: string) => TelegramDraftPreview;
  onSupersededPreview?: (preview: SupersededTelegramPreview) => void;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}): TelegramDraftStream | undefined {
  const sendMessageDraft = resolveSendMessageDraftApi(params.api);
  if (!sendMessageDraft) {
    return undefined;
  }

  const throttleMs = Math.max(250, params.throttleMs ?? DEFAULT_THROTTLE_MS);
  const minInitialChars = params.minInitialChars;
  const chatId = params.chatId;
  const threadParams = buildTelegramThreadParams(params.thread);
  const replyToMessageId = normalizeTelegramReplyToMessageId(params.replyToMessageId);
  const replyParams =
    replyToMessageId != null
      ? {
          ...threadParams,
          reply_to_message_id: replyToMessageId,
          allow_sending_without_reply: true,
        }
      : threadParams;

  const streamState = { stopped: false, final: false };
  let draftId = allocateTelegramDraftId();
  let streamMessageId: number | undefined;
  let streamVisibleSinceMs: number | undefined;
  let lastSentText = "";
  let lastDeliveredText = "";
  let lastSentParseMode: "HTML" | undefined;
  let previewRevision = 0;
  let pendingFullText = "";
  let messageSendAttempted = false;

  const draftThreadParams =
    threadParams && Object.keys(threadParams).length > 0 ? threadParams : undefined;

  const sendOrEditStreamMessage = async (text: string): Promise<boolean> => {
    if (streamState.stopped && !streamState.final) {
      return false;
    }
    const trimmed = text.trimEnd();
    if (!trimmed) {
      return false;
    }

    const rendered = params.renderText?.(trimmed) ?? { text: trimmed };
    const renderedText = rendered.text.trimEnd();
    const renderedParseMode = rendered.parseMode;
    if (!renderedText) {
      return false;
    }

    pendingFullText = trimmed;

    if (renderedText === lastSentText && renderedParseMode === lastSentParseMode) {
      return true;
    }

    if (minInitialChars != null && previewRevision === 0) {
      if (renderedText.length < minInitialChars) {
        return false;
      }
    }

    const draftText = normalizeDraftText(renderedText);
    if (!draftText) {
      return false;
    }

    lastSentText = renderedText;
    lastSentParseMode = renderedParseMode;

    try {
      await sendMessageDraft(
        chatId,
        draftId,
        draftText,
        renderedParseMode
          ? { ...draftThreadParams, parse_mode: renderedParseMode }
          : draftThreadParams,
      );
      previewRevision += 1;
      streamVisibleSinceMs ??= Date.now();
      lastDeliveredText = trimmed;
      return true;
    } catch (err) {
      streamState.stopped = true;
      params.warn?.(`telegram native answer draft failed: ${formatErrorMessage(err)}`);
      return false;
    }
  };

  const materializeFinalMessage = async (
    text: string,
    parseMode: "HTML" | undefined,
  ): Promise<boolean> => {
    messageSendAttempted = true;
    try {
      const sendParams = parseMode ? { ...replyParams, parse_mode: parseMode } : replyParams;
      const sent = await params.api.sendMessage(chatId, text, sendParams);
      const sentMessageId = sent?.message_id;
      if (typeof sentMessageId !== "number" || !Number.isFinite(sentMessageId)) {
        params.warn?.("telegram native answer draft: missing message id from final sendMessage");
        return false;
      }
      streamMessageId = Math.trunc(sentMessageId);
      streamVisibleSinceMs ??= Date.now();
      lastDeliveredText = pendingFullText;
      return true;
    } catch (err) {
      if (isSafeToRetrySendError(err) || isTelegramClientRejection(err)) {
        messageSendAttempted = false;
      }
      params.warn?.(
        `telegram native answer draft final sendMessage failed: ${formatErrorMessage(err)}`,
      );
      return false;
    }
  };

  const controls = createFinalizableDraftStreamControlsForState({
    throttleMs,
    state: streamState,
    sendOrEditStreamMessage,
  });
  const { loop, update } = controls;

  const stop = async (opts?: { finalize?: boolean }) => {
    await controls.stop();
    if (opts?.finalize && typeof streamMessageId !== "number" && pendingFullText) {
      const rendered = params.renderText?.(pendingFullText) ?? { text: pendingFullText };
      await materializeFinalMessage(rendered.text, rendered.parseMode);
    }
  };

  const clear = async () => {
    await controls.stopForClear();
  };

  const discard = async () => {
    await controls.stopForClear();
  };

  const forceNewMessage = () => {
    streamState.stopped = false;
    streamState.final = false;
    draftId = allocateTelegramDraftId();
    streamMessageId = undefined;
    streamVisibleSinceMs = undefined;
    lastSentText = "";
    lastSentParseMode = undefined;
    lastDeliveredText = "";
    pendingFullText = "";
    previewRevision = 0;
    messageSendAttempted = false;
    loop.resetPending();
    loop.resetThrottleWindow();
  };

  const materialize = async (): Promise<number | undefined> => {
    await stop({ finalize: true });
    return streamMessageId;
  };

  params.log?.(`telegram native answer draft ready (throttleMs=${throttleMs}, draftId=${draftId})`);

  return {
    update,
    flush: loop.flush,
    messageId: () => streamMessageId,
    visibleSinceMs: () => streamVisibleSinceMs,
    previewRevision: () => previewRevision,
    lastDeliveredText: () => lastDeliveredText,
    clear,
    stop: async () => {
      await stop();
    },
    discard,
    materialize,
    forceNewMessage,
    sendMayHaveLanded: () => messageSendAttempted && typeof streamMessageId !== "number",
    isActive: () =>
      !streamState.stopped && !streamState.final && typeof streamMessageId !== "number",
  };
}
