import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { TrashStore } from "../sessions/trash-store.ts";
import { MAX_TIMER_DELAY_MS } from "../workers/manager.ts";
import { checkCodexBinary, main, readFrameAncestors, readOfflineGraceMs, readWsCompression } from "./main.ts";

// Start the child from a source copy: the service publishes and prunes public/.web-assets when it begins
// listening, and must not touch the repository copy (which is the live service directory when deployed).
const REPO = path.resolve(import.meta.dirname, "../..");
const APP_COPY = await mkdtemp(path.join(tmpdir(), "codex-remote-main-app-"));
after(() => rm(APP_COPY, { recursive: true, force: true }));
for (const entry of ["package.json", "src", "public"]) {
  await cp(path.join(REPO, entry), path.join(APP_COPY, entry), {
    recursive: true,
    filter: (source) => path.basename(source) !== ".web-assets",
  });
}
await symlink(path.join(REPO, "node_modules"), path.join(APP_COPY, "node_modules"), "dir");
const MAIN_URL = pathToFileURL(path.join(APP_COPY, "src/server/main.ts")).href;

/**
 * Fake `codex app-server --stdio`: `hang` never answers initialize, while `ready` answers only initialize
 * and leaves all other requests unanswered. It exits when stdin ends, simulating a normal child shutdown.
 */
