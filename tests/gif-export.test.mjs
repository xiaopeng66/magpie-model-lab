import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { basename, dirname, join } from "node:path";
import { writeFileSync } from "node:fs";
import fs, { access, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { appendCaptureFrame, GIFExports } from "../lib/gif-export.mjs";
import { stopEdgeProfile } from "../lib/edge-process.mjs";
import { temporary } from "./helpers.mjs";

const animation = `<!doctype html><html><head><style>@keyframes move { from { transform: translateX(0); } to { transform: translateX(70px); } } #dot { width:24px;height:24px;border-radius:50%;background:#e63;animation:move .7s linear infinite alternate; }</style></head><body><div id="dot"></div></body></html>`;

test('GIF progress elapsed time cannot become negative when the clock moves back during preparation', async context => {
  const gifs = new GIFExports({ root: join(await temporary(context), 'gifs') });
  await gifs.init();
  const original = Date.now, durations = [];
  gifs.sweep = async () => { Date.now = () => original() - 86400000; throw Error('fixture preparation stopped'); };
  try {
    await assert.rejects(gifs.generate(animation, { onProgress: value => durations.push(value.elapsedMs) }), /fixture preparation stopped/);
  } finally { Date.now = original; await gifs.close(); }
  assert.equal(durations.length, 2);
  assert.ok(durations[1] >= durations[0] && durations[0] >= 0, durations.join(', '));
});

test("capture stops at the cumulative PNG budget without retaining the over-budget frame", () => {
  const frames = [], first = Buffer.alloc(4), second = Buffer.alloc(5), overflow = Buffer.alloc(1);
  let bytes = appendCaptureFrame(frames, first, 0, 0, 9);
  bytes = appendCaptureFrame(frames, second, 40, bytes, 9);
  assert.equal(bytes, 9); assert.equal(frames.length, 2);
  assert.throws(() => appendCaptureFrame(frames, overflow, 80, bytes, 9), /超过 128 MiB/);
  assert.equal(frames.length, 2, "A rejected capture is not appended to the retained PNG buffers");
});

test("a timed-out screenshot abandons its browser queue without sending more commands", async () => {
  const { captureScreenshot } = await import("../lib/gif-export.mjs");
  assert.equal(typeof captureScreenshot, "function");
  const calls = [], client = { send: async (method, params, sessionId, timeoutMs) => {
    calls.push({ method, params, sessionId, timeoutMs });
    if (calls.length === 1) { const error = new Error("GIF 浏览器命令超时"); error.code = "CDP_TIMEOUT"; throw error; }
    return { data: "encoded" };
  } };
  await assert.rejects(captureScreenshot(client, { format: "png", fromSurface: true }, "session"), error => error.code === "CDP_TIMEOUT");
  assert.equal(calls.length, 1, "An unanswered command may still be running in Edge");
  assert.equal(calls[0].params.fromSurface, true);
});

test("a persistent screenshot timeout rejects after one bounded capture attempt per browser", async () => {
  const { captureScreenshot } = await import("../lib/gif-export.mjs"); let attempts = 0;
  const client = { send: async method => { if (method === "Page.bringToFront") return {}; attempts++; const error = new Error("lost screenshot response"); error.code = "CDP_TIMEOUT"; throw error; } };
  await assert.rejects(captureScreenshot(client, { format: "png", fromSurface: true }, "session"), /lost screenshot/);
  assert.equal(attempts, 1);
});

test("a timed-out CDP connection rejects later commands without queuing them in Edge", async () => {
  const { DevTools } = await import("../lib/gif-export.mjs");
  const sent = [], client = new DevTools({ readyState: WebSocket.OPEN, send(message) { sent.push(JSON.parse(message).method); }, close() {} });
  await assert.rejects(client.send("Page.captureScreenshot", {}, "session", 20), error => error.code === "CDP_TIMEOUT");
  await assert.rejects(client.send("Page.bringToFront", {}, "session", 20), error => error.code === "CDP_TIMEOUT");
  assert.deepEqual(sent, ["Page.captureScreenshot"]);
});

for (const stage of ['closing', 'closed', 'during send']) test(`GIF connection loss before the close event releases all commands: ${stage}`, async () => {
  const { DevTools } = await import('../lib/gif-export.mjs');
  const socket = { readyState: WebSocket.OPEN, send() {} }, client = new DevTools(socket);
  const first = client.send('Page.bringToFront', {}, undefined, 200);
  if (stage === 'during send') socket.send = () => { socket.readyState = WebSocket.CLOSED; throw Error('socket closed'); };
  else socket.readyState = stage === 'closed' ? WebSocket.CLOSED : WebSocket.CLOSING;
  const second = client.send('Page.captureScreenshot', {}, undefined, 200);
  const left = client.pending.size;
  const results = await Promise.allSettled([first, second]);
  assert.equal(left, 0);
  assert.equal(results[0].reason.code, 'CDP_CONNECTION');
  assert.equal(results[1].reason, results[0].reason);
  await assert.rejects(client.send('Browser.close'), error => error === results[0].reason);
});

test('an isolated GIF send error keeps the open connection and later abort reason', async () => {
  const { DevTools } = await import('../lib/gif-export.mjs');
  const socket = { readyState: WebSocket.OPEN, send() {} }, client = new DevTools(socket);
  const first = client.send('Page.bringToFront', {}, undefined, 200);
  socket.send = () => { throw Error('isolated failure'); };
  await assert.rejects(client.send('Page.captureScreenshot'), /isolated failure/);
  assert.equal(client.pending.size, 1);
  const reason = Error('aborted'); client.fail(reason);
  await assert.rejects(first, error => error === reason);
  socket.readyState = WebSocket.CLOSED;
  await assert.rejects(client.send('Browser.close'), error => error === reason);
});

test("unanswered browser commands time out and release their pending promise", { timeout: 1000 }, async () => {
  const { DevTools } = await import("../lib/gif-export.mjs");
  const client = new DevTools({ readyState: WebSocket.OPEN, send() {} });
  await assert.rejects(client.send("Page.captureScreenshot", {}, "session", 20), error => error.code === "CDP_TIMEOUT" && error.message.includes("Page.captureScreenshot"));
  assert.equal(client.pending.size, 0);
});

test("cancelling while the browser debug socket is connecting closes it immediately", { timeout: 2000 }, async () => {
  const { DevTools } = await import("../lib/gif-export.mjs"), original = globalThis.WebSocket;
  const abort = new AbortController(); let closed = false;
  globalThis.WebSocket = class extends EventTarget { constructor() { super(); queueMicrotask(() => abort.abort()); } close() { closed = true; } };
  try { await assert.rejects(DevTools.connect("ws://127.0.0.1/fixture", { signal: abort.signal }), { name: "AbortError" }); assert.equal(closed, true); }
  finally { globalThis.WebSocket = original; }
});

for (const scenario of ['recovered', 'persistent', 'cancelled', 'exited']) test(`Edge handshake stays bounded when ${scenario}`, { timeout: 2000 }, async () => {
  const { DevTools } = await import('../lib/gif-export.mjs'), original = globalThis.WebSocket;
  const controller = new AbortController(), events = [];
  let opened = 0, closed = 0;
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super(); opened++;
      queueMicrotask(() => this.dispatchEvent(new Event(opened === 2 && scenario === 'recovered' ? 'open' : 'error')));
    }
    close() { closed++; }
  };
  try {
    const connecting = DevTools.connect('ws://127.0.0.1/fixture', {
      signal: controller.signal, exited: () => scenario === 'exited',
      report: value => { events.push(value); if (scenario === 'cancelled') controller.abort(); },
    });
    if (scenario === 'recovered') (await connecting).close();
    else await assert.rejects(connecting, scenario === 'cancelled' ? { name: 'AbortError' } : { code: 'CDP_CONNECTION' });
    assert.equal(opened, ['cancelled', 'exited'].includes(scenario) ? 1 : 2);
    assert.equal(closed, opened);
    assert.equal(events.filter(value => value.event === 'handshake-retry').length, scenario === 'exited' ? 0 : 1);
    assert.doesNotMatch(JSON.stringify(events), /fixture|127\.0\.0\.1/);
  } finally { globalThis.WebSocket = original; }
});

