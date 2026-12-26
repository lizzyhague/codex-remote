import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { WorkerStateStore } from "./state-store.ts";

test("persists accepted messages and deduplicates clientMessageId", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-state-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "work.sqlite");
  const store = await WorkerStateStore.open(file);
  context.after(() => store.close());

  const first = store.admit({
    id: "task-1",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "你好",
    permissionMode: "manual",
    createdAtMs: 100,
  });
  const duplicate = store.admit({
    id: "ignored-task-id",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "你好",
    permissionMode: "manual",
    createdAtMs: 200,
  });

  assert.equal(first.outcome, "accepted");
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.task.id, "task-1");
  assert.equal(store.queued().length, 1);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.throws(() => store.admit({
    id: "task-2",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "不同内容",
    permissionMode: "manual",
    createdAtMs: 300,
  }), /another message/u);
});

test("keeps ordered browser events and marks live work interrupted after restart", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-recovery-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "work.sqlite");
  let store = await WorkerStateStore.open(file);
  store.admit({
    id: "task-1",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "继续",
    permissionMode: "manual",
    createdAtMs: 100,
  });
  store.tryMarkRunning("task-1", "native-turn-1", "manual", 110);
  const first = store.appendEvent("task-1", "thread-1", {
    type: "message.delta",
    delta: "一",
  }, 120);
  store.close();

  store = await WorkerStateStore.open(file);
  context.after(() => store.close());
  const recovered = store.recoverInterrupted(200);
  const events = store.eventsForTask("task-1");

  assert.equal(recovered.length, 1);
  assert.equal(store.require("task-1").status, "interrupted");
  assert.equal(store.require("task-1").interruptionReason, "backend_restarted");
  assert.equal(events[0]?.sequence, first.sequence);
  assert.equal(events[1]?.event.type, "task.completed");
  assert.equal(events[1]?.event.interruptionReason, "backend_restarted");
});

test("persists desired Full access selection across state-store reopen", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-settings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "work.sqlite");

  let store = await WorkerStateStore.open(file);
  assert.equal(store.sessionDesiredFullAccess("thread-1"), null);
  store.setSessionDesiredFullAccess("thread-1", true, 100);
  assert.equal(store.sessionDesiredFullAccess("thread-1"), true);
  store.close();

  store = await WorkerStateStore.open(file);
  context.after(() => store.close());
  assert.equal(store.sessionDesiredFullAccess("thread-1"), true);
  store.setSessionDesiredFullAccess("thread-1", false, 200);
  assert.equal(store.sessionDesiredFullAccess("thread-1"), false);
});

