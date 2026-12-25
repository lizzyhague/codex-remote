import { Readable } from "node:stream";
import { localText, type LocalText } from "../shared/local-text.ts";
import {
  type ClientRequest,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";

import {
  decodeHealth,
  decodeLeaseResponse,
  decodeRenewResponse,
  decodeTicket,
  decodeUploadResponse,
  leaseIdOf,
  SharedUploadProtocolError,
} from "./decode.ts";
import { resolveSharedUploadSocket } from "./paths.ts";
import {
  type AttachmentBinding,
  type AttachmentLease,
  type PublicAttachment,
  SharedUploadError,
  type UploadTicket,
} from "./types.ts";

const MAX_RESPONSE_BYTES = 1_048_576;

/** Total deadline for a regular JSON request, from sending it through receiving the complete response. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Total streaming upload deadline, matching the shared service ticket lifetime; uploads cannot succeed after expiry. */
const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** Maximum time with no bytes in either socket direction during upload, including while awaiting the response. */
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

export type SharedUploadClientOptions = {
  requestTimeoutMs?: number;
  uploadTimeoutMs?: number;
  idleTimeoutMs?: number;
};

/** Public messages for shared-service error codes. Original downstream text is written only to service logs. */
const PUBLIC_ERROR_MESSAGES: Record<string, LocalText> = {
  content_length_required: localText("upload.contentLengthRequired"),
  content_length_mismatch: localText("upload.contentLengthMismatch"),
  size_mismatch: localText("upload.sizeMismatch"),
  invalid_size: localText("upload.invalidSize"),
  file_too_large: localText("error.uploadTooLarge"),
  invalid_filename: localText("upload.invalidFilename"),
  missing_ticket: localText("error.uploadTicketMissing"),
  invalid_ticket: localText("upload.invalidTicket"),
  ticket_unavailable: localText("upload.ticketUnavailable"),
  attachments_required: localText("upload.attachmentsRequired"),
  invalid_attachments: localText("upload.invalidAttachments"),
  invalid_attachment_id: localText("upload.invalidAttachmentId"),
  attachment_unavailable: localText("upload.attachmentUnavailable"),
  lease_unavailable: localText("upload.leaseUnavailable"),
  disk_low: localText("upload.diskLow"),
};

export class SharedUploadClient {
  readonly #socketPath: string;
  readonly #requestTimeoutMs: number;
  readonly #uploadTimeoutMs: number;
  readonly #idleTimeoutMs: number;

  constructor(
    socketPath = resolveSharedUploadSocket(),
    options: SharedUploadClientOptions = {},
  ) {
    this.#socketPath = socketPath;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  }

  async createTicket(input: AttachmentBinding & {
    originalName: string;
    declaredMime: string;
    expectedSize: number;
  }): Promise<UploadTicket> {
    const value = await this.#jsonRequest("POST", "/v1/tickets", input);
    return decoded(() => decodeTicket(value, input));
  }

  /**
   * Streams the browser request body to the shared service. A body interruption, `signal` cancellation,
   * idle timeout, or total deadline destroys the same downstream request and ends with `SharedUploadError`.
   */
  async upload(
    ticket: string,
    contentLength: number,
    source: IncomingMessage,
    signal?: AbortSignal,
  ): Promise<PublicAttachment> {
    const value = await this.#send({
      method: "POST",
      route: "/v1/uploads",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": contentLength,
        "x-upload-ticket": ticket,
      },
      source,
      signal,
      totalTimeoutMs: this.#uploadTimeoutMs,
    });
    return decoded(() => decodeUploadResponse(value));
  }

  /** Stream a checked file without hiding source errors such as a change detected before its final chunk. */
  async uploadStream(
    ticket: string,
    contentLength: number,
    source: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<PublicAttachment> {
    if (signal?.aborted) throw cancelledError(signal.reason);
    const value = await this.#send({
      method: "POST", route: "/v1/uploads",
      headers: { "content-type": "application/octet-stream", "content-length": contentLength, "x-upload-ticket": ticket },
      source: Readable.from(source), preserveSourceError: true,
      signal, totalTimeoutMs: this.#uploadTimeoutMs,
    });
    return decoded(() => decodeUploadResponse(value));
  }

  /** Resolve as soon as content headers arrive; the JSON deadline must not limit the download body. */
  getContent(binding: AttachmentBinding, attachmentId: string, signal?: AbortSignal): Promise<IncomingMessage> {
    const body = Buffer.from(JSON.stringify(binding));
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        socketPath: this.#socketPath, path: `/v1/attachments/${encodeURIComponent(attachmentId)}/content`,
        method: "POST", ...(signal ? { signal } : {}),
        headers: { "content-type": "application/json", "content-length": body.byteLength },
      }, (response) => {
        if (response.statusCode === 200) {
          clearTimeout(totalTimer);
          resolve(response);
          return;
        }
        const invalid = () => new SharedUploadError("invalid_response", localText("upload.invalidResponse"), 502);
        void collectResponse(response).then(() => reject(invalid()), (error: unknown) => {
          const status = response.statusCode ?? 502;
          reject(status >= 400 && status < 500 ? error : invalid());
        }).finally(() => clearTimeout(totalTimer));
      });
      const totalTimer = setTimeout(() => request.destroy(timeoutError()), this.#requestTimeoutMs);
      request.setTimeout(this.#idleTimeoutMs, () => request.destroy(timeoutError()));
      request.on("error", (error) => {
        clearTimeout(totalTimer);
        reject(signal?.aborted ? cancelledError(signal.reason)
          : error instanceof SharedUploadError ? error : connectionError(error));
      });
      request.end(body);
    });
  }

  async createLease(
    binding: AttachmentBinding,
    ownerId: string,
    attachmentIds: string[],
  ): Promise<AttachmentLease> {
    const value = await this.#jsonRequest(
      "POST",
      "/v1/leases",
      { ...binding, ownerId, attachmentIds },
    );
    try {
      return decoded(() => decodeLeaseResponse(value, binding, ownerId, attachmentIds));
    } catch (error) {
      // The server has already created the lease. If it cannot be passed to Codex, release it promptly;
      // if release fails, rely on its natural 15-minute expiry.
      const leaseId = leaseIdOf(value);
      if (leaseId) await this.releaseLease(leaseId, ownerId).catch(() => {});
      throw error;
    }
  }

  async renewLease(leaseId: string, ownerId: string): Promise<{ leaseId: string; expiresAtMs: number }> {
    const value = await this.#jsonRequest(
      "POST",
      `/v1/leases/${encodeURIComponent(leaseId)}/renew`,
      { ownerId },
    );
    return decoded(() => decodeRenewResponse(value, leaseId));
  }

  async releaseLease(leaseId: string, ownerId: string): Promise<void> {
    await this.#jsonRequest("POST", `/v1/leases/${encodeURIComponent(leaseId)}/release`, { ownerId });
  }

  async health(): Promise<{ status: string }> {
    const value = await this.#jsonRequest("GET", "/healthz", undefined);
    return decoded(() => decodeHealth(value));
  }

  #jsonRequest(method: string, route: string, value: unknown): Promise<unknown> {
    const body = value === undefined ? null : Buffer.from(JSON.stringify(value));
    return this.#send({
      method,
      route,
      headers: body
        ? { "content-type": "application/json", "content-length": body.byteLength }
        : undefined,
      body,
      totalTimeoutMs: this.#requestTimeoutMs,
    });
  }

  #send(options: {
    method: string;
    route: string;
    headers?: Record<string, string | number> | undefined;
    body?: Buffer | null;
    source?: IncomingMessage | Readable;
    preserveSourceError?: boolean;
    signal?: AbortSignal | undefined;
    totalTimeoutMs: number;
  }): Promise<unknown> {
    const { source, signal } = options;
    return new Promise((resolve, reject) => {
      let settled = false;
      let request: ClientRequest | null = null;
      let sent = !source;
      let received = false;
      let responseValue: unknown;
      const succeed = () => { if (sent && received) finish(null, responseValue); };
      const finish = (error: Error | null, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        signal?.removeEventListener("abort", onAbort);
        if (!options.preserveSourceError) source?.off("error", onSourceError);
        source?.off("close", onSourceClose);
        source?.off("end", onSourceEnd);
        if (error) {
          if (request) {
            source?.unpipe(request);
            request.destroy();
          }
          if (options.preserveSourceError) source?.destroy();
          reject(error);
        } else {
          resolve(value);
        }
      };
      const onAbort = () => {
        finish(cancelledError(signal?.reason));
      };
      const onSourceEnd = () => { sent = true; succeed(); };
      const onSourceError = (error: Error) => finish(options.preserveSourceError ? error : interruptedError());
      const onSourceClose = () => {
        const complete = source && "complete" in source ? source.complete : source?.readableEnded;
        if (!complete) finish(interruptedError());
      };
      const totalTimer = setTimeout(() => {
        console.error(`A shared upload service request exceeded its total time limit: ${options.method} ${options.route}`);
        finish(timeoutError());
      }, options.totalTimeoutMs);

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      request = httpRequest({
        socketPath: this.#socketPath,
        path: options.route,
        method: options.method,
        headers: options.headers,
      }, (response) => {
        void collectResponse(response).then(
          (value) => { received = true; responseValue = value; succeed(); },
          (error: unknown) => {
            if (settled) return;
            finish(error instanceof SharedUploadError
              ? error
              : connectionError(error instanceof Error ? error : new Error(String(error))));
          },
        );
      });
      // Another error may arrive after destroy(), so this cannot use once.
      request.on("error", (error) => {
        if (!settled) finish(connectionError(error));
      });
      request.setTimeout(this.#idleTimeoutMs, () => {
        if (settled) return;
        console.error(`A shared upload service request made no progress for too long: ${options.method} ${options.route}`);
        finish(timeoutError());
      });
      if (source) {
        source.once("end", onSourceEnd);
        source.on("error", onSourceError);
        source.once("close", onSourceClose);
        source.pipe(request);
      } else {
        request.end(options.body ?? undefined);
      }
    });
  }
}