for (const scenario of [
  { name: "timeout", failure: { killed: true, signal: "SIGTERM" }, calls: 2 },
  { name: "interrupted check", failure: { code: 1 }, calls: 2 },
  { name: "persistent failure", failure: { code: 1 }, calls: 2, persistent: true },
  { name: "missing helper", failure: { code: "ENOENT" }, calls: 1, persistent: true },
]) test(`Edge exit confirmation stays scoped and bounded on ${scenario.name}`, async context => {
  const root = await temporary(context), profile = join(root, "profile with spaces"), executable = join(root, "msedge.exe");
  const calls = [];
  context.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls.push({ command, args, options });
    const failed = scenario.persistent || calls.length === 1;
    callback(failed ? Object.assign(new Error("private helper output"), scenario.failure) : null);
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  const stopped = stopEdgeProfile(executable, profile);
  if (scenario.persistent) await assert.rejects(stopped, { code: "EDGE_CLEANUP", message: /^无法确认 GIF 渲染浏览器已退出，已保留临时目录$/ });
  else await stopped;
  assert.equal(calls.length, scenario.calls);
  for (const { command, args, options } of calls) {
    assert.equal(command, calls[0].command);
    assert.deepEqual(args, calls[0].args);
    assert.equal(options.env.MAGPIE_MODEL_LAB_EDGE_PROFILE, profile);
    assert.equal(options.env.MAGPIE_MODEL_LAB_EDGE_EXECUTABLE, executable);
    assert.ok(options.timeout > 0);
  }
  assert.ok(calls.reduce((sum, call) => sum + call.options.timeout, 0) <= 10000);
});

for (const stuck of [false, true]) test(`Edge exit checks ${stuck ? 'reject unsignaled handles' : 'wait for exit signals across relaunches and reused PIDs'}`, { timeout: 15000 }, async context => {
  if (process.platform !== 'win32') { context.skip('Windows PowerShell required'); return; }
  const root = await temporary(context), invocations = [], execute = childProcess.execFile;
  const fixture = String.raw`
$script:scan = 0
$started = [datetime]::Now
function Get-CimInstance {
  $script:scan++
  Write-Host "scan $script:scan"
  foreach ($suffix in @('', '-other')) {
    [pscustomobject]@{ ProcessId = 41; CreationDate = $started; ExecutablePath = $edgeExecutablePath; CommandLine = '--user-data-dir="' + $edgeProfilePath + $suffix + '"' }
  }
}
function Get-Process {
  param($Id)
  $birth = if ($script:scan -eq 3) { $started.AddMinutes(1) } else { $started }
  [pscustomobject]@{ Id = $Id; Path = $edgeExecutablePath; StartTime = $birth; HasExited = $script:scan -notin 2,3 } |
    Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { $script:scan -eq 1 -or ($script:scan -ge 5 -and $env:FIXTURE_STUCK -eq 'no') } -PassThru |
    Add-Member -MemberType ScriptMethod -Name Dispose -Value {} -PassThru
}
function Stop-Process { param($InputObject) Write-Host "stop $($InputObject.Id)" }
function Start-Sleep {}
`;
  context.mock.method(childProcess, 'execFile', (command, args, options, callback) => {
    assert.equal(args.at(-2), '-Command');
    const env = { ...options.env, FIXTURE_STUCK: stuck ? 'yes' : 'no' };
    return execute(command, [...args.slice(0, -1), fixture + args.at(-1)], { ...options, env }, (error, output) => {
      invocations.push(output.trim().split(/\r?\n/));
      callback(error);
    });
  });
  context.after(() => context.mock.restoreAll());
  const stopping = stopEdgeProfile(join(root, 'msedge.exe'), join(root, 'profile with spaces'));
  if (stuck) {
    await assert.rejects(stopping, { code: 'EDGE_CLEANUP' });
    assert.equal(invocations.length, 2);
    for (const lines of invocations) assert.deepEqual(lines.filter(line => line.startsWith('stop')), ['stop 41']);
  } else {
    await stopping;
    assert.deepEqual(invocations, [['scan 1', 'scan 2', 'stop 41', 'scan 3', 'scan 4', 'scan 5', 'scan 6']]);
  }
});

test("one GIF task deadline cancels browser startup and releases its profile", { timeout: 15000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }), original = globalThis.setTimeout;
  let expire, connected = false;
  t.mock.method(globalThis, "setTimeout", (callback, milliseconds, ...args) => {
    if (milliseconds === 60000) expire = callback;
    return original(callback, milliseconds, ...args);
  });
  try {
    await assert.rejects(gifs.generate(animation, { onProgress: ({ stage }) => {
      if (stage === 'browser-connect' && !connected) { connected = true; expire(); }
    } }), error => error.status === 504 && /60 秒/.test(error.message));
    assert.equal(connected, true);
    assert.equal(gifs.generating, false);
    assert.deepEqual((await readdir(gifs.session)).filter(name => name !== ".magpie-gif-session.json"), []);
  } finally { t.mock.restoreAll(); await gifs.close(); }
});

for (const persistent of [false, true]) test(persistent
  ? "a missing Edge debug port stops after two isolated browsers and cleans both profiles"
  : "a missing Edge debug port retries once in a fresh browser and captures real pixels", { timeout: 45000 }, async context => {
  if (process.platform !== "win32") { context.skip("Windows Edge required"); return; }
  const dir = await temporary(context), gifs = new GIFExports({ root: join(dir, "gifs") });
  const originalSpawn = childProcess.spawn, originalTimeout = globalThis.setTimeout, starts = [], profiles = [];
  let missingPort = false;
  context.mock.method(childProcess, "spawn", (command, args, options) => {
    const profile = args.find(arg => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
    if (basename(command) !== "msedge.exe" || !profile?.startsWith(gifs.session)) return originalSpawn(command, args, options);
    profiles.push({ profile, temp: options.env?.TEMP, tmp: options.env?.TMP, tmpdir: options.env?.TMPDIR });
    missingPort = persistent || profiles.length === 1;
    if (!missingPort) return originalSpawn(command, args, options);
    const launcher = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null });
    queueMicrotask(() => launcher.emit("close", 0));
    return launcher;
  });
  context.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (missingPort && delay === 100) return originalTimeout(callback, 0, ...args);
    return originalTimeout(callback, delay, ...args);
  });
  try {
    const rendering = gifs.generate('<body style="margin:0;background:blue"></body>', {
      width: 180, height: 100, durationMs: 500, fps: 4,
      onProgress: value => { if (value.stage === "browser-start") starts.push(value.attempt); },
    });
    if (persistent) await assert.rejects(rendering, { status: 502, message: /渲染连接未启动.*临时目录/ });
    else {
      const gif = await gifs.read((await rendering).id), frames = imageFrames(gif);
      assert.equal(frames.length, 2);
      const [red, green, blue] = pixelColor(gif, frames[0], 0);
      assert.ok(red < 40 && green < 40 && blue > 200);
    }
    assert.deepEqual(starts, [1, 2]);
    assert.equal(new Set(profiles.map(item => item.profile)).size, 2);
    for (const { profile, temp, tmp, tmpdir } of profiles) assert.deepEqual([temp, tmp, tmpdir], [profile, profile, profile]);
    assert.equal(gifs.generating, false);
    assert.deepEqual((await readdir(gifs.session, { withFileTypes: true })).filter(entry => entry.isDirectory()), []);
  } finally { context.mock.restoreAll(); await gifs.close(); }
});

