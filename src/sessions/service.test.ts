import { inChinese, zh } from "../shared/local-text.test-support.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { ProjectCatalog } from "../projects/catalog.ts";
import { AppServerRpcError } from "../app-server/client.ts";
import {
  CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
  CodexSessionService,
  composeDeveloperInstructions,
  TRASH_RETENTION_SECONDS,
  type AppServerRequester,
} from "./service.ts";
import { ApplicationSettingsStore } from "../settings/store.ts";
import { TrashStore, type TrashEntry } from "./trash-store.ts";
import { injectFsFaults } from "../workers/fs-fault-injection.ts";
import { MarkStore } from "./mark-store.ts";

const SESSION_MUTATION_FAILED = {
  message: "Organizing the session failed; check the service log.",
  text: { key: "error.sessionMutationFailed" },
};

const EXPECTED_CODEX_REMOTE_DEVELOPER_INSTRUCTIONS = [
  "Codex Remote is a remote-use platform made of a browser PWA and a local backend. It connects Codex to a web page through the Codex App Server, so the user can use Codex from a phone or a computer. You are talking with the user through Codex Remote. The user sends messages from the web page and sees the Codex Remote browser interface, not the Codex CLI terminal interface.",
  "The backend service `codex-remote` hosts this conversation and is part of the current session's runtime. Modifying, restarting or stopping the service's process, configuration or network connection may interrupt the current session. Before any operation that touches Codex Remote itself, explain the impact first. Do the operations and checks you can do yourself; use a delayed restart when needed. If the user must restart the service outside the current session, give only the minimal command needed.",
  "## File previews (`/view`)",
  "`/view` previews only Markdown documents and images. `/view` and `/deliver` share the configured project roots and `~/preview` as allowed directories. Permanent files go in their proper locations inside the current project. Temporary previews used only for comparison, selection or experimentation go directly in `~/preview`, without subdirectories, and are not added to Git; the user deletes them after viewing. Do not put these files in `~/.codex` or `/tmp`. In your reply, provide a Markdown link whose target is `/view?path=` followed by the URL-encoded absolute path.",
  "## Delivering files (`/deliver`)",
  "To deliver a file for download, include a normal Markdown link in your reply: [Download report](/deliver?path=%2Fexample%2Fproject%2Freport.pdf). The target is `/deliver?path=` followed by the URL-encoded absolute path of the actual file. Do not put delivery links in inline code or fenced code blocks. Only individual regular files in the shared allowed directories can be delivered, up to 25 MiB each; directories cannot be delivered. Delivery and `/view` previews are independent; you can provide both links for the same file. Copies are prepared after the whole turn finishes and Codex Remote replaces the links with download cards. Do not invent `/deliveries/<id>` URLs. Results arrive with your next input inside an `[AI_REMOTE_DELIVERY_RESULTS_V1]` platform block, not as user speech. If delivery fails, address the stated reason before delivering again.",
].join("\n\n");

class FakeTransport implements AppServerRequester {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly results: unknown[] = [];

  async request<Result>(method: string, params: unknown): Promise<Result> {
    this.requests.push({ method, params });
    if (this.results.length === 0) {
      throw new Error("测试没有准备响应。");
    }
    const result = this.results.shift();
    if (result instanceof Error) throw result;
    return result as Result;
  }
}

async function createFixture(context: TestContext) {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "codex-remote-sessions-"));
  context.after(() => rm(temporaryDirectory, { recursive: true, force: true }));
  const root = path.join(temporaryDirectory, "projects");
  const projectPath = path.join(root, "alpha");
  const outsidePath = path.join(temporaryDirectory, "outside");
  await mkdir(projectPath, { recursive: true });
  await mkdir(outsidePath);
  const project = await realpath(projectPath);
  const outside = await realpath(outsidePath);
  const catalog = await ProjectCatalog.fromRoots([{ id: "workspace", path: root }]);
  const trashPath = path.join(temporaryDirectory, "trash.json");
  const trash = await TrashStore.open(trashPath);
  const marks = await MarkStore.open(path.join(temporaryDirectory, "marks.json"));
  const settings = await ApplicationSettingsStore.open(
    path.join(temporaryDirectory, "settings.json"),
  );
  return { catalog, project, outside, trash, trashPath, marks, settings };
}

function thread(
  id: string,
  cwd: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    sessionId: id,
    preview: "修复测试",
    name: null,
    createdAt: 10,
    updatedAt: 20,
    cwd,
    originator: "codex_remote",
    status: { type: "notLoaded" },
    turns: [],
    ...overrides,
  };
}

