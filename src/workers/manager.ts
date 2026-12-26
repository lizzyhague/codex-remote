import { findDeliveryLinks } from "../../public/markdown.js";
import { interruptedDeliveries, prepareDeliveries, type DeliveryResult } from "../deliveries/prepare.ts";
import { formatDeliveryResultsBlock } from "../deliveries/message.ts";
import { SessionMetricsStore } from "../sessions/metrics.ts";
import { randomUUID } from "node:crypto";

import {
  CodexAttachmentError,
  CodexInterruptTimeoutError,
  CodexTurnCancelledError,
  type CodexStreamEvent,
  validateCodexTurnAttachments,
} from "../app-server/turn-session.ts";
import type { AttachmentDisplayMapping } from "../attachments/path-redaction.ts";
import {
  AttachmentPathStreamRedactor,
  redactKnownAttachmentPaths,
  redactKnownAttachmentPathsDeep,
} from "../attachments/path-redaction.ts";
import { collectHistoryAttachmentRecords } from "../server/history.ts";
import type { Turn } from "../generated/v2/Turn.ts";
import { AttachmentDisplayIndex } from "./attachment-index.ts";
import type { ApprovalEvent, ApprovalRequest } from "../approvals/broker.ts";
import type { CommandName } from "../commands/catalog.ts";
import type { CommandOptions } from "../commands/runner.ts";
import {
  hasPendingTurnSettings,
  turnSettingsOverride,
  type PendingTurnSettings,
} from "../app-server/turn-settings.ts";
import type { ProjectCatalog } from "../projects/catalog.ts";
import type { OpenedSession } from "../sessions/service.ts";
import type { TrashStore } from "../sessions/trash-store.ts";
import {
  memoryDegradedMessage,
  memoryLowMessage,
  readAvailableMemory,
  type MemoryReading,
} from "../platform/system-resources.ts";
import type { SharedUploadClient } from "../shared-upload/client.ts";
import { publicAttachmentOf } from "../shared-upload/decode.ts";
import {
  SharedUploadError,
  type AttachmentLease,
  type PublicAttachment,
  type ResolvedAttachment,
} from "../shared-upload/types.ts";
import { ProjectTaskLocks } from "../server/project-locks.ts";
import { redactBrowserStreamEvent, toBrowserStreamEvent } from "../server/stream-events.ts";
import { SessionWorker, type SessionWorkerOptions } from "./session-worker.ts";
import type { ApplicationSettingsStore } from "../settings/store.ts";
import type {
  WorkerInteractionEvent,
  WorkerInteractionRequest,
} from "./interaction-broker.ts";
import {
  type StoredWorkerEvent,
  type WorkerPermissionMode,
  type WorkerStateStore,
  type WorkerTask,
  type WorkerTaskKind,
} from "./state-store.ts";
import { asObject } from "../shared/json.ts";
import { PublicError } from "../shared/public-error.ts";
import { englishText, localText, type LocalText, type LocalTextParam } from "../shared/local-text.ts";

const DEFAULT_MAX_WORKERS = 2;
const DEFAULT_MIN_AVAILABLE_MEMORY_BYTES = 1_073_741_824;
const DEFAULT_OFFLINE_GRACE_MS = 10_000;
/** Maximum delay representable by a Node timer (the signed 32-bit integer limit). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_QUEUE_RETRY_MS = 5_000;
const DEFAULT_WORKER_START_TIMEOUT_MS = 120_000;
const DEFAULT_TASK_START_TIMEOUT_MS = 10_000;
const ATTACHMENT_LEASE_RENEW_INTERVAL_MS = 5 * 60 * 1_000;
const ATTACHMENT_LEASE_RENEW_MARGIN_MS = 60_000;
const SESSION_PROJECT_MISMATCH_TEXT = localText("error.sessionProjectMismatch");

export class WorkerManagerError extends PublicError {
  readonly code: string;

  constructor(code: string, text: LocalText) {
    super(text);
    this.name = "WorkerManagerError";
    this.code = code;
  }
}

export type ManagedSessionReady = {
  loadState: "ready";
  opened: OpenedSession;
  /** The session opened with a notice for the browser (currently only degraded memory readings). */
  notice?: LocalText;
  /** Notice that global defaults could not be used. Returned only by this start, not when reopening the Worker. */
  settingsNotice?: LocalText;
  activeTaskId: string | null;
  controlsActiveTask: boolean;
  replayEvents: StoredWorkerEvent[];
};

export type ManagedSessionLoading = {
  loadState: "queued" | "starting";
  /** Internal attachment identity, removed before sending to the browser. */
  projectId: string;
  sessionId: string;
  activeTaskId: string;
  controlsActiveTask: true;
};

export type ManagedSessionOpen = ManagedSessionReady | ManagedSessionLoading;

export type WorkerManagerEvent = StoredWorkerEvent & {
  /** Pending prompts go to all authenticated clients; other events go only to clients viewing the session. */
  audience: "session" | "all";
};

type WorkerFactory = (options: SessionWorkerOptions) => Promise<SessionWorker>;

export type SessionWorkerManagerOptions = {
  store: WorkerStateStore;
  projects: ProjectCatalog;
  trash: TrashStore;
  locks: ProjectTaskLocks;
  codexBinary?: string;
  workingDirectory?: string;
  maxWorkers?: number;
  minAvailableMemoryBytes?: number;
  offlineGraceMs?: number;
  queueRetryMs?: number;
  /** Timeout for Worker initialization and session resume; two minutes by default. */
  workerStartTimeoutMs?: number;
  /** Timeout for a native turn ID after sending the request; ten seconds by default. */
  taskStartTimeoutMs?: number;
  now?: () => number;
  workerFactory?: WorkerFactory;
  availableMemory?: () => Promise<MemoryReading>;
  uploads?: Pick<
    SharedUploadClient,
    "createLease" | "renewLease" | "releaseLease"
  > & Partial<Pick<SharedUploadClient, "createTicket" | "uploadStream">>;
  deliveryRoots?: readonly string[];
  attachmentIndex?: AttachmentDisplayIndex;
  settings?: ApplicationSettingsStore;
};

export type PreparedTaskAttachments = {
  taskId: string;
  lease: AttachmentLease;
};

type ActiveWorker = {
  task: WorkerTask;
  worker: SessionWorker;
  ownerId: string;
  finishing: boolean;
  cleaned: boolean;
  interruptionReason: string | null;
  startTimer: NodeJS.Timeout | null;
  /** The compaction command has reached Codex; from this point the task cannot be stopped. */
  compactIssued: boolean;
  deliveryMessages: Map<string, string>;
  deliveryAbort: AbortController | null;
  nativeTurnId: string | null;
};

/** Source that canceled a starting task; the first source wins and later sources do not overwrite it. */
type LaunchCancelReason = "user_requested" | "backend_stopping";

type LaunchingTask = {
  task: WorkerTask;
  ownerId: string;
  worker: SessionWorker | null;
  cancelReason: LaunchCancelReason | null;
  /**
   * The task is marked running in SQLite and immediately, without an await, sends turn/start or compact.
   * Beyond this boundary a restart cannot replay safely and must record an interruption. Earlier stages perform
   * only repeatable preparation: attachment leases, index registration, Worker creation, and permission restore.
   */
  turnSubmitted: boolean;
  settled: boolean;
};

type ProvisionalWorker = {
  worker: SessionWorker;
  closeTimer: NodeJS.Timeout | null;
};

type WorkerOperation = {
  worker: SessionWorker | null;
  ownsWorker: boolean;
  countsCapacity: boolean;
  closeRequested: boolean;
  done: Promise<void>;
  resolveDone: () => void;
};

/**
 * Backend session manager. Browser connections only attach and detach; tasks, writers, approvals, and event
 * logs live here, so disconnecting a page does not destroy a running turn.
 */