const FAKE_CODEX = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(process.env.FAKE_CODEX_PID_FILE, process.pid + "\\n");
const mode = process.env.FAKE_CODEX_MODE;
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (mode === "ready" && message.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: message.id, result: {
      userAgent: "fake", codexHome: "/fake", platformFamily: "unix", platformOs: "linux",
    } }) + "\\n");
  }
});
lines.on("close", () => process.exit(0));
`;

type Service = {
  child: ChildProcess;
  root: string;
  output: () => { stdout: string; stderr: string };
  exit: Promise<number | null>;
};

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  server.close();
  await once(server, "close");
  return address.port;
}

async function prepare(mode: "hang" | "ready"): Promise<{
  root: string;
  env: NodeJS.ProcessEnv;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "codex-remote-main-"));
  const projects = path.join(root, "projects");
  await mkdir(projects);
  await mkdir(path.join(root, "home"));
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ roots: [{ id: "projects", path: projects }] }));
  const fakeScript = path.join(root, "fake-codex.mjs");
  await writeFile(fakeScript, FAKE_CODEX);
  const fakeBinary = path.join(root, "codex");
  await writeFile(
    fakeBinary,
    `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`,
  );
  await chmod(fakeBinary, 0o755);
  return {
    root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: path.join(root, "home"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_DATA_HOME: path.join(root, "data"),
      CODEX_BIN: fakeBinary,
      CODEX_REMOTE_TOKEN: "t".repeat(40),
      CODEX_REMOTE_PORT: String(await freePort()),
      CODEX_REMOTE_PROJECTS_CONFIG: config,
      FAKE_CODEX_MODE: mode,
      FAKE_CODEX_PID_FILE: path.join(root, "fake-codex.pids"),
    },
  };
}

function startService(
  prepared: { root: string; env: NodeJS.ProcessEnv },
  options: { startupTimeoutMs: number; stopSignalGraceMs: number },
): Service {
  const source = `import { main } from ${JSON.stringify(MAIN_URL)};\n` +
    `const code = await main({ ...${JSON.stringify(options)}, cliCheckWait: async () => {} });\n` +
    `if (typeof code === "number") process.exitCode = code;\n`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    cwd: prepared.root,
    env: prepared.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exit = once(child, "exit").then(([code]) => code as number | null);
  return { child, root: prepared.root, output: () => ({ stdout, stderr }), exit };
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`等待超时：${what}`);
}

async function fakePids(root: string): Promise<number[]> {
  const source = await readFile(path.join(root, "fake-codex.pids"), "utf8").catch(() => "");
  return source.split("\n").filter(Boolean).map(Number);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function directoryPid(service: Service): Promise<number> {
  await waitFor(async () => (await fakePids(service.root)).length > 0, "目录子进程启动");
  const [pid] = await fakePids(service.root);
  assert.ok(pid);
  return pid;
}

async function waitForReady(service: Service): Promise<void> {
  await waitFor(() => service.output().stdout.includes("is listening"), "服务开始监听");
}

/** Wait for the service to exit, record surviving directory children, then force-clean test leftovers. */
async function finish(
  service: Service,
  inspect?: () => Promise<void>,
): Promise<{ code: number | null; leftovers: number[] }> {
  try {
    const code = await Promise.race([
      service.exit,
      delay(15_000, undefined, { ref: false }).then(() => "timeout" as const),
    ]);
    assert.notEqual(code, "timeout", `进程没有退出：${JSON.stringify(service.output())}`);
    const leftovers = (await fakePids(service.root)).filter(alive);
    await inspect?.();
    return { code: code as number | null, leftovers };
  } finally {
    if (service.child.exitCode === null) service.child.kill("SIGKILL");
    for (const pid of await fakePids(service.root)) {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
    await rm(service.root, { recursive: true, force: true });
  }
}

test("executable checks retry missing, non-executable and directory paths with diagnostic logs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-cli-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nonExecutable = path.join(root, "not-executable");
  await writeFile(nonExecutable, "data", { mode: 0o600 });
  for (const [binary, reason] of [
    [path.join(root, "missing"), /ENOENT/u],
    [nonExecutable, /EACCES/u],
    [root, /Not a regular file/u],
  ] as const) {
    const warnings: string[] = [];
    let waits = 0;
    assert.equal(await checkCodexBinary(binary, {
      wait: async () => { waits++; }, warn: (message) => warnings.push(message),
    }), false);
    assert.equal(waits, 2);
    assert.equal(warnings.length, 4);
    for (let index = 0; index < 3; index++) {
      assert.ok(warnings[index]!.includes(`${index + 1}/3`));
      assert.ok(warnings[index]!.includes(binary));
      assert.match(warnings[index]!, reason);
    }
    assert.match(warnings[3]!, /exit code 0.*repeated restarts/u);
  }
});

test("command lookup searches PATH in order and skips unusable candidates", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-cli-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const blocked = path.join(root, "blocked");
  const ready = path.join(root, "ready");
  await mkdir(blocked);
  await mkdir(ready);
  await writeFile(path.join(blocked, "codex"), "data", { mode: 0o600 });
  await writeFile(path.join(ready, "codex"), "#!/bin/sh\n", { mode: 0o700 });
  const warnings: string[] = [];
  assert.equal(await checkCodexBinary("codex", {
    searchPath: [path.join(root, "missing"), blocked, ready].join(path.delimiter),
    wait: async () => { assert.fail("An available command does not need retries"); },
    warn: (message) => warnings.push(message),
  }), true);
  assert.deepEqual(warnings, []);
});

test("a CLI restored during the retry window is accepted", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-cli-restore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = path.join(root, "codex");
  let waits = 0;
  assert.equal(await checkCodexBinary(binary, {
    wait: async () => { waits++; await writeFile(binary, "#!/bin/sh\n", { mode: 0o700 }); },
    warn: () => {},
  }), true);
  assert.equal(waits, 1);
});

for (const kind of ["missing", "non-executable", "directory", "PATH"] as const) {
  test(`an unavailable Codex CLI (${kind}) exits 0 before opening state or listening`, async () => {
    const prepared = await prepare("ready");
    let expected: RegExp;
    if (kind === "PATH") {
      delete prepared.env.CODEX_BIN;
      prepared.env.PATH = path.join(prepared.root, "empty-path");
      expected = /not found in PATH/u;
    } else if (kind === "directory") {
      prepared.env.CODEX_BIN = prepared.root;
      expected = /Not a regular file/u;
    } else {
      prepared.env.CODEX_BIN = path.join(prepared.root, "unavailable-codex");
      if (kind === "non-executable") await writeFile(prepared.env.CODEX_BIN, "data", { mode: 0o600 });
      expected = kind === "missing" ? /ENOENT/u : /EACCES/u;
    }
    const service = startService(prepared, { startupTimeoutMs: 10_000, stopSignalGraceMs: 50 });
    const { code, leftovers } = await finish(service, async () => {
      assert.deepEqual(await fakePids(prepared.root), []);
      await assert.rejects(lstat(path.join(prepared.root, "state")), { code: "ENOENT" });
    });
    assert.equal(code, 0);
    assert.deepEqual(leftovers, []);
    assert.equal((service.output().stderr.match(/Codex CLI check/gu) ?? []).length, 3);
    assert.match(service.output().stderr, expected);
    assert.ok(service.output().stderr.includes(prepared.env.CODEX_BIN ?? 'CODEX_BIN="codex"'));
    assert.match(service.output().stderr, /exit code 0.*repeated restarts/u);
    assert.doesNotMatch(service.output().stdout, /is listening/u);
  });
}

test("a stop signal during executable retries cancels startup and removes its signal handlers", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-cli-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.CODEX_REMOTE_TOKEN = "t".repeat(40);
  delete process.env.CODEX_REMOTE_WS_COMPRESSION;
  delete process.env.CODEX_REMOTE_FRAME_ANCESTORS;
  delete process.env.CODEX_REMOTE_PORT;
  process.env.CODEX_BIN = path.join(root, "missing-codex");
  const signals = new EventEmitter();
  let waits = 0;
  const code = await main({
    signals, startupTimeoutMs: 10_000, stopSignalGraceMs: 0,
    cliCheckWait: () => {
      waits++;
      signals.emit("SIGTERM");
      return new Promise(() => {});
    },
  });
  assert.equal(code, 0);
  assert.equal(waits, 1);
  assert.equal(signals.listenerCount("SIGINT"), 0);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

test("an initialize that never answers ends startup with a failure", async () => {
  const service = startService(await prepare("hang"), {
    startupTimeoutMs: 300,
    stopSignalGraceMs: 50,
  });
  await directoryPid(service);
  const { code, leftovers } = await finish(service);
  assert.equal(code, 1);
  assert.match(service.output().stderr, /Startup was not ready after/);
  assert.doesNotMatch(service.output().stdout, /is listening/);
  assert.deepEqual(leftovers, [], "半成品目录子进程已被清理");
});

test("a stop signal during startup ends the half-started service successfully", async () => {
  const service = startService(await prepare("hang"), {
    startupTimeoutMs: 60_000,
    stopSignalGraceMs: 50,
  });
  await directoryPid(service);
  service.child.kill("SIGTERM");
  const { code, leftovers } = await finish(service);
  assert.equal(code, 0);
  assert.match(service.output().stdout, /A stop signal arrived during startup/);
  assert.deepEqual(leftovers, []);
});

test("startup cleanup that never finishes is bounded and stays resumable", async () => {
  const prepared = await prepare("ready");
  const trash = await TrashStore.open(path.join(prepared.root, "state", "codex-remote", "trash.json"));
  await trash.put({
    threadId: "thread-stuck",
    projectId: "projects",
    deletedAt: 1,
    origin: "archived",
    state: "deleting",
  });
  const service = startService(prepared, { startupTimeoutMs: 400, stopSignalGraceMs: 50 });
  await directoryPid(service);
  let reopened: TrashStore | null = null;
  const { code, leftovers } = await finish(service, async () => {
    reopened = await TrashStore.open(
      path.join(prepared.root, "state", "codex-remote", "trash.json"),
    );
  });
  assert.equal(code, 1);
  assert.match(service.output().stderr, /Startup was not ready after/);
  assert.deepEqual(leftovers, []);
  assert.equal(
    (reopened as TrashStore | null)?.get("thread-stuck")?.state,
    "deleting",
    "删除凭据留给下次启动续做",
  );
});

test("a planned stop after ready exits successfully", async () => {
  const service = startService(await prepare("ready"), {
    startupTimeoutMs: 10_000,
    stopSignalGraceMs: 50,
  });
  await waitForReady(service);
  await directoryPid(service);
  service.child.kill("SIGTERM");
  const { code, leftovers } = await finish(service);
  assert.equal(code, 0);
  assert.deepEqual(leftovers, []);
  assert.doesNotMatch(service.output().stderr, /has ended/);
});

test("Node handling the stop signal first keeps a planned stop successful", async () => {
  const service = startService(await prepare("ready"), {
    startupTimeoutMs: 10_000,
    stopSignalGraceMs: 50,
  });
  await waitForReady(service);
  const pid = await directoryPid(service);
  // The supervisor signals the whole group: Node receives it first, then the directory child exits on its own.
  service.child.kill("SIGTERM");
  process.kill(pid, "SIGTERM");
  assert.equal((await finish(service)).code, 0);
  assert.doesNotMatch(service.output().stderr, /has ended/);
});

test("the directory child exiting before Node sees the signal is still a planned stop", async () => {
  const service = startService(await prepare("ready"), {
    startupTimeoutMs: 10_000,
    stopSignalGraceMs: 3_000,
  });
  await waitForReady(service);
  const pid = await directoryPid(service);
  // The child dies and is reaped by Node before Node receives its own stop signal.
  process.kill(pid, "SIGTERM");
  await waitFor(() => !alive(pid), "目录子进程被回收");
  service.child.kill("SIGTERM");
  assert.equal((await finish(service)).code, 0);
  assert.doesNotMatch(service.output().stderr, /has ended/);
});

test("an unexpected directory exit without a stop signal is still a failure", async () => {
  const service = startService(await prepare("ready"), {
    startupTimeoutMs: 10_000,
    stopSignalGraceMs: 100,
  });
  await waitForReady(service);
  const pid = await directoryPid(service);
  process.kill(pid, "SIGKILL");
  assert.equal((await finish(service)).code, 1);
  assert.match(service.output().stderr, /codex app-server has ended/);
});

test("main applies frame ancestors from the environment", async () => {
  const prepared = await prepare("ready");
  prepared.env.CODEX_REMOTE_FRAME_ANCESTORS = "https://shell.example.com:9443";
  const service = startService(prepared, { startupTimeoutMs: 10_000, stopSignalGraceMs: 50 });
  try {
    await waitForReady(service);
    const response = await fetch(`http://127.0.0.1:${prepared.env.CODEX_REMOTE_PORT}/`);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("content-security-policy")!.split("; ").includes("frame-ancestors https://shell.example.com:9443"));
  } finally {
    service.child.kill("SIGTERM");
    const { code, leftovers } = await finish(service);
    assert.equal(code, 0);
    assert.deepEqual(leftovers, []);
  }
});