test("lists only sessions in the selected allowlisted project", async (context) => {
  const { catalog, project, outside, trash } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push(
    {
      data: [thread("thread-good", project), thread("thread-outside", outside)],
      nextCursor: "next-page",
    },
    {
      data: [
        { completedAt: null, items: [{ type: "agentMessage" }] },
        { completedAt: 19, items: [{ type: "agentMessage" }] },
      ],
      nextCursor: null,
    },
  );
  const service = new CodexSessionService(transport, catalog, trash);

  const page = await service.list("workspace/alpha");

  assert.deepEqual(page, {
    sessions: [{
      id: "thread-good",
      sessionId: "thread-good",
      title: "修复测试",
      preview: "修复测试",
      createdAt: 10,
      updatedAt: 20,
      lastReplyAt: 19,
      state: "not_loaded",
      projectId: "workspace/alpha",
      marked: false,
      deletedAt: null,
      purgeAt: null,
    }],
    marked: [],
    nextCursor: "next-page",
  });
  assert.deepEqual(transport.requests[0], {
    method: "thread/list",
    params: {
      cursor: null,
      limit: 50,
      sortKey: "recency_at",
      sortDirection: "desc",
      sourceKinds: ["cli", "vscode", "appServer"],
      cwd: project,
      archived: false,
    },
  });
  assert.deepEqual(transport.requests[1], {
    method: "thread/turns/list",
    params: {
      threadId: "thread-good",
      cursor: null,
      limit: 20,
      sortDirection: "desc",
      itemsView: "summary",
    },
  });

  transport.results.push({
    data: [thread("thread-good", project)],
    nextCursor: null,
  });
  const refreshed = await service.list("workspace/alpha");
  assert.equal(refreshed.sessions[0]?.lastReplyAt, 19);
  assert.equal(
    transport.requests.filter((request) => request.method === "thread/turns/list").length,
    1,
  );
});

test("lists only sessions created by Codex Remote in every view", async (context) => {
  const { catalog, project, trash, marks } = await createFixture(context);
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash, { marks });

  transport.results.push(
    {
      data: [
        thread("thread-remote", project),
        thread("thread-lanting", project, { originator: "lanting" }),
        thread("thread-cli", project, { originator: null }),
      ],
      nextCursor: null,
    },
    { data: [], nextCursor: null },
  );
  assert.deepEqual(
    (await service.list("workspace/alpha")).sessions.map((session) => session.id),
    ["thread-remote"],
  );

  transport.results.push(
    {
      data: [
        thread("thread-remote-archived", project),
        thread("thread-lanting-archived", project, { originator: "lanting" }),
      ],
      nextCursor: null,
    },
    { data: [], nextCursor: null },
  );
  assert.deepEqual(
    (await service.list("workspace/alpha", { view: "archived" })).sessions.map((session) =>
      session.id
    ),
    ["thread-remote-archived"],
  );

  await trash.put({
    threadId: "thread-lanting-trash",
    projectId: "workspace/alpha",
    deletedAt: 100,
    origin: "archived",
    state: "trashed",
  });
  transport.results.push({
    thread: thread("thread-lanting-trash", project, { originator: "lanting" }),
  });
  assert.deepEqual(
    (await service.list("workspace/alpha", { view: "trash" })).sessions,
    [],
  );

  await marks.put({ threadId: "thread-lanting-marked", projectId: "workspace/alpha" });
  transport.results.push(
    { data: [], nextCursor: null },
    { data: [], nextCursor: null },
    {
      thread: thread("thread-lanting-marked", project, { originator: "lanting" }),
    },
  );
  assert.deepEqual((await service.list("workspace/alpha")).marked, []);
});

test("composeDeveloperInstructions keeps the built-in text and appends nonblank custom copy", () => {
  assert.equal(composeDeveloperInstructions(""), CODEX_REMOTE_DEVELOPER_INSTRUCTIONS);
  assert.equal(composeDeveloperInstructions("   \n"), CODEX_REMOTE_DEVELOPER_INSTRUCTIONS);
  assert.equal(
    composeDeveloperInstructions("始终用中文回复。"),
    `${CODEX_REMOTE_DEVELOPER_INSTRUCTIONS}\n\n始终用中文回复。`,
  );
});

test("starts a persistent session with a catalog-resolved cwd", async (context) => {
  const { catalog, project, trash } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push({ thread: thread("thread-new", project) });
  const service = new CodexSessionService(transport, catalog, trash);

  const opened = await service.start("workspace/alpha");

  assert.equal(opened.session.id, "thread-new");
  assert.equal(
    CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
    EXPECTED_CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
  );
  assert.deepEqual(transport.requests[0], {
    method: "thread/start",
    params: {
      cwd: project,
      ephemeral: false,
      serviceName: "codex_remote",
      developerInstructions: CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
    },
  });
});

test("injects saved developerInstructions on start and resume", async (context) => {
  const { catalog, project, trash, settings } = await createFixture(context);
  await settings.update({ developerInstructions: "始终用中文回复。" });
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash, { settings });
  const expected = `${CODEX_REMOTE_DEVELOPER_INSTRUCTIONS}\n\n始终用中文回复。`;

  transport.results.push({ thread: thread("thread-new", project) });
  await service.start("workspace/alpha");
  assert.equal(
    (transport.requests[0]?.params as { developerInstructions?: string }).developerInstructions,
    expected,
  );
  assert.equal(
    "baseInstructions" in (transport.requests[0]?.params as object),
    false,
  );

  transport.results.push(
    { thread: thread("thread-old", project) },
    { thread: thread("thread-old", project) },
  );
  await service.resume("workspace/alpha", "thread-old");
  const resume = transport.requests.find((request) => request.method === "thread/resume");
  assert.equal(
    (resume?.params as { developerInstructions?: string }).developerInstructions,
    expected,
  );
  assert.equal("baseInstructions" in (resume?.params as object), false);

  await settings.update({ developerInstructions: "   " });
  transport.results.push({ thread: thread("thread-blank", project) });
  await service.start("workspace/alpha");
  assert.equal(
    (transport.requests.at(-1)?.params as { developerInstructions?: string })
      .developerInstructions,
    CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
  );
});

