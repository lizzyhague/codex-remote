import { englishText, localText, type LocalText } from "../shared/local-text.ts";
import type { TurnStatus } from "../generated/v2/TurnStatus.ts";
import type { TurnStartParams } from "../generated/v2/TurnStartParams.ts";
import type { TurnStartResponse } from "../generated/v2/TurnStartResponse.ts";
import type { TurnInterruptParams } from "../generated/v2/TurnInterruptParams.ts";
import type { TurnInterruptResponse } from "../generated/v2/TurnInterruptResponse.ts";
import type { UserInput } from "../generated/v2/UserInput.ts";

import type { AttachmentDisplayMapping } from "../attachments/path-redaction.ts";
import {
  attachmentDisplayText,
  formatPrivateAttachmentPathsBlock,
  messageAttachmentOf,
  splitUserMessageContent,
  type MessageAttachment,
} from "../attachments/private-paths.ts";
import type { AppServerMessageListener, JsonObject } from "./client.ts";
import type { TurnSettingsOverride } from "./turn-settings.ts";
import {
  publicRawToolView,
  publicToolView,
  type PublicToolView,
} from "./tool-view.ts";
import { asObject } from "../shared/json.ts";

export interface AppServerTransport {
  request<Result = unknown>(method: string, params: unknown): Promise<Result>;
  onNotification(listener: AppServerMessageListener): () => void;
}

export type CodexStreamEvent =
  | { type: "turn_started"; threadId: string; turnId: string }
  | {
    type: "user_message_started";
    threadId: string;
    turnId: string;
    itemId: string;
    text: string;
    attachments: MessageAttachment[];
  }
  | {
    type: "assistant_text_delta";
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
  }
  | {
    type: "tool_output_delta";
    threadId: string;
    turnId: string;
    itemId: string;
    delta: string;
  }
  | {
    type: "tool_started";
    threadId: string;
    turnId: string;
    itemId: string;
    tool: PublicToolView;
  }
  | {
    type: "assistant_text_completed";
    threadId: string;
    turnId: string;
    itemId: string;
    text: string;
  }
  | {
    type: "tool_completed";
    threadId: string;
    turnId: string;
    itemId: string;
    tool: PublicToolView;
  }
  | {
    type: "turn_completed";
    threadId: string;
    turnId: string;
    status: TurnStatus;
    error: string | null;
  }
  | {
    type: "turn_error";
    threadId: string;
    turnId: string;
    message: string;
    willRetry: boolean;
  };

export type CodexTurnAttachment = {
  id: string;
  originalName: string;
  kind: "image" | "file";
  path: string;
  detectedMime: string;
  size: number;
};

const MAX_TURN_INPUT_CHARS = 1_048_576;

export class CodexAttachmentError extends Error {
  readonly code: string;
  readonly text: LocalText;

  constructor(code: string, text: LocalText) {
    super(englishText(text));
    this.text = text;
    this.name = "CodexAttachmentError";
    this.code = code;
  }
}

export class CodexTurnCancelledError extends Error {
  constructor() {
    super("The task was cancelled before it started.");
    this.name = "CodexTurnCancelledError";
  }
}

