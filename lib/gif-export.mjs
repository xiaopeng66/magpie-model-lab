import childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { setImmediate as yieldToServer } from "node:timers/promises";
import { GIFEncoder, nearestColorIndex, quantize } from "../vendor/gifenc/gifenc.mjs";
import { invalid } from "./gateway.mjs";
import { verifiedWindowsHelper } from "./windows-helpers.mjs";
import { PREVIEW_POLICY } from "./result.mjs";
import { stopEdgeProfile } from "./edge-process.mjs";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const COMPACT_PROFILE = /^b-[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}$/;
const SOURCE_LIMIT = 3 * 1024 * 1024, GIF_LIMIT = 8 * 1024 * 1024, KEEP_FOR = 24 * 60 * 60 * 1000;
const FILE_LIMIT = 5, TOTAL_LIMIT = 40 * 1024 * 1024, CAPTURE_LIMIT = 128 * 1024 * 1024;
const FILE_ACTION_TIMEOUT = 15 * 60 * 1000;
const FETCH_RESTRICTED_DYNAMIC_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
const SESSION_MARKER = ".magpie-gif-session.json", SESSION_OWNER = '{"schema":"magpie-gif-session-v1"}';
function boundedInteger(value, fallback, minimum, maximum) {
  const candidate = value ?? fallback;
  if (!Number.isSafeInteger(candidate)) throw invalid("GIF 导出参数无效");
  return Math.max(minimum, Math.min(maximum, candidate));
}
const wait = (ms, signal) => new Promise((resolve, reject) => {
  signal?.throwIfAborted();
  const timer = setTimeout(done, ms);
  function done() { signal?.removeEventListener("abort", stop); resolve(); }
  function stop() { clearTimeout(timer); reject(signal.reason || new Error("已取消")); }
  signal?.addEventListener("abort", stop, { once: true });
});
async function waitForCopy(copying, signal) {
  if (!signal) return copying;
  signal.throwIfAborted();
  let stop;
  const cancelled = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try { await Promise.race([copying, cancelled]); }
  finally { signal.removeEventListener("abort", stop); }
}
const inside = (parent, child) => process.platform === "win32" ? child.toLowerCase().startsWith(resolve(parent).toLowerCase() + "\\") : child.startsWith(resolve(parent) + "/");

export function appendCaptureFrame(frames, png, at, capturedBytes, limit = CAPTURE_LIMIT) {
  const total = capturedBytes + png.length;
  if (total > limit) throw new Error("GIF 帧数据超过 128 MiB，请缩短动画或降低分辨率后重试");
  frames.push({ png, at });
  return total;
}

async function plainDirectory(path, allowMissing = false) {
  for (let at = resolve(path); ; at = dirname(at)) {
    try { const stat = await lstat(at); if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid("GIF 临时路径包含非普通目录"); }
    catch (error) { if (!allowMissing || error.code !== "ENOENT") throw error; }
    if (dirname(at) === at) return;
  }
}