test("uses saved model defaults only when starting a new session", async (context) => {
  const { catalog, project, trash, settings } = await createFixture(context);
  await settings.update({
    defaultModel: "gpt-test",
    defaultReasoningEffort: "high",
  });
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash, { settings });

  transport.results.push({
    thread: thread("thread-new", project),
    model: "gpt-test",
    reasoningEffort: "high",
  });
  await service.start("workspace/alpha");
  assert.deepEqual(transport.requests[0], {
    method: "thread/start",
    params: {
      cwd: project,
      ephemeral: false,
      serviceName: "codex_remote",
      developerInstructions: CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
      model: "gpt-test",
      config: { model_reasoning_effort: "high" },
    },
  });

  transport.results.push(
    { thread: thread("thread-old", project) },
    { thread: thread("thread-old", project) },
  );
  await service.resume("workspace/alpha", "thread-old");
  const resume = transport.requests.find((request) => request.method === "thread/resume");
  assert.deepEqual(resume, {
    method: "thread/resume",
    params: {
      threadId: "thread-old",
      cwd: project,
      developerInstructions: CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
    },
  });
});

test("starts new sessions with the saved permissions paired with an approval policy", async (context) => {
  const { catalog, project, trash, settings } = await createFixture(context);
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash, { settings });
  const base = {
    cwd: project,
    ephemeral: false,
    serviceName: "codex_remote",
    developerInstructions: CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
  };

  await settings.update({ defaultPermissions: ":danger-full-access" });
  transport.results.push({ thread: thread("thread-full", project) });
  const full = await service.start("workspace/alpha");
  assert.equal(full.settingsNotice, undefined);
  assert.deepEqual(transport.requests.at(-1), {
    method: "thread/start",
    params: { ...base, permissions: ":danger-full-access", approvalPolicy: "never" },
  });

  await settings.update({ defaultPermissions: ":workspace" });
  transport.results.push({ thread: thread("thread-workspace", project) });
  await service.start("workspace/alpha");
  assert.deepEqual(transport.requests.at(-1), {
    method: "thread/start",
    params: { ...base, permissions: ":workspace", approvalPolicy: "on-request" },
  });

  transport.results.push(
    { thread: thread("thread-old", project) },
    { thread: thread("thread-old", project) },
  );
  await service.resume("workspace/alpha", "thread-old");
  const resume = transport.requests.at(-1)?.params as Record<string, unknown>;
  assert.equal("permissions" in resume, false);
  assert.equal("approvalPolicy" in resume, false);
});

test("falls back to Codex default permissions only when Codex rejects the profile", async (context) => {
  const { catalog, project, trash, settings } = await createFixture(context);
  await settings.update({ defaultPermissions: ":gone" });
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash, { settings });
  const warn = context.mock.method(console, "warn", () => {});

  transport.results.push(
    new AppServerRpcError({
      code: -32600,
      message:
        "failed to load configuration: default_permissions refers to unknown built-in profile `:gone`",
    }),
    { thread: thread("thread-fallback", project) },
  );
  const opened = await service.start("workspace/alpha");
  assert.match(zh(opened.settingsNotice), /默认权限当前不可用/u);
  assert.equal(warn.mock.callCount(), 1);
  const retry = transport.requests.at(-1)?.params as Record<string, unknown>;
  assert.equal("permissions" in retry, false);
  assert.equal("approvalPolicy" in retry, false);
  assert.equal(settings.get().defaultPermissions, ":gone", "the saved setting is kept");

  transport.results.push(new AppServerRpcError({ code: -32603, message: "not logged in" }));
  const before = transport.requests.length;
  await assert.rejects(service.start("workspace/alpha"), /not logged in/u);
  assert.equal(transport.requests.length, before + 1, "other failures are not retried");
});

test("checks ownership before resuming and returns stored turns", async (context) => {
  const { catalog, project, trash } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push(
    { thread: thread("thread-old", project) },
    {
      thread: thread("thread-old", project, {
        status: { type: "idle" },
        turns: [{ id: "turn-1", status: "completed" }],
      }),
    },
  );
  const service = new CodexSessionService(transport, catalog, trash);

  const opened = await service.resume("workspace/alpha", "thread-old");

  assert.equal(opened.turns.length, 1);
  assert.deepEqual(transport.requests, [
    {
      method: "thread/read",
      params: { threadId: "thread-old", includeTurns: false },
    },
    {
      method: "thread/resume",
      params: {
        threadId: "thread-old",
        cwd: project,
        developerInstructions: CODEX_REMOTE_DEVELOPER_INSTRUCTIONS,
      },
    },
  ]);
});