for (const scenario of ['handoff', 'blocked twice', 'blocked after timeout', 'timeout after blocked']) test(`Edge endpoint recovery: ${scenario}`, { timeout: 10000 }, async context => {
  if (process.platform !== 'win32') { context.skip('Windows Edge required'); return; }
  const { DevTools } = await import('../lib/gif-export.mjs');
  const dir = await temporary(context), gifs = new GIFExports({ root: join(dir, 'gifs') });
  const starts = [], handshakes = [], stopped = [], controller = new AbortController();
  const endpoint = port => `${port}\n/devtools/browser/${randomUUID()}`;
  const ports = { handoff: [53001], 'blocked twice': [10080, 6667], 'blocked after timeout': [53001, 10080, 53002], 'timeout after blocked': [6667, 53001, 53002] }[scenario];
  context.mock.method(childProcess, 'spawn', (command, args) => {
    const profile = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
    assert.equal(basename(command), 'msedge.exe');
    assert.ok(profile.startsWith(gifs.session));
    writeFileSync(join(profile, 'DevToolsActivePort'), endpoint(ports[starts.length] ?? 53003));
    starts.push(profile);
    const launcher = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null });
    queueMicrotask(() => launcher.emit('close', 0));
    return launcher;
  });
  context.mock.method(childProcess, 'execFile', (command, args, options, done) => {
    stopped.push(options.env.MAGPIE_MODEL_LAB_EDGE_PROFILE); done(null);
  });
  context.mock.method(DevTools, 'handshake', async url => {
    const port = Number(new URL(url).port); handshakes.push(port);
    if (port === 53002) { controller.abort(); throw controller.signal.reason; }
    if (scenario === 'handoff') writeFileSync(join(starts.at(-1), 'DevToolsActivePort'), endpoint(53002));
    throw Object.assign(new Error('synthetic connection'), { code: port === 53001 && scenario !== 'handoff' ? 'CDP_TIMEOUT' : 'CDP_CONNECTION' });
  });
  try {
    const rendering = gifs.generate(animation, { signal: controller.signal });
    if (scenario === 'blocked twice') await assert.rejects(rendering, { status: 502, message: /端口/ });
    else await assert.rejects(rendering, { status: 409, message: /取消/ });
    assert.deepEqual(handshakes, scenario === 'handoff' ? [53001, 53002] : ports);
    assert.equal(new Set(starts).size, ports.length); assert.deepEqual(stopped, starts);
    assert.equal(gifs.generating, false);
    assert.deepEqual((await readdir(gifs.session, { withFileTypes: true })).filter(entry => entry.isDirectory()), []);
  } finally { context.mock.restoreAll(); await gifs.close(); }
});

test("a lost screenshot response recovers with real Edge viewport pixels and allows a later export", { timeout: 45000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const NativeWebSocket = globalThis.WebSocket; let dropped = false;
  globalThis.WebSocket = class extends NativeWebSocket {
    send(message) { const request = JSON.parse(message); if (!dropped && request.method === "Page.captureScreenshot") { dropped = true; return; } return super.send(message); }
  };
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") });
  try {
    const html = '<body style="margin:0;background:blue"></body>', started = Date.now();
    const result = await gifs.generate(html, { width: 180, height: 100, durationMs: 500, fps: 4 });
    const gif = await gifs.read(result.id); assert.equal(imageFrames(gif).length, 2);
    const [red, green, blue] = pixelColor(gif, imageFrames(gif)[0], 0);
    assert.ok(red < 40 && green < 40 && blue > 200, `Recovered screenshot must contain the blue page: ${red},${green},${blue}`);
    assert.ok(Date.now() - started < 20000, "One lost frame response must not wait for the 60-second job deadline");
    globalThis.WebSocket = NativeWebSocket;
    const retry = await gifs.generate(html, { width: 180, height: 100, durationMs: 500, fps: 4 }); assert.equal(imageFrames(await gifs.read(retry.id)).length, 2);
  } finally { globalThis.WebSocket = NativeWebSocket; await gifs.close(); }
});

test("a wedged browser capture queue is rebuilt once and preserves real page pixels", { timeout: 45000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const NativeWebSocket = globalThis.WebSocket, capturing = new Set();
  globalThis.WebSocket = class extends NativeWebSocket {
    send(message) {
      if (JSON.parse(message).method === "Page.captureScreenshot") {
        capturing.add(this);
        if (capturing.size === 1) return;
      }
      return super.send(message);
    }
  };
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") });
  try {
    const started = Date.now(), result = await gifs.generate('<body style="margin:0;background:blue"></body>', { width: 180, height: 100, durationMs: 500, fps: 4 });
    const gif = await gifs.read(result.id), frames = imageFrames(gif), [red, green, blue] = pixelColor(gif, frames[0], 0);
    assert.equal(capturing.size, 2); assert.equal(frames.length, 2); assert.ok(red < 40 && green < 40 && blue > 200);
    assert.ok(Date.now() - started < 35000, "A fresh isolated browser must replace the frozen capture queue without waiting for a global job deadline");
  } finally { globalThis.WebSocket = NativeWebSocket; await gifs.close(); }
});

function mockProfileRemoval(context, session, failureCode) {
  const remove = fs.rm;
  context.mock.method(fs, "rm", async (path, options) => {
    const code = dirname(path) === session && basename(path).startsWith("b-") && failureCode(path);
    if (code) throw Object.assign(new Error("fixture profile removal"), { code });
    return remove(path, options);
  });
  syncBuiltinESMExports();
}

test("a busy browser profile cannot replace a completed export or a cancellation", { timeout: 45000 }, async context => {
  if (process.platform !== "win32") { context.skip("Windows Edge required"); return; }
  const dir = await temporary(context), gifs = new GIFExports({ root: join(dir, "gifs") });
  const locked = new Set(), options = { width: 180, height: 100, durationMs: 500, fps: 4 };
  mockProfileRemoval(context, gifs.session, path => { locked.add(path); return "EBUSY"; });
  try {
    const result = await gifs.generate('<body style="margin:0;background:blue"></body>', options);
    const bytes = await gifs.read(result.id), frames = imageFrames(bytes);
    assert.equal(frames.length, 2);
    const [red, green, blue] = pixelColor(bytes, frames[0], 0);
    assert.ok(red < 40 && green < 40 && blue > 200);
    const abort = new AbortController();
    await assert.rejects(gifs.generate(animation, { ...options, signal: abort.signal,
      onProgress: value => { if (value.stage === "browser-connect") abort.abort(); },
    }), { status: 409, message: /GIF 生成已取消/ });
    assert.equal(gifs.generating, false);
    assert.equal(locked.size, 2);
    for (const path of locked) await access(path);
    assert.deepEqual(await gifs.read(result.id), bytes);
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await gifs.close(); }
});

test("lost screenshot responses during paused animation fail cleanly and a later export still works", { timeout: 45000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const NativeWebSocket = globalThis.WebSocket; let captures = 0;
  globalThis.WebSocket = class extends NativeWebSocket {
    send(message) { const request = JSON.parse(message); if (request.method === "Page.captureScreenshot" && ++captures > 1) return; return super.send(message); }
  };
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") });
  try {
    const started = Date.now();
    await assert.rejects(gifs.generate(animation, { width: 180, height: 100, durationMs: 500, fps: 4 }), /超时/);
    assert.ok(Date.now() - started < 35000); assert.equal(gifs.generating, false);
    assert.deepEqual((await readdir(gifs.session)).filter(name => name !== ".magpie-gif-session.json"), [], "A failed capture releases its child browser and removes the temporary profile");
    globalThis.WebSocket = NativeWebSocket;
    const retry = await gifs.generate(animation, { width: 180, height: 100, durationMs: 500, fps: 4 }); assert.equal(imageFrames(await gifs.read(retry.id)).length, 2);
  } finally { globalThis.WebSocket = NativeWebSocket; await gifs.close(); }
});