function decoded<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    if (error instanceof SharedUploadProtocolError) {
      console.error(`A shared upload service response does not follow the /v1 protocol: ${error.detail}`);
    }
    throw error;
  }
}

async function collectResponse(response: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const raw of response) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    length += chunk.byteLength;
    if (length > MAX_RESPONSE_BYTES) {
      console.error("A shared upload service response exceeded 1 MiB.");
      throw new SharedUploadError("response_too_large", localText("upload.responseTooLarge"), 502);
    }
    chunks.push(chunk);
  }
  let value: unknown = null;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    // Handle each status code below.
  }
  const status = response.statusCode ?? 502;
  if (status >= 400) throw downstreamError(value, status);
  if (status < 200 || status >= 300 || typeof value !== "object" || value === null ||
      Array.isArray(value)) {
    console.error(`The shared upload service returned an invalid response: HTTP ${status}`);
    throw new SharedUploadError("invalid_response", localText("upload.invalidResponse"), 502);
  }
  return value;
}

/** Keeps only the stable machine code; this repository defines public messages and logs the original text. */
function downstreamError(value: unknown, status: number): SharedUploadError {
  const error = typeof value === "object" && value !== null &&
      "error" in value && typeof value.error === "object" && value.error !== null
    ? value.error as Record<string, unknown>
    : null;
  const rawCode = typeof error?.code === "string" ? error.code : "";
  const code = /^[a-z][a-z0-9_]{0,63}$/u.test(rawCode) ? rawCode : "upload_service_error";
  console.error(
    `The shared upload service returned error ${code} (HTTP ${status}): ${
      typeof error?.message === "string" ? error.message : "(no message)"
    }`,
  );
  return new SharedUploadError(
    code,
    PUBLIC_ERROR_MESSAGES[code] ?? localText("upload.rejected"),
    status >= 400 && status <= 599 ? status : 502,
  );
}

function timeoutError(): SharedUploadError {
  return new SharedUploadError("upload_service_timeout", localText("upload.timeout"), 504);
}

function interruptedError(): SharedUploadError {
  return new SharedUploadError("upload_interrupted", localText("upload.interrupted"), 400);
}

function connectionError(error: Error): SharedUploadError {
  console.error(`Could not reach the shared upload service: ${error.message}`);
  return new SharedUploadError(
    "upload_service_unavailable",
    localText("upload.unavailable"),
    503,
  );
}

function cancelledError(reason: unknown): SharedUploadError {
  return reason instanceof SharedUploadError
    ? reason : new SharedUploadError("upload_cancelled", localText("upload.cancelled"), 400);
}