test("resuming reads the current pin without changing the stored mark or adding RPCs", async (context) => {
  const { catalog, project, trash, marks } = await createFixture(context);
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash, { marks });
  const threadId = "thread-pinned";
  await marks.put({ threadId, projectId: "workspace/alpha" });

  for (const marked of [true, false]) {
    if (!marked) await marks.remove(threadId);
    transport.results.push(
      { thread: thread(threadId, project) },
      { thread: thread(threadId, project) },
    );
    const opened = await service.resume("workspace/alpha", threadId);
    assert.equal(opened.session.marked, marked);
    assert.equal(service.isMarked(threadId), marked);
    assert.equal(marks.has(threadId), marked);
  }
  assert.deepEqual(transport.requests.map(({ method }) => method), [
    "thread/read", "thread/resume", "thread/read", "thread/resume",
  ]);
});

test("refuses to resume a session from another project", async (context) => {
  const { catalog, outside, trash } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push({ thread: thread("thread-outside", outside) });
  const service = new CodexSessionService(transport, catalog, trash);

  await assert.rejects(
    service.resume("workspace/alpha", "thread-outside"),
    inChinese(/不属于所选项目/u),
  );
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.method, "thread/read");
});

test("moves an active session to trash and restores it to the active list", async (context) => {
  const { catalog, project, trash } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push(
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
    {},
  );
  const now = 1_000;
  const service = new CodexSessionService(transport, catalog, trash, { now: () => now });

  const removed = await service.moveToTrash("workspace/alpha", ["thread-old"], "active");
  assert.deepEqual(removed, { succeeded: ["thread-old"], failed: [] });
  assert.deepEqual(transport.requests.map((request) => request.method), [
    "thread/read",
    "thread/archive",
  ]);
  transport.results.push({
    thread: thread("thread-old", project, { status: { type: "idle" } }),
  });
  assert.deepEqual(await service.list("workspace/alpha", { view: "trash" }), {
    sessions: [{
      id: "thread-old",
      sessionId: "thread-old",
      title: "修复测试",
      preview: "修复测试",
      createdAt: 10,
      updatedAt: 20,
      lastReplyAt: null,
      state: "idle",
      projectId: "workspace/alpha",
      marked: false,
      deletedAt: now,
      purgeAt: now + TRASH_RETENTION_SECONDS,
    }],
    marked: [],
    nextCursor: null,
  });

  transport.results.push(
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
  );
  const restored = await service.restoreTrash("workspace/alpha", ["thread-old"]);
  assert.deepEqual(restored, { succeeded: ["thread-old"], failed: [] });
  assert.equal(trash.has("thread-old"), false);
  assert.deepEqual(transport.requests.slice(3).map((request) => request.method), [
    "thread/read",
    "thread/unarchive",
  ]);
});

test("permanently deletes selected trash sessions immediately", async (context) => {
  const { catalog, trash, marks } = await createFixture(context);
  await trash.put({
    threadId: "thread-old",
    projectId: "workspace/alpha",
    deletedAt: 1_000,
    origin: "active",
    state: "trashed",
  });
  await marks.put({ threadId: "thread-old", projectId: "workspace/alpha" });
  const transport = new FakeTransport();
  transport.results.push({});
  const forgotten: string[] = [];
  const service = new CodexSessionService(transport, catalog, trash, {
    marks,
    deletedSessionArtifacts: {
      async forgetSession(threadId) {
        forgotten.push(threadId);
      },
    },
  });

  assert.deepEqual(await service.deleteTrash("workspace/alpha", ["thread-old"]), {
    succeeded: ["thread-old"],
    failed: [],
  });
  assert.equal(trash.has("thread-old"), false);
  assert.equal(marks.has("thread-old"), false);
  assert.deepEqual(forgotten, ["thread-old"]);
  assert.deepEqual(transport.requests, [{
    method: "thread/delete",
    params: { threadId: "thread-old" },
  }]);
});

test("refuses to permanently delete a session that is not in trash", async (context) => {
  const { catalog, trash } = await createFixture(context);
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash);
  const result = await service.deleteTrash("workspace/alpha", ["thread-old"]);
  assert.equal(result.succeeded.length, 0);
  assert.match(zh(result.failed[0]?.text), /只能永久删除回收站里的会话/u);
  assert.deepEqual(transport.requests, []);
});

test("permanently deletes trash entries after thirty days", async (context) => {
  const { catalog, trash } = await createFixture(context);
  await trash.put({
    threadId: "thread-expired",
    projectId: "workspace/alpha",
    deletedAt: 100,
    origin: "archived",
    state: "trashed",
  });
  const transport = new FakeTransport();
  transport.results.push({});
  const service = new CodexSessionService(transport, catalog, trash, {
    now: () => 100 + TRASH_RETENTION_SECONDS,
  });

  assert.deepEqual(await service.purgeExpired(), { settled: 0, deleted: 1, failed: [] });
  assert.equal(trash.has("thread-expired"), false);
  assert.deepEqual(transport.requests, [{
    method: "thread/delete",
    params: { threadId: "thread-expired" },
  }]);
});