async function sessionOwner(path) {
  try {
    const stat = await lstat(path), marker = await lstat(join(path, SESSION_MARKER));
    if (!stat.isDirectory() || stat.isSymbolicLink() || !marker.isFile() || marker.isSymbolicLink() || marker.size >= 256) return null;
    return await readFile(join(path, SESSION_MARKER), "utf8");
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function ownedSession(path, owner) { return await sessionOwner(path) === owner; }

async function removeBrowserProfile(path, retries = 0) {
  for (let attempt = 0; ; attempt++) {
    try { await rm(path, { recursive: true, force: true }); return; }
    catch (error) {
      if (attempt < retries && ["EBUSY", "EPERM", "EACCES"].includes(error.code)) { await wait(250); continue; }
      if (error.code !== "EBUSY") throw error;
      console.warn(`[pelican-bench] GIF ${JSON.stringify({ event: "profile-cleanup-deferred", code: error.code })}`);
      return;
    }
  }
}

async function discardUnownedSession(path, owner) {
  const marker = join(path, SESSION_MARKER);
  try {
    const stat = await lstat(marker);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    const content = await readFile(marker, "utf8");
    if (!owner.startsWith(content)) return;
    await unlink(marker);
  } catch (error) { if (error.code !== "ENOENT") return; }
  await rmdir(path).catch(() => {});
}

async function presentStat(path) {
  try { return await lstat(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function decodeScreenshot(png, width, height) {
  if (!Buffer.isBuffer(png) || png.length < 57 || png.length > 3 * 1024 * 1024 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw invalid("浏览器截图格式无效");
  const parts = []; let cursor = 8, layout = null, ended = false;
  while (cursor + 12 <= png.length) {
    const size = png.readUInt32BE(cursor), type = png.toString("ascii", cursor + 4, cursor + 8), start = cursor + 8;
    if (size > png.length - cursor - 12) throw invalid("浏览器截图块长度无效");
    if (type === "IHDR") layout = { width: png.readUInt32BE(start), height: png.readUInt32BE(start + 4), depth: png[start + 8], color: png[start + 9], compression: png[start + 10], filter: png[start + 11], interlace: png[start + 12] };
    if (type === "IDAT") parts.push(png.subarray(start, start + size));
    cursor = start + size + 4;
    if (type === "IEND") { ended = true; break; }
  }
  const channels = layout?.color === 2 ? 3 : layout?.color === 6 ? 4 : 0;
  if (!ended || layout?.width !== width || layout?.height !== height || layout.depth !== 8 || !channels || layout.compression || layout.filter || layout.interlace) throw invalid("浏览器截图 PNG 编码不受支持");
  const rowBytes = width * channels, filtered = inflateSync(Buffer.concat(parts), { maxOutputLength: height * (rowBytes + 1) });
  if (filtered.length !== height * (rowBytes + 1)) throw invalid("浏览器截图像素长度异常");
  const output = Buffer.alloc(height * width * 4), rawRow = Buffer.alloc(rowBytes); let from = 0;
  const paeth = (a, b, c) => { const p = a + b - c, da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c); return da <= db && da <= dc ? a : db <= dc ? b : c; };
  for (let y = 0; y < height; y++) {
    const mode = filtered[from++];
    if (mode > 4) throw invalid("浏览器截图滤镜无效");
    for (let x = 0; x < rowBytes; x++) {
      const channel = x % channels, pixel = Math.floor(x / channels), prior = y ? (y - 1) * width * 4 + pixel * 4 + channel : 0, priorLeft = y && pixel ? (y - 1) * width * 4 + (pixel - 1) * 4 + channel : 0;
      const raw = filtered[from++], left = x >= channels ? rawRow[x - channels] : 0, up = y ? output[prior] : 0, upperLeft = y && x >= channels ? output[priorLeft] : 0;
      rawRow[x] = raw + (mode === 1 ? left : mode === 2 ? up : mode === 3 ? Math.floor((left + up) / 2) : mode === 4 ? paeth(left, up, upperLeft) : 0);
    }
    for (let x = 0; x < width; x++) {
      const source = x * channels, target = (y * width + x) * 4;
      output[target] = rawRow[source]; output[target + 1] = rawRow[source + 1]; output[target + 2] = rawRow[source + 2]; output[target + 3] = channels === 4 ? rawRow[source + 3] : 255;
    }
  }
  return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
}

async function edgeExecutable() {
  const roots = [process.env["PROGRAMFILES(X86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const root of roots) {
    const path = join(root, "Microsoft", "Edge", "Application", "msedge.exe");
    try { await access(path); return path; } catch {}
  }
  throw invalid("未找到可用于 GIF 导出的 Edge 浏览器", 501);
}

export class DevTools {
  constructor(socket) { this.socket = socket; this.nextId = 0; this.pending = new Map(); this.onRequest = null; this.failure = null; }
  fail(error) {
    this.failure ||= error;
    for (const entry of this.pending.values()) entry.reject(this.failure);
    this.pending.clear();
  }
  disconnected() {
    this.fail(Object.assign(new Error("GIF 渲染浏览器已关闭"), { code: "CDP_CONNECTION" }));
    return this.failure;
  }
  static async handshake(url, signal, timeoutMs) {
    signal?.throwIfAborted();
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer); signal?.removeEventListener("abort", aborted);
        socket.removeEventListener("open", opened); socket.removeEventListener("error", failed); socket.removeEventListener("close", failed);
        if (error) { try { socket.close(); } catch {} reject(error); } else resolve();
      };
      const opened = () => finish(), aborted = () => finish(signal.reason);
      const failed = () => finish(Object.assign(new Error("无法连接 GIF 渲染浏览器"), { code: "CDP_CONNECTION" }));
      const timer = setTimeout(() => finish(Object.assign(new Error("浏览器调试连接超时"), { code: "CDP_CONNECTION", timedOut: true })), timeoutMs);
      socket.addEventListener("open", opened, { once: true }); socket.addEventListener("error", failed, { once: true }); socket.addEventListener("close", failed, { once: true });
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
    return socket;
  }
  static async connect(url, { signal, report, exited, refreshEndpoint } = {}) {
    const deadline = performance.now() + 8000;
    let socket, endpoint = url;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { socket = await DevTools.handshake(endpoint, signal, deadline - performance.now()); break; }
      catch (error) {
        if (error.code !== 'CDP_CONNECTION' || error.timedOut || signal?.aborted || exited?.()) throw error;
        if (refreshEndpoint && FETCH_RESTRICTED_DYNAMIC_PORTS.has(Number(new URL(endpoint).port))) {
          throw Object.assign(new Error('Edge 调试端口处于受限范围且连接失败'), { code: 'CDP_PORT_BLOCKED' });
        }
        if (attempt || performance.now() + 100 >= deadline) throw error;
        report?.({ event: 'handshake-retry' });
        await wait(100, signal);
        if (exited?.()) throw error;
        endpoint = await refreshEndpoint?.() ?? url;
        signal?.throwIfAborted();
        if (performance.now() >= deadline || exited?.()) throw error;
        if (endpoint !== url) report?.({ event: 'endpoint-changed' });
      }
    }
    const client = new DevTools(socket);
    socket.addEventListener("message", async event => {
      try {
        const data = typeof event.data === "string" ? event.data : await event.data.text(), message = JSON.parse(data), pending = client.pending.get(message.id);
        if (message.method === "Fetch.requestPaused") { await client.onRequest?.(message.params, message.sessionId); return; }
        if (!pending) return;
        client.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || "浏览器页面执行失败")); else pending.resolve(message.result);
      } catch {}
    });
    const aborted = () => client.fail(signal.reason);
    signal?.addEventListener("abort", aborted, { once: true });
    socket.addEventListener("close", () => { signal?.removeEventListener("abort", aborted); client.disconnected(); });
    if (signal?.aborted) { aborted(); client.close(); signal.throwIfAborted(); }
    return client;
  }
  send(method, params = {}, sessionId, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (this.failure && method !== "Browser.close") { reject(this.failure); return; }
      if (this.socket.readyState !== WebSocket.OPEN) { reject(this.disconnected()); return; }
      const id = ++this.nextId, finish = (callback, value) => { clearTimeout(timer); this.pending.delete(id); callback(value); };
      const timer = setTimeout(() => { const error = new Error(`GIF 浏览器命令超时：${method}`); error.code = "CDP_TIMEOUT"; this.fail(error); }, timeoutMs);
      this.pending.set(id, { resolve: value => finish(resolve, value), reject: error => finish(reject, error) });
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch (error) {
        if (this.socket.readyState !== WebSocket.OPEN) this.disconnected();
        else finish(reject, error);
      }
    });
  }
  async evaluate(sessionId, expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error("动画页面无法完成渲染");
    return result.result?.value;
  }
  close() { try { this.socket.close(); } catch {} }
}

