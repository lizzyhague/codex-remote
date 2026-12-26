import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { t, localize } from "./i18n.test-support.js";
import { renderMarkdown } from "./markdown.js";
import { descendants, recordingDocument } from "./delivery-card.test-support.js";

const source = await readFile(new URL("./app.js", import.meta.url), "utf8");
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
const text = "[report](/deliver?path=%2Fexample%2Freport.txt)";
const delivery = { path: "/example/report.txt", name: "report.txt", status: "failed", reason: "interrupted" };
const nodes = (node) => [node, ...(node.children ?? []).flatMap(nodes)];
function harness() {
  const document = recordingDocument();
  const timeline = document.createElement("main");
  timeline.querySelector = (selector) => timeline.children.find((node) => node.dataset?.itemId === /^\[data-item-id="(.*)"\]$/u.exec(selector)?.[1]) ?? null;
  const frames = [];
  const cancelled = new Set();
  const context = vm.createContext({
    document, renderMarkdown, t, localize, CSS: { escape: (value) => value },
    state: { sessionId: "session", running: true, assistantStreams: new Map(), assistantMessages: new Map(),
      pendingDeliveryItems: new Set(), pendingUserMessages: [], commands: new Map() },
    elements: { timeline, historyLoader: document.createElement("div"), loadOlderButton: {} },
    publicAttachments: (items) => items ?? [], hideEmpty() {}, hideThinking() {}, showThinking() {},
    updateControls() {}, clearNotice() {}, renderSessionList() {}, refreshSessionMetrics() {}, addTaskNote() {},
    showSessionLoading() {}, scheduleLoadingSessionResume() {}, slashCommands: { close() {} },
    persistCurrentComposerDraft() {}, clearCurrentSessionNotice() {}, abortAttachmentUploads() {},
    clearSessionResumeTimer() {}, refreshPickerLabels() {}, renderSessionMetrics() {},
    loadComposerDraftForCurrentSession() {}, upsertSession() {}, updateConversationTitle() {},
    closeMobileSidebar() {}, retryDeferredActionsForCurrentSession() {},
    rewindDraftFromLatestTask: () => ({ targetTurnId: null, text: null, attachments: [] }),
    isNearBottom: () => context.nearBottom, nearBottom: true, scrolls: 0,
    scrollToBottom() { context.scrolls++; },
    requestAnimationFrame(callback) { const frame = { callback }; frames.push(frame); return frame; },
    cancelAnimationFrame(frame) { cancelled.add(frame); },
  });
  vm.runInContext([
    section("function applyOpenedSession(", "function setSessionView("),
    section("function handleServerEvent(", "function taskNoticeKey("),
    section("function taskNoticeKey(", "function deliveryNoticeKey("),
    section("function addMessage(", "function startTool("),
    section("function renderHistory(", "function preserveHistoryPosition("),
    section("function finalizeTaskProjection(", "function renderToolEntry("),
    section("function clearTimeline(", "function showEmpty("),
  ].join("\n"), context);
  context.setCurrentSessionState = () => {};
  return { context, timeline,
    emit(type, fields = {}) { context.handleServerEvent({ type, sessionId: "session", taskId: "task", itemId: "reply", ...fields }); },
    frames() { let count = 0; while (frames.length && count++ < 2000) { const frame = frames.shift(); if (!cancelled.has(frame)) frame.callback(); } assert.equal(frames.length, 0); },
  };
}

test("a live segment stays plain text while typing, then prepares delivery until metadata arrives", () => {
  const h = harness();
  h.emit("message.delta", { delta: text });
  h.emit("message.completed", { text });
  const stream = h.context.state.assistantStreams.get("reply");
  assert.equal(stream.element.children[0].tagName, "PRE");
  h.frames();
  assert.equal(descendants(stream.element, "delivery-card")[0].dataset.state, "pending");
  assert.equal(nodes(stream.element).some((node) => node.tagName === "A" || node.tagName === "BUTTON"), false);
  h.emit("message.updated", { deliveries: [delivery] });
  assert.equal(stream.target, text);
  assert.equal(descendants(stream.element, "delivery-card")[0].dataset.state, "failed");
  assert.equal(h.context.state.pendingDeliveryItems.size, 0);
  assert.equal(h.timeline.children.length, 1);
});

test("metadata arriving during animation is rendered once with the final card", () => {
  const h = harness();
  h.emit("message.delta", { delta: text }); h.emit("message.completed", { text });
  h.emit("message.updated", { deliveries: [delivery] });
  const stream = h.context.state.assistantStreams.get("reply");
  assert.equal(stream.element.children[0].tagName, "PRE");
  h.frames();
  assert.equal(descendants(stream.element, "delivery-card")[0].dataset.state, "failed");
});