test("rechecks retention after an expired session is restored and trashed again", async (context) => {
  const { catalog, project, trash } = await createFixture(context);
  for (const threadId of ["thread-blocking", "thread-refreshed"]) {
    await trash.put({
      threadId,
      projectId: "workspace/alpha",
      deletedAt: 100,
      origin: "archived",
      state: "trashed",
    });
  }
  const firstDeleteStarted = Promise.withResolvers<void>();
  const releaseFirstDelete = Promise.withResolvers<void>();
  const requests: Array<{ method: string; params: unknown }> = [];
  const transport: AppServerRequester = {
    async request<Result>(method: string, params: unknown) {
      requests.push({ method, params });
      const threadId = (params as { threadId?: unknown }).threadId;
      if (method === "thread/delete") {
        assert.equal(threadId, "thread-blocking");
        firstDeleteStarted.resolve();
        await releaseFirstDelete.promise;
        return {} as Result;
      }
      if (method === "thread/read" && threadId === "thread-refreshed") {
        return { thread: thread("thread-refreshed", project) } as Result;
      }
      assert.fail(`unexpected request: ${method} ${String(threadId)}`);
    },
  };
  let now = 100 + TRASH_RETENTION_SECONDS;
  const service = new CodexSessionService(transport, catalog, trash, { now: () => now });

  const cleanup = service.purgeExpired();
  await firstDeleteStarted.promise;
  const restore = service.restoreTrash("workspace/alpha", ["thread-refreshed"]);
  now += 1;
  const retrash = service.moveToTrash(
    "workspace/alpha",
    ["thread-refreshed"],
    "archived",
  );
  releaseFirstDelete.resolve();
  assert.deepEqual(await restore, { succeeded: ["thread-refreshed"], failed: [] });
  assert.deepEqual(
    await retrash,
    { succeeded: ["thread-refreshed"], failed: [] },
  );

  assert.deepEqual(await cleanup, { settled: 0, deleted: 1, failed: [] });
  assert.equal(trash.has("thread-blocking"), false);
  assert.deepEqual(trash.get("thread-refreshed"), {
    threadId: "thread-refreshed",
    projectId: "workspace/alpha",
    deletedAt: now,
    origin: "archived",
    state: "trashed",
  });
  assert.deepEqual(
    requests.filter((request) => request.method === "thread/delete"),
    [{ method: "thread/delete", params: { threadId: "thread-blocking" } }],
  );
});

test("startup cleanup resumes a recent deletion left in progress", async (context) => {
  const { catalog, trash, marks } = await createFixture(context);
  await trash.put({
    threadId: "thread-pending",
    projectId: "workspace/alpha",
    deletedAt: 1_000,
    origin: "active",
    state: "deleting",
  });
  await marks.put({ threadId: "thread-pending", projectId: "workspace/alpha" });
  const transport = new FakeTransport();
  transport.results.push(new AppServerRpcError({
    code: -32600,
    message: "no rollout found for thread id thread-pending",
  }));
  const forgotten: string[] = [];
  const service = new CodexSessionService(transport, catalog, trash, {
    now: () => 1_001,
    marks,
    deletedSessionArtifacts: {
      async forgetSession(threadId) {
        forgotten.push(threadId);
      },
    },
  });

  assert.deepEqual(await service.purgeExpired(), { settled: 0, deleted: 1, failed: [] });
  assert.deepEqual(forgotten, ["thread-pending"]);
  assert.equal(trash.has("thread-pending"), false);
  assert.equal(marks.has("thread-pending"), false);
});

test("a pending permanent deletion cannot reappear in trash or be restored", async (context) => {
  const { catalog, trash } = await createFixture(context);
  await trash.put({
    threadId: "thread-pending",
    projectId: "workspace/alpha",
    deletedAt: 1_000,
    origin: "active",
    state: "deleting",
  });
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash);

  assert.deepEqual(await service.list("workspace/alpha", { view: "trash" }), {
    sessions: [],
    marked: [],
    nextCursor: null,
  });
  assert.deepEqual(await service.restoreTrash("workspace/alpha", ["thread-pending"]), {
    succeeded: [],
    failed: [{
      sessionId: "thread-pending",
      message: "This session is being permanently deleted and can't be restored.",
      text: { key: "error.sessionPurging" },
    }],
  });
  assert.deepEqual(transport.requests, []);
});

function trashEntry(overrides: Partial<TrashEntry> = {}): TrashEntry {
  return {
    threadId: "thread-old",
    projectId: "workspace/alpha",
    deletedAt: 1_000,
    origin: "active",
    state: "trashed",
    ...overrides,
  };
}

function rpcError(message: string, code = -32600): AppServerRpcError {
  return new AppServerRpcError({ code, message });
}