export class SessionWorkerManager {
  readonly metrics = new SessionMetricsStore();
  readonly #store: WorkerStateStore;
  readonly #projects: ProjectCatalog;
  readonly #trash: TrashStore;
  readonly #locks: ProjectTaskLocks;
  readonly #codexBinary: string | undefined;
  readonly #workingDirectory: string | undefined;
  readonly #maxWorkers: number;
  readonly #minAvailableMemoryBytes: number;
  readonly #offlineGraceMs: number;
  readonly #queueRetryMs: number;
  readonly #workerStartTimeoutMs: number;
  readonly #taskStartTimeoutMs: number;
  readonly #now: () => number;
  readonly #workerFactory: WorkerFactory;
  readonly #availableMemory: () => Promise<MemoryReading>;
  readonly #deliveryRoots: readonly string[];
  readonly #uploads: SessionWorkerManagerOptions["uploads"];
  readonly #attachmentIndex: AttachmentDisplayIndex | null;
  readonly #settings: ApplicationSettingsStore | undefined;
  readonly #pathRedactors = new Map<string, AttachmentPathStreamRedactor>();
  readonly #listeners = new Set<(event: WorkerManagerEvent) => void>();
  readonly #workers = new Map<string, ActiveWorker>();
  readonly #launching = new Map<string, LaunchingTask>();
  readonly #provisionalWorkers = new Map<string, ProvisionalWorker>();
  readonly #authenticatedClients = new Set<string>();
  readonly #clientSessions = new Map<string, string>();
  /** Last session settings confirmed by the user; each task's effective permissions are fixed in WorkerTask. */
  readonly #sessionDesiredFullAccess = new Map<string, boolean>();
  /** Model and permissions selected during a turn for the next `turn/start`; also persisted in SQLite. */
  readonly #sessionPendingTurnSettings = new Map<string, PendingTurnSettings | null>();
  readonly #threadOperationTails = new Map<string, Promise<void>>();
  readonly #attachmentLeases = new Map<string, AttachmentLease>();
  readonly #workerStartControllers = new Set<AbortController>();
  readonly #workerOperations = new Set<WorkerOperation>();
  /** Worker shutdowns and cleanup no longer in searchable maps but still finishing; total shutdown awaits them. */
  readonly #closingWork = new Set<Promise<void>>();
  /** Admitted attachment-index operations; shutdown waits for them before draining the index. */
  readonly #indexOperations = new Set<Promise<unknown>>();
  #workerReservations = 0;
  #offlineSinceMs: number | null = null;
  #offlineTimer: NodeJS.Timeout | null = null;
  #queueRetryTimer: NodeJS.Timeout | null = null;
  #attachmentLeaseTimer: NodeJS.Timeout | null = null;
  #scheduleTail: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: SessionWorkerManagerOptions) {
    this.#store = options.store;
    this.#projects = options.projects;
    this.#trash = options.trash;
    this.#locks = options.locks;
    this.#codexBinary = options.codexBinary;
    this.#workingDirectory = options.workingDirectory;
    this.#maxWorkers = positiveInteger(options.maxWorkers, DEFAULT_MAX_WORKERS);
    this.#minAvailableMemoryBytes = nonnegativeInteger(
      options.minAvailableMemoryBytes,
      DEFAULT_MIN_AVAILABLE_MEMORY_BYTES,
    );
    this.#offlineGraceMs = timerDelay(options.offlineGraceMs, 0, DEFAULT_OFFLINE_GRACE_MS);
    this.#queueRetryMs = timerDelay(options.queueRetryMs, 1, DEFAULT_QUEUE_RETRY_MS);
    this.#workerStartTimeoutMs = timerDelay(
      options.workerStartTimeoutMs,
      1,
      DEFAULT_WORKER_START_TIMEOUT_MS,
    );
    this.#taskStartTimeoutMs = timerDelay(
      options.taskStartTimeoutMs,
      1,
      DEFAULT_TASK_START_TIMEOUT_MS,
    );
    this.#now = options.now ?? Date.now;
    this.#workerFactory = options.workerFactory ?? SessionWorker.create;
    this.#availableMemory = options.availableMemory ?? readAvailableMemory;
    this.#uploads = options.uploads;
    this.#deliveryRoots = options.deliveryRoots ?? [];
    this.#attachmentIndex = options.attachmentIndex ?? null;
    this.#settings = options.settings;
    this.#store.recoverInterrupted(this.#now());
  }

  peekAttachmentMappings(threadId: string): AttachmentDisplayMapping[] {
    return this.#attachmentIndex?.peek(threadId) ?? [];
  }

  async syncAttachmentMappings(
    threadId: string,
    turns: Turn[] = [],
  ): Promise<AttachmentDisplayMapping[]> {
    if (!this.#attachmentIndex) return [];
    if (this.#closed) throw new WorkerManagerError("worker_manager_closed", localText("error.backendStopping"));
    // Complete the rebuild as one index-chain operation; permanent deletion either follows it or prevents its write.
    const mappings = await this.#trackIndexOperation(
      this.#attachmentIndex.rebuild(threadId, collectHistoryAttachmentRecords(turns)),
    );
    this.#applyAttachmentMappings(threadId, mappings);
    return mappings;
  }

  /** Remove the backend attachment display index and work-state records after permanent session deletion. */
  async forgetSession(threadId: string): Promise<void> {
    if (this.#closed) throw new WorkerManagerError("worker_manager_closed", localText("error.backendStopping"));
    const { keptActive } = this.#store.forgetThread(threadId);
    if (keptActive > 0) {
      throw new Error(`The session still has tasks in progress (${keptActive}); its work records were not deleted.`);
    }
    this.#clearPathRedactors(threadId);
    this.#sessionDesiredFullAccess.delete(threadId);
    this.#sessionPendingTurnSettings.delete(threadId);
    if (this.#attachmentIndex) {
      await this.#trackIndexOperation(this.#attachmentIndex.remove(threadId));
    }
  }

  onEvent(listener: (event: WorkerManagerEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  start(): void {
    if (this.#authenticatedClients.size === 0) this.#armOfflineGrace();
    this.#attachmentLeaseTimer = setInterval(() => {
      void this.#renewAttachmentLeases();
    }, ATTACHMENT_LEASE_RENEW_INTERVAL_MS);
    this.#attachmentLeaseTimer.unref();
    this.#schedule();
  }

  async prepareMessageAttachments(
    projectId: string,
    threadId: string,
    attachmentIds: string[],
    text = "",
  ): Promise<PreparedTaskAttachments | null> {
    this.#assertKnownThreadProject(projectId, threadId);
    if (attachmentIds.length === 0) return null;
    if (!this.#uploads) {
      throw new WorkerManagerError("uploads_unavailable", localText("error.uploadsUnavailable"));
    }
    const taskId = randomUUID();
    let lease: AttachmentLease | null = null;
    try {
      lease = await this.#uploads.createLease(
        { caller: "codex", projectId, sessionId: threadId },
        taskId,
        attachmentIds,
      );
      validateCodexTurnAttachments(lease.attachments, text);
      return { taskId, lease };
    } catch (error) {
      if (lease) await this.#uploads.releaseLease(lease.leaseId, lease.ownerId).catch(() => {});
      throw uploadManagerError(error);
    }
  }

  async enqueueMessageWithAttachments(
    projectId: string,
    threadId: string,
    clientMessageId: string,
    text: string,
    attachmentIds: string[],
  ): Promise<{ accepted: true; taskId: string; status: WorkerTask["status"]; duplicate: boolean }> {
    const existing = this.#store.findByClientMessageId(clientMessageId);
    if (existing) {
      const existingIds = existing.attachments.map((attachment) => attachment.id);
      if (
        existing.projectId !== projectId || existing.threadId !== threadId ||
        existing.kind !== "message" || existing.payload !== text ||
        JSON.stringify(existingIds) !== JSON.stringify(attachmentIds)
      ) {
        throw new WorkerManagerError(
          "message_id_conflict",
          localText("error.messageIdConflict"),
        );
      }
      return {
        accepted: true,
        taskId: existing.id,
        status: existing.status,
        duplicate: true,
      };
    }
    this.#assertProjectAccepts(projectId, threadId);
    const prepared = await this.prepareMessageAttachments(projectId, threadId, attachmentIds, text);
    try {
      const queued = await this.enqueueMessage(
        projectId,
        threadId,
        clientMessageId,
        text,
        prepared,
      );
      if (!queued.duplicate) {
        await this.#registerPreparedAttachments(threadId, clientMessageId, prepared).catch(
          (error: unknown) => {
            console.error(`Registering attachment display mappings failed: ${errorMessage(error)}`);
          },
        );
      }
      return queued;
    } catch (error) {
      if (prepared) {
        await this.#releaseAttachmentLease(prepared.taskId, prepared.lease).catch(() => {});
      }
      throw error;
    }
  }

  clientAuthenticated(clientId: string): void {
    if (this.#closed) return;
    this.#authenticatedClients.add(clientId);
    this.#offlineSinceMs = null;
    if (this.#offlineTimer) clearTimeout(this.#offlineTimer);
    this.#offlineTimer = null;
    for (const active of this.#workers.values()) {
      for (const approval of active.worker.approvals.pendingForThread(active.task.threadId)) {
        const stored = this.#storedApprovalEvent(active.task.id, approval.id);
        if (stored) this.#emit(stored, "all");
      }
      for (const interaction of active.worker.interactions.pendingForThread(active.task.threadId)) {
        const stored = this.#storedInteractionEvent(active.task.id, interaction.id);
        if (stored) this.#emit(stored, "all");
      }
    }
  }

  clientDisconnected(clientId: string): void {
    this.detachSession(clientId);
    if (!this.#authenticatedClients.delete(clientId) || this.#authenticatedClients.size > 0) {
      return;
    }
    this.#armOfflineGrace();
  }

  async startSession(projectId: string): Promise<ManagedSessionReady> {
    this.#assertOpen();
    if (this.#workerCount() >= this.#maxWorkers) {
      throw new WorkerManagerError("worker_capacity", localText("error.workerCapacity"));
    }
    const operation = this.#beginWorkerOperation(true);
    try {
      const gate = await this.#memoryGate();
      if (gate.blocked) {
        throw new WorkerManagerError(
          "worker_memory_low",
          memoryLowMessage(localText("memory.cannotCreateSession"), gate.blocked, this.#minAvailableMemoryBytes),
        );
      }
      const worker = await this.#createWorker(projectId);
      operation.worker = worker;
      operation.ownsWorker = true;
      this.#assertOpen();
      // An exit callback arriving before registration finds no role; catch it here before publication and let the operation close it.
      this.#assertWorkerAlive(worker);
      this.#recordDesiredFullAccess(worker.threadId, worker.fullAccessEnabled);
      this.#provisionalWorkers.set(worker.threadId, { worker, closeTimer: null });
      operation.worker = null;
      operation.ownsWorker = false;
      operation.countsCapacity = false;
      // Disconnection can occur between Worker creation and browser attach. Treat it as unowned first;
      // a normal attach cancels this timer in the same microtask turn.
      this.#armProvisionalClose(worker.threadId);
      return {
        loadState: "ready",
        opened: worker.opened,
        activeTaskId: null,
        controlsActiveTask: false,
        replayEvents: [],
        ...(gate.notice ? { notice: gate.notice } : {}),
        ...(worker.opened.settingsNotice ? { settingsNotice: worker.opened.settingsNotice } : {}),
      };
    } finally {
      await this.#finishWorkerOperation(operation);
    }
  }

  async resumeSession(projectId: string, threadId: string): Promise<ManagedSessionOpen> {
    this.#assertOpen();
    this.#assertKnownThreadProject(projectId, threadId);
    const active = this.#workers.get(threadId);
    if (active) {
      return this.#managedOpen(active.worker.opened, active.worker.fullAccessEnabled);
    }
    const provisional = this.#provisionalWorkers.get(threadId);
    if (provisional) {
      return this.#managedOpen(provisional.worker.opened, provisional.worker.fullAccessEnabled);
    }
    const pending = this.#store.pendingForThread(threadId);
    if (pending) {
      return {
        loadState: this.#launching.has(threadId) ? "starting" : "queued",
        projectId: pending.projectId,
        sessionId: threadId,
        activeTaskId: pending.id,
        controlsActiveTask: true,
      };
    }
    return this.#withTransientWorker(projectId, threadId, async (worker, notice) => {
      this.metrics.seed(threadId, worker.opened.turns);
      return {
        ...this.#managedOpen(worker.opened, worker.fullAccessEnabled),
        ...(notice ? { notice } : {}),
      };
    });
  }

  enqueueMessage(
    projectId: string,
    threadId: string,
    clientMessageId: string,
    text: string,
    preparedAttachments: PreparedTaskAttachments | null = null,
  ): Promise<{
    accepted: true;
    taskId: string;
    status: WorkerTask["status"];
    duplicate: boolean;
  }> {
    return this.#enqueue(
      projectId,
      threadId,
      clientMessageId,
      "message",
      text,
      preparedAttachments,
    );
  }

  enqueueCommandTask(
    projectId: string,
    threadId: string,
    clientMessageId: string,
    kind: Extract<WorkerTaskKind, "compact">,
  ): Promise<{
    accepted: true;
    taskId: string;
    status: WorkerTask["status"];
    duplicate: boolean;
  }> {
    return this.#enqueue(projectId, threadId, clientMessageId, kind, "");
  }

  async stopTask(threadId: string): Promise<{ requested: boolean; reason?: string }> {
    const delivery = this.#workers.get(threadId);
    if (delivery?.deliveryAbort) { delivery.interruptionReason = "user_requested"; delivery.deliveryAbort.abort(); return { requested: true }; }
    if (this.#workers.get(threadId)?.compactIssued) {
      return { requested: false, reason: "compact_started" };
    }

    const launching = this.#launching.get(threadId);
    if (launching) {
      launching.cancelReason ??= "user_requested";
      const active = this.#workers.get(threadId);
      if (active) {
        active.interruptionReason = "user_requested";
        active.worker.approvals.cancelThread(threadId);
        active.worker.interactions.cancelThread(threadId);
        await this.#interruptOrForceStop(active);
      } else if (launching.worker) {
        launching.worker.approvals.cancelThread(threadId);
        launching.worker.interactions.cancelThread(threadId);
        await launching.worker.turns.interruptActiveTurn();
      }
      return { requested: true };
    }

    const active = this.#workers.get(threadId);
    if (active) {
      active.interruptionReason = "user_requested";
      active.worker.approvals.cancelThread(threadId);
      active.worker.interactions.cancelThread(threadId);
      return { requested: await this.#interruptOrForceStop(active) };
    }

    const pending = this.#store.pendingForThread(threadId);
    if (pending?.status === "queued") {
      const stored = this.#store.tryFinish(
        pending.id,
        ["queued"],
        "interrupted",
        this.#interruptedEvent(pending, "user_requested"),
        this.#now(),
        { interruptionReason: "user_requested" },
      );
      if (stored) {
        this.#emit(stored, "session");
        await this.#releaseTaskAttachmentLease(pending.id);
        this.#schedule();
        return { requested: true };
      }
      if (this.#launching.has(threadId) || this.#workers.has(threadId)) {
        return this.stopTask(threadId);
      }
    }
    return { requested: false };
  }

  async answerInteraction(
    interactionId: string,
    action: "submit" | "cancel",
    answers: Record<string, string[]>,
  ): Promise<{ answered: true }> {
    for (const active of this.#workers.values()) {
      if (!active.worker.interactions.answer(interactionId, action, answers)) continue;
      if (action === "cancel") {
        active.interruptionReason = "user_input_cancelled";
        active.worker.approvals.cancelThread(active.task.threadId);
        await this.#interruptOrForceStop(active).catch(() => false);
      }
      return { answered: true };
    }
    throw new WorkerManagerError(
      "interaction_not_found",
      localText("error.interactionNotFound"),
    );
  }

  commandOptions(
    projectId: string,
    threadId: string,
    command: CommandName,
  ): Promise<CommandOptions> {
    const options = (worker: SessionWorker) =>
      worker.commands.options(command, this.#knownPendingTurnSettings(threadId));
    if (command !== "model" && command !== "permissions") {
      return this.#withIdleWorker(projectId, threadId, options);
    }
    return this.#withSettingsWorker(projectId, threadId, options, options);
  }

  async runCommand(
    projectId: string,
    threadId: string,
    clientMessageId: string,
    command: CommandName,
    option: string | null,
    argument: string | null,
    targetTurnId: string | null,
  ): Promise<Record<string, unknown>> {
    if (command === "compact") {
      const queued = await this.enqueueCommandTask(
        projectId,
        threadId,
        clientMessageId,
        command,
      );
      return {
        kind: "task",
        title: localText("command.compactTitle"),
        lines: [localText("command.compactAccepted")],
        ...queued,
      };
    }

    if (command === "rewind") {
      if (!targetTurnId) {
        throw new WorkerManagerError(
          "rewind_target_required",
          localText("error.rewindTargetRequired"),
        );
      }
      return this.#withIdleWorker(projectId, threadId, async (worker) => {
        const outcome = await worker.commands.rewind(targetTurnId);
        if (outcome === "stale") {
          return {
            kind: "rewind",
            outcome,
            targetTurnId,
            title: localText("command.rewindSkippedTitle"),
            lines: [localText("command.rewindStale")],
          };
        }
        this.#store.deleteTurnDeliveries(threadId, targetTurnId);
        return {
          kind: "rewind",
          outcome,
          targetTurnId,
          title: localText("command.rewindDoneTitle"),
          lines: [
            outcome === "already_reverted"
              ? localText("command.rewindAlreadyDone")
              : localText("command.rewindRemoved"),
            localText("command.rewindFilesKept"),
          ],
        };
      });
    }

    if (command === "model" || command === "permissions") {
      if (!option) {
        throw new WorkerManagerError(
          "command_option_required",
          localText(command === "model" ? "error.chooseModelFirst" : "error.choosePermissionFirst"),
        );
      }
      return this.#withSettingsWorker(
        projectId,
        threadId,
        async (worker) => {
          const result = command === "model"
            ? await worker.commands.setModel(option, argument)
            : await worker.commands.setPermissions(option);
          this.#assertOpen();
          // Do not retain a value written directly to Codex for the next turn, where an old selection could overwrite it.
          this.#updatePendingTurnSettings(threadId, worker, (pending) => {
            if (command === "model") delete pending.model;
            else delete pending.permissions;
            return pending;
          });
          if (typeof result.fullAccessEnabled === "boolean") {
            this.#recordDesiredFullAccess(threadId, result.fullAccessEnabled);
            const browserResult: Record<string, unknown> = { ...result };
            delete browserResult.fullAccessEnabled;
            return browserResult;
          }
          return result;
        },
        async (worker) => {
          if (command === "model") {
            const staged = await worker.commands.stageModel(option, argument);
            this.#assertOpen();
            this.#updatePendingTurnSettings(threadId, worker, (pending) => ({
              ...pending,
              model: staged.model,
            }));
            return staged.message;
          }
          const staged = await worker.commands.stagePermissions(option);
          this.#assertOpen();
          this.#updatePendingTurnSettings(threadId, worker, (pending) => ({
            ...pending,
            permissions: staged.permissions,
          }));
          // Follow the user's choice in desired settings so the next admitted message fixes permission_mode from it
          // and pre-start reconciliation does not revert the new permission. Offline auto-approval for the current
          // turn still uses the Worker's effective state.
          this.#recordDesiredFullAccess(threadId, staged.fullAccess);
          return staged.message;
        },
      );
    }

    return this.#withIdleWorker(projectId, threadId, async (worker) => {
      if (command !== "rename") {
        throw new WorkerManagerError("unknown_command", localText("error.unknownCommand"));
      }
      if (!argument) {
        throw new WorkerManagerError(
          "command_argument_required",
          localText("error.renameNeedsName"),
        );
      }
      const result = await worker.commands.rename(argument);
      this.#assertOpen();
      return result;
    });
  }

  answerApproval(
    approvalId: string,
    decision: "approve_once" | "decline",
  ): { answered: true } {
    for (const active of this.#workers.values()) {
      const approval = active.worker.approvals
        .pendingForThread(active.task.threadId)
        .find((candidate) => candidate.id === approvalId);
      if (!approval) continue;
      if (decision === "approve_once" && !approvalCanBeShownSafely(approval)) {
        throw new WorkerManagerError(
          "approval_scope_unavailable",
          localText("error.approvalScopeHidden"),
        );
      }
      if (active.worker.approvals.answer(approvalId, decision)) {
        return { answered: true };
      }
    }
    throw new WorkerManagerError(
      "approval_not_found",
      localText("error.approvalNotFound"),
    );
  }

  activeTask(threadId: string): WorkerTask | null {
    return this.#store.pendingForThread(threadId);
  }

  attachSession(clientId: string, projectId: string, threadId: string): void {
    this.#assertKnownThreadProject(projectId, threadId);
    this.detachSession(clientId);
    // WebSocket disconnect removes online registration immediately; a later request completion cannot reclaim the session.
    if (!this.#authenticatedClients.has(clientId)) return;
    this.#clientSessions.set(clientId, threadId);
    const provisional = this.#provisionalWorkers.get(threadId);
    if (provisional?.closeTimer) clearTimeout(provisional.closeTimer);
    if (provisional) provisional.closeTimer = null;
  }

  detachSession(clientId: string): void {
    const threadId = this.#clientSessions.get(clientId);
    if (!threadId) return;
    this.#clientSessions.delete(clientId);
    this.#armProvisionalClose(threadId);
  }

  #armProvisionalClose(threadId: string): void {
    const provisional = this.#provisionalWorkers.get(threadId);
    if (!provisional || this.#sessionAttached(threadId) || provisional.closeTimer) return;
    provisional.closeTimer = setTimeout(() => {
      provisional.closeTimer = null;
      if (!this.#sessionAttached(threadId)) {
        void this.#closeProvisional(threadId, provisional.worker);
      }
    }, this.#offlineGraceMs);
    provisional.closeTimer.unref();
  }

  projectBusy(projectId: string): boolean {
    return this.#store.pendingForProject(projectId) !== null;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const active of this.#workers.values()) {
      if (active.deliveryAbort) { active.interruptionReason = "backend_stopping"; active.deliveryAbort.abort(); }
    }
    if (this.#offlineTimer) clearTimeout(this.#offlineTimer);
    if (this.#queueRetryTimer) clearTimeout(this.#queueRetryTimer);
    if (this.#attachmentLeaseTimer) clearInterval(this.#attachmentLeaseTimer);
    for (const controller of this.#workerStartControllers) controller.abort();
    const launchStops = [...this.#launching.values()].map((launching) =>
      this.#stopLaunchForShutdown(launching)
    );
    const operations = [...this.#workerOperations];
    const operationWorkers = new Set(
      operations.flatMap((operation) => operation.worker ? [operation.worker] : []),
    );
    await Promise.all(operations.map((operation) =>
      this.#closeOperationWorker(operation)
    ));
    await Promise.all([
      this.#scheduleTail.catch(() => {}),
      ...launchStops,
      ...operations.map((operation) => operation.done),
      ...this.#threadOperationTails.values(),
    ]);
    await Promise.all([...this.#workers.values()].map(async (active) => {
      this.#clearStartTimer(active);
      active.interruptionReason = "backend_stopping";
      active.worker.approvals.cancelThread(active.worker.threadId);
      active.worker.interactions.cancelThread(active.worker.threadId);
      // Interrupt has a deadline; on timeout or failure, continue closing the Worker with process-group signals as fallback.
      await active.worker.turns.interruptActiveTurn().catch(() => false);
      await this.#closeWorker(active.worker).catch(() => {});
      this.#locks.release(active.task.projectId, active.ownerId);
    }));
    await Promise.all([...this.#provisionalWorkers.values()].map(async (provisional) => {
      if (provisional.closeTimer) clearTimeout(provisional.closeTimer);
      if (!operationWorkers.has(provisional.worker)) {
        await this.#closeWorker(provisional.worker).catch(() => {});
      }
    }));
    // Terminal cleanup, empty-session collection, and unexpected-exit cleanup may leave searchable maps; only this retains them.
    while (this.#closingWork.size > 0) {
      await Promise.all(this.#closingWork);
    }
    this.#workers.clear();
    this.#launching.clear();
    this.#provisionalWorkers.clear();
    await Promise.all([...this.#attachmentLeases.entries()].map(([taskId, lease]) =>
      this.#releaseAttachmentLease(taskId, lease)
    ));
    this.#pathRedactors.clear();
    while (this.#indexOperations.size > 0) {
      await Promise.all([...this.#indexOperations].map((operation) =>
        operation.catch(() => undefined)
      ));
    }
    await this.#attachmentIndex?.drain();
    this.#listeners.clear();
  }

  /**
   * Starting tasks during shutdown: before the turn boundary, the startup flow leaves them queued at its next
   * checkpoint and exits. Submitted turns are interrupted as backend_stopping; if interrupt times out, close the
   * Worker so pending turn/start ends with the connection and startup can finish.
   */
  async #stopLaunchForShutdown(launching: LaunchingTask): Promise<void> {
    launching.cancelReason ??= "backend_stopping";
    if (!launching.turnSubmitted) return;
    const active = this.#workers.get(launching.task.threadId);
    if (!active || active.ownerId !== launching.ownerId || active.finishing) return;
    active.interruptionReason ??= "backend_stopping";
    this.#cancelPendingRequests(active);
    const acknowledged = await active.worker.turns.interruptActiveTurn().then(
      () => true,
      () => false,
    );
    if (!acknowledged) await this.#closeWorker(active.worker).catch(() => {});
  }

  #enqueue(
    projectId: string,
    threadId: string,
    clientMessageId: string,
    kind: WorkerTaskKind,
    payload: string,
    preparedAttachments: PreparedTaskAttachments | null = null,
  ): Promise<{
    accepted: true;
    taskId: string;
    status: WorkerTask["status"];
    duplicate: boolean;
  }> {
    return this.#serializeThreadOperation(threadId, async () =>
      this.#enqueueUnlocked(
        projectId,
        threadId,
        clientMessageId,
        kind,
        payload,
        preparedAttachments,
      ));
  }

  #enqueueUnlocked(
    projectId: string,
    threadId: string,
    clientMessageId: string,
    kind: WorkerTaskKind,
    payload: string,
    preparedAttachments: PreparedTaskAttachments | null = null,
  ): { accepted: true; taskId: string; status: WorkerTask["status"]; duplicate: boolean } {
    if (this.#closed) throw new WorkerManagerError("worker_manager_closed", localText("error.backendStopping"));
    this.#assertKnownThreadProject(projectId, threadId);
    const createdAtMs = this.#now();
    const permissionMode: WorkerPermissionMode = this.#knownDesiredFullAccess(threadId)
      ? "full_access"
      : "manual";
    let result;
    try {
      result = this.#store.admit({
        id: preparedAttachments?.taskId ?? randomUUID(),
        clientMessageId,
        projectId,
        threadId,
        kind,
        payload,
        attachments: preparedAttachments?.lease.attachments.map(publicAttachmentOf) ?? [],
        permissionMode,
        createdAtMs,
      });
    } catch (error) {
      if (preparedAttachments) {
        void this.#releaseAttachmentLease(preparedAttachments.taskId, preparedAttachments.lease);
      }
      throw error;
    }
    if (result.outcome === "task_already_running" || result.outcome === "project_busy") {
      if (preparedAttachments) {
        void this.#releaseAttachmentLease(preparedAttachments.taskId, preparedAttachments.lease);
      }
      throw new WorkerManagerError(
        result.outcome,
        result.outcome === "task_already_running"
          ? localText("error.sessionTaskRunning")
          : localText("error.projectBusy"),
      );
    }
    if (preparedAttachments) {
      if (result.outcome === "duplicate") {
        void this.#releaseAttachmentLease(preparedAttachments.taskId, preparedAttachments.lease);
      } else {
        this.#attachmentLeases.set(result.task.id, preparedAttachments.lease);
      }
    }
    if (result.outcome === "accepted") {
      const stored = this.#store.appendEvent(result.task.id, threadId, {
        type: "task.queued",
        sessionId: threadId,
        taskId: result.task.id,
        status: "queued",
        ...(kind === "message"
          ? { text: payload, attachments: result.task.attachments }
          : { command: kind }),
      }, createdAtMs);
      this.#emit(stored, "session");
      this.#schedule();
    }
    return {
      accepted: true,
      taskId: result.task.id,
      status: result.task.status,
      duplicate: result.outcome === "duplicate",
    };
  }

  #managedOpen(opened: OpenedSession, fullAccessEnabled: boolean): ManagedSessionReady {
    this.#initializeDesiredFullAccess(opened.session.id, fullAccessEnabled);
    const pending = this.#store.pendingForThread(opened.session.id);
    const replayTask = pending ?? terminalReplayTask(
      this.#store.latestForThread(opened.session.id),
      opened.turns,
    );
    return {
      loadState: "ready",
      opened,
      activeTaskId: pending?.id ?? null,
      controlsActiveTask: pending !== null,
      replayEvents: replayTask ? this.#store.eventsForTask(replayTask.id) : [],
    };
  }

  async #withTransientWorker<Result>(
    projectId: string,
    threadId: string | undefined,
    operation: (worker: SessionWorker, notice: LocalText | null) => Promise<Result> | Result,
  ): Promise<Result> {
    this.#assertOpen();
    if (threadId) {
      return this.#serializeThreadOperation(threadId, () =>
        this.#withTransientWorkerUnlocked(projectId, threadId, operation));
    }
    return this.#withTransientWorkerUnlocked(projectId, threadId, operation);
  }

  async #withTransientWorkerUnlocked<Result>(
    projectId: string,
    threadId: string | undefined,
    operation: (worker: SessionWorker, notice: LocalText | null) => Promise<Result> | Result,
  ): Promise<Result> {
    this.#assertOpen();
    if (threadId) this.#assertKnownThreadProject(projectId, threadId);
    if (threadId && this.#workers.has(threadId)) {
      throw new WorkerManagerError("task_already_running", localText("error.sessionTaskRunning"));
    }
    const provisional = threadId ? this.#provisionalWorkers.get(threadId) : null;
    if (provisional) {
      const scope = this.#beginWorkerOperation(false);
      scope.worker = provisional.worker;
      try {
        const result = await operation(provisional.worker, null);
        this.#assertOpen();
        return result;
      } finally {
        await this.#finishWorkerOperation(scope);
      }
    }
    if (this.#workerCount() >= this.#maxWorkers) {
      throw new WorkerManagerError("worker_capacity", localText("error.workerCapacity"));
    }
    const scope = this.#beginWorkerOperation(true);
    try {
      const gate = await this.#memoryGate();
      if (gate.blocked) {
        throw new WorkerManagerError(
          "worker_memory_low",
          memoryLowMessage(localText("memory.cannotOpenWorker"), gate.blocked, this.#minAvailableMemoryBytes),
        );
      }
      const worker = await this.#createWorker(projectId, threadId);
      scope.worker = worker;
      scope.ownsWorker = true;
      this.#assertOpen();
      await this.#reconcileFullAccess(
        worker,
        threadId ? this.#knownDesiredFullAccess(threadId) : undefined,
      );
      const result = await operation(worker, gate.notice);
      this.#assertOpen();
      return result;
    } finally {
      await this.#finishWorkerOperation(scope);
    }
  }

  #beginWorkerOperation(countsCapacity: boolean): WorkerOperation {
    this.#assertOpen();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const operation: WorkerOperation = {
      worker: null,
      ownsWorker: false,
      countsCapacity,
      closeRequested: false,
      done,
      resolveDone,
    };
    this.#workerOperations.add(operation);
    return operation;
  }

  async #finishWorkerOperation(operation: WorkerOperation): Promise<void> {
    if (operation.ownsWorker) await this.#closeOperationWorker(operation);
    if (this.#workerOperations.delete(operation)) operation.resolveDone();
    this.#schedule();
  }

  async #closeOperationWorker(operation: WorkerOperation): Promise<void> {
    if (!operation.worker || operation.closeRequested) return;
    operation.closeRequested = true;
    await this.#closeWorker(operation.worker).catch(() => {});
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new WorkerManagerError("worker_manager_closed", localText("error.backendStopping"));
    }
  }

  async #serializeThreadOperation<Result>(
    threadId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const previous = this.#threadOperationTails.get(threadId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    const tail = current.then(() => {}, () => {});
    this.#threadOperationTails.set(threadId, tail);
    try {
      return await current;
    } finally {
      if (this.#threadOperationTails.get(threadId) === tail) {
        this.#threadOperationTails.delete(threadId);
      }
      this.#schedule();
    }
  }

  /**
   * Models and permissions can change while a session is active. When idle, a short-lived command Worker writes
   * directly to Codex. During a task, the running Worker lists and validates options while `busy` stores the chosen
   * value for the next turn without affecting the current one. Queued, starting, and finishing tasks have no Worker
   * available to borrow, so changes are rejected as before.
   */
  #withSettingsWorker<Result>(
    projectId: string,
    threadId: string,
    idle: (worker: SessionWorker) => Promise<Result>,
    busy: (worker: SessionWorker) => Promise<Result>,
  ): Promise<Result> {
    return this.#serializeThreadOperation(threadId, () => {
      this.#assertKnownThreadProject(projectId, threadId);
      if (!this.#store.pendingForThread(threadId)) {
        return this.#withTransientWorkerUnlocked(projectId, threadId, idle);
      }
      const active = this.#workers.get(threadId);
      if (!active || active.finishing) {
        throw new WorkerManagerError(
          "task_already_running",
          localText("error.sessionTaskSettling"),
        );
      }
      return busy(active.worker);
    });
  }

  #withIdleWorker<Result>(
    projectId: string,
    threadId: string,
    operation: (worker: SessionWorker) => Promise<Result> | Result,
  ): Promise<Result> {
    return this.#serializeThreadOperation(threadId, () => {
      this.#assertKnownThreadProject(projectId, threadId);
      if (this.#store.pendingForThread(threadId)) {
        throw new WorkerManagerError(
          "task_already_running",
          localText("error.sessionTasksPending"),
        );
      }
      return this.#withTransientWorkerUnlocked(projectId, threadId, operation);
    });
  }

  #schedule(): void {
    if (this.#closed) return;
    const scheduled = this.#scheduleTail.then(() => this.#drainQueue());
    this.#scheduleTail = scheduled.catch((error: unknown) => {
      console.error(`Worker scheduling failed: ${errorMessage(error)}`);
    });
  }

  async #drainQueue(): Promise<void> {
    if (this.#closed) return;
    let capacityBlocked = false;
    for (const task of this.#store.queued()) {
      if (this.#threadOperationTails.has(task.threadId)) continue;
      if (this.#launching.has(task.threadId)) continue;
      if (this.#workers.has(task.threadId)) continue;
      const provisional = this.#provisionalWorkers.has(task.threadId);
      if (this.#workerCount() - (provisional ? 1 : 0) >= this.#maxWorkers) {
        capacityBlocked = true;
        break;
      }
      const ownerId = `worker:${task.threadId}`;
      if (!this.#locks.acquire(task.projectId, ownerId, task.threadId)) continue;
      const launching = this.#beginLaunch(task, ownerId);
      try {
        const gate = provisional ? null : await this.#memoryGate();
        if (gate?.blocked) {
          if (launching.cancelReason) {
            await this.#abandonLaunch(launching);
          } else {
            this.#locks.release(task.projectId, ownerId);
          }
          capacityBlocked = true;
          break;
        }
        if (launching.cancelReason) {
          await this.#abandonLaunch(launching);
          continue;
        }
        const starting = this.#store.appendEvent(task.id, task.threadId, {
          type: "task.starting",
          sessionId: task.threadId,
          taskId: task.id,
          status: "queued",
          // Background startup has no request response for this notice; log it as an event so reconnect replay shows it.
          ...(gate?.notice ? { notice: gate.notice } : {}),
        }, this.#now());
        this.#emit(starting, "session");
        await this.#startQueuedTask(launching);
      } finally {
        this.#endLaunch(launching);
      }
    }
    if (capacityBlocked || this.#store.queued().length > 0) this.#armQueueRetry();
  }

  async #startQueuedTask(launching: LaunchingTask): Promise<void> {
    const task = launching.task;
    const ownerId = launching.ownerId;
    let worker: SessionWorker | null = null;
    let workerReserved = false;
    try {
      if (!this.#locks.matches(task.projectId, ownerId, task.threadId)) {
        throw new WorkerManagerError(
          "project_lock_mismatch",
          localText("error.projectLockMismatch"),
        );
      }
      if (launching.cancelReason) {
        await this.#abandonLaunch(launching);
        return;
      }
      const attachments = await this.#ensureTaskAttachments(task);
      if (launching.cancelReason) {
        await this.#abandonLaunch(launching);
        return;
      }
      await this.#registerTaskAttachments(task.threadId, task.clientMessageId, attachments);
      if (launching.cancelReason) {
        await this.#abandonLaunch(launching);
        return;
      }
      const provisional = this.#provisionalWorkers.get(task.threadId);
      if (provisional) {
        this.#assertWorkerIdentity(task.projectId, task.threadId, provisional.worker);
      }
      if (provisional?.closeTimer) clearTimeout(provisional.closeTimer);
      if (provisional) this.#provisionalWorkers.delete(task.threadId);
      if (provisional) {
        worker = provisional.worker;
      } else {
        this.#workerReservations += 1;
        workerReserved = true;
        worker = await this.#createWorker(task.projectId, task.threadId);
      }
      launching.worker = worker;
      if (workerReserved) {
        this.#workerReservations -= 1;
        workerReserved = false;
      }
      if (launching.cancelReason) {
        await this.#abandonLaunch(launching);
        return;
      }
      const permissionMode = task.permissionMode;
      await this.#reconcileFullAccess(worker, permissionMode === "full_access");
      if (launching.cancelReason) {
        await this.#abandonLaunch(launching);
        return;
      }
      this.#assertWorkerAlive(worker);
      const marked = this.#store.tryMarkRunning(task.id, null, permissionMode, this.#now());
      if (!marked) {
        await this.#abandonLaunch(launching);
        return;
      }
      // There is no await from here through sending turn/start or compact.
      launching.turnSubmitted = true;
      const active: ActiveWorker = {
        task: marked,
        worker,
        ownerId,
        finishing: false,
        cleaned: false,
        interruptionReason: launching.cancelReason,
        startTimer: null,
        compactIssued: false,
        deliveryMessages: new Map(), deliveryAbort: null, nativeTurnId: null,
      };
      this.#workers.set(task.threadId, active);
      this.#applyAttachmentMappings(task.threadId, this.peekAttachmentMappings(task.threadId));
      active.startTimer = setTimeout(() => {
        if (!active.worker.turns.activeTurnId && !active.finishing) {
          void this.#finishWithoutTurn(active);
        }
      }, this.#taskStartTimeoutMs);
      active.startTimer.unref();

      if (launching.cancelReason) {
        await this.#abandonLaunch(launching);
        return;
      }

      const feedback = task.kind === "message" ? this.#store.pendingDeliveries(task.threadId) : null;
      let startPromise: Promise<string | null>;
      // Compaction is not a conversation turn, so pending settings remain for the next message.
      const submittedSettings = task.kind === "message"
        ? this.#knownPendingTurnSettings(task.threadId)
        : null;
      if (task.kind === "message") {
        startPromise = worker.turns.startTextTurn(
          task.payload,
          attachments,
          turnSettingsOverride(submittedSettings),
          feedback ? formatDeliveryResultsBlock(feedback.results) : null,
        );
      } else {
        // Codex does not guarantee the session context left by interrupted compaction, so once sent it cannot stop.
        // Set the marker before the request with no intervening await, avoiding a window where a sent command is
        // still considered cancelable.
        active.compactIssued = true;
        startPromise = worker.commands.compact();
      }
      if (task.kind === "message" && launching.cancelReason) {
        active.interruptionReason = launching.cancelReason;
        active.worker.approvals.cancelThread(task.threadId);
        active.worker.interactions.cancelThread(task.threadId);
        await worker.turns.interruptActiveTurn().catch(() => false);
      }
      const nativeTurnId = await startPromise;
      if (feedback) this.#store.clearPendingDeliveries(task.threadId, feedback.nativeTurnId);
      // Delivery occurs only when Codex accepts the turn; retain it on failure so the user's next message carries it again.
      if (submittedSettings) {
        this.#clearSubmittedTurnSettings(task.threadId, worker, submittedSettings);
      }
      if (launching.cancelReason && !worker.turns.activeTurnId) {
        await this.#abandonLaunch(launching);
        return;
      }
      if (nativeTurnId && this.#workers.get(task.threadId) === active) {
        this.#store.setNativeTurnId(task.id, nativeTurnId, this.#now());
      }
    } catch (error) {
      if (workerReserved) this.#workerReservations -= 1;
      if (error instanceof CodexTurnCancelledError || launching.cancelReason) {
        await this.#abandonLaunch(launching);
        return;
      }
      const active = this.#workers.get(task.threadId);
      if (worker && active?.worker === worker) {
        await this.#failActive(active, error);
      } else {
        const event = this.#store.tryFinish(task.id, [
          "queued",
          "running",
          "waiting_for_permission",
        ], "failed", {
          type: "task.completed",
          sessionId: task.threadId,
          taskId: task.id,
          status: "failed",
          error: (error instanceof WorkerManagerError && (
            error.code === "permission_restore_failed" || error.code === "worker_start_timeout"
          )) ||
              error instanceof CodexAttachmentError
            ? error.text
            : localText("error.workerStartFailed"),
        }, this.#now(), { error: errorMessage(error) });
        if (event) this.#emit(event, "session");
        if (worker) await this.#closeWorker(worker).catch(() => {});
        this.#locks.release(task.projectId, ownerId);
        await this.#releaseTaskAttachmentLease(task.id);
      }
    }
  }

  async #createWorker(projectId: string, threadId?: string): Promise<SessionWorker> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#workerStartTimeoutMs);
    timer.unref();
    this.#workerStartControllers.add(controller);
    try {
      const worker = await this.#workerFactory({
        projectId,
        projects: this.#projects,
        trash: this.#trash,
        startupSignal: controller.signal,
        ...(threadId ? { threadId } : {}),
        ...(this.#codexBinary ? { codexBinary: this.#codexBinary } : {}),
        ...(this.#workingDirectory ? { workingDirectory: this.#workingDirectory } : {}),
        ...(this.#settings ? { settings: this.#settings } : {}),
        onMetricsNotification: (message) => this.metrics.observe(message),
        onStreamEvent: (event) => this.#handleStreamEvent(event),
        onApprovalEvent: (event) => this.#handleApprovalEvent(event),
        onInteractionEvent: (event) => this.#handleInteractionEvent(event),
        onUnexpectedExit: (exited, error) => this.#handleUnexpectedExit(exited, error),
      });
      try {
        this.#assertWorkerIdentity(projectId, threadId ?? worker.threadId, worker);
      } catch (error) {
        await this.#closeWorker(worker).catch(() => {});
        throw error;
      }
      return worker;
    } catch (error) {
      if (timedOut) {
        throw new WorkerManagerError(
          "worker_start_timeout",
          localText("error.workerStartTimeout"),
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this.#workerStartControllers.delete(controller);
    }
  }

  #handleStreamEvent(event: CodexStreamEvent): void {
    const active = this.#workers.get(event.threadId);
    if (!active || active.finishing) return;
    if (event.type === "turn_started") {
      this.#clearStartTimer(active);
      active.nativeTurnId = event.turnId;
      this.#store.setNativeTurnId(active.task.id, event.turnId, this.#now());
    }

    const browserEvent = this.#browserStreamEvent(active, event);
    if (!browserEvent) return;
    if (typeof browserEvent.itemId === "string") {
      if (browserEvent.type === "message.completed") active.deliveryMessages.set(browserEvent.itemId, String(browserEvent.text ?? ""));
      else if (browserEvent.type === "message.delta") active.deliveryMessages.set(browserEvent.itemId,
        (active.deliveryMessages.get(browserEvent.itemId) ?? "") + String(browserEvent.delta ?? ""));
    }
    if (event.type === "turn_completed") {
      if ([...active.deliveryMessages.values()].some((text) => findDeliveryLinks(text).length)) {
        active.finishing = true;
        void this.#holdClosing(this.#finishDeliveries(active, event, browserEvent)).catch((error) => console.error("Delivery finalization failed", error));
        return;
      }
      active.finishing = true;
      this.#cancelPendingRequests(active);
      const status = event.status === "interrupted"
        ? "interrupted"
        : event.status === "failed"
        ? "failed"
        : "completed";
      const stored = this.#store.tryFinish(active.task.id, [
        "queued",
        "running",
        "waiting_for_permission",
      ], status, {
        ...browserEvent,
        interruptionReason: active.interruptionReason,
      }, this.#now(), {
        error: event.error,
        interruptionReason: active.interruptionReason,
      });
      if (stored) this.#emit(stored, "session");
      void this.#cleanupActive(active);
      return;
    }
    const stored = this.#store.appendEvent(
      active.task.id,
      active.task.threadId,
      browserEvent,
      this.#now(),
    );
    this.#emit(stored, "session");
  }

  #saveInterruptedDeliveries(active: ActiveWorker): void {
    this.#saveDeliveryResults(active, interruptedDeliveries([...active.deliveryMessages.values()]));
  }

  #saveDeliveryResults(active: ActiveWorker, results: DeliveryResult[]): void {
    if (!results.length) return;
    const turnId = active.nativeTurnId ?? active.worker.turns.activeTurnId ?? active.task.nativeTurnId ?? active.task.id;
    this.#store.saveTurnDeliveries(active.task.threadId, turnId, active.deliveryMessages, results, this.#now());
    const records = this.#store.sessionDeliveries(active.task.threadId);
    for (const itemId of active.deliveryMessages.keys()) {
      const deliveries = records.get(itemId);
      if (!deliveries) continue;
      this.#emit(this.#store.appendEvent(active.task.id, active.task.threadId, { type: "message.updated",
        sessionId: active.task.threadId, taskId: active.task.id, nativeTurnId: turnId, itemId, deliveries }, this.#now()), "session");
    }
  }

  async #finishDeliveries(active: ActiveWorker, event: Extract<CodexStreamEvent, { type: "turn_completed" }>, browserEvent: Record<string, unknown> & { type: string }): Promise<void> {
    this.#cancelPendingRequests(active);
    active.nativeTurnId = event.turnId;
    const source = [...active.deliveryMessages.values()];
    const controller = new AbortController();
    active.deliveryAbort = controller;
    if (this.#closed || active.interruptionReason) controller.abort();
    let results: DeliveryResult[];
    try {
      if (event.status !== "completed" || controller.signal.aborted) results = interruptedDeliveries(source);
      else if (!this.#uploads?.createTicket || !this.#uploads.uploadStream) {
        results = interruptedDeliveries(source).map((d) => ({ ...d, status: "failed", reason: "upload_failed" }));
      } else results = await prepareDeliveries({ source, roots: this.#deliveryRoots,
        binding: { caller: "codex", projectId: active.task.projectId, sessionId: active.task.threadId },
        client: { createTicket: this.#uploads.createTicket.bind(this.#uploads), uploadStream: this.#uploads.uploadStream.bind(this.#uploads) }, signal: controller.signal });
    } catch {
      results = interruptedDeliveries(source).map((d) => ({ ...d, status: "failed", reason: controller.signal.aborted ? "interrupted" : "upload_failed" }));
    }
    if (controller.signal.aborted) results = interruptedDeliveries(source);
    this.#saveDeliveryResults(active, results);
    const status = controller.signal.aborted ? "interrupted" : event.status === "failed" ? "failed" : event.status === "interrupted" ? "interrupted" : "completed";
    const stored = this.#store.tryFinish(active.task.id, ["queued", "running", "waiting_for_permission"], status,
      { ...browserEvent, status, interruptionReason: active.interruptionReason }, this.#now(),
      { error: event.error, interruptionReason: active.interruptionReason });
    active.deliveryAbort = null;
    if (stored) this.#emit(stored, "session");
    await this.#cleanupActive(active);
  }

  sessionDeliveries(threadId: string) { return this.#store.sessionDeliveries(threadId); }
  findDeliveryDownload(id: string) {
    const result = this.#store.findDeliveryDownload(id);
    return result && this.#trash.get(result.threadId)?.state !== "deleting" ? result : null;
  }

  #handleApprovalEvent(event: ApprovalEvent): void {
    if (event.type === "approval_requested") {
      const active = this.#workers.get(event.approval.threadId);
      if (!active || active.finishing || event.approval.turnId !== active.worker.turns.activeTurnId) {
        return;
      }
      this.#store.markWaiting(active.task.id, this.#now());
      const stored = this.#store.appendEvent(active.task.id, active.task.threadId, {
        type: "approval.requested",
        sessionId: active.task.threadId,
        taskId: active.task.id,
        sourceSession: publicSourceSession(active),
        approval: publicApproval(event.approval, this.peekAttachmentMappings(active.task.threadId)),
      }, this.#now());

      if (this.#authenticatedClients.size > 0) {
        this.#emit(stored, "all");
        return;
      }
      if (active.worker.fullAccessEnabled) {
        active.worker.approvals.answer(event.approval.id, "approve_once");
        return;
      }
      if (this.#offlineGraceExpired()) void this.#interruptForOfflineApproval(active);
      return;
    }

    for (const active of this.#workers.values()) {
      const events = this.#store.eventsForTask(active.task.id);
      const requested = events.find((stored) => {
        const approval = asObject(stored.event.approval);
        return stored.event.type === "approval.requested" && approval?.id === event.approvalId;
      });
      if (!requested) continue;
      if (
        active.worker.approvals.pendingForThread(active.task.threadId).length === 0 &&
        active.worker.interactions.pendingForThread(active.task.threadId).length === 0
      ) {
        this.#store.markRunningAgain(active.task.id, this.#now());
      }
      const stored = this.#store.appendEvent(active.task.id, active.task.threadId, {
        type: "approval.resolved",
        sessionId: active.task.threadId,
        taskId: active.task.id,
        approvalId: event.approvalId,
        resolution: event.resolution,
      }, this.#now());
      this.#emit(stored, "all");
      return;
    }
  }

  #handleInteractionEvent(event: WorkerInteractionEvent): void {
    if (event.type === "interaction_requested") {
      const active = this.#workers.get(event.interaction.threadId);
      if (!active || active.finishing) return;
      this.#store.markWaiting(active.task.id, this.#now());
      const stored = this.#store.appendEvent(active.task.id, active.task.threadId, {
        type: "interaction.requested",
        sessionId: active.task.threadId,
        taskId: active.task.id,
        sourceSession: publicSourceSession(active),
        interaction: publicInteraction(
          event.interaction,
          this.peekAttachmentMappings(active.task.threadId),
        ),
      }, this.#now());
      if (this.#authenticatedClients.size > 0) {
        this.#emit(stored, "all");
      } else if (this.#offlineGraceExpired()) {
        void this.#interruptForOfflineInteraction(active);
      }
      return;
    }

    for (const active of this.#workers.values()) {
      if (!this.#storedInteractionEvent(active.task.id, event.interactionId)) continue;
      if (
        active.worker.interactions.pendingForThread(active.task.threadId).length === 0 &&
        active.worker.approvals.pendingForThread(active.task.threadId).length === 0
      ) {
        this.#store.markRunningAgain(active.task.id, this.#now());
      }
      const stored = this.#store.appendEvent(active.task.id, active.task.threadId, {
        type: "interaction.resolved",
        sessionId: active.task.threadId,
        taskId: active.task.id,
        interactionId: event.interactionId,
        resolution: event.resolution,
      }, this.#now());
      this.#emit(stored, "all");
      return;
    }
  }

  async #handleOfflineGraceExpired(): Promise<void> {
    for (const active of this.#workers.values()) {
      // Recheck that nobody is online before each request: processing the previous one involves real waiting, during
      // which a client may reconnect, so later turns must not be treated as unattended.
      if (this.#authenticatedClients.size > 0) return;
      if (active.worker.interactions.pendingForThread(active.task.threadId).length > 0) {
        await this.#interruptForOfflineInteraction(active);
        continue;
      }
      const pending = active.worker.approvals.pendingForThread(active.task.threadId);
      if (pending.length === 0) continue;
      if (active.worker.fullAccessEnabled) {
        for (const approval of pending) {
          active.worker.approvals.answer(approval.id, "approve_once");
        }
      } else {
        await this.#interruptForOfflineApproval(active);
      }
    }
  }

  async #interruptForOfflineApproval(active: ActiveWorker): Promise<void> {
    if (active.finishing) return;
    active.interruptionReason = "no_client_for_permission";
    active.worker.approvals.cancelThread(active.task.threadId);
    await this.#interruptOrForceStop(active).catch(() => false);
  }

  async #interruptForOfflineInteraction(active: ActiveWorker): Promise<void> {
    if (active.finishing) return;
    active.interruptionReason = "no_client_for_user_input";
    active.worker.interactions.cancelThread(active.task.threadId);
    active.worker.approvals.cancelThread(active.task.threadId);
    await this.#interruptOrForceStop(active).catch(() => false);
  }

  /**
   * Ask Codex to stop the current turn. If interrupt is not confirmed by its deadline, stop waiting for this Worker:
   * mark the task interrupted using active.interruptionReason and close the Worker with a signal fallback.
   * The closing set owns shutdown in the background, so callers need not wait for process exit.
   */
  async #interruptOrForceStop(active: ActiveWorker): Promise<boolean> {
    try {
      return await active.worker.turns.interruptActiveTurn();
    } catch (error) {
      if (!(error instanceof CodexInterruptTimeoutError)) throw error;
      console.error(`turn/interrupt timed out for session ${active.task.threadId}; closing the worker forcibly.`);
      this.#forceFinishInterrupted(active);
      return true;
    }
  }

  #forceFinishInterrupted(active: ActiveWorker): void {
    if (active.finishing || this.#workers.get(active.task.threadId) !== active) return;
    active.finishing = true;
    this.#cancelPendingRequests(active);
    this.#saveInterruptedDeliveries(active);
    const stored = this.#store.tryFinish(
      active.task.id,
      ["queued", "running", "waiting_for_permission"],
      "interrupted",
      this.#interruptedEvent(active.task, active.interruptionReason ?? "user_requested"),
      this.#now(),
      { interruptionReason: active.interruptionReason ?? "user_requested" },
    );
    if (stored) this.#emit(stored, "session");
    void this.#cleanupActive(active);
  }

  #offlineGraceExpired(): boolean {
    return this.#offlineSinceMs !== null && this.#now() - this.#offlineSinceMs >= this.#offlineGraceMs;
  }

  #armOfflineGrace(): void {
    this.#offlineSinceMs = this.#now();
    if (this.#offlineTimer) clearTimeout(this.#offlineTimer);
    this.#offlineTimer = setTimeout(() => {
      this.#offlineTimer = null;
      void this.#handleOfflineGraceExpired();
    }, this.#offlineGraceMs);
    this.#offlineTimer.unref();
  }

  #storedApprovalEvent(taskId: string, approvalId: string): StoredWorkerEvent | null {
    return this.#store.eventsForTask(taskId).find((stored) => {
      const approval = asObject(stored.event.approval);
      return stored.event.type === "approval.requested" && approval?.id === approvalId;
    }) ?? null;
  }

  #storedInteractionEvent(taskId: string, interactionId: string): StoredWorkerEvent | null {
    return this.#store.eventsForTask(taskId).find((stored) => {
      const interaction = asObject(stored.event.interaction);
      return stored.event.type === "interaction.requested" && interaction?.id === interactionId;
    }) ?? null;
  }

  async #finishWithoutTurn(active: ActiveWorker): Promise<void> {
    if (active.finishing || this.#workers.get(active.task.threadId) !== active) return;
    active.finishing = true;
    this.#cancelPendingRequests(active);
    this.#saveInterruptedDeliveries(active);
    const status = active.interruptionReason === "user_requested" ||
        active.interruptionReason === "backend_stopping"
      ? "interrupted"
      : active.task.kind === "message"
      ? "failed"
      : "completed";
    const error = status === "failed"
      ? localText("error.messageNotStarted")
      : null;
    const stored = this.#store.tryFinish(active.task.id, [
      "queued",
      "running",
      "waiting_for_permission",
    ], status, {
      type: "task.completed",
      sessionId: active.task.threadId,
      taskId: active.task.id,
      status,
      error,
      interruptionReason: active.interruptionReason,
    }, this.#now(), {
      error: error ? englishText(error) : null,
      interruptionReason: active.interruptionReason,
    });
    if (stored) this.#emit(stored, "session");
    await this.#cleanupActive(active);
  }

  async #failActive(active: ActiveWorker, error: unknown): Promise<void> {
    if (active.finishing) return;
    active.finishing = true;
    console.error(`Session worker ${active.task.threadId} failed: ${errorMessage(error)}`);
    this.#cancelPendingRequests(active);
    this.#saveInterruptedDeliveries(active);
    const stored = this.#store.tryFinish(active.task.id, [
      "queued",
      "running",
      "waiting_for_permission",
    ], "failed", {
      type: "task.completed",
      sessionId: active.task.threadId,
      taskId: active.task.id,
      status: "failed",
      error: localText("error.workerCrashed"),
    }, this.#now(), { error: errorMessage(error) });
    if (stored) this.#emit(stored, "session");
    await this.#cleanupActive(active);
  }

  async #cleanupActive(active: ActiveWorker): Promise<void> {
    this.#clearStartTimer(active);
    if (active.cleaned) return;
    active.cleaned = true;
    await this.#holdClosing((async () => {
      try {
        await this.#closeWorker(active.worker);
      } catch (error) {
        console.error(`Closing a session worker failed: ${errorMessage(error)}`);
      } finally {
        // close() synchronously cancels pending broker prompts. Keep the active mapping until here so the Manager
        // can broadcast the corresponding resolved event to every device.
        if (this.#workers.get(active.task.threadId) === active) {
          this.#workers.delete(active.task.threadId);
        }
        await this.#releaseTaskAttachmentLease(active.task.id);
        this.#locks.release(active.task.projectId, active.ownerId);
        this.#schedule();
      }
    })());
  }

  #cancelPendingRequests(active: ActiveWorker): void {
    try {
      active.worker.approvals.cancelThread(active.task.threadId);
    } catch (error) {
      console.error(`Cancelling session approvals failed: ${errorMessage(error)}`);
    }
    try {
      active.worker.interactions.cancelThread(active.task.threadId);
    } catch (error) {
      console.error(`Cancelling session interactions failed: ${errorMessage(error)}`);
    }
  }

  #assertProjectAccepts(projectId: string, threadId: string): void {
    const pending = this.#store.pendingForProject(projectId);
    if (!pending) return;
    if (pending.threadId === threadId) {
      throw new WorkerManagerError("task_already_running", localText("error.sessionTaskRunning"));
    }
    throw new WorkerManagerError("project_busy", localText("error.projectBusy"));
  }

  #assertKnownThreadProject(projectId: string, threadId: string): void {
    const active = this.#workers.get(threadId);
    const launching = this.#launching.get(threadId);
    const provisional = this.#provisionalWorkers.get(threadId);
    const pending = this.#store.pendingForThread(threadId);
    const knownProjectIds = [
      active?.task.projectId,
      active?.worker.opened.session.projectId,
      launching?.task.projectId,
      launching?.worker?.opened.session.projectId,
      provisional?.worker.opened.session.projectId,
      pending?.projectId,
    ].filter((candidate): candidate is string => typeof candidate === "string");
    if (knownProjectIds.some((candidate) => candidate !== projectId)) {
      throw new WorkerManagerError("session_project_mismatch", SESSION_PROJECT_MISMATCH_TEXT);
    }
  }

  #assertWorkerIdentity(
    projectId: string,
    threadId: string,
    worker: SessionWorker,
  ): void {
    if (
      worker.opened.session.projectId !== projectId ||
      worker.opened.session.id !== threadId ||
      worker.threadId !== threadId
    ) {
      throw new WorkerManagerError("session_project_mismatch", SESSION_PROJECT_MISMATCH_TEXT);
    }
  }

  #beginLaunch(task: WorkerTask, ownerId: string): LaunchingTask {
    const launching: LaunchingTask = {
      task,
      ownerId,
      worker: null,
      cancelReason: null,
      turnSubmitted: false,
      settled: false,
    };
    this.#launching.set(task.threadId, launching);
    return launching;
  }

  #endLaunch(launching: LaunchingTask): void {
    if (this.#launching.get(launching.task.threadId) === launching) {
      this.#launching.delete(launching.task.threadId);
    }
  }

  async #abandonLaunch(launching: LaunchingTask): Promise<void> {
    if (launching.settled) return;
    launching.settled = true;
    const task = launching.task;
    const reason = launching.cancelReason ?? "user_requested";
    const active = this.#workers.get(task.threadId);
    if (active && active.ownerId === launching.ownerId) {
      if (!active.finishing) {
        active.interruptionReason ??= reason;
        active.finishing = true;
        this.#cancelPendingRequests(active);
        this.#saveInterruptedDeliveries(active);
        const stored = this.#store.tryFinish(
          task.id,
          ["queued", "running", "waiting_for_permission"],
          "interrupted",
          this.#interruptedEvent(task, active.interruptionReason),
          this.#now(),
          { interruptionReason: active.interruptionReason },
        );
        if (stored) this.#emit(stored, "session");
        await this.#cleanupActive(active);
      }
      return;
    }
    // Shutdown occurred before the turn side-effect boundary: leave the queued task unchanged for restart recovery.
    const keepQueued = reason === "backend_stopping" && !launching.turnSubmitted;
    if (!keepQueued) {
      const stored = this.#store.tryFinish(
        task.id,
        ["queued", "running", "waiting_for_permission"],
        "interrupted",
        this.#interruptedEvent(task, reason),
        this.#now(),
        { interruptionReason: reason },
      );
      if (stored) this.#emit(stored, "session");
    }
    if (launching.worker) {
      await this.#closeWorker(launching.worker).catch((error: unknown) => {
        console.error(`Closing a starting session worker failed: ${errorMessage(error)}`);
      });
    }
    this.#locks.release(task.projectId, launching.ownerId);
    await this.#releaseTaskAttachmentLease(task.id);
    this.#schedule();
  }

  #interruptedEvent(
    task: WorkerTask,
    interruptionReason: string,
  ): Record<string, unknown> & { type: string } {
    return {
      type: "task.completed",
      sessionId: task.threadId,
      taskId: task.id,
      status: "interrupted",
      error: null,
      interruptionReason,
    };
  }

  #clearStartTimer(active: ActiveWorker): void {
    if (active.startTimer) clearTimeout(active.startTimer);
    active.startTimer = null;
  }

  async #ensureTaskAttachments(task: WorkerTask): Promise<ResolvedAttachment[]> {
    if (task.attachments.length === 0) return [];
    if (!this.#uploads) {
      throw new WorkerManagerError("uploads_unavailable", localText("error.uploadsUnavailableForTask"));
    }
    const existing = this.#attachmentLeases.get(task.id);
    if (existing && existing.expiresAtMs > this.#now() + ATTACHMENT_LEASE_RENEW_MARGIN_MS) {
      return existing.attachments;
    }
    if (existing) {
      try {
        const renewed = await this.#uploads.renewLease(existing.leaseId, existing.ownerId);
        existing.expiresAtMs = renewed.expiresAtMs;
        return existing.attachments;
      } catch {
        this.#attachmentLeases.delete(task.id);
      }
    }
    try {
      const lease = await this.#uploads.createLease(
        { caller: "codex", projectId: task.projectId, sessionId: task.threadId },
        task.id,
        task.attachments.map((attachment) => attachment.id),
      );
      this.#attachmentLeases.set(task.id, lease);
      return lease.attachments;
    } catch (error) {
      throw uploadManagerError(error);
    }
  }

  async #renewAttachmentLeases(): Promise<void> {
    if (!this.#uploads || this.#closed) return;
    for (const [taskId, lease] of this.#attachmentLeases) {
      try {
        const renewed = await this.#uploads.renewLease(lease.leaseId, lease.ownerId);
        lease.expiresAtMs = renewed.expiresAtMs;
      } catch (error) {
        console.error(`Renewing the attachment lease of ${taskId} failed: ${errorMessage(error)}`);
      }
    }
  }

  async #releaseTaskAttachmentLease(taskId: string): Promise<void> {
    const lease = this.#attachmentLeases.get(taskId);
    if (!lease) return;
    await this.#releaseAttachmentLease(taskId, lease);
  }

  async #releaseAttachmentLease(taskId: string, lease: AttachmentLease): Promise<void> {
    if (this.#attachmentLeases.get(taskId) === lease) {
      this.#attachmentLeases.delete(taskId);
    }
    await this.#uploads?.releaseLease(lease.leaseId, lease.ownerId).catch((error: unknown) => {
      console.error(`Releasing the attachment lease of ${taskId} failed: ${errorMessage(error)}`);
    });
  }

  #emit(stored: StoredWorkerEvent, audience: WorkerManagerEvent["audience"]): void {
    const event: WorkerManagerEvent = { ...stored, audience };
    for (const listener of this.#listeners) listener(event);
  }

  #armQueueRetry(): void {
    if (this.#closed || this.#queueRetryTimer) return;
    this.#queueRetryTimer = setTimeout(() => {
      this.#queueRetryTimer = null;
      this.#schedule();
    }, this.#queueRetryMs);
    this.#queueRetryTimer.unref();
  }

  #knownDesiredFullAccess(threadId: string): boolean | undefined {
    if (this.#sessionDesiredFullAccess.has(threadId)) {
      return this.#sessionDesiredFullAccess.get(threadId);
    }
    const persisted = this.#store.sessionDesiredFullAccess(threadId);
    if (persisted !== null) {
      this.#sessionDesiredFullAccess.set(threadId, persisted);
    }
    return persisted ?? undefined;
  }

  #knownPendingTurnSettings(threadId: string): PendingTurnSettings | null {
    if (this.#sessionPendingTurnSettings.has(threadId)) {
      return this.#sessionPendingTurnSettings.get(threadId) ?? null;
    }
    const persisted = this.#store.sessionPendingTurnSettings(threadId);
    this.#sessionPendingTurnSettings.set(threadId, persisted);
    return persisted;
  }

  /**
   * Each update uses a new object so startup can use identity to detect replacement by a later selection.
   * When adding a row for a session without desired settings, use this Worker's effective state rather than defaulting off.
   */
  #updatePendingTurnSettings(
    threadId: string,
    worker: SessionWorker,
    update: (pending: PendingTurnSettings) => PendingTurnSettings,
  ): void {
    const current = this.#knownPendingTurnSettings(threadId);
    const next = update({ ...current });
    const stored = hasPendingTurnSettings(next) ? next : null;
    if (!current && !stored) return;
    this.#store.setSessionPendingTurnSettings(
      threadId,
      stored,
      this.#knownDesiredFullAccess(threadId) ?? worker.fullAccessEnabled,
      this.#now(),
    );
    this.#sessionPendingTurnSettings.set(threadId, stored);
  }

  #clearSubmittedTurnSettings(
    threadId: string,
    worker: SessionWorker,
    submitted: PendingTurnSettings,
  ): void {
    if (this.#sessionPendingTurnSettings.get(threadId) !== submitted) return;
    this.#store.setSessionPendingTurnSettings(
      threadId,
      null,
      this.#knownDesiredFullAccess(threadId) ?? worker.fullAccessEnabled,
      this.#now(),
    );
    this.#sessionPendingTurnSettings.set(threadId, null);
  }

  #recordDesiredFullAccess(threadId: string, enabled: boolean): boolean {
    this.#sessionDesiredFullAccess.set(threadId, enabled);
    this.#store.setSessionDesiredFullAccess(threadId, enabled, this.#now());
    return enabled;
  }

  #initializeDesiredFullAccess(threadId: string, enabled: boolean): boolean {
    const known = this.#knownDesiredFullAccess(threadId);
    return known ?? this.#recordDesiredFullAccess(threadId, enabled);
  }

  async #reconcileFullAccess(
    worker: SessionWorker,
    target: boolean | undefined,
  ): Promise<boolean> {
    let enabled = worker.fullAccessEnabled;
    if (target !== undefined && enabled !== target) {
      const result = await worker.commands.toggleFullAccess().catch(() => {
        throw new WorkerManagerError(
          "permission_restore_failed",
          localText("error.permissionRestoreFailed"),
        );
      });
      if (typeof result.fullAccessEnabled !== "boolean") {
        throw new WorkerManagerError(
          "permission_restore_failed",
          localText("error.fullAccessUnconfirmed"),
        );
      }
      enabled = result.fullAccessEnabled;
      if (enabled !== target) {
        throw new WorkerManagerError(
          "permission_restore_failed",
          localText(target ? "error.restoreFullAccessFailed" : "error.restoreNormalAccessFailed"),
        );
      }
    }
    this.#assertOpen();
    // Restore only the effective permissions of the accepted task. This may be an old snapshot and must not
    // overwrite session desired settings confirmed later by the user.
    return enabled;
  }

  #workerCount(): number {
    const operationWorkers = [...this.#workerOperations].filter((operation) =>
      operation.countsCapacity
    ).length;
    return this.#workers.size + this.#provisionalWorkers.size + operationWorkers +
      this.#workerReservations;
  }

  #sessionAttached(threadId: string): boolean {
    return [...this.#clientSessions.values()].includes(threadId);
  }

  /** Register every Worker shutdown here so the Manager retains cleanup after map removal until completion. */
  #closeWorker(worker: SessionWorker): Promise<void> {
    return this.#holdClosing(worker.close());
  }

  #holdClosing(work: Promise<void>): Promise<void> {
    const held = work.then(() => {}, () => {});
    this.#closingWork.add(held);
    void held.then(() => this.#closingWork.delete(held));
    return work;
  }

  /** Unexpected exit affects only roles the instance still owns; current owners handle other stages on RPC failure or before publication. */
  #handleUnexpectedExit(worker: SessionWorker, error: Error): void {
    const threadId = worker.threadId;
    const active = this.#workers.get(threadId);
    if (active?.worker === worker) {
      void this.#failActive(active, error);
      return;
    }
    if (this.#provisionalWorkers.get(threadId)?.worker === worker) {
      console.error(`Idle session worker ${threadId} exited unexpectedly: ${errorMessage(error)}`);
      void this.#closeProvisional(threadId, worker);
    }
  }

  #assertWorkerAlive(worker: SessionWorker): void {
    if (worker.exited) {
      throw new WorkerManagerError(
        "worker_exited",
        localText("error.workerExited"),
      );
    }
  }

  async #closeProvisional(threadId: string, worker: SessionWorker): Promise<void> {
    const provisional = this.#provisionalWorkers.get(threadId);
    if (provisional?.worker !== worker) return;
    if (provisional.closeTimer) clearTimeout(provisional.closeTimer);
    this.#provisionalWorkers.delete(threadId);
    await this.#holdClosing((async () => {
      await this.#closeWorker(worker).catch((error: unknown) => {
        console.error(`Closing an idle session worker failed: ${errorMessage(error)}`);
      });
      this.#sessionDesiredFullAccess.delete(threadId);
      this.#sessionPendingTurnSettings.delete(threadId);
      this.#schedule();
    })());
  }

  async #registerPreparedAttachments(
    threadId: string,
    messageId: string,
    prepared: PreparedTaskAttachments | null,
  ): Promise<void> {
    await this.#registerTaskAttachments(
      threadId,
      messageId,
      prepared?.lease.attachments ?? [],
    );
  }

  async #registerTaskAttachments(
    threadId: string,
    messageId: string,
    attachments: readonly ResolvedAttachment[],
  ): Promise<void> {
    if (!this.#attachmentIndex || attachments.length === 0) return;
    await this.#trackIndexOperation(this.#attachmentIndex.register(
      threadId,
      messageId,
      attachments.map((attachment) => ({
        id: attachment.id,
        originalName: attachment.originalName,
        path: attachment.path,
      })),
    ));
    this.#applyAttachmentMappings(threadId, this.#attachmentIndex.peek(threadId));
  }

  #trackIndexOperation<T>(operation: Promise<T>): Promise<T> {
    this.#indexOperations.add(operation);
    const settle = () => {
      this.#indexOperations.delete(operation);
    };
    operation.then(settle, settle);
    return operation;
  }

  #applyAttachmentMappings(threadId: string, mappings: readonly AttachmentDisplayMapping[]): void {
    const active = this.#workers.get(threadId);
    active?.worker.turns.setAttachmentMappings(mappings);
    for (const [key, redactor] of this.#pathRedactors) {
      if (key.startsWith(`${threadId}:`)) redactor.setMappings(mappings);
    }
  }

  #browserStreamEvent(
    active: ActiveWorker,
    event: CodexStreamEvent,
  ): (Record<string, unknown> & { type: string }) | null {
    const mappings = this.peekAttachmentMappings(active.task.threadId);
    const converted: Record<string, unknown> & { type: string } = {
      ...toBrowserStreamEvent(event),
      taskId: active.task.id,
      ...(event.type === "user_message_started" && active.task.attachments.length > 0
        ? { attachments: active.task.attachments }
        : {}),
    };
    if (event.type === "assistant_text_delta" || event.type === "tool_output_delta") {
      const itemId = typeof converted.itemId === "string" ? converted.itemId : event.itemId;
      const kind = event.type === "assistant_text_delta" ? "assistant" : "tool";
      const delta = this.#pathRedactor(active.task.threadId, itemId, kind, mappings)
        .push(typeof converted.delta === "string" ? converted.delta : "");
      if (!delta) return null;
      converted.delta = delta;
      return converted;
    }
    if (event.type === "assistant_text_completed") {
      this.#pathRedactor(active.task.threadId, event.itemId, "assistant", mappings).flush();
    }
    if (event.type === "tool_completed") {
      this.#pathRedactor(active.task.threadId, event.itemId, "tool", mappings).flush();
    }
    if (event.type === "turn_completed" || event.type === "turn_error") {
      this.#clearPathRedactors(active.task.threadId);
    }
    return redactBrowserStreamEvent(converted, mappings);
  }

  #pathRedactor(
    threadId: string,
    itemId: string,
    kind: "assistant" | "tool",
    mappings: readonly AttachmentDisplayMapping[],
  ): AttachmentPathStreamRedactor {
    const key = `${threadId}:${kind}:${itemId}`;
    const existing = this.#pathRedactors.get(key);
    if (existing) return existing;
    const created = new AttachmentPathStreamRedactor(mappings);
    this.#pathRedactors.set(key, created);
    return created;
  }

  #clearPathRedactors(threadId: string): void {
    for (const key of this.#pathRedactors.keys()) {
      if (key.startsWith(`${threadId}:`)) this.#pathRedactors.delete(key);
    }
  }

  /**
   * Memory decision before starting a Worker. `blocked` is a reliable reading used to reject startup; `notice`
   * explains a degraded allow decision to the browser. They are mutually exclusive.
   */
  async #memoryGate(): Promise<{ blocked: MemoryReading | null; notice: LocalText | null }> {
    const reading = await this.#availableMemory();
    if (reading.degradedReason) {
      return {
        blocked: null,
        notice: memoryDegradedMessage(reading, this.#minAvailableMemoryBytes),
      };
    }
    const blocked = reading.availableBytes >= this.#minAvailableMemoryBytes ? null : reading;
    return { blocked, notice: null };
  }
}