test("invalid frame ancestors fail before opening state or starting app-server", async () => {
  const prepared = await prepare("ready");
  prepared.env.CODEX_REMOTE_FRAME_ANCESTORS = "https://*.example.com";
  const service = startService(prepared, { startupTimeoutMs: 10_000, stopSignalGraceMs: 50 });
  const { code, leftovers } = await finish(service, async () => {
    assert.deepEqual(await fakePids(prepared.root), []);
    await assert.rejects(readFile(path.join(prepared.root, "state", "codex-remote", "trash.json")), { code: "ENOENT" });
  });
  assert.equal(code, 1);
  assert.match(service.output().stderr, /CODEX_REMOTE_FRAME_ANCESTORS/u);
  assert.deepEqual(leftovers, []);
  assert.doesNotMatch(service.output().stdout, /is listening/);
});

test("the offline grace accepts exactly the range a Node timer can hold", () => {
  assert.equal(readOfflineGraceMs(undefined), undefined);
  assert.equal(readOfflineGraceMs("  "), undefined);
  assert.equal(readOfflineGraceMs("0"), 0);
  assert.equal(readOfflineGraceMs("10000"), 10_000);
  assert.equal(readOfflineGraceMs(String(MAX_TIMER_DELAY_MS)), MAX_TIMER_DELAY_MS);
  for (const source of [
    String(MAX_TIMER_DELAY_MS + 1),
    "2592000000",
    "9007199254740993",
    "1e21",
    "-1",
    "1.5",
    "Infinity",
    "abc",
  ]) {
    assert.throws(
      () => readOfflineGraceMs(source),
      new RegExp(`CODEX_REMOTE_OFFLINE_GRACE_MS must be an integer number of milliseconds from 0 to ${MAX_TIMER_DELAY_MS}`),
      source,
    );
  }
});