test("keeps a durable trashing record when the trash write fails after archive", async (context) => {
  const { catalog, project, trash, trashPath } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push(
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
    {},
  );
  const service = new CodexSessionService(transport, catalog, trash, { now: () => 1_000 });
  // The first write persists the `trashing` credential; the second fails while writing `trashed`.
  const faults = injectFsFaults(context, { fail: { "file-write": 2 } });

  const result = await service.moveToTrash("workspace/alpha", ["thread-old"], "active");
  assert.deepEqual(result, {
    succeeded: [],
    failed: [{ sessionId: "thread-old", ...SESSION_MUTATION_FAILED }],
  });
  // Do not attempt a best-effort unarchive: Codex has archived the session, and the local credential will finish this request.
  assert.deepEqual(transport.requests.map((request) => request.method), [
    "thread/read",
    "thread/archive",
  ]);
  assert.deepEqual(trash.get("thread-old"), trashEntry({ state: "trashing" }));
  assert.deepEqual(
    (await TrashStore.open(trashPath)).get("thread-old"),
    trashEntry({ state: "trashing" }),
  );

  // It remains visible in trash instead of disappearing from all three lists.
  transport.results.push({
    thread: thread("thread-old", project, { status: { type: "idle" } }),
  });
  const page = await service.list("workspace/alpha", { view: "trash" });
  assert.deepEqual(page.sessions.map((session) => session.id), ["thread-old"]);

  // Retry the same request: repeated archiving returns the exact no rollout found error and counts as complete.
  faults.heal();
  transport.results.push(
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
    rpcError("no rollout found for thread id thread-old"),
  );
  assert.deepEqual(
    await service.moveToTrash("workspace/alpha", ["thread-old"], "active"),
    { succeeded: ["thread-old"], failed: [] },
  );
  assert.deepEqual(transport.requests.slice(3).map((request) => request.method), [
    "thread/read",
    "thread/archive",
  ]);
  assert.deepEqual(
    (await TrashStore.open(trashPath)).get("thread-old"),
    trashEntry({ state: "trashed" }),
  );
});

test("startup cleanup finishes a move to trash interrupted before or after archive", async (context) => {
  const { catalog, trash, trashPath } = await createFixture(context);
  // Both entries stopped at `trashing`: one exited before archiving, and one archived but did not record completion.
  await trash.put(trashEntry({ threadId: "thread-before", state: "trashing" }));
  await trash.put(trashEntry({ threadId: "thread-after", state: "trashing" }));
  const transport = new FakeTransport();
  transport.results.push(
    {},
    rpcError("no rollout found for thread id thread-after"),
  );
  const service = new CodexSessionService(transport, catalog, await TrashStore.open(trashPath), {
    now: () => 1_001,
  });
  const changes: unknown[] = [];
  service.onChange((event) => changes.push(event));

  assert.deepEqual(await service.purgeExpired(), { settled: 2, deleted: 0, failed: [] });
  assert.deepEqual(transport.requests, [
    { method: "thread/archive", params: { threadId: "thread-before" } },
    { method: "thread/archive", params: { threadId: "thread-after" } },
  ]);
  assert.deepEqual(
    (await TrashStore.open(trashPath)).list().map((entry) => [entry.threadId, entry.state]),
    [["thread-before", "trashed"], ["thread-after", "trashed"]],
  );
  assert.deepEqual(changes, [
    { projectId: "workspace/alpha", sessionIds: ["thread-before"], change: "trash" },
    { projectId: "workspace/alpha", sessionIds: ["thread-after"], change: "trash" },
  ]);
});

test("a failed restore stays restorable and a retry tolerates an earlier unarchive", async (context) => {
  const { catalog, project, trash, trashPath } = await createFixture(context);
  await trash.put(trashEntry());
  const transport = new FakeTransport();
  transport.results.push(
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
    new Error("app-server 连接已断开"),
  );
  const service = new CodexSessionService(transport, catalog, trash);

  assert.deepEqual(await service.restoreTrash("workspace/alpha", ["thread-old"]), {
    succeeded: [],
    failed: [{ sessionId: "thread-old", ...SESSION_MUTATION_FAILED }],
  });
  assert.deepEqual(
    (await TrashStore.open(trashPath)).get("thread-old"),
    trashEntry({ state: "restoring" }),
  );
  transport.results.push({
    thread: thread("thread-old", project, { status: { type: "idle" } }),
  });
  const page = await service.list("workspace/alpha", { view: "trash" });
  assert.deepEqual(page.sessions.map((session) => session.id), ["thread-old"]);

  // Codex actually restored before disconnection: repeating unarchive returns the exact no archived rollout found error.
  transport.results.push(
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
    rpcError("no archived rollout found for thread id thread-old"),
  );
  assert.deepEqual(await service.restoreTrash("workspace/alpha", ["thread-old"]), {
    succeeded: ["thread-old"],
    failed: [],
  });
  assert.deepEqual(transport.requests.slice(3).map((request) => request.method), [
    "thread/read",
    "thread/unarchive",
  ]);
  assert.equal((await TrashStore.open(trashPath)).has("thread-old"), false);
});