function publicApproval(
  approval: ApprovalRequest,
  mappings: readonly AttachmentDisplayMapping[] = [],
): Record<string, unknown> {
  const base = {
    id: approval.id,
    kind: approval.kind,
    reason: publicApprovalText(approval.reason, mappings),
    startedAtMs: approval.startedAtMs,
  };
  if (approval.kind === "command") {
    return {
      ...base,
      commandSummary: publicCommandSummary(approval.command, mappings),
      network: approval.network,
      canApprove: approvalCanBeShownSafely(approval),
    };
  }
  if (approval.kind === "permissions") {
    const summary = publicPermissionSummary(approval.permissions, mappings);
    return {
      ...base,
      permissionSummary: summary.lines,
      canApprove: summary.complete,
    };
  }
  return { ...base, canApprove: true };
}

function publicSourceSession(active: ActiveWorker): { id: string; title: string } {
  return {
    id: active.task.threadId,
    title: active.worker.opened.session.title,
  };
}

function approvalCanBeShownSafely(approval: ApprovalRequest): boolean {
  if (approval.kind === "command") {
    return publicCommandSummary(approval.command, []).length > 0 || approval.network !== null;
  }
  if (approval.kind === "permissions") {
    return publicPermissionSummary(approval.permissions, []).complete;
  }
  return true;
}