test("GIF save snapshots source bytes before a picker can trigger retention cleanup", { timeout: 5000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows file picker required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); await gifs.init();
  const id = randomUUID(), source = join(gifs.session, `${id}.gif`), bytes = Buffer.from("GIF89a source retained while dialog is open"), selected = join(dir, "saved.gif");
  await writeFile(source, bytes); gifs.entries.set(id, { path: source, size: bytes.length, createdAt: Date.now() - 10000 });
  const originalSpawn = childProcess.spawn, dialog = Promise.withResolvers();
  childProcess.spawn = (command, args, options) => {
    assert.equal(basename(command), "powershell.exe"); assert.equal(options.windowsHide, true);
    assert.equal(basename(args[5]), "SaveFile.ps1");
    assert.deepEqual(args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", args[5], `magpie-animation-${id.slice(0, 8)}.gif`, String(process.ppid)]);
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stdout.setEncoding = () => child.stdout; child.kill = () => true; dialog.resolve(child); return child;
  };
  syncBuiltinESMExports();
  try {
    const pending = gifs.save(id), picker = await dialog.promise;
    let newest;
    for (let index = 0; index < 5; index++) {
      const newer = randomUUID(), path = join(gifs.session, `${newer}.gif`); await writeFile(path, Buffer.from("GIF89a newer")); gifs.entries.set(newer, { path, size: 12, createdAt: Date.now() + index }); newest = path;
    }
    const removed = await gifs.prune(newest); assert.ok(removed.includes(id)); await assert.rejects(access(source), { code: "ENOENT" });
    picker.stdout.emit("data", selected); picker.emit("close", 0);
    assert.deepEqual(await pending, { path: selected }); assert.deepEqual(await readFile(selected), bytes);
  } finally { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); await rm(selected, { force: true }); await gifs.close(); }
});

for (const cleanup of ["remove", "prune", "sweep"]) test(`GIF ${cleanup} waits for an in-flight clipboard helper before deleting its source`, { timeout: 5000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows clipboard helper required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); await gifs.init();
  const id = randomUUID(), path = join(gifs.session, `${id}.gif`), bytes = Buffer.from("GIF89a clipboard fixture");
  const timestamp = Date.now() - 10000;
  await writeFile(path, bytes); await utimes(path, timestamp / 1000, timestamp / 1000);
  gifs.entries.set(id, { path, size: bytes.length, createdAt: timestamp });
  const originalSpawn = childProcess.spawn, dialog = Promise.withResolvers(); let launched;
  childProcess.spawn = (command, args, options) => {
    launched = { command, args, options };
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stdout.setEncoding = () => child.stdout; child.kill = () => true;
    dialog.resolve(child); return child;
  };
  syncBuiltinESMExports();
  try {
    const copying = gifs.copy(id), helper = await dialog.promise;
    if (cleanup === "prune") for (let i = 0; i < 5; i++) {
      const newer = randomUUID(), file = join(gifs.session, `${newer}.gif`); await writeFile(file, bytes);
      gifs.entries.set(newer, { path: file, size: bytes.length, createdAt: Date.now() });
    }
    if (cleanup === "sweep") gifs.entries.get(id).createdAt = Date.now() - 25 * 3600000;
    const cleaning = gifs[cleanup](...(cleanup === "remove" ? [id] : []));
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(await readFile(path), bytes, "The file must exist while the helper reads it");
    helper.stdout.emit("data", Buffer.from(path).toString("base64")); helper.emit("close", 0);
    assert.deepEqual(await copying, { copied: true }); await cleaning;
    await assert.rejects(access(path), { code: "ENOENT" });
    assert.equal(launched.command, join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    assert.equal(launched.args.at(-1), path); assert.equal(launched.options.windowsHide, true);
  } finally { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); await gifs.close(); }
});

for (const action of ["copy", "save"]) test(`GIF ${action} keeps its operation active until the cancelled helper exits`, { timeout: 5000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows file helper required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") });
  await gifs.init();
  const id = randomUUID(), path = join(gifs.session, `${id}.gif`), bytes = Buffer.from("GIF89a source fixture");
  await writeFile(path, bytes);
  gifs.entries.set(id, { path, size: bytes.length, createdAt: Date.now() });
  const originalSpawn = childProcess.spawn, started = Promise.withResolvers(), disconnect = new AbortController();
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stdout.setEncoding = () => child.stdout; child.kill = () => true;
  childProcess.spawn = (_command, _args, { signal }) => {
    signal?.addEventListener("abort", () => child.emit("error", signal.reason), { once: true });
    started.resolve(signal);
    return child;
  };
  syncBuiltinESMExports();
  let pending, cleanup;
  try {
    pending = gifs[action](id, { signal: disconnect.signal });
    pending.catch(() => {});
    const signal = await started.promise;
    if (action === "copy") disconnect.abort();
    let cleaned = false;
    cleanup = action === "copy" ? gifs.remove(id) : gifs.close();
    cleanup.then(() => { cleaned = true; }).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(signal.aborted, true);
    assert.equal(cleaned, false);
    assert.deepEqual(await readFile(path), bytes);
    child.emit("close", 1);
    await assert.rejects(pending, { status: 409, message: /已取消/ });
    await cleanup;
    if (action === "copy") await assert.rejects(access(path), { code: "ENOENT" });
  } finally {
    disconnect.abort(); child.emit("close", 1);
    await Promise.allSettled([pending, cleanup]);
    childProcess.spawn = originalSpawn; syncBuiltinESMExports(); await gifs.close();
  }
});

for (const cleanup of ["sweep", "prune"]) test("GIF generation can stop while " + cleanup + " waits for a clipboard source", { timeout: 20000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows clipboard helper required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") });
  await gifs.init();
  const cutoff = Date.now() - 25 * 3600000, recent = Date.now() - 10000;
  const ids = Array.from({ length: cleanup === "sweep" ? 1 : 5 }, () => randomUUID());
  const paths = [];
  for (const [index, id] of ids.entries()) {
    const path = join(gifs.session, id + ".gif"), timestamp = recent + index * 1000;
    await writeFile(path, "GIF89a clipboard fixture");
    await utimes(path, timestamp / 1000, timestamp / 1000);
    gifs.entries.set(id, { path, createdAt: timestamp });
    paths.push(path);
  }
  const child = new EventEmitter(), helper = Promise.withResolvers(), startedCleanup = Promise.withResolvers();
  child.stdout = new EventEmitter(); child.stdout.setEncoding = () => child.stdout; child.kill = () => true;
  const originalSpawn = childProcess.spawn, originalTimeout = globalThis.setTimeout, originalCleanup = gifs[cleanup].bind(gifs);
  const abort = new AbortController();
  let expire, copying, generating, watchdog;
  childProcess.spawn = (command, args, options) => {
    if (basename(command) !== "powershell.exe") return originalSpawn(command, args, options);
    helper.resolve(); return child;
  };
  syncBuiltinESMExports();
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms === 60000) expire = callback;
    return originalTimeout(callback, ms, ...args);
  });
  gifs[cleanup] = (...args) => { startedCleanup.resolve(); return originalCleanup(...args); };
  try {
    copying = gifs.copy(ids[0]); copying.catch(helper.reject);
    await helper.promise;
    if (cleanup === "sweep") gifs.entries.get(ids[0]).createdAt = cutoff;
    generating = gifs.generate(animation, { width: 180, height: 100, durationMs: 500, fps: 4, signal: abort.signal });
    generating.catch(startedCleanup.reject);
    await startedCleanup.promise;
    await new Promise(resolve => originalTimeout(resolve, 100));
    if (cleanup === "sweep") abort.abort();
    else expire();
    const expected = cleanup === "sweep" ? { status: 409, message: /已取消/ } : { status: 504, message: /60 秒/ };
    await Promise.race([
      assert.rejects(generating, expected),
      new Promise((_, reject) => { watchdog = originalTimeout(() => reject(Error("Generation still waits for the clipboard helper")), 1200); }),
    ]);
    assert.equal(gifs.generating, false);
    assert.equal((await gifs.usage()).count, ids.length);
    assert.equal((await readdir(gifs.session, { withFileTypes: true })).some(entry => entry.isDirectory()), false);
  } finally {
    clearTimeout(watchdog);
    abort.abort();
    child.stdout.emit("data", Buffer.from(paths[0]).toString("base64")); child.emit("close", 0);
    await Promise.allSettled([copying, generating]);
    childProcess.spawn = originalSpawn; syncBuiltinESMExports(); t.mock.restoreAll();
    await gifs.close();
  }
  for (const path of paths) assert.equal(await readFile(path, "utf8"), "GIF89a clipboard fixture");
});

