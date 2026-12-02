import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./app.js", import.meta.url), "utf8");
const connectSource = source.slice(
  source.indexOf("async function connect("),
  source.indexOf("function handleSocketMessage("),
);

function harness(fetch, search = "") {
  const sockets = [];
  const actions = [];
  const clearedNotices = [];
  const context = vm.createContext({
    t: (key) => ({
      "login.connecting": "正在连接主机……",
      "login.noResponse": "没有收到服务器响应。请求可能未到达服务器，或者连接在服务器响应前中断。请检查网络或代理设置后重试。",
      "login.required": "请登录。",
      "login.tokenInvalid": "访问令牌有误，请重新输入。",
      "login.unavailable": "登录服务暂时不可用。",
      "login.hostUnreachable": "现在无法连接主机。",
    })[key] ?? key,
    fetch,
    RECONNECT_DELAY_MS: 1200,
    CONNECTION_NOTICE_KEY: "connection",
    URL,
    URLSearchParams,
    location: {
      protocol: "https:",
      host: "example.com",
      origin: "https://example.com",
      search,
      replace: (href) => actions.push(["redirect", href]),
    },
    state: {
      generation: 0,
      hasAuthenticatedOnce: false,
      connecting: false,
      lastSessionRefreshAt: Date.now(),
      lastSocketActivityAt: Date.now(),
      reconnectTimer: null,
      reconnectAllowed: true,
      authenticated: false,
      socket: null,
    },
    elements: {
      tokenInput: { value: "credential" },
      loginStatus: { textContent: "" },
      connectButton: { disabled: false },
      appView: { hidden: true },
      approvalList: { replaceChildren() {} },
    },
    clearTimeout() {},
    setTimeout: () => 1,
    rejectPending() {},
    showLogin: () => actions.push(["login"]),
    showApp: () => actions.push(["app"]),
    setConnectionStatus() {},
    errorMessage: (error) => error.message,
    slashCommands: { load: async () => {}, close() {} },
    loadProjects: async () => actions.push(["projects"]),
    flushQueuedAttachments: async () => {},
    retryDeferredActionsForCurrentSession: async () => {},
    handleSocketMessage() {},
    renderSessionMetrics() {},
    hideThinking() {},
    clearSessionResumeTimer() {},
    updateControls() {},
    showNotice() {},
    clearNotice: (key) => clearedNotices.push(key),
    WebSocket: class {
      listeners = {};
      readyState = 1;
      static OPEN = 1;
      static CLOSING = 2;
      constructor(url) {
        this.url = url;
        sockets.push(this);
      }
      addEventListener(name, listener) { this.listeners[name] = listener; }
      close() {}
    },
  });
  context.setLoginStatus = (text) => { context.elements.loginStatus.textContent = text; };
  vm.runInContext(connectSource, context);
  return { context, sockets, actions, clearedNotices };
}

test("cookie login opens WebSocket without an auth frame", async () => {
  const requests = [];
  const { context, sockets, actions, clearedNotices } = harness(async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify({ authenticated: true }));
  });
  await context.connect("test-credential");
  assert.equal(requests[0].url, "/auth/login");
  assert.equal(JSON.parse(requests[0].options.body).token, "test-credential");
  assert.equal(context.elements.tokenInput.value, "");
  assert.equal(sockets.length, 1);
  await sockets[0].listeners.open();
  assert.equal(context.state.authenticated, true);
  assert.deepEqual(actions, [["app"], ["projects"]]);
  assert.deepEqual(clearedNotices, ["connection"]);
});

test("missing cookies prompt login and do not enter a reconnect loop", async () => {
  const { context, sockets, actions } = harness(async () => new Response(null, { status: 401 }));
  await context.connect();
  assert.equal(sockets.length, 0);
  assert.equal(context.state.reconnectAllowed, false);
  assert.deepEqual(actions, [["login"]]);
});

test("network failures report that the server did not respond", async () => {
  const { context, sockets } = harness(async () => {
    throw new TypeError("Failed to fetch");
  });
  await context.connect("test-credential");
  assert.equal(sockets.length, 0);
  assert.equal(
    context.elements.loginStatus.textContent,
    "没有收到服务器响应。请求可能未到达服务器，或者连接在服务器响应前中断。请检查网络或代理设置后重试。",
  );
});

test("successful login returns only to a same-origin viewer", async () => {
  for (const target of [
    "/view?path=%2Fprojects%2Fdemo%2Fnote.md",
    "https://attacker.example/view?path=note.md",
    "//attacker.example/view?path=note.md",
  ]) {
    const { context, actions } = harness(
      async () => new Response("{}"),
      `?${new URLSearchParams({ returnTo: target })}`,
    );
    await context.connect();
    assert.equal(
      actions.some(([action]) => action === "redirect"),
      target.startsWith("/view?"),
    );
  }
});

test("authenticated reconnect skips HTTP authentication until six-hour renewal is due", async () => {
  const calls = [];
  const h = harness(async (url) => { calls.push(url); return new Response("{}"); });
  h.context.state.hasAuthenticatedOnce = true;
  await h.context.connect();
  assert.equal(calls.length, 0);
  await h.sockets[0].listeners.open();
  assert.equal(calls.length, 0);
  h.context.state.lastSessionRefreshAt = Date.now() - 6 * 60 * 60_000;
  await h.context.refreshSession(h.context.state.generation);
  assert.deepEqual(calls, ["/auth/session"]);
});

test("a socket rejected before open checks for an expired login and stops retrying", async () => {
  const h = harness(async () => new Response(null, { status: 401 }));
  h.context.state.hasAuthenticatedOnce = true;
  await h.context.connect();
  await h.sockets[0].listeners.close();
  assert.equal(h.context.state.reconnectAllowed, false);
  assert.equal(h.context.state.hasAuthenticatedOnce, false);
  assert.deepEqual(h.actions, [["login"]]);
});

test("a late renewal 401 cannot log out a newer connection", async () => {
  let finish;
  const h = harness(() => new Promise((resolve) => { finish = resolve; }));
  h.context.state.lastSessionRefreshAt = 0;
  const pending = h.context.refreshSession(0);
  h.context.state.generation++;
  finish(new Response(null, { status: 401 }));
  await pending;
  assert.equal(h.context.state.reconnectAllowed, true);
  assert.deepEqual(h.actions, []);
});

test("foreground probes are deduplicated and a failed probe rebuilds the socket", async () => {
  const h = harness(async () => new Response("{}"));
  await h.context.connect();
  await h.sockets[0].listeners.open();
  h.context.elements.appView.hidden = false;
  h.context.state.lastSocketActivityAt = Date.now() - 5000;
  let fail;
  let probes = 0;
  h.context.request = (type, _fields, timeout) => {
    assert.equal(type, "connection.ping");
    assert.equal(timeout, 4000);
    probes++;
    return new Promise((_resolve, reject) => { fail = reject; });
  };
  const pending = h.context.recoverForegroundConnection();
  await h.context.recoverForegroundConnection();
  assert.equal(probes, 1);
  fail(new Error("timeout"));
  await pending;
  assert.equal(h.sockets.length, 2);
});

test("foreground recovery starts immediately and reuses a connection already in progress", async () => {
  const h = harness(async () => new Response("{}"));
  h.context.state.hasAuthenticatedOnce = true;
  h.context.elements.appView.hidden = false;
  await h.context.recoverForegroundConnection();
  await h.context.recoverForegroundConnection();
  assert.equal(h.sockets.length, 1);
});