function publicApprovalText(
  value: string | null,
  mappings: readonly AttachmentDisplayMapping[],
): string | null {
  if (!value) return null;
  const summary = redactEnvironmentAssignments(redactKnownAttachmentPaths(value, mappings));
  return clipPublicSummary(summary);
}

function publicCommandSummary(
  value: string | null,
  mappings: readonly AttachmentDisplayMapping[],
): string {
  if (!value?.trim()) return "";
  const summary = redactEnvironmentAssignments(redactKnownAttachmentPaths(value.trim(), mappings));
  return clipPublicSummary(summary);
}

function redactEnvironmentAssignments(value: string): string {
  return value.split(/(\s+)/u).map((token) => {
    if (!token || /^\s+$/u.test(token)) return token;
    if (token.includes("/") || token.includes("\\")) return token;
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/u.exec(token);
    if (assignment) return `${assignment[1]}=‹value hidden›`;
    return token;
  }).join("");
}

function publicPermissionSummary(
  permissions: Record<string, unknown>,
  mappings: readonly AttachmentDisplayMapping[],
): { lines: LocalText[]; complete: boolean } {
  const lines: LocalText[] = [];
  let complete = Object.keys(permissions).every((key) =>
    key === "network" || key === "fileSystem"
  );

  if (permissions.network !== null && permissions.network !== undefined) {
    const network = asObject(permissions.network);
    if (!network || !Object.keys(network).every((key) => key === "enabled")) {
      complete = false;
    } else if (network.enabled === true) {
      lines.push(localText("approval.networkAllow"));
    } else if (network.enabled === false) {
      lines.push(localText("approval.networkNone"));
    } else {
      complete = false;
    }
  }

  if (permissions.fileSystem !== null && permissions.fileSystem !== undefined) {
    const fileSystem = asObject(permissions.fileSystem);
    if (!fileSystem || !Object.keys(fileSystem).every((key) =>
      key === "read" || key === "write" || key === "entries" || key === "globScanMaxDepth"
    )) {
      complete = false;
    } else {
      if (
        fileSystem.globScanMaxDepth !== null &&
        fileSystem.globScanMaxDepth !== undefined &&
        (
          typeof fileSystem.globScanMaxDepth !== "number" ||
          !Number.isSafeInteger(fileSystem.globScanMaxDepth) ||
          fileSystem.globScanMaxDepth < 0
        )
      ) {
        complete = false;
      }
      for (const key of ["read", "write"] as const) {
        const values = fileSystem[key];
        if (values === null || values === undefined) continue;
        if (!Array.isArray(values)) {
          complete = false;
          continue;
        }
        for (const value of values) {
          if (typeof value !== "string") {
            complete = false;
            continue;
          }
          lines.push(localText(`approval.${key}`, { scope: publicPathScope(value, mappings) }));
        }
      }
      if (fileSystem.entries !== null && fileSystem.entries !== undefined) {
        if (!Array.isArray(fileSystem.entries)) {
          complete = false;
        } else {
          for (const rawEntry of fileSystem.entries) {
            const entry = asObject(rawEntry);
            const access = entry?.access;
            const scope = entry ? publicFileSystemEntryScope(entry.path, mappings) : null;
            if (
              !entry || (access !== "read" && access !== "write" && access !== "deny") ||
              scope === null || !Object.keys(entry).every((key) => key === "path" || key === "access")
            ) {
              complete = false;
              continue;
            }
            lines.push(localText(`approval.${access}`, { scope }));
          }
        }
      }
    }
  }

  if (lines.length === 0) complete = false;
  if (lines.length > 20) complete = false;
  return {
    lines: lines.slice(0, 20).concat(lines.length > 20 ? [localText("approval.moreScopes", { count: lines.length - 20 })] : []),
    complete,
  };
}