test("GIF export rejects invalid render limits before starting the renderer", async t => {
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); t.after(() => gifs.close());
  let sweeps = 0; gifs.sweep = async () => { sweeps++; };
  for (const options of [{ width: Number.NaN }, { height: Infinity }, { durationMs: Number.NaN }, { fps: 24.5 }, { width: "960" }]) {
    await assert.rejects(gifs.generate(animation, options), error => error.status === 400 && /参数无效/.test(error.message));
  }
  assert.equal(sweeps, 0, "Invalid dimensions must fail before touching temporary storage");
});

function imageFrames(gif, delays = []) {
  assert.equal(gif.toString("ascii", 0, 6), "GIF89a");
  let offset = 13;
  const packed = gif[10];
  if (packed & 0x80) offset += 3 * (2 ** ((packed & 7) + 1));
  const frames = []; let transparentIndex = null;
  while (offset < gif.length) {
    const marker = gif[offset++];
    if (marker === 0x3b) return frames;
    if (marker === 0x21) {
      if (gif[offset] === 0xf9) {
        delays.push(gif.readUInt16LE(offset + 3) * 10);
        assert.equal((gif[offset + 2] >> 2) & 7, 1, "Frames retain the previously drawn canvas");
        transparentIndex = gif[offset + 2] & 1 ? gif[offset + 5] : null;
      }
      offset += 1; while (true) { const length = gif[offset++]; if (!length) break; offset += length; } continue;
    }
    assert.equal(marker, 0x2c, "Each output frame must be a well-formed GIF image block");
    const start = offset - 1;
    offset += 9;
    const flags = gif[offset - 1];
    if (flags & 0x80) offset += 3 * (2 ** ((flags & 7) + 1));
    offset += 1;
    while (true) { const length = gif[offset++]; if (!length) break; offset += length; }
    const frame = gif.subarray(start, offset);
    frame.transparentIndex = transparentIndex;
    frame.previous = frames.at(-1); transparentIndex = null;
    frames.push(frame);
  }
  throw new Error("Missing GIF trailer");
}

function framePixels(frame) {
  assert.equal(frame[9] & 0xc0, 0, "Test fixtures use full, non-interlaced global-palette frames");
  const minimum = frame[10], clear = 1 << minimum, end = clear + 1, chunks = [];
  for (let at = 11; frame[at]; at += frame[at] + 1) chunks.push(frame.subarray(at + 1, at + 1 + frame[at]));
  const data = Buffer.concat(chunks), pixels = new Uint8Array(frame.readUInt16LE(5) * frame.readUInt16LE(7));
  let dictionary, bits, next, previous, bit = 0, written = 0;
  const reset = () => { dictionary = Array.from({ length: clear }, (_, i) => [i]); bits = minimum + 1; next = end + 1; previous = null; };
  reset();
  while (bit + bits <= data.length * 8) {
    let code = 0;
    for (let n = 0; n < bits; n++, bit++) code |= ((data[bit >> 3] >> (bit & 7)) & 1) << n;
    if (code === clear) { reset(); continue; }
    if (code === end) break;
    const entry = dictionary[code] || (code === next && previous ? [...previous, previous[0]] : null);
    assert.ok(entry, "Valid GIF LZW dictionary reference");
    pixels.set(entry, written); written += entry.length;
    if (previous && next < 4096) { dictionary[next++] = [...previous, entry[0]]; if (next === 1 << bits && bits < 12) bits++; }
    previous = entry;
  }
  assert.equal(written, pixels.length);
  return pixels;
}

function pixelColor(gif, frame, pixel) {
  frame.decodedPixels ||= framePixels(frame);
  const index = frame.decodedPixels[pixel];
  if (index === frame.transparentIndex) { assert.ok(frame.previous, "The first frame is opaque"); return pixelColor(gif, frame.previous, pixel); }
  return [...gif.subarray(13 + index * 3, 16 + index * 3)];
}

test("SVG noise filters capture every frame while a static textured background stays within the GIF budget", { timeout: 60000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); t.after(() => gifs.close());
  const html = `<body style="margin:0"><svg width="960" height="600" viewBox="0 0 960 600">
    <defs><filter id="grain" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency=".68" numOctaves="3" seed="17" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter></defs>
    <rect width="960" height="600" fill="white"/><rect width="960" height="600" filter="url(#grain)" opacity=".13"/>
    <rect id="dot" x="0" y="20" width="20" height="20" fill="red"/>
    </svg><script>let start;function draw(t){start??=t;document.getElementById('dot').setAttribute('x',(t-start)/10);requestAnimationFrame(draw)}requestAnimationFrame(draw)</script>`;
  const result = await gifs.generate(html), gif = await gifs.read(result.id), frames = imageFrames(gif);
  assert.equal(frames.length, 100); assert.ok(gif.length < 1024 * 1024, `The static background is reused across frames (${gif.length} bytes)`);
  const firstDot = pixelColor(gif, frames[0], 25 * 960 + 5), lastDot = pixelColor(gif, frames.at(-1), 25 * 960 + 401);
  for (const color of [firstDot, lastDot]) assert.ok(color[0] > 200 && color[1] < 60 && color[2] < 60, `Moving red artwork is retained (${color})`);
  const revealed = pixelColor(gif, frames.at(-1), 25 * 960 + 5);
  assert.ok(revealed[1] > 180 && revealed[2] > 180, `The old dot is erased when it moves (${revealed})`);
  const background = pixelColor(gif, frames[0], 500 * 960 + 500);
  assert.deepEqual(pixelColor(gif, frames.at(-1), 500 * 960 + 500), background);
});

test("page timers, dates and SVG SMIL follow presentation time while the compositor remains live", { timeout: 30000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); t.after(() => gifs.close());
  const html = `<body style="margin:0;background:black"><canvas width="120" height="100"></canvas><svg width="60" height="100" style="position:absolute;left:120px;top:0"><rect width="60" height="100" fill="black"><animate attributeName="fill" from="#000" to="#00f" dur="1s" fill="freeze"/></rect></svg><script>
    const c=document.querySelector('canvas').getContext('2d'), epoch=Date.now(), origin=performance.now();let ticks=0;
    const cancelled=setTimeout(()=>{throw Error('cancelled timer ran')},10);clearInterval(cancelled);
    const interval=setInterval(()=>{ticks++;if(ticks===6)clearTimeout(interval)},40);
    setTimeout(()=>Promise.resolve().then(()=>setTimeout(()=>{c.fillStyle='rgb(0,255,0)';c.fillRect(40,0,40,100)},40)),80);
    function draw(t){c.fillStyle='rgb('+Math.round((Date.now()-epoch)/2)+',0,0)';c.fillRect(0,0,40,100);
      c.fillStyle='rgb(0,0,'+(ticks*20)+')';c.fillRect(80,0,40,100);
      if(Math.abs((new Date().getTime()-epoch)-(performance.now()-origin))>1)throw Error('inconsistent clock');requestAnimationFrame(draw)}requestAnimationFrame(draw);
    </script>`;
  const result = await gifs.generate(html, { width: 180, height: 100, durationMs: 500, fps: 25 }), gif = await gifs.read(result.id), frames = imageFrames(gif);
  const reds = frames.map(frame => pixelColor(gif, frame, 0)[0]);
  assert.deepEqual(reds, [0,20,40,60,80,100,120,140,160,180,200,220,240]);
  assert.ok(pixelColor(gif, frames[2], 50)[1] < 30); assert.ok(pixelColor(gif, frames[3], 50)[1] > 220);
  assert.ok(Math.abs(pixelColor(gif, frames.at(-1), 90)[2] - 120) < 15);
  assert.ok(pixelColor(gif, frames[0], 140)[2] < 20); assert.ok(Math.abs(pixelColor(gif, frames.at(-1), 140)[2] - 122) < 20);
});