export async function captureScreenshot(client, params, sessionId) {
  try { return await client.send("Page.captureScreenshot", params, sessionId, 5000); }
  catch (error) {
    if (error.code === "CDP_TIMEOUT" || !/Unable to capture screenshot/.test(error.message)) throw error;
    // Reawaken the page compositor; headless view screenshots can return black pixels.
    await client.send("Page.bringToFront", {}, sessionId, 2000);
    try { return await client.send("Page.captureScreenshot", params, sessionId, 5000); }
    catch (failure) { failure.code ||= "CDP_CAPTURE"; throw failure; }
  }
}

function captureFrames() {
  const callbacks = new Map(), timers = new Map(), animations = new WeakMap(), svgAnimations = new WeakMap();
  const reportCallbackError = window.reportError.bind(window);
  const NativeDate = Date, origin = performance.now(), epoch = NativeDate.now(); let id = 0, elapsed = 0;
  // Control page animation time without pausing Edge's compositor and SVG filter paint tasks.
  Object.defineProperty(performance, "now", { value: () => origin + elapsed });
  function AnimationDate(...args) {
    if (!new.target) return new NativeDate(epoch + elapsed).toString();
    return Reflect.construct(NativeDate, args.length ? args : [epoch + elapsed], new.target);
  }
  Object.setPrototypeOf(AnimationDate, NativeDate); AnimationDate.prototype = NativeDate.prototype;
  AnimationDate.now = () => Math.floor(epoch + elapsed); window.Date = AnimationDate;
  const schedule = (callback, delay, repeating, args) => {
    if (typeof callback !== "function") throw new TypeError("GIF 动画计时器需要函数回调");
    const milliseconds = Number(delay) || 0, interval = Math.max(repeating ? 1 : 0, Number.isFinite(milliseconds) ? milliseconds : 0);
    timers.set(++id, { callback, args, at: elapsed + interval, interval: repeating ? interval : null }); return id;
  };
  window.setTimeout = (callback, delay, ...args) => schedule(callback, delay, false, args);
  window.setInterval = (callback, delay, ...args) => schedule(callback, delay, true, args);
  window.clearTimeout = window.clearInterval = key => timers.delete(key);
  window.requestAnimationFrame = callback => {
    if (typeof callback !== "function") throw new TypeError("requestAnimationFrame requires a function");
    callbacks.set(++id, callback); return id;
  };
  window.cancelAnimationFrame = key => callbacks.delete(key);
  function invoke(callback, args) {
    try { callback.apply(window, args); }
    catch (error) { reportCallbackError(error); }
  }
  function positionAnimations() {
    for (const animation of document.getAnimations()) {
      let state = animations.get(animation);
      if (!state) {
        state = { at: elapsed, time: animation.currentTime || 0, playing: animation.playState !== "paused", rate: animation.playbackRate };
        animations.set(animation, state); animation.pause();
      }
      if (state.playing) animation.currentTime = state.time + (elapsed - state.at) * state.rate;
    }
    for (const svg of document.querySelectorAll("svg")) {
      let state = svgAnimations.get(svg);
      if (!state) {
        state = { at: elapsed, time: svg.getCurrentTime(), playing: !svg.animationsPaused() };
        svgAnimations.set(svg, state); svg.pauseAnimations();
      }
      if (state.playing) svg.setCurrentTime(state.time + (elapsed - state.at) / 1000);
    }
  }
  document.addEventListener("DOMContentLoaded", positionAnimations, { once: true });
  Object.defineProperty(window, "__magpieGifFrame", { value: async at => {
    for (let count = 0; ; count++) {
      let nextId, next;
      for (const [key, timer] of timers) if (timer.at <= at && (!next || timer.at < next.at)) { nextId = key; next = timer; }
      if (!next) break;
      if (count >= 10000) throw new Error("GIF 动画计时器过多");
      elapsed = next.at;
      if (next.interval === null) timers.delete(nextId); else next.at += next.interval;
      invoke(next.callback, next.args); await Promise.resolve();
    }
    elapsed = at;
    for (const key of [...callbacks.keys()]) {
      const callback = callbacks.get(key);
      if (!callback) continue;
      callbacks.delete(key);
      invoke(callback, [performance.now()]); await Promise.resolve();
    }
    positionAnimations();
  } });
}