function publicFileSystemEntryScope(
  value: unknown,
  mappings: readonly AttachmentDisplayMapping[],
): LocalTextParam | null {
  const path = asObject(value);
  if (!path || typeof path.type !== "string") return null;
  if (
    path.type === "path" && typeof path.path === "string" &&
    Object.keys(path).every((key) => key === "type" || key === "path")
  ) {
    return publicPathScope(path.path, mappings);
  }
  if (
    path.type === "glob_pattern" && typeof path.pattern === "string" &&
    Object.keys(path).every((key) => key === "type" || key === "pattern")
  ) {
    return localText("approval.glob", { pattern: publicPathScope(path.pattern, mappings) });
  }
  if (
    path.type !== "special" ||
    !Object.keys(path).every((key) => key === "type" || key === "value")
  ) return null;
  const special = asObject(path.value);
  if (!special || typeof special.kind !== "string") return null;
  if (
    special.kind === "root" && Object.keys(special).every((key) => key === "kind")
  ) return localText("approval.root");
  if (
    special.kind === "minimal" && Object.keys(special).every((key) => key === "kind")
  ) return localText("approval.minimal");
  if (
    (special.kind === "tmpdir" || special.kind === "slash_tmp") &&
    Object.keys(special).every((key) => key === "kind")
  ) return localText("approval.tmp");
  if (special.kind === "project_roots") {
    if (!Object.keys(special).every((key) => key === "kind" || key === "subpath")) return null;
    return typeof special.subpath === "string" && special.subpath
      ? localText("approval.projectSubdir", { path: publicPathScope(special.subpath, mappings) })
      : localText("approval.projectDir");
  }
  // The structure of unknown is undefined, so the page cannot guarantee it displays the full authorization scope.
  if (special.kind === "unknown") return null;
  return null;
}