test("a page callback error is reported without stopping the remaining GIF callbacks", { timeout: 30000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); t.after(() => gifs.close());
  const html = `<body style="margin:0"><canvas width="180" height="100"></canvas><script>
    const ctx = document.querySelector("canvas").getContext("2d");
    const paint = (color, x) => { ctx.fillStyle = color; ctx.fillRect(x, 0, 45, 100); };
    paint("black", 0); paint("black", 45); paint("black", 90); paint("black", 135);
    window.addEventListener("error", event => {
      paint(event.message.includes("timer fixture") ? "red" : "blue", event.message.includes("timer fixture") ? 0 : 45);
    });
    let cancelled;
    requestAnimationFrame(() => { cancelAnimationFrame(cancelled); throw new Error("frame fixture"); });
    cancelled = requestAnimationFrame(() => paint("white", 135));
    setTimeout(() => { throw new Error("timer fixture"); }, 20);
    setTimeout(() => paint("lime", 90), 20);
    </script>`;
  const result = await gifs.generate(html, { width: 180, height: 100, durationMs: 500, fps: 25 });
  const gif = await gifs.read(result.id), frames = imageFrames(gif);
  assert.equal(frames.length, 13);
  const last = frames.at(-1);
  for (const [x, channel] of [[20, 0], [65, 2], [110, 1]]) {
    const rgb = pixelColor(gif, last, x);
    assert.ok(rgb[channel] > 220 && rgb.every((value, index) => index === channel || value < 30), `${x}: ${rgb}`);
  }
  assert.ok(pixelColor(gif, last, 155).every(value => value < 30), "Cancellation takes effect within the same animation frame");
});

test("Canvas frames use presentation timestamps without alternating short and long motion steps", { timeout: 30000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); t.after(() => gifs.close());
  const html = `<body style="margin:0"><canvas width="180" height="100"></canvas><script>
    const c=document.querySelector('canvas').getContext('2d');let start;
    function draw(now){start??=now;c.fillStyle='rgb('+Math.round((now-start)/2)+',0,0)';c.fillRect(0,0,180,100);requestAnimationFrame(draw)}requestAnimationFrame(draw);
    </script>`;
  const result = await gifs.generate(html, { width: 180, height: 100, durationMs: 500, fps: 25 });
  const gif = await gifs.read(result.id), reds = imageFrames(gif).map(frame => pixelColor(gif, frame, 0)[0]);
  assert.deepEqual(reds, [0,20,40,60,80,100,120,140,160,180,200,220,240], "Every frame samples the exact 40 ms presentation time");
  await gifs.remove(result.id);
});

test("static colors do not flicker when the first pixel in a quantization bucket changes", { timeout: 30000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); t.after(() => gifs.close());
  const html = `<body style="margin:0"><canvas width="180" height="100"></canvas><script>
    const c=document.querySelector('canvas').getContext('2d');let start;
    function draw(now){start??=now;c.fillStyle='rgb(12,0,0)';c.fillRect(0,0,180,100);
      c.fillStyle='rgb(7,0,0)';c.fillRect(0,99,1,1);c.fillStyle='rgb(16,0,0)';c.fillRect(179,99,1,1);
      c.fillStyle='rgb('+(Math.round((now-start)/40)%2?15:8)+',0,0)';c.fillRect(0,0,1,1);requestAnimationFrame(draw)}requestAnimationFrame(draw);
    </script>`;
  const result = await gifs.generate(html, { width: 180, height: 100, durationMs: 500, fps: 25 });
  const gif = await gifs.read(result.id), colors = imageFrames(gif).map(frame => pixelColor(gif, frame, 50 * 180 + 50).join(','));
  assert.equal(new Set(colors).size, 1, `A moving leading pixel must not recolor a static background: ${colors}`);
  await gifs.remove(result.id);
});

test("the isolated browser exports a real animated GIF from inline HTML and removes it on request", { timeout: 60000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows GIF rendering requires the local Edge browser"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "temporary-gifs") });
  let previousBeat = performance.now(), maximumGap = 0;
  const heartbeat = setInterval(() => { const at = performance.now(); maximumGap = Math.max(maximumGap, at - previousBeat); previousBeat = at; }, 20);
  t.after(() => clearInterval(heartbeat));
  const result = await gifs.generate(animation);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(maximumGap < 750, `Encoding must keep the page service responsive (longest heartbeat gap ${Math.round(maximumGap)} ms)`);
  const content = await gifs.read(result.id);
  assert.ok(content.length > 250, "A valid GIF contains its palette and changing frames");
  const delays = [], frames = imageFrames(content, delays);
  assert.equal(content.readUInt16LE(6), 960, "Export keeps the preview's logical width without downsampling");
  assert.equal(content.readUInt16LE(8), 600);
  assert.equal(frames.length, 100, "Screenshot overhead must not drop frames from four seconds at 25 fps");
  assert.equal(delays.length, frames.length);
  assert.ok(delays.every(delay => delay === 40), "Even capture intervals prevent screenshot latency from causing stutter");
  assert.ok(frames.every(frame => !(frame[9] & 0x80)), "One shared color table keeps static backgrounds from changing color between frames");
  assert.ok(new Set(frames.map(frame => frame.toString("base64"))).size > 1, "Moving artwork produces genuinely changing frames");
  assert.deepEqual((await gifs.read(result.id)).subarray(0, 6).toString("ascii"), "GIF89a");
  const expiredFile = gifs.entries.get(result.id).path;
  gifs.entries.get(result.id).createdAt = Date.now() - 25 * 60 * 60 * 1000;
  await gifs.sweep();
  await assert.rejects(() => readFile(expiredFile), { code: "ENOENT" }, "Expired files are removed, not only hidden from the UI");
  assert.deepEqual(await gifs.remove(result.id), { removed: false });
  await assert.rejects(() => gifs.read(result.id), /不存在/);
  const abort = new AbortController(), cancelled = gifs.generate(animation, { width: 180, height: 100, durationMs: 4000, fps: 10, signal: abort.signal });
  const cancelTimer = setTimeout(() => abort.abort(), 250);
  await assert.rejects(cancelled, /GIF 生成已取消/); clearTimeout(cancelTimer);
  assert.equal(gifs.generating, false); assert.deepEqual((await readdir(gifs.session)).filter(name => name !== ".magpie-gif-session.json"), [], "Cancellation removes the throwaway browser profile");
  await gifs.close();
});

test("cancelling a relaunched Edge profile leaves a concurrent GIF export alive and cleans only its own processes", { timeout: 30000 }, async t => {
  if (process.platform !== 'win32') { t.skip('Windows Edge required'); return; }
  const dir = await temporary(t), first = new GIFExports({ root: join(dir, 'first') }), second = new GIFExports({ root: join(dir, 'second') });
  const abort = new AbortController();
  try {
    const options = { width: 180, height: 100, durationMs: 500, fps: 4 };
    const [cancelled, surviving] = await Promise.allSettled([
      first.generate(animation, { ...options, signal: abort.signal, onProgress: value => { if (value.stage === 'browser-connect') abort.abort(); } }),
      second.generate('<body style="margin:0;background:blue"></body>', options),
    ]);
    assert.equal(cancelled.status, 'rejected'); assert.match(cancelled.reason.message, /GIF 生成已取消/);
    assert.equal(surviving.status, 'fulfilled', surviving.reason?.message);
    const gif = await second.read(surviving.value.id);
    assert.equal(imageFrames(gif).length, 2);
    const [red, green, blue] = pixelColor(gif, imageFrames(gif)[0], 0);
    assert.ok(red < 40 && green < 40 && blue > 200);
    assert.deepEqual((await readdir(first.session, { withFileTypes: true })).filter(entry => entry.isDirectory()), []);
    assert.deepEqual((await readdir(second.session, { withFileTypes: true })).filter(entry => entry.isDirectory()), []);
  } finally { await first.close(); await second.close(); }
});