test("startup cleanup finishes an interrupted restore instead of purging it", async (context) => {
  const { catalog, trash, trashPath } = await createFixture(context);
  // More than 30 days have passed, but the user's latest intent was restoration, so this must not be permanently deleted as expired.
  await trash.put(trashEntry({ threadId: "thread-ok", deletedAt: 100, state: "restoring" }));
  await trash.put(trashEntry({ threadId: "thread-stuck", deletedAt: 100, state: "restoring" }));
  const transport = new FakeTransport();
  transport.results.push(
    rpcError("no archived rollout found for thread id thread-ok"),
    new Error("app-server 连接已断开"),
  );
  const service = new CodexSessionService(transport, catalog, trash, {
    now: () => 100 + TRASH_RETENTION_SECONDS,
  });
  const changes: unknown[] = [];
  service.onChange((event) => changes.push(event));

  assert.deepEqual(await service.purgeExpired(), {
    settled: 1,
    deleted: 0,
    failed: [{ sessionId: "thread-stuck", message: SESSION_MUTATION_FAILED.message }],
  });
  assert.deepEqual(transport.requests.map((request) => request.method), [
    "thread/unarchive",
    "thread/unarchive",
  ]);
  assert.deepEqual(
    (await TrashStore.open(trashPath)).list().map((entry) => [entry.threadId, entry.state]),
    [["thread-stuck", "restoring"]],
  );
  assert.deepEqual(changes, [
    { projectId: "workspace/alpha", sessionIds: ["thread-ok"], change: "restore" },
  ]);
});

test("only the exact already-done response counts as a finished archive", async (context) => {
  const { catalog, trash } = await createFixture(context);
  await trash.put(trashEntry({ state: "trashing" }));
  const transport = new FakeTransport();
  transport.results.push(
    rpcError("no rollout found for thread id thread-other"),
    rpcError("no rollout found for thread id thread-old", -32603),
  );
  const service = new CodexSessionService(transport, catalog, trash);

  for (const message of [
    "no rollout found for thread id thread-other",
    "no rollout found for thread id thread-old",
  ]) {
    assert.deepEqual(await service.purgeExpired(), {
      settled: 0,
      deleted: 0,
      failed: [{ sessionId: "thread-old", message: SESSION_MUTATION_FAILED.message }],
    });
    assert.equal(trash.get("thread-old")?.state, "trashing");
  }
});

test("trashing and restoring an archived-origin session only touch the trash list", async (context) => {
  const { catalog, project, trash } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push(
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
    { thread: thread("thread-old", project, { status: { type: "idle" } }) },
  );
  const service = new CodexSessionService(transport, catalog, trash, { now: () => 1_000 });

  await service.moveToTrash("workspace/alpha", ["thread-old"], "archived");
  assert.deepEqual(trash.get("thread-old"), trashEntry({ origin: "archived" }));
  await service.restoreTrash("workspace/alpha", ["thread-old"]);
  assert.equal(trash.has("thread-old"), false);
  assert.deepEqual(transport.requests.map((request) => request.method), [
    "thread/read",
    "thread/read",
  ]);
});

test("does not archive a session while its task is active", async (context) => {
  const { catalog, project, trash } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push({
    thread: thread("thread-running", project, { status: { type: "active" } }),
  });
  const service = new CodexSessionService(transport, catalog, trash);

  const result = await service.archive("workspace/alpha", ["thread-running"]);
  assert.equal(result.succeeded.length, 0);
  assert.match(zh(result.failed[0]?.text), /仍有任务正在运行/u);
  assert.deepEqual(transport.requests.map((request) => request.method), ["thread/read"]);
});

test("pins marked sessions across projects and omits them from the directory page", async (context) => {
  const { catalog, project, trash, marks } = await createFixture(context);
  const betaDirectory = path.join(path.dirname(project), "beta");
  await mkdir(betaDirectory, { recursive: true });
  const beta = await realpath(betaDirectory);
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash, { marks });

  transport.results.push({
    thread: thread("thread-beta", beta, { status: { type: "idle" }, name: "别的项目" }),
  });
  const pinned = await service.setMarked("workspace/beta", "thread-beta", true);
  assert.equal(pinned.marked, true);
  assert.equal(pinned.projectId, "workspace/beta");
  assert.equal(marks.has("thread-beta"), true);

  transport.results.push(
    { data: [thread("thread-alpha", project)], nextCursor: null },
    { data: [], nextCursor: null },
    { thread: thread("thread-beta", beta, { status: { type: "idle" }, name: "别的项目" }) },
  );
  const page = await service.list("workspace/alpha");
  assert.deepEqual(page.sessions.map((session) => session.id), ["thread-alpha"]);
  assert.deepEqual(page.marked.map((session) => session.id), ["thread-beta"]);
  assert.equal(page.marked[0]?.projectId, "workspace/beta");
  assert.equal(page.marked[0]?.marked, true);

  transport.results.push({
    thread: thread("thread-beta", beta, { status: { type: "idle" }, name: "别的项目" }),
  });
  const unmarked = await service.setMarked("workspace/beta", "thread-beta", false);
  assert.equal(unmarked.marked, false);
  assert.equal(marks.has("thread-beta"), false);
});

test("keeps archived marked sessions out of the recent-session pin group", async (context) => {
  const { catalog, project, trash, marks } = await createFixture(context);
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash, { marks });
  transport.results.push({
    thread: thread("thread-home", project, { status: { type: "idle" } }),
  });
  await service.setMarked("workspace/alpha", "thread-home", true);

  transport.results.push(
    { data: [thread("thread-other", project)], nextCursor: null },
    { data: [thread("thread-home", project)], nextCursor: null },
  );
  const page = await service.list("workspace/alpha");
  assert.deepEqual(page.sessions.map((session) => session.id), ["thread-other"]);
  assert.deepEqual(page.marked, []);
});

