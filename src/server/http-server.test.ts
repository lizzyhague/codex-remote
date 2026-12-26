import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { connect, type Socket } from "node:net";
import { chmod, cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import type { AppServerMessageListener } from "../app-server/client.ts";
import type { AppServerTransport } from "../app-server/turn-session.ts";
import type { ApprovalTransport } from "../approvals/broker.ts";
import type { RequestId } from "../generated/RequestId.ts";
import type { OpenedSession, SessionPage } from "../sessions/service.ts";
import type { BrowserConnectionServices } from "./connection.ts";
import { RemoteWebSocketServer } from "./http-server.ts";
import { MAX_BROWSER_MESSAGE_BYTES } from "./protocol.ts";
import { ProjectTaskLocks } from "./project-locks.ts";
import type { SessionWorkerManager } from "../workers/manager.ts";
import { SharedUploadClient } from "../shared-upload/client.ts";
import type { PublicAttachment } from "../shared-upload/types.ts";

// Service startup publishes and prunes frontend snapshots; tests use a temporary public/ copy and leave deployed .web-assets untouched.
const WEB_ROOT = await mkdtemp(path.join(tmpdir(), "codex-http-public-"));
after(() => rm(WEB_ROOT, { recursive: true, force: true }));
await cp(fileURLToPath(new URL("../../public/", import.meta.url)), WEB_ROOT, {
  recursive: true,
  filter: (source) => path.basename(source) !== ".web-assets",
});

class EmptyTransport implements AppServerTransport, ApprovalTransport {
  readonly #notifications = new Set<AppServerMessageListener>();
  readonly #requests = new Set<AppServerMessageListener>();

  async request<Result>(): Promise<Result> {
    throw new Error("此网络测试不应调用 App Server 请求。");
  }
  onNotification(listener: AppServerMessageListener): () => void {
    this.#notifications.add(listener);
    return () => this.#notifications.delete(listener);
  }
  onServerRequest(listener: AppServerMessageListener): () => void {
    this.#requests.add(listener);
    return () => this.#requests.delete(listener);
  }
  respondToServerRequest(_id: RequestId, _result: unknown): void {}
}

test("serves health and requires a cookie before the WebSocket upgrade", async () => {
  const transport = new EmptyTransport();
  const services = emptyServices(transport);
  const server = new RemoteWebSocketServer({
    webRoot: WEB_ROOT,
    token: "test-secret",
    services,
  });
  const address = await server.listen(0);
  const rejected = new WebSocket(`ws://${address.host}:${address.port}/ws`);
  const rejectedError = once(rejected, "error");
  let webSocket: WebSocket | null = null;

  try {
    const health = await fetch(`http://${address.host}:${address.port}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const page = await fetch(`http://${address.host}:${address.port}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Codex Remote/);
    assert.match(html, /\/assets\/[a-f0-9]{64}\/app\.js/u);
    assert.match(html, /<meta name="codex-remote-assets"/u);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.match(page.headers.get("cache-control") ?? "", /no-cache/u);

    const worker = await fetch(`http://${address.host}:${address.port}/sw.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get("cache-control") ?? "", /no-cache/u);
    assert.equal(worker.headers.get("service-worker-allowed"), "/");

    for (const asset of [
      "/delivery-card.js",
      "/boot.js",
      "/theme.js",
      "/strings.js",
      "/i18n.js",
      "/confirm-dialog.js",
      "/markdown.js",
      "/mcp-form.js",
      "/notice.js",
      "/slash-menu.js",
      "/display-timezone.js",
      "/project-labels.js",
      "/recovery-state.js",
      "/selection-bar.js",
    ]) {
      const response = await fetch("http://" + address.host + ":" + address.port + asset);
      assert.equal(response.status, 200, asset + " should be served");
      assert.equal(
        response.headers.get("content-type"),
        "text/javascript; charset=utf-8",
      );
      assert.match(await response.text(), /\S/);
    }

    for (const asset of ["/icon-192.png", "/icon-512.png", "/icon-512-maskable.png"]) {
      const response = await fetch("http://" + address.host + ":" + address.port + asset);
      assert.equal(response.status, 200, asset + " should be served");
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.deepEqual(
        [...new Uint8Array(await response.arrayBuffer()).slice(0, 8)],
        [137, 80, 78, 71, 13, 10, 26, 10],
      );
    }

    const missing = await fetch(`http://${address.host}:${address.port}/not-a-file`);
    assert.equal(missing.status, 404);

    await withTimeout(rejectedError, "等待未登录连接被拒绝");
    const cookie = await loginCookie(address);
    webSocket = new WebSocket(`ws://${address.host}:${address.port}/ws`, {
      headers: { cookie },
    });
    await withTimeout(once(webSocket, "open"), "打开 WebSocket");

    const projectsResponse = once(webSocket, "message");
    webSocket.send(JSON.stringify({
      type: "projects.list",
      requestId: "projects-1",
    }));
    const projectsMessage = await withTimeout(projectsResponse, "等待项目列表");
    const projects = JSON.parse(String(projectsMessage[0])) as {
      data: { projects: unknown[] };
    };
    assert.equal(projects.data.projects.length, 1);
    assert.deepEqual(address.host, "127.0.0.1");
  } finally {
    rejected.terminate();
    if (webSocket && webSocket.readyState !== WebSocket.CLOSED) {
      const closed = once(webSocket, "close");
      webSocket.close();
      await withTimeout(closed, "关闭 WebSocket");
    }
    await withTimeout(server.close(), "关闭服务器");
  }
});

test("static pages default to no embedding and accept configured frame ancestors", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "codex-frame-policy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const note = path.join(root, "note.md");
  await writeFile(note, "# Note");
  for (const frameAncestors of [undefined, [], ["https://SHELL.example.com:443", "https://shell.example.com", "http://localhost:8080"]]) {
    const server = new RemoteWebSocketServer({
      webRoot: WEB_ROOT, token: "test-secret", services: emptyServices(new EmptyTransport()), fileRoots: [root],
      ...(frameAncestors ? { frameAncestors } : {}),
    });
    const address = await server.listen(0);
    try {
      const base = `http://${address.host}:${address.port}`;
      const expected = frameAncestors?.length
        ? "frame-ancestors https://shell.example.com http://localhost:8080"
        : "frame-ancestors 'none'";
      for (const method of ["GET", "HEAD"]) {
        for (const resource of ["/", "/view", "/app.js"]) {
          const response = await fetch(`${base}${resource}`, { method });
          assert.equal(response.status, 200);
          const directives = response.headers.get("content-security-policy")!.split("; ");
          assert.ok(directives.includes(expected));
          assert.ok(directives.includes("script-src 'self'"));
          assert.ok(directives.includes("object-src 'none'"));
        }
      }
      const cookie = await loginCookie(address);
      const raw = await fetch(`${base}/raw?${new URLSearchParams({ path: note })}`, { headers: { cookie } });
      assert.equal(raw.status, 200);
      assert.equal(raw.headers.get("content-security-policy"), "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      if (frameAncestors?.length) {
        const login = await fetch(`${base}/auth/login`, {
          method: "POST", headers: { origin: "https://shell.example.com", "content-type": "application/json" },
          body: JSON.stringify({ token: "test-secret" }),
        });
        assert.equal(login.status, 403);
        const socket = new WebSocket(`ws://${address.host}:${address.port}/ws`, {
          headers: { cookie, origin: "https://shell.example.com" },
        });
        await assert.rejects(withTimeout(once(socket, "open"), "frame origin must not authorize WebSocket"), /403/u);
      }
    } finally {
      await server.close();
    }
  }
});

test("RemoteWebSocketServer validates frame ancestors before opening a listener", () => {
  for (const origin of ["*", "https://*.example.com", "https://%2a.example.com", "https://shell.example.com/path", "https://shell.example.com;", "https://shell.example.com\r\nX-Test: injected"]) {
    assert.throws(() => new RemoteWebSocketServer({
      token: "test-secret", services: emptyServices(new EmptyTransport()), frameAncestors: [origin],
    }), /CODEX_REMOTE_FRAME_ANCESTORS/u);
  }
});

test("streams same-origin uploads through the local attachment adapter", async () => {
  const transport = new EmptyTransport();
  const received: Buffer[] = [];
  const server = new RemoteWebSocketServer({
    webRoot: WEB_ROOT,
    token: "test-secret",
    services: emptyServices(transport),
    uploads: {
      async upload(ticket, contentLength, source) {
        assert.equal(ticket, "ticket-secret");
        for await (const chunk of source) received.push(Buffer.from(chunk));
        assert.equal(contentLength, 5);
        return {
          id: "attachment-1",
          caller: "codex",
          projectId: "project-1",
          sessionId: "thread-1",
          originalName: "note.txt",
          declaredMime: "text/plain",
          detectedMime: "text/plain",
          kind: "file",
          size: 5,
          sha256: "a".repeat(64),
          createdAtMs: 1,
          expiresAtMs: 2,
          // Simulate cross-repository protocol drift: these fields must never appear in browser responses.
          path: "/srv/private/blobs/attachment-1",
          internalNote: "private",
        } as PublicAttachment;
      },
    },
  });
  const address = await server.listen(0);
  const origin = `http://${address.host}:${address.port}`;
  try {
    const cookie = await loginCookie(address);
    const uploaded = await fetch(`${origin}/attachments/upload`, {
      method: "POST",
      headers: { cookie, origin, "x-upload-ticket": "ticket-secret" },
      body: Buffer.from("hello"),
    });
    assert.equal(uploaded.status, 201);
    const body = await uploaded.json() as { attachment: Record<string, unknown> };
    assert.deepEqual(Object.keys(body.attachment).sort(), [
      "caller", "createdAtMs", "declaredMime", "detectedMime", "expiresAtMs", "id", "kind",
      "originalName", "projectId", "sessionId", "sha256", "size",
    ]);
    assert.equal(Buffer.concat(received).toString("utf8"), "hello");

    const crossOrigin = await fetch(`${origin}/attachments/upload`, {
      method: "POST",
      headers: {
        origin: "https://attacker.example",
        "x-upload-ticket": "ticket-secret",
      },
      body: Buffer.from("hello"),
    });
    assert.equal(crossOrigin.status, 403);
  } finally {
    await server.close();
  }
});

/** Shared upload service that reads the body but never responds, recording when the downstream connection closes. */
async function stalledUploadService(t: test.TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-remote-stalled-upload-"));
  const socketPath = path.join(directory, "upload.sock");
  const received: Array<{ bodyDone: Promise<void>; closed: Promise<void> }> = [];
  const service = createHttpServer((request, response) => {
    request.resume();
    received.push({
      bodyDone: new Promise((resolve) => request.once("end", () => resolve())),
      closed: new Promise((resolve) => response.once("close", () => resolve())),
    });
  });
  service.listen(socketPath);
  await once(service, "listening");
  t.after(async () => {
    service.closeAllConnections();
    await new Promise<void>((resolve) => service.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const firstRequest = async () => {
    while (received.length === 0) await delay(5);
    await withTimeout(received[0]!.bodyDone, "下游读完请求体");
    return received[0]!;
  };
  return { client: new SharedUploadClient(socketPath, { idleTimeoutMs: 60_000 }), firstRequest };
}

test("closing the server cancels an upload whose downstream never responds", async (t) => {
  const downstream = await stalledUploadService(t);
  const server = new RemoteWebSocketServer({
    webRoot: WEB_ROOT,
    token: "test-secret",
    services: emptyServices(new EmptyTransport()),
    uploads: downstream.client,
  });
  t.after(() => server.close());
  const address = await server.listen(0);
  const origin = `http://${address.host}:${address.port}`;
  const cookie = await loginCookie(address);
  const uploaded = fetch(`${origin}/attachments/upload`, {
    method: "POST",
    headers: { cookie, origin, "x-upload-ticket": "ticket-secret" },
    body: Buffer.from("hello"),
  });
  const request = await downstream.firstRequest();

  await withTimeout(server.close(), "关闭服务器");
  await withTimeout(request.closed, "下游上传连接关闭");
  const response = await withTimeout(uploaded, "浏览器上传响应");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: {
      code: "service_stopping",
      message: "The service is stopping; try again later.",
      text: { key: "error.serviceStopping" },
    },
  });
});

for (const [label, leave] of [
  ["closes the connection", (socket: Socket) => socket.destroy()],
  ["half-closes the connection", (socket: Socket) => socket.end()],
] as const) {
  test(`a browser that ${label} after sending the body cancels the downstream upload`, async (t) => {
    const downstream = await stalledUploadService(t);
    const server = new RemoteWebSocketServer({
      webRoot: WEB_ROOT,
      token: "test-secret",
      services: emptyServices(new EmptyTransport()),
      uploads: downstream.client,
    });
    t.after(() => server.close());
    const address = await server.listen(0);
    const cookie = await loginCookie(address);
    // Simulate the browser with raw TCP so fetch pooling cannot pre-open idle connections and affect close assertions.
    const browser = connect(address.port, address.host);
    browser.on("error", () => {});
    await once(browser, "connect");
    browser.write([
      "POST /attachments/upload HTTP/1.1",
      `host: ${address.host}:${address.port}`,
      `cookie: ${cookie}`,
      "x-upload-ticket: ticket-secret",
      "content-length: 5",
      "",
      "hello",
    ].join("\r\n"));
    const request = await downstream.firstRequest();

    leave(browser);
    await withTimeout(request.closed, "下游上传连接关闭");
    await withTimeout(server.close(), "关闭服务器");
  });
}

test("HTTP login survives restarts and token rotation revokes its cookie", async (t) => {
  const transport = new EmptyTransport();
  const services = emptyServices(transport);
  const first = new RemoteWebSocketServer({ token: "test-secret", services, webRoot: WEB_ROOT });
  // close() is idempotent. Register cleanup so assertion failures cannot leave the server open;
  // otherwise the test process would not exit and one failed assertion would look like a hung suite.
  t.after(() => first.close());
  const firstAddress = await first.listen(0);
  const cookie = await loginCookie(firstAddress);
  const session = await fetch(
    `http://${firstAddress.host}:${firstAddress.port}/auth/session`,
    { headers: { cookie } },
  );
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { authenticated: true });
  assert.match(session.headers.get("set-cookie") ?? "", /Max-Age=34560000/u);
  await first.close();

  const restarted = new RemoteWebSocketServer({ token: "test-secret", services, webRoot: WEB_ROOT });
  t.after(() => restarted.close());
  const restartedAddress = await restarted.listen(0);
  assert.equal((await fetch(
    `http://${restartedAddress.host}:${restartedAddress.port}/auth/session`,
    { headers: { cookie } },
  )).status, 200);
  await restarted.close();

  const rotated = new RemoteWebSocketServer({ token: "rotated-secret", services, webRoot: WEB_ROOT });
  t.after(() => rotated.close());
  const rotatedAddress = await rotated.listen(0);
  assert.equal((await fetch(
    `http://${rotatedAddress.host}:${rotatedAddress.port}/auth/session`,
    { headers: { cookie } },
  )).status, 401);
  const crossSite = await fetch(`http://${rotatedAddress.host}:${rotatedAddress.port}/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://attacker.example",
    },
    body: JSON.stringify({ token: "rotated-secret" }),
  });
  assert.equal(crossSite.status, 403);
  await rotated.close();
});

test("raw serves only caged Markdown and images with sandbox headers", async (t) => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "codex-remote-view-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const firstRoot = path.join(temp, "first");
  const secondRoot = path.join(temp, "second");
  const outside = path.join(temp, "outside");
  await Promise.all([mkdir(firstRoot), mkdir(secondRoot), mkdir(outside)]);
  const note = path.join(firstRoot, "note.md");
  const image = path.join(secondRoot, "image.svg");
  const secret = path.join(outside, "secret.md");
  await Promise.all([
    writeFile(note, "# hello"),
    writeFile(image, '<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    writeFile(secret, "outside"),
    writeFile(path.join(firstRoot, "source.ts"), "code"),
  ]);
  await symlink(secret, path.join(firstRoot, "escape.md"));

  const transport = new EmptyTransport();
  const server = new RemoteWebSocketServer({
    webRoot: WEB_ROOT,
    token: "test-secret",
    services: emptyServices(transport),
    fileRoots: [await realpath(firstRoot), await realpath(secondRoot)],
  });
  const address = await server.listen(0);
  t.after(async () => {
    await server.close();
  });
  const origin = `http://${address.host}:${address.port}`;
  const cookie = await loginCookie(address);

  const markdown = await fetch(`${origin}/raw?${new URLSearchParams({ path: note })}`, {
    headers: { cookie },
  });
  assert.equal(markdown.status, 200);
  assert.equal(markdown.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(await markdown.text(), "# hello");
  assert.equal(markdown.headers.get("cache-control"), "no-store");
  assert.match(markdown.headers.get("content-security-policy") ?? "", /sandbox/u);

  const svg = await fetch(`${origin}/raw?${new URLSearchParams({ path: image })}`, {
    method: "HEAD",
    headers: { cookie },
  });
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
  assert.match(svg.headers.get("content-security-policy") ?? "", /default-src 'none'/u);

  for (const denied of [
    "note.md",
    secret,
    path.join(firstRoot, "escape.md"),
    path.join(firstRoot, "source.ts"),
  ]) {
    const response = await fetch(`${origin}/raw?${new URLSearchParams({ path: denied })}`, {
      headers: { cookie },
    });
    assert.equal(response.status, 404, denied);
  }
  assert.equal((await fetch(`${origin}/raw?${new URLSearchParams({ path: note })}`)).status, 401);
  for (const asset of ["/view?path=anything", "/viewer.js", "/viewer.css"]) {
    assert.equal((await fetch(`${origin}${asset}`)).status, 200, asset);
  }
});

/** These tests cover only HTTP and upgrade paths; the Worker manager need only support subscribe and disconnect. */
function stubWorkers(): SessionWorkerManager {
  return {
    onEvent: () => () => {},
    clientAuthenticated() {},
    clientDisconnected() {},
    detachSession() {},
    activeTask: () => null,
  } as unknown as SessionWorkerManager;
}

function emptyServices(
  transport: EmptyTransport,
): BrowserConnectionServices {
  return {
    projects: {
      async list() {
        return [{ id: "projects/demo", name: "demo", rootId: "projects" }];
      },
    },
    sessions: {
      isMarked() {
        return false;
      },
      async list(): Promise<SessionPage> {
        return { sessions: [], marked: [], nextCursor: null };
      },
      async start(): Promise<OpenedSession> {
        throw new Error("未使用");
      },
      async resume(): Promise<OpenedSession> {
        throw new Error("未使用");
      },
      async archive(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async unarchive(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async moveToTrash(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async restoreTrash(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async deleteTrash(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async setMarked(projectId: string, sessionId: string, marked: boolean) {
        return {
          id: sessionId,
          sessionId,
          title: "测试会话",
          preview: "",
          createdAt: 1,
          updatedAt: 1,
          lastReplyAt: null,
          state: "idle" as const,
          projectId,
          marked,
          deletedAt: null,
          purgeAt: null,
        };
      },
      async rename(projectId: string, sessionId: string, title: string) {
        return {
          id: sessionId,
          sessionId,
          title,
          preview: "",
          createdAt: 1,
          updatedAt: 1,
          lastReplyAt: null,
          state: "idle" as const,
          projectId,
          marked: false,
          deletedAt: null,
          purgeAt: null,
        };
      },
    },
    turnTransport: transport,
    locks: new ProjectTaskLocks(),
    workers: stubWorkers(),
  };
}

function openedSession(id: string): OpenedSession {
  return {
    session: {
      id,
      sessionId: id,
      title: "测试会话",
      preview: "",
      createdAt: 1,
      updatedAt: 1,
      lastReplyAt: null,
      state: "idle",
      projectId: "projects/demo",
      marked: false,
      deletedAt: null,
      purgeAt: null,
    },
    turns: [],
    activeTurnId: null,
    runtime: {
      cwd: "/projects/demo",
      historyMode: "legacy",
      model: "gpt-test",
      reasoningEffort: "medium",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite" },
      activePermissionProfile: { id: ":workspace", extends: null },
    },
  };
}

async function sendRequest(socket: WebSocket, message: object): Promise<unknown> {
  const response = once(socket, "message");
  socket.send(JSON.stringify(message));
  const received = await withTimeout(response, "等待 WebSocket 响应");
  return JSON.parse(String(received[0]));
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时。`)), 2_000);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

test("only accepts WebSocket upgrades from its own page", async () => {
  const transport = new EmptyTransport();
  const server = new RemoteWebSocketServer({
    webRoot: WEB_ROOT,
    token: "test-secret",
    services: emptyServices(transport),
    allowedOrigins: ["https://vps.example.ts.net"],
  });
  const address = await server.listen(0);
  const url = `ws://${address.host}:${address.port}/ws`;
  const cookie = await loginCookie(address);

  try {
    // A connection from another site the user visits: Origin differs from Host, so reject it.
    const attacker = new WebSocket(url, {
      headers: { origin: "https://attacker.example" },
    });
    const rejected = await withTimeout(
      once(attacker, "error").then(() => "rejected" as const),
      "等待跨站连接被拒绝",
    );
    assert.equal(rejected, "rejected");

    // A connection initiated by the page itself: Origin and Host share an origin.
    const sameOrigin = new WebSocket(url, {
      headers: { cookie, origin: `http://${address.host}:${address.port}` },
    });
    await withTimeout(once(sameOrigin, "open"), "打开同源 WebSocket");
    sameOrigin.close();

    // Reverse-proxy entry point: Host is internal and Origin is public, allowed through the allowlist.
    const proxied = new WebSocket(url, {
      headers: { cookie, origin: "https://vps.example.ts.net" },
    });
    await withTimeout(once(proxied, "open"), "打开白名单来源的 WebSocket");
    proxied.close();

    // Smoke scripts and command-line clients send no Origin but must still include the login cookie.
    const headless = new WebSocket(url, { headers: { cookie } });
    await withTimeout(once(headless, "open"), "打开无 Origin 的 WebSocket");
    headless.close();
  } finally {
    await withTimeout(server.close(), "关闭服务器");
  }
});

test("survives an oversized frame instead of taking the process down", async () => {
  const transport = new EmptyTransport();
  const server = new RemoteWebSocketServer({
    webRoot: WEB_ROOT,
    token: "test-secret",
    services: emptyServices(transport),
  });
  const address = await server.listen(0);
  const url = `ws://${address.host}:${address.port}/ws`;
  const cookie = await loginCookie(address);

  try {
    // A frame above maxPayload makes ws emit error on the server-side WebSocket. Without a listener it becomes
    // an uncaught exception and terminates the backend; require it to close only this connection.
    const oversized = new WebSocket(url, { headers: { cookie } });
    oversized.on("error", () => {});
    await withTimeout(once(oversized, "open"), "打开将要超限的 WebSocket");
    const closed = once(oversized, "close");
    oversized.send("x".repeat(MAX_BROWSER_MESSAGE_BYTES + 1));
    const [code] = await withTimeout(closed, "等待超限连接被关闭");
    assert.equal(code, 1009);

    // The service remains alive and another connection responds normally.
    const survivor = new WebSocket(url, { headers: { cookie } });
    await withTimeout(once(survivor, "open"), "打开超限之后的 WebSocket");
    const answered = once(survivor, "message");
    survivor.send(JSON.stringify({ type: "projects.list", requestId: "after-1" }));
    const message = await withTimeout(answered, "等待超限之后的项目列表");
    const projects = JSON.parse(String(message[0])) as {
      data: { projects: unknown[] };
    };
    assert.equal(projects.data.projects.length, 1);
    survivor.close();
  } finally {
    await withTimeout(server.close(), "关闭服务器");
  }
});

async function loginCookie(
  address: { host: string; port: number },
  token = "test-secret",
): Promise<string> {
  const response = await fetch(`http://${address.host}:${address.port}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  return cookie;
}

async function writeWebRoot(t: test.TestContext, files: Record<string, string>): Promise<string> {
  const webRoot = await mkdtemp(path.join(tmpdir(), "codex-pwa-http-"));
  t.after(() => rm(webRoot, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    await writeFile(path.join(webRoot, name), body);
  }
  return webRoot;
}

async function startWeb(
  t: test.TestContext,
  webRoot: string,
): Promise<{ base: string; server: RemoteWebSocketServer }> {
  const server = new RemoteWebSocketServer({
    token: "test-secret",
    services: emptyServices(new EmptyTransport()),
    webRoot,
  });
  const address = await server.listen(0);
  t.after(() => server.close());
  return { server, base: `http://${address.host}:${address.port}` };
}

const WEB_FILES = {
  "index.html": '<head><script type="module" src="/app.js"></script><link href="/styles.css" rel="stylesheet"></head>mark-A',
  "view.html": '<head><script type="module" src="/viewer.js"></script><link href="/viewer.css" rel="stylesheet"></head>',
  "app.js": 'import "./markdown.js"; window.__PWA_MARK__ = "A";',
  "confirm-dialog.js": "// confirm dialog",
  "markdown.js": "// dependency-A",
  "delivery-card.js": "// delivery card",
  "styles.css": "body { color: red }",
  "viewer.js": 'import "./markdown.js";',
  "viewer.css": ".file-viewer {}",
  "boot.js": "// boot",
  "theme.js": "// theme",
  "strings.js": "// strings",
  "i18n.js": "// i18n",
  "mcp-form.js": "// mcp form",
  "notice.js": "// notice",
  "slash-menu.js": "// menu",
  "display-timezone.js": "// tz",
  "project-labels.js": "// labels",
  "recovery-state.js": "// recovery",
  "selection-bar.js": "// selection bar",
  "manifest.webmanifest": "{}",
  "icon.svg": "<svg></svg>",
  "logo.svg": "<svg></svg>",
  "icon-192.png": "fake png",
  "icon-512.png": "fake png",
  "icon-512-maskable.png": "fake png",
  "sw.js": "// sw-A",
};

const scriptUrl = (html: string) => /src="([^"]+)"/u.exec(html)![1]!;

test("a running server keeps its startup frontend until restart; old module URLs survive the restart", async (t) => {
  const webRoot = await writeWebRoot(t, WEB_FILES);
  const running = await startWeb(t, webRoot);
  const base = running.base;
  const first = await fetch(base);
  assert.match(first.headers.get("cache-control")!, /no-cache/u);
  const firstHtml = await first.text();
  assert.match(firstHtml, /mark-A/u);
  const oldApp = scriptUrl(firstHtml);
  assert.match(oldApp, /^\/assets\/[a-f0-9]{64}\/app.js$/u);
  assert.match(firstHtml, /<meta name="codex-remote-assets"/u);
  const oldModule = new URL("./markdown.js", `${base}${oldApp}`).pathname;
  const asset = await fetch(`${base}${oldApp}`);
  assert.match(asset.headers.get("cache-control")!, /immutable/u);
  assert.match(await asset.text(), /__PWA_MARK__ = "A"/u);
  assert.equal(await (await fetch(`${base}${oldModule}`)).text(), "// dependency-A");
  const view = await (await fetch(`${base}/view`)).text();
  assert.match(view, /\/assets\/[a-f0-9]{64}\/viewer\.js/u);

  // Equivalent to git pull in a live worktree: the old process keeps serving its complete startup snapshot.
  await writeFile(path.join(webRoot, "markdown.js"), "// dependency-B");
  await writeFile(path.join(webRoot, "index.html"), WEB_FILES["index.html"].replace("mark-A", "mark-B"));
  await writeFile(path.join(webRoot, "sw.js"), "// sw-B");
  const duringUpdate = await (await fetch(base)).text();
  assert.equal(duringUpdate, firstHtml);
  assert.equal(await (await fetch(`${base}${oldModule}`)).text(), "// dependency-A");
  assert.equal(await (await fetch(`${base}/sw.js`)).text(), "// sw-A");

  await running.server.close();
  const restarted = (await startWeb(t, webRoot)).base;
  const secondHtml = await (await fetch(restarted)).text();
  assert.match(secondHtml, /mark-B/u);
  const newApp = scriptUrl(secondHtml);
  assert.notEqual(newApp, oldApp);
  const newModule = new URL("./markdown.js", `${restarted}${newApp}`).pathname;
  assert.equal(await (await fetch(`${restarted}${newModule}`)).text(), "// dependency-B");
  assert.equal(await (await fetch(`${restarted}${oldModule}`)).text(), "// dependency-A");
  assert.equal(await (await fetch(`${restarted}/sw.js`)).text(), "// sw-B");

  const head = await fetch(`${restarted}${newApp}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await fetch(`${restarted}${newApp.replace("app.js", "config.json")}`)).status, 404);
  assert.equal((await fetch(`${restarted}/assets/${"0".repeat(64)}/app.js`)).status, 404);
  assert.equal((await fetch(`${restarted}/assets/${"0".repeat(64)}/%2e%2e%2findex.html`)).status, 404);
  assert.equal((await fetch(`${restarted}/boot.js`)).status, 200);
  assert.equal((await fetch(`${restarted}/icon.svg`)).status, 200);
});

test("repeated releases keep only the current and two previous snapshots on disk", async (t) => {
  const webRoot = await writeWebRoot(t, WEB_FILES);
  const apps: string[] = [];
  for (let release = 0; release < 4; release += 1) {
    await writeFile(path.join(webRoot, "boot.js"), `// boot ${release}`);
    const { base, server } = await startWeb(t, webRoot);
    const app = scriptUrl(await (await fetch(base)).text());
    apps.push(app);
    await server.close();
    // Directory times determine publication order; space them apart without relying on filesystem timestamp precision.
    const at = new Date(Date.now() - (10 - release) * 60_000);
    await utimes(path.join(webRoot, ".web-assets", app.split("/")[2]!), at, at);
  }
  await writeFile(path.join(webRoot, "boot.js"), "// boot current");
  const { base } = await startWeb(t, webRoot);
  const current = scriptUrl(await (await fetch(base)).text());
  const kept = (await readdir(path.join(webRoot, ".web-assets"))).filter((name) => !name.startsWith("."));
  assert.deepEqual(kept.sort(), [current, apps[2]!, apps[3]!].map((url) => url.split("/")[2]!).sort());
  assert.equal((await fetch(`${base}${apps[0]}`)).status, 404);
  assert.equal((await fetch(`${base}${apps[1]}`)).status, 404);
  assert.equal((await fetch(`${base}${apps[2]}`)).status, 200);
  assert.equal((await fetch(`${base}${apps[3]}`)).status, 200);
});

test("storage failures for older versioned assets are not disguised as missing files", async (t) => {
  const webRoot = await writeWebRoot(t, WEB_FILES);
  const previous = await startWeb(t, webRoot);
  const appUrl = scriptUrl(await (await fetch(previous.base)).text());
  await previous.server.close();
  await writeFile(path.join(webRoot, "boot.js"), "// boot next");
  const { base } = await startWeb(t, webRoot);
  const snapshotFile = path.join(webRoot, ".web-assets", appUrl.split("/")[2]!, "app.js");
  await chmod(snapshotFile, 0);
  t.after(() => chmod(snapshotFile, 0o644).catch(() => {}));
  const denied = await fetch(`${base}${appUrl}`);
  assert.equal(denied.status, 500);
});

test("an incomplete frontend fails startup instead of being served or published", async (t) => {
  const webRoot = await writeWebRoot(t, WEB_FILES);
  await rm(path.join(webRoot, "sw.js"));
  const server = new RemoteWebSocketServer({
    token: "test-secret",
    services: emptyServices(new EmptyTransport()),
    webRoot,
  });
  t.after(() => server.close());
  await assert.rejects(server.listen(0), /Missing public asset: sw\.js/u);
  await assert.rejects(readdir(path.join(webRoot, ".web-assets")), { code: "ENOENT" });
});

for (const wsCompression of [true, false]) {
  test(`WebSocket compression ${wsCompression} negotiates and transfers large payloads`, { timeout: 5000 }, async (t) => {
    const services = emptyServices(new EmptyTransport());
    const name = "project-" + "x".repeat(20_000);
    services.projects.list = async () => [{ id: "projects/demo", rootId: "projects", name }];
    const server = new RemoteWebSocketServer({ token: "test-secret", services, webRoot: WEB_ROOT, wsCompression });
    const address = await server.listen(0);
    t.after(() => server.close());
    const cookie = await loginCookie(address);
    const socket = new WebSocket(`ws://${address.host}:${address.port}/ws`, { headers: { cookie } });
    t.after(() => socket.terminate());
    await once(socket, "open");
    assert.equal(socket.extensions.includes("permessage-deflate"), wsCompression);
    const result = await sendRequest(socket, { type: "projects.list", requestId: "list", padding: "x".repeat(5000) }) as { data: { projects: { name: string }[] } };
    assert.equal(result.data.projects[0]!.name, name);
  });
}

for (const reset of ["none", "invalid", "valid", "pong"] as const) {
  test(`heartbeat tolerates three unanswered probes and resets for ${reset}`, { timeout: 5000 }, async (t) => {
    const server = new RemoteWebSocketServer({ token: "test-secret", services: emptyServices(new EmptyTransport()),
      webRoot: WEB_ROOT, heartbeatIntervalMs: 60, heartbeatMaxMissed: 3 });
    const address = await server.listen(0);
    t.after(() => server.close());
    const cookie = await loginCookie(address);
    const socket = new WebSocket(`ws://${address.host}:${address.port}/ws`, { headers: { cookie }, autoPong: false });
    t.after(() => socket.terminate());
    let probes = 0;
    socket.on("ping", () => {
      probes++;
      if (reset === "invalid") socket.send('{"type":"unknown","requestId":"bad"}');
      if (probes === 3 && reset === "valid") socket.send('{"type":"connection.ping","requestId":"ok"}');
      if (probes === 3 && reset === "pong") socket.pong();
    });
    await once(socket, "open");
    await once(socket, "close");
    assert.equal(probes, reset === "valid" || reset === "pong" ? 6 : 3);
  });
}

test("delivery downloads enforce auth, methods, expiry and upstream error mapping", async (t) => {
  const { Readable } = await import("node:stream");
  const { SharedUploadError } = await import("../shared-upload/types.ts");
  const { localText } = await import("../shared/local-text.ts");
  const id = "11111111-1111-4111-8111-111111111111";
  let exists = true;
  let expires = Date.now() + 100000;
  let length = "5";
  let calls = 0;
  let error: Error | null = null;
  const server = new RemoteWebSocketServer({ token: "test-secret", services: emptyServices(new EmptyTransport()), webRoot: WEB_ROOT,
    findDelivery: () => exists ? { path: "/example/file", name: "报告.txt", status: "available", attachmentId: id, size: 5,
      expiresAtMs: expires, binding: { caller: "codex", projectId: "p", sessionId: "thread" } } : null,
    uploads: { async upload() { throw new Error("unused"); }, async getContent(binding) {
      calls++;
      assert.equal(binding.caller, "codex");
      if (error) throw error;
      const stream = Readable.from([Buffer.from("hello")]) as import("node:http").IncomingMessage;
      stream.headers = { "content-length": length }; return stream;
    } } });
  const address = await server.listen(0);
  t.after(() => server.close());
  const url = `http://${address.host}:${address.port}/deliveries/${id}`;
  assert.equal((await fetch(url)).status, 401);
  const cookie = await loginCookie(address);
  const headers = { cookie };
  assert.equal((await fetch(url, { headers: { ...headers, origin: "https://evil.example" } })).status, 403);
  assert.equal((await fetch(url, { method: "POST", headers })).status, 405);
  assert.equal((await fetch(url.replace(id, "bad"), { headers })).status, 404);
  expires = Date.now() - 1;
  assert.equal((await fetch(url, { headers })).status, 410);
  assert.equal(calls, 0);
  expires = Date.now() + 100000;
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(url, { method, headers });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), method === "GET" ? "hello" : "");
    assert.equal(response.headers.get("content-length"), "5");
    assert.equal(response.headers.get("content-type"), "application/octet-stream");
    assert.match(response.headers.get("content-disposition")!, /filename\*=UTF-8''%E6%8A%A5%E5%91%8A.txt/u);
    assert.match(response.headers.get("content-security-policy")!, /sandbox/u);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  length = "6";
  assert.equal((await fetch(url, { headers })).status, 502);
  for (const [status, code, expected] of [[404, "attachment_unavailable", 410], [404, "not_found", 503], [503, "upload_service_unavailable", 503], [500, "failure", 502]] as const) {
    error = new SharedUploadError(code, localText("upload.unavailable"), status);
    assert.equal((await fetch(url, { headers })).status, expected);
  }
  exists = false;
  assert.equal((await fetch(url, { headers })).status, 404);
});

test("server shutdown cancels a download waiting for the content service", async (t) => {
  let fetching = false;
  const server = new RemoteWebSocketServer({ token: "test-secret", services: emptyServices(new EmptyTransport()), webRoot: WEB_ROOT,
    findDelivery: () => ({ path: "/example/file", name: "file", status: "available", attachmentId: "id", size: 1,
      expiresAtMs: Date.now() + 100000, binding: { caller: "codex", projectId: "p", sessionId: "s" } }),
    uploads: { async upload() { throw new Error("unused"); }, async getContent(_binding, _id, signal) {
      fetching = true;
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error("stopping")), { once: true }));
    } } });
  const address = await server.listen(0);
  t.after(() => server.close());
  const cookie = await loginCookie(address);
  const response = fetch(`http://${address.host}:${address.port}/deliveries/11111111-1111-4111-8111-111111111111`, { headers: { cookie } });
  while (!fetching) await delay(5);
  await server.close();
  assert.equal((await response).status, 503);
});