test("GIF rendering enforces the preview content policy while allowing inline animation scripts", { timeout: 30000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") });
  const html = `<!doctype html><html><body style="margin:0"><script>try { eval("document.body.style.background='red'"); } catch { document.body.style.background='blue'; }</script></body></html>`;
  const result = await gifs.generate(html, { width: 180, height: 100, durationMs: 500, fps: 4 });
  const gif = await gifs.read(result.id), colors = [];
  for (let at = 13; at < 13 + 3 * 2 ** ((gif[10] & 7) + 1); at += 3) colors.push([...gif.subarray(at, at + 3)]);
  assert.ok(colors.some(([r, g, b]) => r < 40 && g < 40 && b > 200), "Inline scripts run, but unsafe eval is blocked by the same CSP used for previews");
  await gifs.remove(result.id); await gifs.close();
});

test("offline capture retains 60 Hz animation callbacks independently of the GIF frame rate", { timeout: 30000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") });
  t.after(() => gifs.close());
  const html = `<!doctype html><html><head><style>
    body{margin:0;background:#000}canvas{position:absolute;left:0;top:0}
    #css{position:absolute;left:120px;width:60px;height:100px;animation:color 1s linear forwards}
    @keyframes color{from{background:#000}to{background:#00f}}
    </style></head><body><canvas width="120" height="100"></canvas><div id="css"></div><script>
    const c=document.querySelector('canvas').getContext('2d');let frames=0,ticks=0,origin;
    function draw(now){if(origin===undefined){origin=now;setInterval(()=>{c.fillStyle='rgb(0,'+(++ticks*8)+',0)';c.fillRect(40,0,40,100)},40)}
      c.fillStyle='rgb('+(++frames*6)+',0,0)';c.fillRect(0,0,40,100);
      c.fillStyle='rgb(0,0,'+Math.round((now-origin)/4)+')';c.fillRect(80,0,40,100);requestAnimationFrame(draw)}requestAnimationFrame(draw);
    </script></body></html>`;
  const result = await gifs.generate(html, { width: 180, height: 100, durationMs: 500, fps: 25 });
  const gif = await gifs.read(result.id), colors = [];
  for (let at = 13; at < 13 + 3 * 2 ** ((gif[10] & 7) + 1); at += 3) colors.push([...gif.subarray(at, at + 3)]);
  const maximum = channel => Math.max(...colors.map(color => color[channel]));
  // The last capture is at 480 ms: one initial callback plus 28 ticks, not 37 callbacks.
  assert.ok(maximum(0) >= 168 && maximum(0) <= 180, `60 Hz callbacks must not run at each capture remainder (red=${maximum(0)})`);
  assert.ok(maximum(1) >= 88 && maximum(1) <= 104, `Native timers follow virtual time (green=${maximum(1)})`);
  assert.ok(maximum(2) >= 110 && maximum(2) <= 140, `Timestamp and CSS animation colors advance with virtual time (blue=${maximum(2)})`);
  await gifs.remove(result.id);
});

test("GIF cleanup leaves old UUID directories alone unless this service owns them", async t => {
  const dir = await temporary(t), root = join(dir, "gifs"), foreign = join(root, randomUUID());
  await mkdir(foreign, { recursive: true }); await writeFile(join(foreign, "keep.txt"), "not a GIF export");
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000); await utimes(foreign, old, old);
  const gifs = new GIFExports({ root }); await gifs.init();
  assert.equal(await readFile(join(foreign, "keep.txt"), "utf8"), "not a GIF export");
  await gifs.close();
});

test("GIF cleanup reclaims expired compact and legacy browser profiles only in its own scope", async context => {
  const dir = await temporary(context), root = join(dir, "gifs"), dataDir = join(dir, "first");
  const previous = new GIFExports({ root, dataDir }), foreign = new GIFExports({ root, dataDir: join(dir, "second") });
  await previous.init(); await foreign.init();
  const compact = () => `b-${randomUUID().replaceAll("-", "")}`;
  const expired = [join(previous.session, `browser-${randomUUID()}`), join(previous.session, compact())];
  const recent = join(previous.session, compact());
  const keep = [join(previous.session, "b-" + "0".repeat(32)), join(foreign.session, compact()), recent];
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  for (const profile of [...expired, ...keep]) {
    await mkdir(profile); await writeFile(join(profile, "scratch"), "fixture");
    if (profile !== recent) await utimes(profile, old, old);
  }
  await previous.close(); await foreign.close();
  const restarted = new GIFExports({ root, dataDir });
  try {
    await restarted.init();
    for (const profile of expired) await assert.rejects(() => access(profile), { code: "ENOENT" });
    for (const profile of keep) assert.equal(await readFile(join(profile, "scratch"), "utf8"), "fixture");
  } finally { await restarted.close(); }
});

test("an expired busy browser profile leaves other cleanup running and is reclaimed after release", async context => {
  const dir = await temporary(context), gifs = new GIFExports({ root: join(dir, "gifs") });
  await gifs.init();
  const locked = join(gifs.session, `b-${randomUUID().replaceAll("-", "")}`), other = join(gifs.session, `browser-${randomUUID()}`);
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  for (const profile of [locked, other]) { await mkdir(profile); await utimes(profile, old, old); }
  let errorCode = "EBUSY";
  mockProfileRemoval(context, gifs.session, path => path === locked && errorCode);
  try {
    await gifs.sweep();
    await access(locked);
    await assert.rejects(access(other), { code: "ENOENT" });
    errorCode = "EIO";
    await assert.rejects(gifs.sweep(), { code: "EIO" });
    errorCode = null;
    await gifs.sweep();
    await assert.rejects(access(locked), { code: "ENOENT" });
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await gifs.close(); }
});

test("different result directories never index, prune or expire another backend's temporary GIFs", async t => {
  const dir = await temporary(t), root = join(dir, "gifs"), dataDir = join(dir, "first");
  const first = new GIFExports({ root, dataDir }); await first.init();
  const id = randomUUID(), path = join(first.session, `${id}.gif`);
  await writeFile(path, "GIF89a copied");
  const prior = new Date(Date.now() - 60_000); await utimes(path, prior, prior);
  const second = new GIFExports({ root, dataDir: join(dir, "second") }); await second.init();
  assert.equal(second.entries.has(id), false);
  for (let i = 0; i < 5; i++) await writeFile(join(second.session, `${randomUUID()}.gif`), "GIF89a fixture");
  await second.prune();
  assert.equal(await readFile(path, "utf8"), "GIF89a copied");
  await first.close();
  const restarted = new GIFExports({ root, dataDir: join(dataDir, ".") }); await restarted.init();
  assert.equal((await restarted.read(id)).toString(), "GIF89a copied");
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000); await utimes(path, old, old);
  await second.sweep();
  assert.equal(await readFile(path, "utf8"), "GIF89a copied");
  await restarted.sweep();
  await assert.rejects(readFile(path), { code: "ENOENT" });
  await restarted.close(); await second.close();
});

test("scoped GIF cleanup expires old unscoped files without adopting recent ones", async t => {
  const dir = await temporary(t), root = join(dir, 'gifs'), legacy = new GIFExports({ root }); await legacy.init();
  const id = randomUUID(), recent = join(legacy.session, `${id}.gif`), expired = join(legacy.session, `${randomUUID()}.gif`);
  await writeFile(recent, 'recent'); await writeFile(expired, 'expired');
  const busy = join(legacy.session, `${randomUUID()}.gif`), copying = new Date(Date.now() - (24 * 60 + 12) * 60_000);
  await writeFile(busy, 'copying'); await utimes(busy, copying, copying);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000); await utimes(expired, old, old);
  await legacy.close();
  const current = new GIFExports({ root, dataDir: join(dir, 'runs') }); await current.init();
  assert.equal(current.entries.has(id), false);
  assert.equal(await readFile(recent, 'utf8'), 'recent');
  assert.equal(await readFile(busy, 'utf8'), 'copying');
  await assert.rejects(readFile(expired), { code: 'ENOENT' });
  await current.close();
});