function archivedPagesWithout(count: number, project: string): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    data: [thread(`thread-archived-${index}`, project)],
    nextCursor: `archived-${index + 1}`,
  }));
}

test("a pinned session beyond the archive scan limit stays out of recent when it is not active", async (context) => {
  const { catalog, project, trash, marks } = await createFixture(context);
  await marks.put({ threadId: "thread-deep", projectId: "workspace/alpha" });
  const transport = new FakeTransport();
  transport.results.push(
    { data: [thread("thread-other", project)], nextCursor: null },
    ...archivedPagesWithout(10, project),
    { data: [thread("thread-other", project)], nextCursor: null },
  );
  const service = new CodexSessionService(transport, catalog, trash, { marks });

  const page = await service.list("workspace/alpha");
  assert.deepEqual(page.sessions.map((session) => session.id), ["thread-other"]);
  assert.deepEqual(page.marked, []);
  const lists = transport.requests.filter((request) => request.method === "thread/list");
  assert.deepEqual(
    lists.map((request) => (request.params as { archived: boolean }).archived),
    [false, ...Array<boolean>(10).fill(true), false],
  );
  assert.equal(
    transport.requests.some((request) => request.method === "thread/read"),
    false,
  );
});

test("a pinned session beyond the archive scan limit is kept once found in the active list", async (context) => {
  const { catalog, project, trash, marks } = await createFixture(context);
  await marks.put({ threadId: "thread-pinned", projectId: "workspace/alpha" });
  const transport = new FakeTransport();
  transport.results.push(
    { data: [thread("thread-other", project)], nextCursor: null },
    ...archivedPagesWithout(10, project),
    { data: [thread("thread-other", project)], nextCursor: "active-2" },
    { data: [thread("thread-pinned", project)], nextCursor: "active-3" },
    { thread: thread("thread-pinned", project, { status: { type: "idle" } }) },
  );
  const service = new CodexSessionService(transport, catalog, trash, { marks });

  const page = await service.list("workspace/alpha");
  assert.deepEqual(page.marked.map((session) => session.id), ["thread-pinned"]);
});

test("a pinned session unresolved in both bounded scans is treated as unknown", async (context) => {
  const { catalog, project, trash, marks } = await createFixture(context);
  await marks.put({ threadId: "thread-unknown", projectId: "workspace/alpha" });
  const transport = new FakeTransport();
  transport.results.push(
    { data: [thread("thread-other", project)], nextCursor: null },
    ...archivedPagesWithout(10, project),
    ...archivedPagesWithout(10, project),
  );
  const service = new CodexSessionService(transport, catalog, trash, { marks });

  const page = await service.list("workspace/alpha");
  assert.deepEqual(page.marked, []);
  const methods = transport.requests.map((request) => request.method);
  assert.equal(methods.filter((method) => method === "thread/list").length, 21);
  assert.equal(methods.includes("thread/read"), false);
});

test("renames a not-loaded thread through app-server without resuming it", async (context) => {
  const { catalog, project, trash, marks } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push(
    { thread: thread("thread-old", project, { status: { type: "notLoaded" }, preview: "首条消息" }) },
    {},
  );
  const service = new CodexSessionService(transport, catalog, trash, { marks });
  const changes: Array<{ change: string; sessionIds: string[] }> = [];
  service.onChange((event) => changes.push(event));

  const renamed = await service.rename("workspace/alpha", "thread-old", "  新名字  ");
  assert.equal(renamed.title, "新名字");
  assert.equal(renamed.preview, "首条消息");
  assert.equal(renamed.marked, false);
  assert.deepEqual(transport.requests, [
    { method: "thread/read", params: { threadId: "thread-old", includeTurns: false } },
    { method: "thread/name/set", params: { threadId: "thread-old", name: "新名字" } },
  ]);
  assert.deepEqual(changes, [{
    projectId: "workspace/alpha",
    sessionIds: ["thread-old"],
    change: "rename",
  }]);
});

test("rejects an empty or oversized session rename before talking to Codex", async (context) => {
  const { catalog, trash } = await createFixture(context);
  const transport = new FakeTransport();
  const service = new CodexSessionService(transport, catalog, trash);

  await assert.rejects(service.rename("workspace/alpha", "thread-old", "   "), inChinese(/会话名称不能为空/u));
  await assert.rejects(
    service.rename("workspace/alpha", "thread-old", "名".repeat(161)),
    inChinese(/160 个字以内/u),
  );
  await assert.rejects(
    service.rename("workspace/alpha", "thread-old", "第一行\n第二行"),
    inChinese(/不要换行/u),
  );
  assert.deepEqual(transport.requests, []);
});

test("refuses to rename a session from another project", async (context) => {
  const { catalog, outside, trash } = await createFixture(context);
  const transport = new FakeTransport();
  transport.results.push({ thread: thread("thread-outside", outside) });
  const service = new CodexSessionService(transport, catalog, trash);

  await assert.rejects(
    service.rename("workspace/alpha", "thread-outside", "新名字"),
    inChinese(/不属于所选项目/u),
  );
  assert.deepEqual(transport.requests.map((request) => request.method), ["thread/read"]);
});
