import { interruptedDeliveries, publicDeliveryResult, type DeliveryResult, type PublicDeliveryResult } from "../deliveries/prepare.ts";
import { findDeliveryLinks } from "../../public/markdown.js";
import { localText } from "../shared/local-text.ts";
import { chmod, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { PublicAttachment } from "../shared-upload/types.ts";
import {
  parsePendingTurnSettings,
  type PendingTurnSettings,
} from "../app-server/turn-settings.ts";

export type WorkerTaskStatus =
  | "queued"
  | "running"
  | "waiting_for_permission"
  | "completed"
  | "interrupted"
  | "failed";

export type WorkerTaskKind = "message" | "compact";
export type WorkerPermissionMode = "manual" | "full_access";

export type WorkerTask = {
  id: string;
  clientMessageId: string;
  projectId: string;
  threadId: string;
  kind: WorkerTaskKind;
  payload: string;
  attachments: PublicAttachment[];
  status: WorkerTaskStatus;
  nativeTurnId: string | null;
  permissionMode: WorkerPermissionMode;
  createdAtMs: number;
  updatedAtMs: number;
  error: string | null;
  interruptionReason: string | null;
};

export type StoredWorkerEvent = {
  sequence: number;
  taskId: string;
  threadId: string;
  createdAtMs: number;
  event: Record<string, unknown> & { type: string };
};

export type AdmitTaskInput = Omit<
  WorkerTask,
  "status" | "nativeTurnId" | "updatedAtMs" | "error" | "interruptionReason" | "attachments"
> & {
  attachments?: PublicAttachment[];
};

export type AdmitTaskResult =
  | { outcome: "accepted"; task: WorkerTask }
  | { outcome: "duplicate"; task: WorkerTask }
  | { outcome: "task_already_running"; task: WorkerTask }
  | { outcome: "project_busy"; task: WorkerTask };

const PENDING_STATUSES: WorkerTaskStatus[] = [
  "queued",
  "running",
  "waiting_for_permission",
];

export function resolveWorkerStatePath(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configured = environment.CODEX_REMOTE_WORK_STATE_FILE?.trim();
  if (configured) return path.resolve(configured);
  return path.join(resolveWorkerStateDirectory(environment), "work.sqlite");
}

export function resolveWorkerStateDirectory(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configured = environment.CODEX_REMOTE_WORK_STATE_FILE?.trim();
  if (configured) return path.dirname(path.resolve(configured));
  const stateHome = environment.XDG_STATE_HOME?.trim() ||
    path.join(homedir(), ".local", "state");
  return path.join(stateHome, "codex-remote");
}

/**
 * Persistent log of accepted messages, turn states, and streaming events.
 *
 * SQLite transactions ensure messages are durable before `accepted` and preserve clientMessageId
 * idempotency across process restarts. Event bodies store only browser events redacted by the backend.
 */
export class WorkerStateStore {
  readonly #database: DatabaseSync;

  private constructor(database: DatabaseSync) {
    this.#database = database;
  }

  static async open(filePath: string): Promise<WorkerStateStore> {
    const absolute = path.resolve(filePath);
    await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
    const database = new DatabaseSync(absolute);
    await chmod(absolute, 0o600);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA foreign_keys = ON");
    database.exec("PRAGMA synchronous = FULL");
    database.exec(`
      CREATE TABLE IF NOT EXISTS worker_tasks (
        id TEXT PRIMARY KEY,
        client_message_id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        native_turn_id TEXT,
        permission_mode TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        error TEXT,
        interruption_reason TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS worker_tasks_queue
        ON worker_tasks(status, created_at_ms);
      CREATE INDEX IF NOT EXISTS worker_tasks_thread
        ON worker_tasks(thread_id, created_at_ms);
      CREATE TABLE IF NOT EXISTS worker_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES worker_tasks(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS worker_events_thread
        ON worker_events(thread_id, sequence);
      CREATE TABLE IF NOT EXISTS session_deliveries (
        thread_id TEXT NOT NULL, native_turn_id TEXT NOT NULL, item_id TEXT NOT NULL,
        deliveries_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, PRIMARY KEY(thread_id, item_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS session_deliveries_turn ON session_deliveries(thread_id, native_turn_id);
      CREATE TABLE IF NOT EXISTS session_delivery_downloads (
        attachment_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, native_turn_id TEXT NOT NULL,
        name TEXT NOT NULL, size INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, binding_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS session_delivery_downloads_turn ON session_delivery_downloads(thread_id, native_turn_id);
      CREATE TABLE IF NOT EXISTS session_pending_deliveries (
        thread_id TEXT PRIMARY KEY, native_turn_id TEXT NOT NULL, results_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS worker_session_settings (
        thread_id TEXT PRIMARY KEY,
        full_access_enabled INTEGER NOT NULL
          CHECK (full_access_enabled IN (0, 1)),
        pending_turn_settings_json TEXT,
        updated_at_ms INTEGER NOT NULL
      ) STRICT;
    `);
    const taskColumns = database.prepare("PRAGMA table_info(worker_tasks)").all()
      .map((row) => String(asRow(row).name));
    if (!taskColumns.includes("attachments_json")) {
      database.exec("ALTER TABLE worker_tasks ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'");
    }
    const settingsColumns = database.prepare("PRAGMA table_info(worker_session_settings)").all()
      .map((row) => String(asRow(row).name));
    if (!settingsColumns.includes("pending_turn_settings_json")) {
      database.exec("ALTER TABLE worker_session_settings ADD COLUMN pending_turn_settings_json TEXT");
    }
    if (pruneObsoleteEvents(database) > 0) database.exec("VACUUM");
    return new WorkerStateStore(database);
  }

  saveTurnDeliveries(threadId: string, nativeTurnId: string, messages: ReadonlyMap<string, string>, results: DeliveryResult[], nowMs: number): void {
    if (!results.length) return;
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.#database.prepare("DELETE FROM session_delivery_downloads WHERE thread_id = ? AND native_turn_id = ?").run(threadId, nativeTurnId);
      this.#database.prepare("DELETE FROM session_deliveries WHERE thread_id = ? AND native_turn_id = ?").run(threadId, nativeTurnId);
      const byPath = new Map(results.map((result) => [result.path, result]));
      for (const [itemId, text] of messages) {
        const deliveries = [...new Set(findDeliveryLinks(text).map((link) => link.path))]
          .flatMap((file) => byPath.has(file) ? [publicDeliveryResult(byPath.get(file)!)] : []);
        if (!deliveries.length) continue;
        this.#database.prepare("INSERT OR REPLACE INTO session_deliveries VALUES (?, ?, ?, ?, ?)")
          .run(threadId, nativeTurnId, itemId, JSON.stringify(deliveries), nowMs);
      }
      for (const result of results) {
        if (result.status !== "available") continue;
        this.#database.prepare("INSERT OR REPLACE INTO session_delivery_downloads VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(result.attachmentId, threadId, nativeTurnId, result.name, result.size, result.expiresAtMs, JSON.stringify(result.binding));
      }
      this.#database.prepare("INSERT OR REPLACE INTO session_pending_deliveries VALUES (?, ?, ?, ?)")
        .run(threadId, nativeTurnId, JSON.stringify(results), nowMs);
      this.#database.exec("COMMIT");
    } catch (error) { this.#database.exec("ROLLBACK"); throw error; }
  }

  sessionDeliveries(threadId: string): Map<string, PublicDeliveryResult[]> {
    return new Map(this.#database.prepare("SELECT item_id, deliveries_json FROM session_deliveries WHERE thread_id = ?")
      .all(threadId).map((row) => [String(row.item_id), JSON.parse(String(row.deliveries_json)) as PublicDeliveryResult[]]));
  }

  findDeliveryDownload(id: string): (Extract<DeliveryResult, { status: "available" }> & { threadId: string }) | null {
    const row = this.#database.prepare("SELECT * FROM session_delivery_downloads WHERE attachment_id = ?").get(id);
    if (!row) return null;
    return { status: "available", path: "", attachmentId: id, threadId: String(row.thread_id), name: String(row.name),
      size: Number(row.size), expiresAtMs: Number(row.expires_at_ms), binding: JSON.parse(String(row.binding_json)) };
  }

  pendingDeliveries(threadId: string): { nativeTurnId: string; results: DeliveryResult[] } | null {
    const row = this.#database.prepare("SELECT * FROM session_pending_deliveries WHERE thread_id = ?").get(threadId);
    return row ? { nativeTurnId: String(row.native_turn_id), results: JSON.parse(String(row.results_json)) } : null;
  }

  clearPendingDeliveries(threadId: string, nativeTurnId: string): void {
    this.#database.prepare("DELETE FROM session_pending_deliveries WHERE thread_id = ? AND native_turn_id = ?").run(threadId, nativeTurnId);
  }

  deleteTurnDeliveries(threadId: string, nativeTurnId: string): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      for (const table of ["session_deliveries", "session_delivery_downloads", "session_pending_deliveries"]) {
        this.#database.prepare(`DELETE FROM ${table} WHERE thread_id = ? AND native_turn_id = ?`).run(threadId, nativeTurnId);
      }
      this.#database.exec("COMMIT");
    } catch (error) { this.#database.exec("ROLLBACK"); throw error; }
  }

  sessionDesiredFullAccess(threadId: string): boolean | null {
    const row = this.#database.prepare(`
      SELECT full_access_enabled FROM worker_session_settings WHERE thread_id = ?
    `).get(threadId);
    if (!row) return null;
    return Number(asRow(row).full_access_enabled) === 1;
  }

  setSessionDesiredFullAccess(threadId: string, enabled: boolean, nowMs: number): void {
    this.#database.prepare(`
      INSERT INTO worker_session_settings (
        thread_id, full_access_enabled, updated_at_ms
      ) VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        full_access_enabled = excluded.full_access_enabled,
        updated_at_ms = excluded.updated_at_ms
    `).run(threadId, enabled ? 1 : 0, nowMs);
  }

  sessionPendingTurnSettings(threadId: string): PendingTurnSettings | null {
    const row = this.#database.prepare(`
      SELECT pending_turn_settings_json FROM worker_session_settings WHERE thread_id = ?
    `).get(threadId);
    const source = row ? asRow(row).pending_turn_settings_json : null;
    if (typeof source !== "string") return null;
    try {
      return parsePendingTurnSettings(JSON.parse(source));
    } catch {
      return null;
    }
  }

  /**
   * The row may not exist yet for a session that has never confirmed Full access. In that case, create
   * one with the current desired values supplied by the caller. Existing rows update only pending settings.
   */
  setSessionPendingTurnSettings(
    threadId: string,
    pending: PendingTurnSettings | null,
    fullAccessFallback: boolean,
    nowMs: number,
  ): void {
    this.#database.prepare(`
      INSERT INTO worker_session_settings (
        thread_id, full_access_enabled, pending_turn_settings_json, updated_at_ms
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        pending_turn_settings_json = excluded.pending_turn_settings_json,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      threadId,
      fullAccessFallback ? 1 : 0,
      pending ? JSON.stringify(pending) : null,
      nowMs,
    );
  }

  /**
   * Synchronous atomic admission: idempotency check, project-busy check, and insertion occur in one transaction.
   * Terminal records remain in the same table, so a permanent unique index cannot prohibit a second turn.
   */
  admit(task: AdmitTaskInput): AdmitTaskResult {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.findByClientMessageId(task.clientMessageId);
      if (existing) {
        if (
          existing.projectId !== task.projectId || existing.threadId !== task.threadId ||
          existing.kind !== task.kind || existing.payload !== task.payload ||
          JSON.stringify(existing.attachments) !== JSON.stringify(task.attachments ?? [])
        ) {
          throw new Error("clientMessageId is already used by another message.");
        }
        this.#database.exec("COMMIT");
        return { outcome: "duplicate", task: existing };
      }

      const pending = this.pendingForProject(task.projectId);
      if (pending) {
        this.#database.exec("COMMIT");
        return {
          outcome: pending.threadId === task.threadId
            ? "task_already_running"
            : "project_busy",
          task: pending,
        };
      }

      this.#database.prepare(`
        INSERT INTO worker_tasks (
          id, client_message_id, project_id, thread_id, kind, payload, attachments_json, status,
          native_turn_id, permission_mode, created_at_ms, updated_at_ms, error,
          interruption_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, NULL, NULL)
      `).run(
        task.id,
        task.clientMessageId,
        task.projectId,
        task.threadId,
        task.kind,
        task.payload,
        JSON.stringify(task.attachments ?? []),
        task.permissionMode,
        task.createdAtMs,
        task.createdAtMs,
      );
      const stored = this.require(task.id);
      this.#pruneThreadEvents(task.threadId, task.id);
      this.#database.exec("COMMIT");
      return { outcome: "accepted", task: stored };
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  require(taskId: string): WorkerTask {
    const row = this.#database.prepare(
      "SELECT * FROM worker_tasks WHERE id = ?",
    ).get(taskId);
    const task = row ? readTaskRow(row) : null;
    if (!task) throw new Error(`Worker task not found: ${taskId}`);
    return task;
  }

  findByClientMessageId(clientMessageId: string): WorkerTask | null {
    const row = this.#database.prepare(
      "SELECT * FROM worker_tasks WHERE client_message_id = ?",
    ).get(clientMessageId);
    return row ? readTaskRow(row) : null;
  }

  queued(): WorkerTask[] {
    return this.#database.prepare(
      "SELECT * FROM worker_tasks WHERE status = 'queued' ORDER BY created_at_ms, id",
    ).all().map(readTaskRow);
  }

  pendingForThread(threadId: string): WorkerTask | null {
    const row = this.#database.prepare(`
      SELECT * FROM worker_tasks
      WHERE thread_id = ? AND status IN ('queued', 'running', 'waiting_for_permission')
      ORDER BY created_at_ms LIMIT 1
    `).get(threadId);
    return row ? readTaskRow(row) : null;
  }

  pendingForProject(projectId: string): WorkerTask | null {
    const row = this.#database.prepare(`
      SELECT * FROM worker_tasks
      WHERE project_id = ? AND status IN ('queued', 'running', 'waiting_for_permission')
      ORDER BY created_at_ms LIMIT 1
    `).get(projectId);
    return row ? readTaskRow(row) : null;
  }

  latestForThread(threadId: string): WorkerTask | null {
    const row = this.#database.prepare(`
      SELECT * FROM worker_tasks WHERE thread_id = ?
      ORDER BY created_at_ms DESC LIMIT 1
    `).get(threadId);
    return row ? readTaskRow(row) : null;
  }

  tryMarkRunning(
    taskId: string,
    nativeTurnId: string | null,
    permissionMode: WorkerPermissionMode,
    nowMs: number,
  ): WorkerTask | null {
    const result = this.#database.prepare(`
      UPDATE worker_tasks
      SET status = 'running', native_turn_id = ?, permission_mode = ?,
          updated_at_ms = ?, error = NULL, interruption_reason = NULL
      WHERE id = ? AND status = 'queued'
    `).run(nativeTurnId, permissionMode, nowMs, taskId);
    if (Number(result.changes) === 0) return null;
    return this.require(taskId);
  }

  setNativeTurnId(taskId: string, nativeTurnId: string, nowMs: number): void {
    this.#database.prepare(`
      UPDATE worker_tasks SET native_turn_id = ?, updated_at_ms = ?
      WHERE id = ? AND status IN ('running', 'waiting_for_permission')
    `).run(nativeTurnId, nowMs, taskId);
  }

  markWaiting(taskId: string, nowMs: number): void {
    this.#database.prepare(`
      UPDATE worker_tasks SET status = 'waiting_for_permission', updated_at_ms = ?
      WHERE id = ? AND status = 'running'
    `).run(nowMs, taskId);
  }

  markRunningAgain(taskId: string, nowMs: number): void {
    this.#database.prepare(`
      UPDATE worker_tasks SET status = 'running', updated_at_ms = ?
      WHERE id = ? AND status = 'waiting_for_permission'
    `).run(nowMs, taskId);
  }

  appendEvent(
    taskId: string,
    threadId: string,
    event: Record<string, unknown> & { type: string },
    nowMs: number,
  ): StoredWorkerEvent {
    const result = this.#database.prepare(`
      INSERT INTO worker_events (task_id, thread_id, created_at_ms, payload_json)
      VALUES (?, ?, ?, ?)
    `).run(taskId, threadId, nowMs, JSON.stringify(event));
    return {
      sequence: Number(result.lastInsertRowid),
      taskId,
      threadId,
      createdAtMs: nowMs,
      event: structuredClone(event),
    };
  }

  finish(
    taskId: string,
    status: Extract<WorkerTaskStatus, "completed" | "interrupted" | "failed">,
    event: Record<string, unknown> & { type: string },
    nowMs: number,
    options: { error?: string | null; interruptionReason?: string | null } = {},
  ): StoredWorkerEvent | null {
    return this.tryFinish(taskId, PENDING_STATUSES, status, event, nowMs, options);
  }

  tryFinish(
    taskId: string,
    expectedStatuses: readonly WorkerTaskStatus[],
    status: Extract<WorkerTaskStatus, "completed" | "interrupted" | "failed">,
    event: Record<string, unknown> & { type: string },
    nowMs: number,
    options: { error?: string | null; interruptionReason?: string | null } = {},
  ): StoredWorkerEvent | null {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const current = this.require(taskId);
      if (!expectedStatuses.includes(current.status)) {
        this.#database.exec("ROLLBACK");
        return null;
      }
      this.#database.prepare(`
        UPDATE worker_tasks
        SET status = ?, updated_at_ms = ?, error = ?, interruption_reason = ?
        WHERE id = ?
      `).run(
        status,
        nowMs,
        options.error ?? null,
        options.interruptionReason ?? null,
        taskId,
      );
      const stored = this.appendEvent(taskId, current.threadId, event, nowMs);
      const needsTerminalReplay = status === "interrupted" ||
        (status === "failed" && current.nativeTurnId === null);
      this.#pruneThreadEvents(
        current.threadId,
        needsTerminalReplay ? taskId : null,
      );
      this.#database.exec("COMMIT");
      return stored;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Delete events in this session that can no longer be replayed.
   *
   * The event log serves three replay cases: reconnecting to an active turn to see progress; restoring the
   * screen before the last turn was interrupted; and restoring a message absent from history when a turn fails
   * before Codex creates its native turn. Other conversation history comes from Codex's session files and does
   * not read this log; retaining more terminal states would only grow the database without bound.
   * `keepTaskId` is the turn that still needs replay; null means the session needs no retained events.
   */
  #pruneThreadEvents(threadId: string, keepTaskId: string | null): void {
    this.#database.prepare(`
      DELETE FROM worker_events
      WHERE thread_id = ?
        AND task_id IS NOT ?
        AND task_id IN (
          SELECT id FROM worker_tasks
          WHERE thread_id = ? AND status IN ('completed', 'interrupted', 'failed')
        )
    `).run(threadId, keepTaskId, threadId);
  }

  eventsForTask(taskId: string): StoredWorkerEvent[] {
    return this.#database.prepare(`
      SELECT sequence, task_id, thread_id, created_at_ms, payload_json
      FROM worker_events WHERE task_id = ? ORDER BY sequence
    `).all(taskId).map(readEventRow);
  }

  /**
   * Delete all database records for this session when permanently deleting it. Events cascade through foreign keys.
   *
   * Do not delete active turns. Trashed sessions should not have one, but cleanup must not interrupt it if one
   * does appear. A positive `keptActive` means this deletion left records behind.
   */
  forgetThread(threadId: string): { deleted: number; keptActive: number } {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#database.prepare(`
        SELECT count(*) AS active FROM worker_tasks
        WHERE thread_id = ? AND status IN ('queued', 'running', 'waiting_for_permission')
      `).get(threadId);
      const keptActive = Number(asRow(row).active);
      if (keptActive > 0) {
        this.#database.exec("COMMIT");
        return { deleted: 0, keptActive };
      }
      for (const table of ["session_deliveries", "session_delivery_downloads", "session_pending_deliveries"]) {
        this.#database.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(threadId);
      }
      const result = this.#database.prepare(`
        DELETE FROM worker_tasks
        WHERE thread_id = ? AND status IN ('completed', 'interrupted', 'failed')
      `).run(threadId);
      this.#database.prepare(
        "DELETE FROM worker_session_settings WHERE thread_id = ?",
      ).run(threadId);
      this.#database.exec("COMMIT");
      return { deleted: Number(result.changes), keptActive };
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  recoverInterrupted(nowMs: number): WorkerTask[] {
    const active = this.#database.prepare(`
      SELECT * FROM worker_tasks
      WHERE status IN ('running', 'waiting_for_permission')
      ORDER BY created_at_ms
    `).all().map(readTaskRow);
    for (const task of active) {
      const messages = new Map<string, string>();
      for (const { event } of this.eventsForTask(task.id)) {
        if (typeof event.itemId !== "string") continue;
        if (event.type === "message.completed") messages.set(event.itemId, String(event.text ?? ""));
        else if (event.type === "message.delta") messages.set(event.itemId, (messages.get(event.itemId) ?? "") + String(event.delta ?? ""));
      }
      const turnId = task.nativeTurnId ?? task.id;
      this.saveTurnDeliveries(task.threadId, turnId, messages, interruptedDeliveries([...messages.values()]), nowMs);
      const records = this.sessionDeliveries(task.threadId);
      for (const itemId of messages.keys()) {
        const deliveries = records.get(itemId);
        if (deliveries) this.appendEvent(task.id, task.threadId, { type: "message.updated", sessionId: task.threadId,
          taskId: task.id, nativeTurnId: turnId, itemId, deliveries }, nowMs);
      }
      this.finish(task.id, "interrupted", {
        type: "task.completed",
        sessionId: task.threadId,
        taskId: task.id,
        status: "interrupted",
        error: localText("task.interruptedByRestart"),
        interruptionReason: "backend_restarted",
      }, nowMs, {
        interruptionReason: "backend_restarted",
      });
    }
    return active;
  }

  close(): void {
    this.#database.close();
  }

}

/**
 * At startup, remove existing events that can no longer be replayed. Keep only active turns and the session's
 * final replayable terminal state: an interruption or a failure without a native turn. Return the deleted row count.
 */
function pruneObsoleteEvents(database: DatabaseSync): number {
  const result = database.prepare(`
    DELETE FROM worker_events
    WHERE task_id IN (
      SELECT task.id FROM worker_tasks task
      WHERE task.status IN ('completed', 'interrupted', 'failed')
        AND NOT (
          task.id = (
            SELECT latest.id FROM worker_tasks latest
            WHERE latest.thread_id = task.thread_id
            ORDER BY latest.created_at_ms DESC LIMIT 1
          )
          AND (
            task.status = 'interrupted'
            OR (task.status = 'failed' AND task.native_turn_id IS NULL)
          )
        )
    )
  `).run();
  return Number(result.changes);
}

function readTaskRow(value: unknown): WorkerTask {
  const row = asRow(value);
  return {
    id: String(row.id),
    clientMessageId: String(row.client_message_id),
    projectId: String(row.project_id),
    threadId: String(row.thread_id),
    kind: readKind(row.kind),
    payload: String(row.payload),
    attachments: readAttachments(row.attachments_json),
    status: readStatus(row.status),
    nativeTurnId: nullableString(row.native_turn_id),
    permissionMode: row.permission_mode === "full_access" ? "full_access" : "manual",
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    error: nullableString(row.error),
    interruptionReason: nullableString(row.interruption_reason),
  };
}

function readAttachments(value: unknown): PublicAttachment[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof value === "string" ? value : "[]");
  } catch {
    throw new Error("The worker state store contains invalid attachment data.");
  }
  if (!Array.isArray(parsed) || parsed.some((entry) =>
    typeof entry !== "object" || entry === null || Array.isArray(entry) ||
    typeof (entry as Record<string, unknown>).id !== "string" ||
    "path" in (entry as Record<string, unknown>)
  )) {
    throw new Error("The worker state store contains invalid attachment data.");
  }
  return parsed as PublicAttachment[];
}

function readEventRow(value: unknown): StoredWorkerEvent {
  const row = asRow(value);
  const parsed: unknown = JSON.parse(String(row.payload_json));
  if (!isEvent(parsed)) throw new Error("The worker event log contains invalid data.");
  return {
    sequence: Number(row.sequence),
    taskId: String(row.task_id),
    threadId: String(row.thread_id),
    createdAtMs: Number(row.created_at_ms),
    event: parsed,
  };
}

function readKind(value: unknown): WorkerTaskKind {
  if (value === "message" || value === "compact") return value;
  throw new Error("Unknown worker task kind.");
}

function readStatus(value: unknown): WorkerTaskStatus {
  if (
    value === "queued" || value === "running" || value === "waiting_for_permission" ||
    value === "completed" || value === "interrupted" || value === "failed"
  ) return value;
  throw new Error("Unknown worker task status.");
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asRow(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("The worker state store returned an invalid row.");
  }
  return value as Record<string, unknown>;
}

function isEvent(value: unknown): value is Record<string, unknown> & { type: string } {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).type === "string";
}