test("a restarted service expires individual GIF files even when their session directory was used recently", async t => {
  const dir = await temporary(t), root = join(dir, "gifs"), first = new GIFExports({ root }); await first.init();
  const expired = join(first.session, `${randomUUID()}.gif`), current = join(first.session, `${randomUUID()}.gif`);
  await writeFile(expired, "GIF89a expired");
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000); await utimes(expired, old, old);
  await writeFile(current, "GIF89a current");
  const next = new GIFExports({ root }); await next.init();
  await assert.rejects(() => readFile(expired), { code: "ENOENT" });
  assert.equal(await readFile(current, "utf8"), "GIF89a current");
  await next.close();
});

test("a restarted service can still read a recent retained GIF from its previous session", async t => {
  const dir = await temporary(t), root = join(dir, "gifs"), previous = new GIFExports({ root }); await previous.init();
  const id = randomUUID(), path = join(previous.session, `${id}.gif`), bytes = Buffer.from("GIF89a retained across restart");
  await writeFile(path, bytes); previous.entries.set(id, { path, size: bytes.length, createdAt: Date.now() });
  await previous.close();

  const next = new GIFExports({ root }); await next.init();
  assert.deepEqual(await next.read(id), bytes);
  const emptySession = next.session;
  await next.close();
  assert.deepEqual(await readFile(path), bytes, "Closing a session with retained results must preserve the GIF");
  await assert.rejects(() => readFile(join(emptySession, ".magpie-gif-session.json")), { code: "ENOENT" }, "An empty session created during restart is removed on shutdown");
  const restored = new GIFExports({ root }); await restored.init();
  assert.deepEqual(await restored.read(id), bytes);
  assert.deepEqual(await restored.remove(id), { removed: true });
  await restored.close();
});

test("a retained GIF whose old session directory disappeared reads as expired and clears its index", async t => {
  const dir = await temporary(t), root = join(dir, "gifs"), previous = new GIFExports({ root }); await previous.init();
  const id = randomUUID(), path = join(previous.session, `${id}.gif`); await writeFile(path, "GIF89a retained"); await previous.close();
  const current = new GIFExports({ root }); await current.init();
  await rm(previous.session, { recursive: true, force: true });
  await assert.rejects(() => current.read(id), error => error.status === 404 && /不存在或已过期/.test(error.message));
  assert.equal(current.entries.has(id), false, "A vanished session must not remain cached after its first failed read");
  await current.close();
});

test("GIF expiry sweep continues past a missing old session and preserves unknown ownership", async t => {
  const dir = await temporary(t), root = join(dir, "gifs"), previous = new GIFExports({ root }); await previous.init();
  const now = Date.now(), staleId = randomUUID(), stalePath = join(previous.session, `${staleId}.gif`), staleAt = now - 25 * 60 * 60 * 1000;
  await writeFile(stalePath, "GIF89a stale"); await utimes(stalePath, staleAt / 1000, staleAt / 1000); await previous.close();
  const current = new GIFExports({ root }); await current.init();
  const ownId = randomUUID(), ownPath = join(current.session, `${ownId}.gif`);
  await writeFile(ownPath, "GIF89a expired"); await utimes(ownPath, staleAt / 1000, staleAt / 1000);
  current.entries.set(ownId, { path: ownPath, size: 14, createdAt: staleAt });
  await rm(previous.session, { recursive: true, force: true });
  current.entries.set(staleId, { path: stalePath, size: 13, createdAt: staleAt });
  await current.sweep();
  assert.equal(current.entries.has(staleId), false);
  assert.equal(current.entries.has(ownId), false);
  await assert.rejects(() => access(ownPath), { code: "ENOENT" });

  const retainedId = randomUUID(), retainedPath = join(current.session, `${retainedId}.gif`);
  await writeFile(retainedPath, "GIF89a retained");
  current.entries.set(retainedId, { path: retainedPath, size: 14, createdAt: Date.now() });
  await writeFile(join(current.session, ".magpie-gif-session.json"), "{\"schema\":\"foreign\"}");
  await assert.rejects(() => current.remove(retainedId), /会话目录已改变/);
  assert.equal(current.entries.has(retainedId), true, "Unknown ownership must preserve its index and fail closed");
  assert.equal(await readFile(retainedPath, "utf8"), "GIF89a retained");
  await current.close();
});

test("GIF service startup trims legacy sessions to the five newest files", async t => {
  const dir = await temporary(t), root = join(dir, "gifs"), previous = new GIFExports({ root }); await previous.init();
  const ids = Array.from({ length: 7 }, () => randomUUID()), paths = [];
  for (const [index, id] of ids.entries()) {
    const path = join(previous.session, `${id}.gif`), timestamp = Date.now() - (7 - index) * 10000;
    paths.push(path); await writeFile(path, "GIF89a fixture"); await utimes(path, timestamp / 1000, timestamp / 1000);
  }
  const next = new GIFExports({ root }); await next.init();
  assert.equal((await next.usage()).count, 5);
  for (const path of paths.slice(0, 2)) await assert.rejects(() => readFile(path), { code: "ENOENT" });
  for (const path of paths.slice(2)) await readFile(path);
  await previous.close(); await next.close();
});

test("a successful sixth GIF keeps five files and removes the oldest", { timeout: 60000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), root = join(dir, "gifs"), previous = new GIFExports({ root }); await previous.init();
  const gifs = new GIFExports({ root }); t.after(async () => { await previous.close(); await gifs.close(); });
  const ids = Array.from({ length: 5 }, () => randomUUID()), paths = [];
  for (const [index, id] of ids.entries()) {
    const path = join(previous.session, `${id}.gif`), timestamp = Date.now() - (5 - index) * 10000;
    paths.push(path); await writeFile(path, "GIF89a fixture"); await utimes(path, timestamp / 1000, timestamp / 1000);
    previous.entries.set(id, { path, size: 14, createdAt: timestamp });
  }
  const created = await gifs.generate(animation, { width: 180, height: 100, durationMs: 500, fps: 4 });
  assert.equal((await gifs.usage()).count, 5, "The newest result is retained while the oldest result is evicted");
  assert.deepEqual(created.removed, [ids[0]], "The generation response identifies exactly which old file was evicted");
  await assert.rejects(() => readFile(paths[0]), { code: "ENOENT" });
  for (const path of paths.slice(1)) await readFile(path);
  await gifs.read(created.id);
});

test("a cancelled sixth GIF leaves all five older files intact", { timeout: 30000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows Edge required"); return; }
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") }); await gifs.init();
  const paths = [];
  for (let index = 0; index < 5; index++) {
    const id = randomUUID(), path = join(gifs.session, `${id}.gif`);
    paths.push(path); await writeFile(path, "GIF89a fixture");
    gifs.entries.set(id, { path, size: 14, createdAt: Date.now() - (5 - index) * 10000 });
  }
  const abort = new AbortController(), pending = gifs.generate(animation, { width: 180, height: 100, durationMs: 4000, fps: 10, signal: abort.signal });
  const timer = setTimeout(() => abort.abort(), 250);
  await assert.rejects(pending, /GIF 生成已取消/); clearTimeout(timer);
  assert.equal((await gifs.usage()).count, 5);
  for (const path of paths) await readFile(path);
});

test("close waits for GIF generation while its initial directory scan is in progress", async t => {
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs") });
  let entered, release;
  const scanning = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const sweep = gifs.sweep.bind(gifs);
  gifs.sweep = async () => { entered(); await gate; return sweep(); };
  const pending = gifs.generate(animation);
  await scanning;
  let closed = false; const closing = gifs.close().then(() => { closed = true; });
  const closedBeforeScan = await Promise.race([closing.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 50))]);
  assert.equal(closedBeforeScan, false, "Shutdown must wait for the registered job before removing its session directory");
  release();
  await assert.rejects(pending, /GIF 生成已取消/);
  await closing;
});

test("a failed ownership marker write removes the new empty GIF session directory", async t => {
  const dir = await temporary(t), gifs = new GIFExports({ root: join(dir, "gifs"), writeSessionMarker: async () => { throw Error("marker write failed"); } });
  await assert.rejects(gifs.initRoot(), /marker write failed/);
  assert.deepEqual(await readdir(gifs.root), [], "A failed marker write must not leave an unowned UUID directory behind");
  await gifs.close();
});