/** `turn/interrupt` was not acknowledged by the deadline; the caller should force-close the Worker. */
export class CodexInterruptTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Codex did not confirm the stop request within ${timeoutMs} ms.`);
    this.name = "CodexInterruptTimeoutError";
  }
}

const DEFAULT_INTERRUPT_TIMEOUT_MS = 10_000;

/**
 * Manages the current turn in a Codex session and condenses app-server notifications into
 * frontend events. It neither manages WebSockets nor exposes the raw app-server protocol.
 */
export class CodexTurnSession {
  readonly #transport: AppServerTransport;
  readonly #threadId: string;
  readonly #listeners = new Set<(event: CodexStreamEvent) => void>();
  readonly #unsubscribe: () => void;
  #activeTurnId: string | null;
  #starting = false;
  #completedBeforeStartResponse = new Set<string>();
  #rawExecTools = new Map<string, { turnId: string; tool: PublicToolView }>();
  #interruptPromise: Promise<boolean> | null = null;
  #interruptRequestedFor: string | null = null;
  #pendingInterrupt = false;
  #startingInterrupt: {
    promise: Promise<boolean>;
    resolve: (value: boolean) => void;
    reject: (error: unknown) => void;
  } | null = null;
  #submittedUserMessage: { text: string; attachments: MessageAttachment[] } | null = null;
  #attachmentMappings: AttachmentDisplayMapping[] = [];
  readonly #interruptTimeoutMs: number;

  constructor(
    transport: AppServerTransport,
    threadId: string,
    activeTurnId: string | null = null,
    options: { interruptTimeoutMs?: number } = {},
  ) {
    if (!threadId) {
      throw new Error("The Codex session ID must not be empty.");
    }

    this.#transport = transport;
    this.#interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
    this.#threadId = threadId;
    this.#activeTurnId = activeTurnId;
    this.#unsubscribe = transport.onNotification((message) => {
      this.#handleNotification(message);
    });
  }

  get threadId(): string {
    return this.#threadId;
  }

  get activeTurnId(): string | null {
    return this.#activeTurnId;
  }

  onEvent(listener: (event: CodexStreamEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setAttachmentMappings(mappings: readonly AttachmentDisplayMapping[]): void {
    this.#attachmentMappings = [...mappings];
  }

  /** `settings` contains model and permission overrides selected during the session, effective this turn. */
  async startTextTurn(
    text: string,
    attachments: CodexTurnAttachment[] = [],
    settings: TurnSettingsOverride = {},
    deliveryResultsBlock?: string | null,
  ): Promise<string> {
    if (this.#activeTurnId || this.#starting) {
      throw new Error("This session already has a running task.");
    }
    if (!text.trim() && attachments.length === 0) {
      throw new Error("The message text and attachments cannot both be empty.");
    }

    validateCodexTurnAttachments(attachments, text);
    this.#starting = true;
    try {
      if (this.#pendingInterrupt) {
        this.#resolveStartingInterrupt(true);
        throw new CodexTurnCancelledError();
      }
      const displayText = attachmentDisplayText(text, attachments);
      const input: UserInput[] = [
        { type: "text", text: displayText, text_elements: [] },
      ];
      if (attachments.length > 0) {
        input.push({
          type: "text",
          text: formatPrivateAttachmentPathsBlock(attachments.map((attachment) => ({
            id: attachment.id,
            originalName: attachment.originalName,
            path: attachment.path,
            mimeType: attachment.detectedMime,
            size: attachment.size,
          }))),
          text_elements: [],
        });
      }
      if (deliveryResultsBlock) input.push({ type: "text", text: deliveryResultsBlock, text_elements: [] });
      const params: TurnStartParams = {
        threadId: this.#threadId,
        input,
        ...settings,
      };
      if (this.#pendingInterrupt) {
        this.#resolveStartingInterrupt(true);
        throw new CodexTurnCancelledError();
      }
      this.#submittedUserMessage = {
        text: attachments.length > 0 && !text.trim() ? "" : text,
        attachments: attachments.map(messageAttachmentOf),
      };
      const response = await this.#transport.request<TurnStartResponse>(
        "turn/start",
        params,
      );
      const turnId = readTurnStartId(response);

      if (this.#activeTurnId && this.#activeTurnId !== turnId) {
        throw new Error("The task ID returned by Codex does not match the start notification.");
      }
      if (!this.#completedBeforeStartResponse.delete(turnId)) {
        this.#activeTurnId = turnId;
      }
      if (this.#pendingInterrupt) {
        if (this.#activeTurnId) {
          await this.#sendInterrupt(this.#activeTurnId);
        } else {
          this.#resolveStartingInterrupt(true);
        }
      }
      return turnId;
    } catch (error) {
      if (this.#pendingInterrupt && !(error instanceof CodexTurnCancelledError)) {
        this.#rejectStartingInterrupt(error);
      }
      throw error;
    } finally {
      this.#starting = false;
      this.#completedBeforeStartResponse.clear();
    }
  }

  /**
   * Requests interruption of the current turn and waits at most interruptTimeoutMs. Resolution only
   * means Codex acknowledged the request, not that the turn has ended. A timeout rejects with
   * CodexInterruptTimeoutError. Time spent waiting for startup counts toward the same deadline.
   * Repeated calls share one request but track their own deadlines.
   */
  interruptActiveTurn(): Promise<boolean> {
    const request = this.#requestInterrupt();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new CodexInterruptTimeoutError(this.#interruptTimeoutMs)),
        this.#interruptTimeoutMs,
      );
    });
    return Promise.race([request, deadline]).finally(() => clearTimeout(timer));
  }

  #requestInterrupt(): Promise<boolean> {
    if (this.#interruptPromise) {
      return this.#interruptPromise;
    }

    const turnId = this.#activeTurnId;
    if (turnId) {
      return this.#sendInterrupt(turnId);
    }
    if (this.#starting) {
      this.#pendingInterrupt = true;
      const pending = this.#ensureStartingInterrupt();
      this.#interruptPromise = pending.promise.finally(() => {
        this.#interruptPromise = null;
      });
      return this.#interruptPromise;
    }
    return Promise.resolve(false);
  }

  #sendInterrupt(turnId: string): Promise<boolean> {
    if (this.#interruptRequestedFor === turnId) {
      this.#resolveStartingInterrupt(true);
      return Promise.resolve(true);
    }

    const params: TurnInterruptParams = {
      threadId: this.#threadId,
      turnId,
    };
    this.#interruptRequestedFor = turnId;
    this.#interruptPromise = this.#transport
      .request<TurnInterruptResponse>("turn/interrupt", params)
      .then(() => {
        this.#resolveStartingInterrupt(true);
        return true;
      })
      .catch((error: unknown) => {
        this.#interruptRequestedFor = null;
        this.#rejectStartingInterrupt(error);
        throw error;
      })
      .finally(() => {
        this.#interruptPromise = null;
      });
    return this.#interruptPromise;
  }

  #ensureStartingInterrupt(): {
    promise: Promise<boolean>;
    resolve: (value: boolean) => void;
    reject: (error: unknown) => void;
  } {
    if (this.#startingInterrupt) return this.#startingInterrupt;
    let resolve!: (value: boolean) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<boolean>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    this.#startingInterrupt = { promise, resolve, reject };
    return this.#startingInterrupt;
  }

  #resolveStartingInterrupt(value: boolean): void {
    this.#pendingInterrupt = false;
    this.#startingInterrupt?.resolve(value);
    this.#startingInterrupt = null;
  }

  #rejectStartingInterrupt(error: unknown): void {
    this.#pendingInterrupt = false;
    this.#startingInterrupt?.reject(error);
    this.#startingInterrupt = null;
  }

  dispose(): void {
    this.#unsubscribe();
    this.#listeners.clear();
    this.#rawExecTools.clear();
  }

  #handleNotification(message: JsonObject): void {
    const params = asObject(message.params);
    if (!params || params.threadId !== this.#threadId) {
      return;
    }

    const method = message.method;
    if (method === "item/started") {
      const item = asObject(params.item);
      if (
        item?.type === "userMessage" &&
        typeof item.id === "string" &&
        Array.isArray(item.content) &&
        typeof params.turnId === "string"
      ) {
        const received = splitUserMessageContent(item.content.map((value) => {
          const part = asObject(value);
          return part?.type === "text" && typeof part.text === "string" ? part.text : null;
        }));
        const message = this.#submittedUserMessage ?? {
          text: received.text,
          attachments: received.attachments.map(messageAttachmentOf),
        };
        this.#submittedUserMessage = null;
        if (message.text || message.attachments.length > 0) {
          this.#emit({
            type: "user_message_started",
            threadId: this.#threadId,
            turnId: params.turnId,
            itemId: item.id,
            text: message.text,
            attachments: message.attachments,
          });
        }
        return;
      }
      if (item && typeof item.id === "string" && typeof params.turnId === "string") {
        const tool = publicToolView(item, "inProgress", this.#attachmentMappings);
        if (!tool) return;
        this.#emit({
          type: "tool_started",
          threadId: this.#threadId,
          turnId: params.turnId,
          itemId: item.id,
          tool,
        });
      }
      return;
    }

    if (method === "item/completed") {
      this.#handleCompletedItem(params);
      return;
    }

    if (method === "rawResponseItem/completed") {
      this.#handleRawResponseItem(params);
      return;
    }

    if (method === "turn/started") {
      const turn = asObject(params.turn);
      if (!turn || typeof turn.id !== "string") {
        return;
      }
      this.#activeTurnId = turn.id;
      this.#emit({
        type: "turn_started",
        threadId: this.#threadId,
        turnId: turn.id,
      });
      if (this.#pendingInterrupt) {
        void this.#sendInterrupt(turn.id).catch(() => {});
      }
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = readDelta(params);
      if (delta) {
        this.#emit({ type: "assistant_text_delta", ...delta });
      }
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      const delta = readDelta(params);
      if (delta) {
        this.#emit({ type: "tool_output_delta", ...delta });
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = asObject(params.turn);
      if (!turn || typeof turn.id !== "string" || !isTurnStatus(turn.status)) {
        return;
      }
      if (this.#activeTurnId === turn.id) {
        this.#activeTurnId = null;
        this.#interruptRequestedFor = null;
      }
      if (this.#pendingInterrupt) {
        this.#resolveStartingInterrupt(true);
      }
      if (this.#starting) {
        this.#completedBeforeStartResponse.add(turn.id);
      }
      for (const [callId, pending] of this.#rawExecTools) {
        if (pending.turnId === turn.id) this.#rawExecTools.delete(callId);
      }
      const error = asObject(turn.error);
      this.#emit({
        type: "turn_completed",
        threadId: this.#threadId,
        turnId: turn.id,
        status: turn.status,
        error: error && typeof error.message === "string" ? error.message : null,
      });
      return;
    }

    if (method === "error" && typeof params.turnId === "string") {
      const error = asObject(params.error);
      if (!error || typeof error.message !== "string") {
        return;
      }
      this.#emit({
        type: "turn_error",
        threadId: this.#threadId,
        turnId: params.turnId,
        message: error.message,
        willRetry: params.willRetry === true,
      });
    }
  }

  #emit(event: CodexStreamEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  #handleCompletedItem(params: JsonObject): void {
    const item = asObject(params.item);
    if (!item || typeof item.id !== "string" || typeof params.turnId !== "string") {
      return;
    }
    const common = {
      threadId: this.#threadId,
      turnId: params.turnId,
      itemId: item.id,
    };

    if (item.type === "agentMessage" && typeof item.text === "string") {
      this.#emit({ type: "assistant_text_completed", ...common, text: item.text });
      return;
    }
    if (item.type === "exitedReviewMode" && typeof item.review === "string") {
      this.#emit({ type: "assistant_text_completed", ...common, text: item.review });
      return;
    }
    const tool = publicToolView(item, "completed", this.#attachmentMappings);
    if (tool) this.#emit({ type: "tool_completed", ...common, tool });
  }

  #handleRawResponseItem(params: JsonObject): void {
    if (typeof params.turnId !== "string") return;
    const item = asObject(params.item);
    if (!item) return;

    if (item.type === "custom_tool_call") {
      const event = publicRawToolView(item, null, this.#attachmentMappings);
      if (!event || event.phase !== "started" || this.#rawExecTools.has(event.callId)) return;
      this.#rawExecTools.set(event.callId, { turnId: params.turnId, tool: event.tool });
      this.#emit({
        type: "tool_started",
        threadId: this.#threadId,
        turnId: params.turnId,
        itemId: rawExecItemId(event.callId),
        tool: event.tool,
      });
      return;
    }

    if (item.type !== "custom_tool_call_output") return;
    const callId = typeof item.call_id === "string" ? item.call_id : null;
    if (!callId) return;
    const pending = this.#rawExecTools.get(callId);
    if (!pending || pending.turnId !== params.turnId) return;
    const event = publicRawToolView(item, pending.tool, this.#attachmentMappings);
    if (!event || event.phase !== "completed") return;
    this.#rawExecTools.delete(callId);
    this.#emit({
      type: "tool_completed",
      threadId: this.#threadId,
      turnId: params.turnId,
      itemId: rawExecItemId(callId),
      tool: event.tool,
    });
  }
}

export function validateCodexTurnAttachments(
  attachments: CodexTurnAttachment[],
  baseText = "",
): void {
  const missing = attachments.find((attachment) => !attachment.path);
  if (missing) {
    throw new CodexAttachmentError(
      "attachment_unreadable",
      localText("error.attachmentUnreadable", { name: missing.originalName }),
    );
  }
  const displayText = attachmentDisplayText(baseText, attachments);
  const privateBlock = attachments.length === 0
    ? ""
    : formatPrivateAttachmentPathsBlock(attachments.map((attachment) => ({
      id: attachment.id,
      originalName: attachment.originalName,
      path: attachment.path,
      mimeType: attachment.detectedMime,
      size: attachment.size,
    })));
  const inputChars = displayText.length + (privateBlock ? privateBlock.length + 1 : 0);
  if (inputChars > MAX_TURN_INPUT_CHARS) {
    throw new CodexAttachmentError(
      "attachment_context_too_large",
      localText("error.turnInputTooLarge"),
    );
  }
}

function rawExecItemId(callId: string): string {
  return `raw-exec:${callId}`;
}

function readTurnStartId(value: unknown): string {
  const response = asObject(value);
  const turn = response && asObject(response.turn);
  if (!turn || typeof turn.id !== "string") {
    throw new Error("Codex returned an unrecognized turn start result.");
  }
  return turn.id;
}

function readDelta(params: JsonObject): {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
} | null {
  if (
    typeof params.threadId !== "string" ||
    typeof params.turnId !== "string" ||
    typeof params.itemId !== "string" ||
    typeof params.delta !== "string"
  ) {
    return null;
  }
  return {
    threadId: params.threadId,
    turnId: params.turnId,
    itemId: params.itemId,
    delta: params.delta,
  };
}


function isTurnStatus(value: unknown): value is TurnStatus {
  return value === "completed" ||
    value === "interrupted" ||
    value === "failed" ||
    value === "inProgress";
}