test("persists next-turn settings beside the desired setting and upgrades old files", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-settings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "work.sqlite");
  // Older table versions lack the pending-settings column.
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE worker_session_settings (
      thread_id TEXT PRIMARY KEY,
      full_access_enabled INTEGER NOT NULL CHECK (full_access_enabled IN (0, 1)),
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    INSERT INTO worker_session_settings VALUES ('thread-1', 1, 1);
  `);
  legacy.close();

  let store = await WorkerStateStore.open(file);
  assert.equal(store.sessionPendingTurnSettings("thread-1"), null);
  store.setSessionPendingTurnSettings("thread-1", {
    model: { id: "gpt-test", effort: null },
    permissions: ":read-only",
  }, false, 100);
  // Existing rows update only pending settings without changing desired settings.
  assert.equal(store.sessionDesiredFullAccess("thread-1"), true);
  store.setSessionPendingTurnSettings("thread-2", { permissions: ":workspace" }, false, 100);
  assert.equal(store.sessionDesiredFullAccess("thread-2"), false);
  store.close();

  store = await WorkerStateStore.open(file);
  context.after(() => store.close());
  assert.deepEqual(store.sessionPendingTurnSettings("thread-1"), {
    model: { id: "gpt-test", effort: null },
    permissions: ":read-only",
  });
  store.setSessionPendingTurnSettings("thread-1", null, false, 200);
  assert.equal(store.sessionPendingTurnSettings("thread-1"), null);
  assert.equal(store.sessionDesiredFullAccess("thread-1"), true);
});

test("persists only public attachment metadata with an accepted message", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-attachments-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = await WorkerStateStore.open(path.join(directory, "work.sqlite"));
  context.after(() => store.close());
  const attachment = {
    id: "attachment-1",
    caller: "codex" as const,
    projectId: "project-1",
    sessionId: "thread-1",
    originalName: "screen.png",
    declaredMime: "image/png",
    detectedMime: "image/png",
    kind: "image" as const,
    size: 12,
    sha256: "a".repeat(64),
    createdAtMs: 1,
    expiresAtMs: 2,
  };
  const stored = store.admit({
    id: "task-attachment",
    clientMessageId: "message-attachment",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "看图",
    attachments: [attachment],
    permissionMode: "manual",
    createdAtMs: 100,
  }).task;
  assert.deepEqual(stored.attachments, [attachment]);
  assert.equal("path" in stored.attachments[0]!, false);
});

test("admits one pending task per project and keeps duplicate retries", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-admit-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = await WorkerStateStore.open(path.join(directory, "work.sqlite"));
  context.after(() => store.close());

  const first = store.admit({
    id: "task-1",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "你好",
    permissionMode: "manual",
    createdAtMs: 100,
  });
  assert.equal(first.outcome, "accepted");

  const duplicate = store.admit({
    id: "ignored",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "你好",
    permissionMode: "manual",
    createdAtMs: 110,
  });
  assert.equal(duplicate.outcome, "duplicate");
  if (duplicate.outcome !== "duplicate") throw new Error("expected duplicate");
  assert.equal(duplicate.task.id, "task-1");

  const sameThread = store.admit({
    id: "task-2",
    clientMessageId: "message-2",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "第二条",
    permissionMode: "manual",
    createdAtMs: 120,
  });
  assert.equal(sameThread.outcome, "task_already_running");

  const otherThread = store.admit({
    id: "task-3",
    clientMessageId: "message-3",
    projectId: "project-1",
    threadId: "thread-2",
    kind: "message",
    payload: "另一会话",
    permissionMode: "manual",
    createdAtMs: 130,
  });
  assert.equal(otherThread.outcome, "project_busy");

  const otherProject = store.admit({
    id: "task-4",
    clientMessageId: "message-4",
    projectId: "project-2",
    threadId: "thread-3",
    kind: "message",
    payload: "别的项目",
    permissionMode: "manual",
    createdAtMs: 140,
  });
  assert.equal(otherProject.outcome, "accepted");
  assert.equal(store.findByClientMessageId("message-2"), null);
  assert.equal(store.findByClientMessageId("message-3"), null);
});

test("tryMarkRunning and tryFinish only succeed once", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-try-finish-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = await WorkerStateStore.open(path.join(directory, "work.sqlite"));
  context.after(() => store.close());

  store.admit({
    id: "task-1",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "停",
    permissionMode: "manual",
    createdAtMs: 100,
  });
  const interrupted = store.tryFinish("task-1", ["queued"], "interrupted", {
    type: "task.completed",
    status: "interrupted",
    interruptionReason: "user_requested",
  }, 110, { interruptionReason: "user_requested" });
  assert.equal(interrupted?.event.status, "interrupted");
  assert.equal(store.tryMarkRunning("task-1", "native-1", "manual", 120), null);
  assert.equal(store.tryFinish("task-1", ["queued", "running"], "failed", {
    type: "task.completed",
    status: "failed",
  }, 130), null);
  assert.equal(store.eventsForTask("task-1").length, 1);
  assert.equal(store.require("task-1").status, "interrupted");
});

test("drops a finished task's events and keeps the ones still replayable", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-prune-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = await WorkerStateStore.open(path.join(directory, "work.sqlite"));
  context.after(() => store.close());

  store.admit({
    id: "task-1",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "你好",
    permissionMode: "manual",
    createdAtMs: 100,
  });
  store.tryMarkRunning("task-1", "native-turn-1", "manual", 110);
  store.appendEvent("task-1", "thread-1", { type: "message.delta", delta: "一" }, 120);
  assert.equal(store.eventsForTask("task-1").length, 1);

  store.finish("task-1", "completed", {
    type: "task.completed",
    sessionId: "thread-1",
    taskId: "task-1",
    status: "completed",
  }, 130);
  assert.deepEqual(store.eventsForTask("task-1"), []);

  store.admit({
    id: "task-2",
    clientMessageId: "message-2",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "再来",
    permissionMode: "manual",
    createdAtMs: 200,
  });
  store.tryMarkRunning("task-2", "native-turn-2", "manual", 210);
  store.appendEvent("task-2", "thread-1", { type: "message.delta", delta: "二" }, 220);
  store.finish("task-2", "interrupted", {
    type: "task.completed",
    sessionId: "thread-1",
    taskId: "task-2",
    status: "interrupted",
  }, 230, { interruptionReason: "user_requested" });

  // The final interrupted turn must still replay the screen preceding interruption.
  assert.equal(store.eventsForTask("task-2").length, 2);

  store.admit({
    id: "task-3",
    clientMessageId: "message-3",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "第三次",
    permissionMode: "manual",
    createdAtMs: 300,
  });

  // Once a newer turn exists, that screen is no longer replayed.
  assert.deepEqual(store.eventsForTask("task-2"), []);
});

test("keeps the latest pre-turn failure until a newer task is accepted", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-failure-replay-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "work.sqlite");
  let store = await WorkerStateStore.open(file);

  store.admit({
    id: "task-1",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "这次没有启动成功",
    permissionMode: "manual",
    createdAtMs: 100,
  });
  store.appendEvent("task-1", "thread-1", {
    type: "task.queued",
    sessionId: "thread-1",
    taskId: "task-1",
    status: "queued",
    text: "这次没有启动成功",
  }, 110);
  store.finish("task-1", "failed", {
    type: "task.completed",
    sessionId: "thread-1",
    taskId: "task-1",
    status: "failed",
    error: "Worker 启动失败。",
  }, 120, { error: "Worker 启动失败。" });
  assert.deepEqual(
    store.eventsForTask("task-1").map(({ event }) => event.type),
    ["task.queued", "task.completed"],
  );

  store.close();
  store = await WorkerStateStore.open(file);
  context.after(() => store.close());
  assert.deepEqual(
    store.eventsForTask("task-1").map(({ event }) => event.type),
    ["task.queued", "task.completed"],
  );

  store.admit({
    id: "task-2",
    clientMessageId: "message-2",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "重新试一次",
    permissionMode: "manual",
    createdAtMs: 200,
  });
  assert.deepEqual(store.eventsForTask("task-1"), []);

  store.tryMarkRunning("task-2", "native-turn-2", "manual", 210);
  store.appendEvent("task-2", "thread-1", { type: "message.delta", delta: "开始过" }, 220);
  store.finish("task-2", "failed", {
    type: "task.completed",
    sessionId: "thread-1",
    taskId: "task-2",
    status: "failed",
    error: "回答过程中失败。",
  }, 230, { error: "回答过程中失败。" });
  assert.deepEqual(store.eventsForTask("task-2"), []);
});

test("clears events left behind by older builds when the store reopens", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-backlog-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "work.sqlite");
  let store = await WorkerStateStore.open(file);

  store.admit({
    id: "task-1",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "你好",
    permissionMode: "manual",
    createdAtMs: 100,
  });
  store.tryMarkRunning("task-1", "native-turn-1", "manual", 110);
  store.finish("task-1", "completed", {
    type: "task.completed",
    sessionId: "thread-1",
    taskId: "task-1",
    status: "completed",
  }, 120);
  // Older versions retained events after a turn ended.
  store.appendEvent("task-1", "thread-1", { type: "message.delta", delta: "残留" }, 130);
  assert.equal(store.eventsForTask("task-1").length, 1);
  store.close();

  store = await WorkerStateStore.open(file);
  context.after(() => store.close());
  assert.deepEqual(store.eventsForTask("task-1"), []);
});

test("forgets a deleted session but leaves work that is still running", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-worker-forget-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = await WorkerStateStore.open(path.join(directory, "work.sqlite"));
  context.after(() => store.close());

  store.admit({
    id: "task-1",
    clientMessageId: "message-1",
    projectId: "project-1",
    threadId: "thread-1",
    kind: "message",
    payload: "删掉我",
    permissionMode: "manual",
    createdAtMs: 100,
  });
  store.tryMarkRunning("task-1", "native-turn-1", "manual", 110);
  store.finish("task-1", "interrupted", {
    type: "task.completed",
    sessionId: "thread-1",
    taskId: "task-1",
    status: "interrupted",
  }, 120, { interruptionReason: "user_requested" });
  store.setSessionDesiredFullAccess("thread-1", true, 130);
  assert.equal(store.eventsForTask("task-1").length, 1);

  store.admit({
    id: "task-3",
    clientMessageId: "message-3",
    projectId: "project-1",
    threadId: "thread-2",
    kind: "message",
    payload: "已经结束但同会话仍有任务",
    permissionMode: "manual",
    createdAtMs: 190,
  });
  store.tryMarkRunning("task-3", "native-turn-3", "manual", 191);
  store.finish("task-3", "completed", {
    type: "task.completed",
    sessionId: "thread-2",
    taskId: "task-3",
    status: "completed",
  }, 192);
  store.admit({
    id: "task-2",
    clientMessageId: "message-2",
    projectId: "project-1",
    threadId: "thread-2",
    kind: "message",
    payload: "别动我",
    permissionMode: "manual",
    createdAtMs: 200,
  });

  const forgotten = store.forgetThread("thread-1");
  assert.deepEqual(forgotten, { deleted: 1, keptActive: 0 });
  assert.throws(() => store.require("task-1"), /not found/u);
  assert.deepEqual(store.eventsForTask("task-1"), []);
  assert.equal(store.sessionDesiredFullAccess("thread-1"), null);
  assert.equal(store.require("task-2").payload, "别动我");

  // Cleanup must not interrupt a turn that is still queued.
  const busy = store.forgetThread("thread-2");
  assert.deepEqual(busy, { deleted: 0, keptActive: 1 });
  assert.equal(store.require("task-2").status, "queued");
  assert.equal(store.require("task-3").status, "completed");
});

test("delivery records survive reopen, project public metadata and clean up per turn and thread", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-deliveries-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = path.join(root, "work.sqlite");
  let store = await WorkerStateStore.open(filename);
  const result = { path: "/example/report", name: "report", status: "available" as const,
    attachmentId: "copy", size: 2, expiresAtMs: 100, binding: { caller: "codex" as const, projectId: "p", sessionId: "thread" } };
  const messages = new Map([["one", "[file](/deliver?path=%2Fexample%2Freport)"], ["two", "[file](/deliver?path=%2Fexample%2Freport)"]]);
  store.saveTurnDeliveries("thread", "turn", messages, [result], 1);
  store.close();
  store = await WorkerStateStore.open(filename);
  t.after(() => store.close());
  assert.equal(store.sessionDeliveries("thread").size, 2);
  assert.equal(JSON.stringify([...store.sessionDeliveries("thread")]).includes('"binding"'), false);
  assert.deepEqual(store.findDeliveryDownload("copy")?.binding, result.binding);
  store.clearPendingDeliveries("thread", "wrong-turn");
  assert.equal(store.pendingDeliveries("thread")?.nativeTurnId, "turn");
  store.clearPendingDeliveries("thread", "turn");
  assert.equal(store.pendingDeliveries("thread"), null);
  store.saveTurnDeliveries("thread", "turn", messages, [result], 1);
  store.deleteTurnDeliveries("thread", "turn");
  assert.equal(store.sessionDeliveries("thread").size, 0);
  assert.equal(store.findDeliveryDownload("copy"), null);
  store.saveTurnDeliveries("thread", "turn", messages, [result], 1);
  store.forgetThread("thread");
  assert.equal(store.findDeliveryDownload("copy"), null);
  assert.equal(store.pendingDeliveries("thread"), null);
});

test("recovery saves interrupted delivery results from completed and partial messages before task completion", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-deliveries-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await WorkerStateStore.open(path.join(root, "work.sqlite"));
  t.after(() => store.close());
  store.admit({ id: "task", clientMessageId: "message", threadId: "thread", projectId: "p", kind: "message", payload: "send", permissionMode: "manual", createdAtMs: 1 });
  store.tryMarkRunning("task", "turn", "manual", 2);
  store.setNativeTurnId("task", "turn", 2);
  store.appendEvent("task", "thread", { type: "message.completed", itemId: "one", text: "[file](/deliver?path=%2Fexample%2Fone)" }, 3);
  store.appendEvent("task", "thread", { type: "message.delta", itemId: "two", delta: "[file](/deliver?path=" }, 4);
  store.appendEvent("task", "thread", { type: "message.delta", itemId: "two", delta: "%2Fexample%2Ftwo)" }, 5);
  store.recoverInterrupted(6);
  assert.equal(store.sessionDeliveries("thread").size, 2);
  assert.ok(store.pendingDeliveries("thread")?.results.every((d) => d.status === "failed" && d.reason === "interrupted"));
  assert.deepEqual(store.eventsForTask("task").slice(-3).map((s) => s.event.type), ["message.updated", "message.updated", "task.completed"]);
});