test("an offline grace beyond the timer limit fails startup with the allowed range", async () => {
  const prepared = await prepare("ready");
  prepared.env.CODEX_REMOTE_OFFLINE_GRACE_MS = "2592000000";
  const service = startService(prepared, { startupTimeoutMs: 10_000, stopSignalGraceMs: 50 });
  const { code, leftovers } = await finish(service);
  assert.equal(code, 1);
  assert.match(service.output().stderr, /CODEX_REMOTE_OFFLINE_GRACE_MS must be an integer number of milliseconds from 0 to 2147483647/);
  assert.doesNotMatch(service.output().stderr, /TimeoutOverflowWarning/);
  assert.doesNotMatch(service.output().stdout, /is listening/);
  assert.deepEqual(leftovers, [], "目录子进程已被清理");
});


test("WebSocket compression defaults on and validates explicit boolean values", () => {
  assert.equal(readWsCompression(undefined), true);
  for (const source of ["1", "true", "on", " TRUE "]) assert.equal(readWsCompression(source), true);
  for (const source of ["0", "false", "off", " OFF "]) assert.equal(readWsCompression(source), false);
  for (const source of ["", "yes", "2"]) assert.throws(() => readWsCompression(source), /CODEX_REMOTE_WS_COMPRESSION/u);
});