async function launchEdge(profile, html, { width, height, durationMs, fps, signal, report }) {
  let portReallocated = false, renderRetried = false;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const isolated = join(profile, String(attempt));
    await mkdir(isolated, { mode: 0o700 });
    report({ stage: "browser-start", attempt: attempt + 1, frame: 0 });
    try { return await renderEdge(isolated, html, { width, height, durationMs, fps, signal, report }); }
    catch (error) {
      report({ event: "attempt-failed", code: error.code || "RENDER_ERROR" });
      if (signal?.aborted) throw error;
      if (error.code === 'CDP_PORT_BLOCKED' && !portReallocated) portReallocated = true;
      else if (["CDP_TIMEOUT", "CDP_CONNECTION", "CDP_CAPTURE"].includes(error.code) && !renderRetried) renderRetried = true;
      else throw error;
    }
  }
}

async function edgeEndpoint(path) {
  const text = await readFile(path, 'utf8').catch(() => '');
  const [port, endpoint] = text.trim().split(/\r?\n/);
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !endpoint?.startsWith('/devtools/browser/')) return null;
  return `ws://127.0.0.1:${port}${endpoint}`;
}

async function renderEdge(profile, html, { width, height, durationMs, fps, signal, report }) {
  if (process.platform !== "win32") throw invalid("首版 GIF 渲染需要 Windows Edge", 501);
  const executable = await edgeExecutable(), bin = join(profile, "DevToolsActivePort"), absolute = resolve(profile);
  const env = { ...process.env, TEMP: absolute, TMP: absolute, TMPDIR: absolute };
  const child = childProcess.spawn(executable, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--no-proxy-server", "--remote-debugging-port=0", `--user-data-dir=${absolute}`, `--window-size=${width},${height}`, "about:blank"], { stdio: "ignore", windowsHide: true, env });
  const exited = new Promise(resolve => child.once("close", resolve));
  report({ stage: "browser-connect", pid: child.pid });
  let client, sessionId, targetId, stopping;
  const stop = () => stopping ||= (async () => {
    if (client) {
      // A normal browser exit releases its profile lock before the directory is removed.
      await client.send("Browser.close", {}, undefined, 1000).catch(() => {});
      await Promise.race([exited, wait(1000)]);
    }
    if (process.platform === "win32") {
      try { await stopEdgeProfile(executable, absolute); } finally { client?.close(); }
    } else if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    }
    await Promise.race([exited, wait(2000)]);
    client?.close();
  })();
  try {
    child.once("error", () => {});
    const exitedEarly = () => (child.exitCode !== null && child.exitCode !== 0) || child.signalCode !== null;
    const refreshEndpoint = () => edgeEndpoint(bin);
    let endpoint;
    for (let attempt = 0; attempt < 120; attempt++) {
      signal?.throwIfAborted();
      // A successful launcher exit can hand off to a new Edge process that is
      // still publishing DevToolsActivePort for this same isolated profile.
      if (exitedEarly()) throw new Error("Edge GIF 渲染进程提前退出");
      endpoint = await refreshEndpoint();
      if (endpoint) break;
      await wait(100, signal);
    }
    if (!endpoint) throw Object.assign(new Error("Edge GIF 渲染连接未启动，可尝试缩短临时目录路径后重试"), { code: "CDP_CONNECTION" });
    client = await DevTools.connect(endpoint, { signal, report, exited: exitedEarly, refreshEndpoint });
    signal?.throwIfAborted();
    report({ stage: "page-load" });
    ({ targetId } = await client.send("Target.createTarget", { url: "about:blank" }));
    ({ sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true }));
    await client.send("Page.bringToFront", {}, sessionId);
    await client.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
    await client.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 255, g: 255, b: 255, a: 1 } }, sessionId);
    await client.send("Page.enable", {}, sessionId); await client.send("Runtime.enable", {}, sessionId);
    await client.send("Network.enable", {}, sessionId);
    await client.send("Network.setBlockedURLs", { urls: ["http://*", "https://*", "ws://*", "wss://*", "file://*", "ftp://*"] }, sessionId);
    await client.send("Page.setDownloadBehavior", { behavior: "deny" }, sessionId);
    const renderURL = "https://magpie-gif.invalid/animation";
    let served = false;
    client.onRequest = (request, session) => {
      if (!served && session === sessionId && request.resourceType === "Document" && request.request.url === renderURL) {
        served = true;
        return client.send("Fetch.fulfillRequest", { requestId: request.requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }, { name: "Content-Security-Policy", value: PREVIEW_POLICY }], body: Buffer.from(html).toString("base64") }, session);
      }
      return client.send("Fetch.failRequest", { requestId: request.requestId, errorReason: "BlockedByClient" }, session);
    };
    await client.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId);
    await client.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${captureFrames.toString()})()` }, sessionId);
    await client.send("Page.navigate", { url: renderURL }, sessionId);
    const readyAt = performance.now() + 10000;
    while (performance.now() < readyAt) {
      signal?.throwIfAborted();
      if (await client.evaluate(sessionId, "document.readyState === 'complete' && !!document.body")) break;
      await wait(40, signal);
    }
    if (!served || !await client.evaluate(sessionId, "document.readyState === 'complete' && !!document.body")) throw new Error("动画页面加载超时");
    await client.evaluate(sessionId, "window.__magpieGifFrame(0)");
    report({ stage: "first-paint" });
    await captureScreenshot(client, { format: "png", fromSurface: true }, sessionId);
    const frames = [], frameTotal = Math.ceil(durationMs / (1000 / fps)); let elapsed = 0, simulated = 0, capturedBytes = 0;
    for (let index = 0; index < frameTotal; index++) {
      signal?.throwIfAborted();
      const at = index * 1000 / fps;
      // End each interval with a real draw at its presentation time, retaining the 60 Hz callback count.
      const ticks = Math.floor(at * 60 / 1000 + 0.000001) - simulated, before = elapsed;
      for (let tick = 1; tick <= ticks; tick++) {
        signal?.throwIfAborted();
        const tickAt = before + (at - before) * tick / ticks;
        await client.evaluate(sessionId, `window.__magpieGifFrame(${tickAt})`); elapsed = tickAt;
      }
      simulated += ticks;
      report({ stage: "capture", frame: index + 1, frames: frameTotal });
      const { data } = await captureScreenshot(client, { format: "png", fromSurface: true, captureBeyondViewport: false, clip: { x: 0, y: 0, width, height, scale: 1 } }, sessionId);
      capturedBytes = appendCaptureFrame(frames, Buffer.from(data, "base64"), at, capturedBytes);
    }
    report({ stage: "palette" });
    const perFrame = Math.ceil(262144 / frames.length), samples = new Uint8Array(perFrame * frames.length * 4);
    for (let index = 0; index < frames.length; index++) {
      await yieldToServer();
      signal?.throwIfAborted();
      const rgba = decodeScreenshot(frames[index].png, width, height);
      for (let pixel = 0; pixel < perFrame; pixel++) {
        const from = Math.floor((pixel + .5) * width * height / perFrame) * 4;
        samples.set(rgba.subarray(from, from + 4), (index * perFrame + pixel) * 4);
      }
    }
    await yieldToServer(); signal?.throwIfAborted();
    const palette = quantize(samples, 255, { format: "rgb565" });
    // A fixed lookup avoids per-frame, first-seen-color cache changes in otherwise identical pixels.
    const paletteMap = new Uint8Array(65536);
    for (let color = 0; color < paletteMap.length; color++) {
      if (!(color % 1024)) { await yieldToServer(); signal?.throwIfAborted(); }
      paletteMap[color] = nearestColorIndex(palette, [(color >> 11) * 8 + 4, ((color >> 5) & 63) * 4 + 2, (color & 31) * 8 + 4]);
    }
    const transparentIndex = palette.length; palette.push([0, 0, 0]);
    const encoder = GIFEncoder(); let previous;
    report({ stage: "encode" });
    for (let index = 0; index < frames.length; index++) {
      await yieldToServer();
      signal?.throwIfAborted();
      const rgba = decodeScreenshot(frames[index].png, width, height);
      const indexed = new Uint8Array(width * height);
      for (let pixel = 0, from = 0; pixel < indexed.length; pixel++, from += 4) {
        indexed[pixel] = paletteMap[(rgba[from] >> 3) << 11 | (rgba[from + 1] >> 2) << 5 | rgba[from + 2] >> 3];
      }
      // Transparent unchanged pixels preserve the prior canvas, including detailed static textures.
      const delta = indexed.slice();
      if (previous) for (let pixel = 0; pixel < indexed.length; pixel++) if (indexed[pixel] === previous[pixel]) delta[pixel] = transparentIndex;
      const delay = Math.max(20, Math.round((frames[index + 1]?.at ?? durationMs) / 10) * 10 - Math.round(frames[index].at / 10) * 10);
      encoder.writeFrame(delta, width, height, { ...(index ? {} : { palette }), transparent: index > 0, transparentIndex, delay, repeat: 0, dispose: 1 });
      previous = indexed;
    }
    encoder.finish(); const bytes = Buffer.from(encoder.bytes());
    if (bytes.length < 100 || bytes.length > GIF_LIMIT) throw new Error(bytes.length > GIF_LIMIT ? "GIF 超出 8 MiB，请简化动画后重试" : "生成的 GIF 内容为空");
    return bytes;
  } finally { await stop(); report({ event: "browser-stopped" }); }
}

async function nativeAction(action, path, signal) {
  signal?.throwIfAborted();
  if (process.platform !== "win32") throw invalid("此系统暂不支持 GIF 文件复制或保存窗口", 501);
  const saving = action === "save-file";
  const helper = await verifiedWindowsHelper(saving ? "json-save/SaveFile.ps1" : "gifenc/CopyGif.ps1");
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let child, stdout = "", failure;
    const command = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), args = saving ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", helper, path, String(process.ppid)] : ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", helper, path];
    try { child = childProcess.spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, ...(signal ? { signal } : {}) }); }
    catch { reject(invalid("无法启动 GIF 文件操作，请重试")); return; }
    const stop = error => { if (!failure) { failure = error; child.kill(); } };
    const timeout = setTimeout(() => stop(invalid("GIF 文件操作等待超时", 504)), FILE_ACTION_TIMEOUT); timeout.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", data => {
      if (failure) return;
      if (stdout.length + data.length > 16384) stop(invalid("GIF 文件操作返回的数据无效"));
      else stdout += data;
    });
    child.once("error", () => { failure ||= invalid("无法打开 GIF 文件操作，请重试"); });
    child.once("close", code => {
      clearTimeout(timeout);
      if (signal?.aborted) { reject(invalid("GIF 文件操作已取消", 409)); return; }
      if (failure) { reject(failure); return; }
      if (code !== 0) { reject(invalid("GIF 文件操作失败，请重试")); return; }
      const encoded = stdout.trim();
      if (!encoded) { resolve(null); return; }
      if (saving) { resolve(encoded); return; }
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) { reject(invalid("GIF 文件复制确认无效")); return; }
      resolve(Buffer.from(encoded, "base64").toString("utf8"));
    });
  });
}

async function outputPath(root, path) {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path) || /^\\\\/.test(path) || !path.toLowerCase().endsWith(".gif")) throw invalid("请选择本机的 GIF 文件保存位置");
  const parent = await realpath(dirname(path));
  if (/^\\\\/.test(parent)) throw invalid("请选择本机的 GIF 文件保存位置");
  const target = join(parent, basename(path));
  if (resolve(target) === resolve(root) || inside(root, resolve(target))) throw invalid("请将 GIF 保存到临时目录之外");
  try { const stat = await lstat(target); if (!stat.isFile() || stat.isSymbolicLink()) throw invalid("保存目标不是普通 GIF 文件"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return target;
}

export class GIFExports {
  constructor({ root = join(tmpdir(), "magpie-pelican-gifs"), dataDir, writeSessionMarker = writeFile } = {}) {
    this.root = resolve(root); this.session = join(this.root, randomUUID()); this.writeSessionMarker = writeSessionMarker; this.entries = new Map(); this.generating = false;
    // Scope retention by the single-writer directory without lengthening Edge's profile path.
    const dir = dataDir && resolve(dataDir);
    this.owner = dir ? JSON.stringify({ schema: 'magpie-gif-session-v2',
      scope: createHash('sha256').update(process.platform === 'win32' ? dir.toLowerCase() : dir).digest('hex') }) : SESSION_OWNER;
    this.abort = new AbortController(); this.job = null;
    this.copyJobs = new Map(); this.saveJobs = new Set(); this.deletingFiles = new Map();
  }

  async init() {
    await this.sweep(); await this.prune();
    const { files } = await this.usage();
    for (const file of files) this.entries.set(basename(file.path, ".gif"), { path: file.path, size: file.size, createdAt: file.modifiedAt });
  }

  async sweep({ signal } = {}) {
    signal?.throwIfAborted();
    await this.initRoot();
    const cutoff = Date.now() - KEEP_FOR;
    for (const [id, entry] of this.entries) if (entry.createdAt < cutoff) await this.remove(id, { signal });
    for (const name of await readdir(this.root)) {
      signal?.throwIfAborted();
      if (!UUID.test(name)) continue;
      try {
      const path = join(this.root, name), stat = await presentStat(path);
      if (!stat?.isDirectory() || stat.isSymbolicLink() || !inside(this.root, resolve(path))) continue;
      const owner = await sessionOwner(path);
      if (owner !== this.owner && owner !== SESSION_OWNER) continue;
      // A legacy service can start a copy just before expiry. Allow the old
      // helper's full timeout plus one minute for it to exit before sweeping.
      const expireBefore = owner === this.owner ? cutoff : cutoff - FILE_ACTION_TIMEOUT - 60_000;
      await plainDirectory(path);
      for (const file of await readdir(path)) {
        signal?.throwIfAborted();
        const child = join(path, file), info = await presentStat(child);
        if (!info || info.isSymbolicLink() || info.mtimeMs >= expireBefore) continue;
        if (file.endsWith(".gif") && UUID.test(file.slice(0, -4)) && info.isFile()) await this.#removeGifFile(child, signal);
        else if (info.isDirectory() && (COMPACT_PROFILE.test(file) || (file.startsWith("browser-") && UUID.test(file.slice(8))))) {
          await plainDirectory(child); signal?.throwIfAborted(); await removeBrowserProfile(child);
        }
      }
      if (path !== this.session && stat.mtimeMs < expireBefore && (await readdir(path)).every(file => file === SESSION_MARKER)) {
        signal?.throwIfAborted();
        await rm(path, { recursive: true, force: true });
      }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }

  async initRoot() {
    await plainDirectory(this.root, true); await mkdir(this.root, { recursive: true }); await plainDirectory(this.root);
    let created = false;
    try {
      await mkdir(this.session, { mode: 0o700 }); created = true;
      await this.writeSessionMarker(join(this.session, SESSION_MARKER), this.owner, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (created && !await ownedSession(this.session, this.owner).catch(() => false)) await discardUnownedSession(this.session, this.owner);
      if (error.code !== "EEXIST") throw error;
    }
    if (!await ownedSession(this.session, this.owner)) throw invalid("GIF 临时会话目录已改变");
    await plainDirectory(this.session);
  }

  async usage({ signal } = {}) {
    let size = 0; const files = [];
    for (const name of await readdir(this.root)) {
      signal?.throwIfAborted();
      if (!UUID.test(name)) continue;
      try {
      const directory = join(this.root, name), info = await presentStat(directory);
      if (!info?.isDirectory() || info.isSymbolicLink() || !inside(this.root, resolve(directory)) || !await ownedSession(directory, this.owner)) continue;
      for (const file of await readdir(directory)) {
        signal?.throwIfAborted();
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.gif$/.test(file)) continue;
        const path = join(directory, file), stat = await presentStat(path);
        if (stat?.isFile() && !stat.isSymbolicLink()) { size += stat.size; files.push({ path, size: stat.size, modifiedAt: stat.mtimeMs }); }
      }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    return { count: files.length, size, files };
  }

  async prune(newestPath, { signal } = {}) {
    const { files } = await this.usage({ signal }), newest = newestPath && files.find(file => file.path === newestPath);
    signal?.throwIfAborted();
    if (newestPath && !newest) throw invalid("GIF 临时文件生成后无法校验");
    let count = files.length, size = files.reduce((total, file) => total + file.size, 0);
    const oldest = files.filter(file => !newestPath || file.path !== newestPath).sort((a, b) => a.modifiedAt - b.modifiedAt);
    const removed = [];
    for (const file of oldest) {
      if (count <= FILE_LIMIT && size <= TOTAL_LIMIT) break;
      const directory = dirname(file.path);
      await plainDirectory(directory);
      if (!inside(this.root, resolve(directory)) || !await ownedSession(directory, this.owner)) throw invalid("GIF 临时会话目录已改变");
      const stat = await presentStat(file.path);
      const id = basename(file.path, ".gif");
      if (!stat) { count--; size -= file.size; removed.push(id); this.entries.delete(id); continue; }
      if (!stat.isFile() || stat.isSymbolicLink()) throw invalid("GIF 临时文件已改变，无法安全清理");
      await this.#removeGifFile(file.path, signal);
      count--; size -= stat.size;
      removed.push(id); this.entries.delete(id);
    }
    if (count > FILE_LIMIT || size > TOTAL_LIMIT) throw invalid("无法清理最旧的临时 GIF，请检查临时目录权限", 500);
    return removed;
  }

  async generate(html, options = {}) {
    if (this.generating) throw invalid("已有 GIF 正在生成，请完成后再试", 409);
    if (typeof html !== "string" || !html || Buffer.byteLength(html) > SOURCE_LIMIT) throw invalid("动画源码超过 3 MiB，无法导出 GIF", 413);
    options ??= {};
    if (typeof options !== "object" || Array.isArray(options)) throw invalid("GIF 导出参数无效");
    const width = boundedInteger(options.width, 960, 180, 960), height = boundedInteger(options.height, 600, 100, 600);
    const durationMs = boundedInteger(options.durationMs, 4000, 500, 6000), fps = boundedInteger(options.fps, 25, 4, 25);
    this.abort.signal.throwIfAborted(); options.signal?.throwIfAborted();
    const deadline = new AbortController(), timeout = setTimeout(() => deadline.abort(), 60000); timeout.unref?.();
    options = { ...options, signal: AbortSignal.any([this.abort.signal, deadline.signal, ...(options.signal ? [options.signal] : [])]) };
    const started = performance.now(), taskId = randomUUID(), state = {};
    const report = update => {
      const elapsedMs = Math.floor(performance.now() - started);
      if (update.stage === "browser-start") { delete state.pid; delete state.frames; delete state.code; }
      Object.assign(state, update);
      if (update.event || update.stage !== "capture" || update.frame === 1 || update.frame % 25 === 0) {
        console.error(`[pelican-bench] GIF ${JSON.stringify({ taskId, ...(UUID.test(options.runId || "") ? { runId: options.runId } : {}), ...state, event: update.event || "progress", elapsedMs })}`);
      }
      try { options.onProgress?.({ taskId, stage: state.stage, attempt: state.attempt, frame: state.frame, frames: state.frames, elapsedMs }); } catch {}
      delete state.event;
    };
    const { signal } = options;
    this.generating = true;
    let finished; this.job = new Promise(resolve => { finished = resolve; });
    const id = randomUUID(), profile = join(this.session, `b-${id.replaceAll("-", "")}`), path = join(this.session, `${id}.gif`);
    let profileCreated = false, preserveProfile = false;
    try {
      report({ stage: "prepare" });
      await this.sweep({ signal });
      signal.throwIfAborted();
      await mkdir(profile, { mode: 0o700 });
      profileCreated = true;
      const bytes = await launchEdge(profile, html, { width, height, durationMs, fps, signal, report });
      signal.throwIfAborted();
      report({ stage: "retention" });
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      this.entries.set(id, { path, size: bytes.length, createdAt: Date.now() });
      const removed = await this.prune(path, { signal });
      report({ stage: "complete", event: "complete", size: bytes.length });
      return { id, name: `magpie-animation-${id.slice(0, 8)}.gif`, size: bytes.length, width, height, fps, frames: Math.ceil(durationMs * fps / 1000), durationMs, expiresAt: new Date(Date.now() + KEEP_FOR).toISOString(), removed };
    } catch (error) {
      preserveProfile = error.code === 'EDGE_CLEANUP';
      if (this.entries.has(id)) await this.remove(id).catch(() => {});
      report({ event: "failed", code: deadline.signal.aborted ? "GIF_DEADLINE" : signal.aborted ? "GIF_CANCELLED" : error.code || "RENDER_ERROR" });
      if (deadline.signal.aborted) throw invalid(`GIF 生成超过 60 秒，已停止；任务 ${taskId.slice(0, 8)}，阶段 ${state.stage}`, 504);
      if (signal.aborted) throw invalid("GIF 生成已取消", 409);
      throw error.status ? error : invalid(`${error.message || "GIF 生成失败，请重试"}（任务 ${taskId.slice(0, 8)}，阶段 ${state.stage}${state.stage === "capture" ? `，帧 ${state.frame}/${state.frames}` : ""}）`, 502);
    } finally {
      try {
        if (profileCreated && !preserveProfile && inside(this.session, resolve(profile))) {
          await plainDirectory(this.session);
          await removeBrowserProfile(profile, 7);
        }
      } finally {
        clearTimeout(timeout); this.generating = false; this.job = null; finished();
      }
    }
  }

  async entry(id) {
    if (!UUID.test(id || "")) throw invalid("GIF 文件标识无效");
    const entry = this.entries.get(id);
    if (!entry) throw invalid("GIF 临时文件不存在或已过期", 404);
    const path = resolve(entry.path), directory = dirname(path);
    if (!inside(this.root, path) || dirname(directory) !== this.root || basename(path) !== `${id}.gif`) throw invalid("GIF 临时文件路径无效");
    try { await plainDirectory(this.root); await plainDirectory(directory); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.entries.delete(id);
      throw invalid("GIF 临时文件不存在或已过期", 404);
    }
    if (!await ownedSession(directory, this.owner)) throw invalid("GIF 临时文件不存在或已过期", 404);
    let stat;
    try { stat = await lstat(path); } catch (error) { if (error.code === "ENOENT") { this.entries.delete(id); throw invalid("GIF 临时文件不存在或已过期", 404); } throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > GIF_LIMIT || Date.now() - entry.createdAt > KEEP_FOR) {
      if (!this.copyJobs.has(id)) await this.remove(id);
      throw invalid("GIF 临时文件不存在或已过期", 404);
    }
    return entry;
  }

  async read(id) { return readFile((await this.entry(id)).path); }

  async save(id, { signal } = {}) {
    const savingSignal = AbortSignal.any(signal ? [this.abort.signal, signal] : [this.abort.signal]);
    savingSignal.throwIfAborted();
    const { promise: finished, resolve: finish } = Promise.withResolvers();
    this.saveJobs.add(finished);
    try {
      const bytes = await this.read(id), filename = `magpie-animation-${id.slice(0, 8)}.gif`, selected = await nativeAction("save-file", filename, savingSignal);
      if (!selected) return { cancelled: true };
      savingSignal.throwIfAborted();
      const target = await outputPath(this.root, selected), temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
      try { savingSignal.throwIfAborted(); await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 }); savingSignal.throwIfAborted(); await rename(temporary, target); }
      catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        if (savingSignal.aborted) throw invalid("GIF 文件操作已取消", 409);
        throw error.code === "ENOENT" ? invalid("GIF 临时文件已过期，请重新生成", 404) : invalid("无法写入 GIF，请换一个可写位置再试", 502);
      }
      return { path: target };
    } finally { this.saveJobs.delete(finished); finish(); }
  }

  async copy(id, { signal } = {}) {
    this.abort.signal.throwIfAborted();
    if (this.copyJobs.has(id)) throw invalid("此 GIF 正在复制，请稍后重试", 409);
    if (this.deletingFiles.has(this.entries.get(id)?.path)) throw invalid("GIF 临时文件正在清理，请重新生成", 409);
    let finish; this.copyJobs.set(id, new Promise(resolve => { finish = resolve; }));
    try {
      const path = (await this.entry(id)).path;
      if (await nativeAction("copy-file", path, AbortSignal.any([this.abort.signal, ...(signal ? [signal] : [])])) === null) throw invalid("没有复制 GIF 文件，请重试", 502);
      return { copied: true };
    } finally { this.copyJobs.delete(id); finish(); }
  }

  async #removeGifFile(path, signal) {
    const id = basename(path, ".gif");
    for (let copying; (copying = this.copyJobs.get(id)); ) await waitForCopy(copying, signal);
    signal?.throwIfAborted();
    const pending = this.deletingFiles.get(path);
    if (pending) return pending;
    const removal = rm(path, { force: true }).finally(() => this.deletingFiles.delete(path));
    this.deletingFiles.set(path, removal);
    return removal;
  }

  async remove(id, { signal } = {}) {
    if (!UUID.test(id || "")) throw invalid("GIF 文件标识无效");
    signal?.throwIfAborted();
    const entry = this.entries.get(id);
    if (!entry) return { removed: false };
    const path = resolve(entry.path), directory = dirname(path);
    if (!inside(this.root, path) || dirname(directory) !== this.root || basename(path) !== `${id}.gif`) throw invalid("GIF 临时文件路径无效");
    try { await plainDirectory(this.root); await plainDirectory(directory); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.entries.delete(id);
      return { removed: true };
    }
    if (!await ownedSession(directory, this.owner)) throw invalid("GIF 临时会话目录已改变");
    try { const stat = await lstat(path); if (stat.isFile() && !stat.isSymbolicLink()) await this.#removeGifFile(path, signal); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    this.entries.delete(id);
    return { removed: true };
  }

  async close() {
    this.abort.abort(); await this.job; await Promise.all([...this.copyJobs.values(), ...this.saveJobs]);
    if (inside(this.root, resolve(this.session)) && await ownedSession(this.session, this.owner)) {
      await plainDirectory(this.session);
      if ((await readdir(this.session)).every(name => name === SESSION_MARKER)) await rm(this.session, { recursive: true, force: true });
    }
  }
}