function publicPathScope(
  value: string,
  mappings: readonly AttachmentDisplayMapping[],
): LocalTextParam {
  const attachment = redactKnownAttachmentPaths(value, mappings);
  if (attachment !== value) return attachment;
  const normalized = value.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (!normalized) return localText("approval.root");
  return clipPublicSummary(value, 240);
}

function clipPublicSummary(value: string, limit = 240): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 1)}…`;
}

function publicInteraction(
  interaction: WorkerInteractionRequest,
  mappings: readonly AttachmentDisplayMapping[] = [],
): Record<string, unknown> {
  return redactKnownAttachmentPathsDeep(
    structuredClone(interaction) as unknown as Record<string, unknown>,
    mappings,
  );
}


function uploadManagerError(error: unknown): WorkerManagerError {
  if (error instanceof SharedUploadError) {
    return new WorkerManagerError(error.code, error.text);
  }
  console.error(`Admitting attachments failed: ${errorMessage(error)}`);
  return new WorkerManagerError("attachment_failed", localText("error.attachmentFailed"));
}

function terminalReplayTask(
  task: WorkerTask | null,
  turns: readonly Turn[],
): WorkerTask | null {
  if (!task) return null;
  if (task.status === "interrupted" && task.interruptionReason) {
    // Interruption events add tool activity absent from Codex history and the “task stopped” notice. If /rewind
    // or another client removed the turn, replay would redraw those messages and revive them on every refresh.
    // Interruptions without a native turn still rely on the event log; those with one use persisted history from
    // this thread/resume response as authoritative.
    if (task.nativeTurnId === null || turns.some((turn) => turn.id === task.nativeTurnId)) {
      return task;
    }
  }
  if (task.status === "failed" && task.nativeTurnId === null) return task;
  return null;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && value! > 0 ? value! : fallback;
}

function nonnegativeInteger(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && value! >= 0 ? value! : fallback;
}

/**
 * Milliseconds passed to a Node timer. Node warns and changes values above `MAX_TIMER_DELAY_MS` to 1 ms,
 * so fall back to the default as for other invalid values instead of making an excessive delay expire immediately.
 */
function timerDelay(value: number | undefined, minimum: number, fallback: number): number {
  return Number.isSafeInteger(value) && value! >= minimum && value! <= MAX_TIMER_DELAY_MS
    ? value!
    : fallback;
}

/** For logging: preserve non-Error values to reveal exactly what was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