test("frame ancestors default to none and normalize a comma-separated origin list", () => {
  for (const source of [undefined, "", "   "]) assert.deepEqual(readFrameAncestors(source), []);
  assert.deepEqual(readFrameAncestors("https://shell.example.com:9443"), ["https://shell.example.com:9443"]);
  assert.deepEqual(readFrameAncestors("https://SHELL.example.com:443, http://localhost:8080,https://shell.example.com"), [
    "https://shell.example.com", "http://localhost:8080",
  ]);
  assert.deepEqual(readFrameAncestors("https://[::1]:9443"), ["https://[::1]:9443"]);
});

test("frame ancestors reject broad sources, non-origins and policy injection", () => {
  for (const source of [
    "*", "https://*.example.com", "https://%2a.example.com", "'self'", "'none'", "https:",
    "ftp://example.com", "//example.com", "null", "data:text/html,hello", "https://",
    "https://shell.example.com/", "https://shell.example.com/path", "https://shell.example.com?x=1",
    "https://shell.example.com#part", "https://user:pass@shell.example.com", "https://@shell.example.com",
    "https://shell.example.com;script-src https://evil.example.com", "https://shell.example.com;",
    "https://shell.example.com https://other.example.com", "https://shell.exa\nmple.com",
    "https://shell.example.com\u0000", "https://shell.example.com\u001b",
    "https://shell.example.com\\path", "https://shell.example.com:99999",
    "https://shell.example.com,", ",https://shell.example.com", "https://shell.example.com,,https://other.example.com",
  ]) assert.throws(() => readFrameAncestors(source), /CODEX_REMOTE_FRAME_ANCESTORS/u, source);
});