test("restored active history receives metadata without a duplicate message or a text field", () => {
  const h = harness();
  h.context.renderTasks([{ id: "native-turn", status: "inProgress", items: [
    { type: "message", id: "reply", role: "assistant", text },
    { type: "message", id: "user", role: "user", text },
  ] }]);
  assert.equal(descendants(h.timeline.children[0], "delivery-card")[0].dataset.state, "pending");
  assert.equal(descendants(h.timeline.children[1], "delivery-card").length, 0);
  h.context.nearBottom = false; h.context.scrolls = 0;
  h.emit("message.updated", { deliveries: [delivery] });
  h.emit("message.completed", { text });
  assert.equal(h.timeline.children.length, 2);
  assert.equal(h.context.state.assistantMessages.get("reply").target, text);
  assert.equal(descendants(h.timeline.children[0], "delivery-card")[0].dataset.state, "failed");
  assert.equal(h.context.scrolls, 0);
});

test("saved cards render from history and older pages never acquire a preparation state", () => {
  const h = harness();
  h.context.renderTasks([{ id: "old", status: "completed", items: [{ type: "message", id: "saved", role: "assistant", text, deliveries: [delivery] }] }]);
  assert.equal(descendants(h.timeline, "delivery-card")[0].dataset.state, "failed");
  h.context.renderTasks([{ id: "older", status: "inProgress", items: [{ type: "message", id: "older", role: "assistant", text }] }], { pendingDeliveries: false });
  assert.equal(descendants(h.timeline.children[1], "delivery-card").length, 0);
});

test("task completion seals typing and clears unresolved preparation, retaining finalized cards", () => {
  const h = harness();
  h.emit("message.delta", { delta: text });
  h.emit("message.completed", { text, itemId: "other" });
  h.emit("message.updated", { itemId: "other", deliveries: [delivery] });
  h.emit("task.completed", { status: "completed" });
  h.frames();
  assert.equal(h.context.state.pendingDeliveryItems.size, 0);
  assert.equal(h.context.state.assistantStreams.get("reply").pendingDeliveries, false);
  assert.equal(descendants(h.timeline, "delivery-card").length, 1);
  assert.equal(descendants(h.timeline, "delivery-card")[0].dataset.state, "failed");
});

test("session reset clears retained message bodies, metadata and pending state", () => {
  const h = harness();
  h.emit("message.completed", { text }); h.frames();
  h.context.clearTimeline();
  assert.equal(h.context.state.assistantMessages.size, 0);
  assert.equal(h.context.state.pendingDeliveryItems.size, 0);
  assert.equal(h.timeline.children.length, 0);
});

test("loading-session updates trigger restoration and count as task progress", () => {
  const h = harness();
  h.context.state.sessionOpenState = "loading";
  let restores = 0;
  h.context.scheduleLoadingSessionResume = () => restores++;
  h.emit("message.updated", { deliveries: [delivery] });
  assert.equal(restores, 1);
  assert.equal(h.context.state.sessionOpenState, "restoring");
  assert.equal(h.context.isTaskProgressEvent("message.updated"), true);
});

test("an update before its body is retained and other-session updates are ignored", () => {
  const h = harness();
  h.emit("message.updated", { deliveries: [delivery] });
  h.emit("message.completed", { text }); h.frames();
  assert.equal(descendants(h.timeline, "delivery-card")[0].dataset.state, "failed");
  h.emit("message.updated", { sessionId: "other", deliveries: [] });
  assert.equal(descendants(h.timeline, "delivery-card")[0].dataset.state, "failed");
});


test("refresh during delivery copying uses the native turn id from task replay even after Codex completed", () => {
  const h = harness();
  h.context.applyOpenedSession({ session: { id: "session", title: "test" }, activeTaskId: "worker-task", controlsActiveTask: true,
    tasks: [
      { id: "old-native", status: "completed", items: [{ id: "old", type: "message", role: "assistant", text }] },
      { id: "native", status: "completed", items: [{ id: "reply", type: "message", role: "assistant", text }] },
    ], replayEvents: [{ type: "task.started", sessionId: "session", taskId: "worker-task", nativeTurnId: "native" }],
  });
  const old = h.context.state.assistantMessages.get("old");
  const current = h.context.state.assistantMessages.get("reply");
  assert.equal(descendants(old.element, "delivery-card").length, 0);
  assert.equal(descendants(current.element, "delivery-card")[0].dataset.state, "pending");
  h.emit("message.updated", { taskId: "worker-task", nativeTurnId: "native", deliveries: [delivery] });
  assert.equal(descendants(current.element, "delivery-card")[0].dataset.state, "failed");
});
