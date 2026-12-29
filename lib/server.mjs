import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { Gateway, DEFAULT_PROMPT, invalid, safeError } from "./gateway.mjs";
import { RunStore, UUID, ACTIVE } from "./store.mjs";
import { Runner, HISTORY_TIME_ZONE } from "./runner.mjs";
import { batchKey } from "./history-groups.mjs";
import { PREVIEW_POLICY, previewDocument, publicFields, summary } from "./result.mjs";
import { openBrowser, openDirectory } from "./browser.mjs";
import { saveJSON, checkExportSize } from "./export.mjs";
import { FingerprintBank } from "./fingerprint-bank.mjs";
import { GIFExports } from "./gif-export.mjs";
import { Favorites } from "./favorites.mjs";
import { Scheduler } from "./scheduler.mjs";
import { CANDY_PROMPT, CANDY_VERSION } from "./candy.mjs";
import metadata from "../package.json" with { type: "json" };
import { acquireDataOwner } from "./data-owner.mjs";
import { Settings } from "./settings.mjs";
import { Annotations } from "./annotations.mjs";
import { UsageLedger } from './usage-ledger.mjs';
import { QueuePolicy, DEFAULT_QUEUE } from './queue-policy.mjs';
import { ConfigTransfer, recoverConfigJournal } from './config-transfer.mjs';
import { suiteCatalog } from './suites.mjs';
import { requestBodyLimit, assertBodySize } from './request-limits.mjs';

const UI = fileURLToPath(new URL("../ui/", import.meta.url));
const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const JAVASCRIPT = "text/javascript; charset=utf-8";
const DAILY_GROUP_BODY_LIMIT = 1024 * 1024;
const CLEANUP_BODY_LIMIT = 2 * DAILY_GROUP_BODY_LIMIT;
const MIME = { "index.html": "text/html; charset=utf-8", "app.js": JAVASCRIPT, "favorites.js": JAVASCRIPT, "history-preview.mjs": JAVASCRIPT, "batch-retest.mjs": JAVASCRIPT, "retest.mjs": JAVASCRIPT, "result-insights.mjs": JAVASCRIPT, "style.css": "text/css; charset=utf-8", "polish.css": "text/css; charset=utf-8", "enhancements.css": "text/css; charset=utf-8", "icon.png": "image/png" };
const PUBLIC_MODULES = Object.fromEntries(["history-groups.mjs", "diagnostics.mjs", "comparison.mjs", "test-parameters.mjs", "progress.mjs", "targets.mjs", 'suites.mjs', 'candy.mjs', 'experiments.mjs', 'history-index.mjs', 'api-protocol.mjs', 'request-plan.mjs', 'request-limits.mjs', 'preview.mjs'].map(name => [`lib/${name}`, fileURLToPath(new URL(`./${name}`, import.meta.url))]));
const SECRET_HEADER = "x-pelican-token";
MIME["settings.mjs"] = JAVASCRIPT;
MIME['request-controls.mjs'] = JAVASCRIPT;
MIME['workbench.css'] = 'text/css; charset=utf-8';
MIME["run-progress.mjs"] = JAVASCRIPT;
for (const file of ['account-targets.mjs', 'experiments.mjs', 'run-notes.mjs', 'lab-tools.mjs', 'presets.mjs', 'changelog.mjs', 'release-notes.mjs']) MIME[file] = JAVASCRIPT;
const scriptAliases = new Map(Object.keys(MIME).filter(name => MIME[name] === JAVASCRIPT).map(name => [`ui/${name}`, name]));

export function publicAsset(path) {
  const file = path === '/' ? 'index.html' : scriptAliases.get(path.slice(1)) ?? path.slice(1);
  if (Object.hasOwn(PUBLIC_MODULES, file)) return { file, type: JAVASCRIPT, location: PUBLIC_MODULES[file] };
  if (Object.hasOwn(MIME, file)) return { file, type: MIME[file], location: join(UI, file) };
  return null;
}

async function buildWebScript() {
  const build = await Bun.build({ entrypoints: [join(UI, 'app.js')], root: PLUGIN_DIR, target: 'browser',
    format: 'iife', env: 'disable', minify: { whitespace: true }, write: false });
  if (!build.success || build.outputs.length !== 1 || build.outputs[0].kind !== 'entry-point') throw new Error('网页脚本打包失败');
  return (await build.outputs[0].text()).replace(/<(?=!--|\/script\b)/gi, '\\x3c');
}

function responseSignal(req, res) {
  const controller = new AbortController(), cancel = () => controller.abort();
  if (req.aborted || res.destroyed) cancel();
  else {
    req.once("aborted", cancel);
    res.once("close", () => { if (!res.writableEnded) cancel(); });
  }
  return controller.signal;
}

async function jsonBody(req, maxBytes = 65536) {
  let size = 0; const chunks = [];
  for await (const bytes of req) {
    size += bytes.length;
    assertBodySize(size, maxBytes);
    chunks.push(bytes);
  }
  let body;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw invalid("请求不是有效 UTF-8 JSON"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("请求 JSON 需为对象");
  // Bound nesting before downstream snapshots clone user-supplied JSON.
  const pending = [[body, 0]];
  while (pending.length) {
    const [value, depth] = pending.pop();
    if (depth > 64) throw invalid("请求 JSON 嵌套过深，最多支持 64 层");
    for (const child of Object.values(value)) if (child && typeof child === "object") pending.push([child, depth + 1]);
  }
  return body;
}

const PRIVATE_EXPORT_FIELDS = new Set([
  "previewKey", "files", "account", "accountTarget", "accountId", "providerAccount", "requestedAccountId", "reportedAccountId",
  "targetKey", "compareKey", "keyId", "keyName", "apiKey", "payload", "bank", "provenance",
  "requestId", "request_id", "response_id", "physicalRequestId", "physicalRequests", "favoriteId", "plans",
]);
function sharingOption(value) {
  if (value !== undefined && typeof value !== "boolean") throw invalid("分享导出选项需为布尔值");
  return value === true;
}
function batchExport(id, members, extra = {}, shareMode = false) {
  const kinds = [...new Set(members.map(run => run.kind || "pelican"))];
  return { schema: "pelican-batch-v1", batchId: id, kind: kinds[0], kinds, exportedAt: new Date().toISOString(), ...extra,
    ...(shareMode ? { shareMode: true } : {}),
    runs: members.map(member => {
      const { previewKey, ...run } = publicFields(member);
      if (run.kind === 'candy' && run.status === 'completed' && run.routing?.verification === 'mismatch') {
        run.candy = { ...run.candy, excludedReason: 'account_mismatch' };
      }
      return shareMode ? JSON.parse(JSON.stringify(run, (key, value) => PRIVATE_EXPORT_FIELDS.has(key) ? undefined : value)) : run;
    }) };
}

function equalSecret(got, want) {
  const value = Buffer.from(typeof got === "string" ? got : "");
  const secret = Buffer.from(want);
  return value.length === secret.length && timingSafeEqual(value, secret);
}

function cleanupFailures(result) {
  return [...result.errors,
    ...(result.annotationErrors || []).map(error => ({ error: `记录注释：${error}` })),
    ...(result.receiptErrors || []).map(error => ({ error: `清理凭据：${error}` })),
    ...(result.bankErrors || []).map(error => ({ error: `参考库：${error}` }))];
}

export async function startServer({ port = 3489, dataDir, gatewayUrl, gatewayKey, gatewayConfigDir, directTransport, bankSource, bankDir, timeoutMs = 600000, startupTimeoutMs = 30000, retentionNow = Date.now, openPreview = openBrowser, openStorage = openDirectory, saveExport = saveJSON, gifService, hostSessions, configTransferIO } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw invalid("服务端口需为 1–65535 的整数");
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1) throw invalid("启动等待时间需为正整数");
  const addr = process.env.MAGPIE_ADDR;
  const defaultURL = addr ? (/^https?:\/\//.test(addr) ? addr : `http://${addr}`) : "http://127.0.0.1:3425";
  const gateway = new Gateway({ url: gatewayUrl || defaultURL, key: gatewayKey || process.env.MAGPIE_GATEWAY_KEY || "magpie", configDir: gatewayConfigDir, directTransport });
  const dir = dataDir || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "magpie-pelican-bench", "runs");
  const store = new RunStore(dir);
  gifService ??= new GIFExports({ dataDir: store.dir });
  const bank = new FingerprintBank({ dir: bankDir || join(store.dir, ".fingerprint-bank"), source: bankSource || process.env.MAGPIE_PELICAN_BANK_SOURCE });
  let recovery = null, runner = null, favorites = null, scheduler = null, settings = null, annotations = null, usage = null, queuePolicy = null, configTransfer = null, unsubscribe = () => {}, recovered = false, dataOwner = null;
  const favoriteSnapshot = () => favorites.snapshot();
  const token = randomBytes(32).toString("hex");
  let webScript;
  const saveController = new AbortController(); let savingExport = null, exportingBatch = false;
  async function saveSnapshot(snapshot, filename, signal) {
    if (savingExport) throw invalid("已有 JSON 保存窗口，请先完成或取消后再试", 409);
    const savingSignal = AbortSignal.any([saveController.signal, signal]);
    savingSignal.throwIfAborted();
    savingExport = Promise.resolve().then(() => saveExport(snapshot, filename, { signal: savingSignal }));
    try {
      return await savingExport;
    } finally { savingExport = null; }
  }
  async function sendBatch(req, res, id, members, extra = {}, save = false, shareMode = false) {
    if (members.some(run => ACTIVE.has(run.status) || runner.busy(run.id))) throw invalid("本批仍有任务未完成，请结束后再导出", 409);
    if (exportingBatch) throw invalid("已有批次正在导出，请完成后重试", 409);
    const signal = responseSignal(req, res);
    signal.throwIfAborted();
    exportingBatch = true;
    const finished = new Promise(resolve => { res.once("finish", resolve); res.once("close", resolve); });
    try {
      // Reject from the small index before loading any historical output bodies.
      checkExportSize(members.reduce((bytes, run) => bytes + (store.sizes.get(run.id) || Buffer.byteLength(JSON.stringify(run))), 1024));
      const details = []; let bytes = 1024;
      for (const member of members) {
        const run = await runner.read(member.id);
        signal.throwIfAborted();
        if (!run) throw invalid("批次记录已变化，请重新选择", 409);
        bytes += Buffer.byteLength(JSON.stringify(run, null, 2)); checkExportSize(bytes); details.push(run);
      }
      const snapshot = batchExport(id, details, extra, shareMode);
      let result = snapshot;
      if (save) {
        const date = snapshot.date || new Intl.DateTimeFormat("en-CA", { timeZone: HISTORY_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(snapshot.runs[0].createdAt));
        const key = createHash("sha256").update(snapshot.batchId).digest("hex").slice(0, 8);
        const filename = `magpie-model-lab-${date}-${snapshot.kinds.length === 1 ? snapshot.kind : "batch"}-${key}.json`;
        result = await saveSnapshot(snapshot, filename, signal);
      }
      send(req, res, 200, result, undefined, {}, true);
      await finished;
    } finally { exportingBatch = false; }
  }
  const clients = new Set();
  let actualPort = port, closed = false, closing = null, retry = null, retention = null, gifRetention = null, bankChecks = null, listening = false, startupFailed = false, pendingAttempt;
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  ready.catch(() => {});
  const hosts = () => new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
  const origins = () => new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);
  const cors = (req) => ({
    "access-control-allow-origin": req.headers.origin === "null" ? "null" : (origins().has(req.headers.origin) ? req.headers.origin : "null"),
    "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type, x-pelican-token, x-history-snapshot", vary: "Origin",
  });
  const baseHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
  const send = (req, res, status, body, type = "application/json; charset=utf-8", extra = {}, api = false) => {
    if (res.destroyed) return;
    res.writeHead(status, { ...baseHeaders, ...(api ? cors(req) : {}), "content-type": type, ...extra });
    res.end(typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body));
  };
  const history = () => ({ runs: runner.list(), annotations: annotations.projection([...runner.runs.keys()]) });
  const snapshotId = value => value.runs.some(run => ACTIVE.has(run.status)) ? undefined :
    createHash('sha256').update(JSON.stringify(value)).digest('base64url');
  const emit = (res, event, value) => {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 1024 * 1024) { res.destroy(); return; }
    res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  };
  const heartbeat = setInterval(() => { for (const client of clients) emit(client, "heartbeat", {}); }, 15000);
  heartbeat.unref?.();

  const server = createServer(async (req, res) => {
    try {
      if (!hosts().has(String(req.headers.host || "").toLowerCase())) return send(req, res, 403, { error: "Host 不属于本地插件服务" });
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== "null" && !origins().has(origin)) return send(req, res, 403, { error: "请求来源不属于插件页面" });
      const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);
      const path = url.pathname;
      if (hostSessions?.handle(req, res, path)) return;
      const api = path.startsWith("/api/");
      if (api && req.method === "OPTIONS") return send(req, res, 204, "", undefined, {}, true);
      if (api && !equalSecret(req.headers[SECRET_HEADER], token)) return send(req, res, 403, { error: "页面口令失效，请重新打开模型实验室", reload: true }, undefined, {}, true);
      if ((api || path.startsWith("/preview/")) && !recovered) return send(req, res, 503, { error: "服务正在恢复历史或关闭，请稍后重试" }, undefined, {}, api);
      if (api) {
        const writeGuard = () => {
          if (req.method !== 'POST') return;
          if (closed) throw invalid('服务正在关闭', 503);
          if (recovery?.configError || configTransfer?.recoveryError) throw invalid(recovery?.configError || configTransfer.recoveryError, 503);
          if (configTransfer?.maintaining) throw invalid('配置维护期间请稍后重试', 409);
        };
        writeGuard();
        const body = async (limit = requestBodyLimit(path.slice(1))) => { const value = await jsonBody(req, limit); writeGuard(); return value; };
        if (path === "/api/fingerprint/bank/check" && req.method === "POST") return send(req, res, 200, await bank.checkForUpdate({ force: true }), undefined, {}, true);
        const gifGenerate = /^\/api\/runs\/([a-f0-9-]+)\/gif$/.exec(path);
        if (gifGenerate && req.method === "POST") {
          const input = await body(); if (Object.keys(input).length) throw invalid("GIF 生成请求不接受额外参数");
          const run = await runner.read(gifGenerate[1]);
          if (!run || !UUID.test(run.id)) throw invalid("没有找到这个动画", 404);
          if ((run.kind || "pelican") !== "pelican" || run.status !== "completed" || !run.html) throw invalid("只有已完成的动画可以导出 GIF", 409);
          return send(req, res, 201, await gifService.generate(run.html, { signal: responseSignal(req, res), runId: run.id,
            onProgress: progress => { for (const client of clients) emit(client, "gif-progress", { runId: run.id, ...progress }); } }), undefined, {}, true);
        }
        const gifAction = /^\/api\/gifs\/([a-f0-9-]+)(?:\/(file|copy|save|delete))?$/.exec(path);
        if (gifAction) {
          const id = gifAction[1], action = gifAction[2];
          if (action === "file" && req.method === "GET") {
            const bytes = await gifService.read(id);
            return send(req, res, 200, bytes, "image/gif", { "cache-control": "private, no-store", "content-disposition": `inline; filename="magpie-animation-${id.slice(0, 8)}.gif"` }, true);
          }
          if (action === "copy" && req.method === "POST") {
            const input = await body(); if (Object.keys(input).length) throw invalid("GIF 复制请求包含未知字段");
            return send(req, res, 200, await gifService.copy(id, { signal: responseSignal(req, res) }), undefined, {}, true);
          }
          if (action === "save" && req.method === "POST") {
            const input = await body(); if (Object.keys(input).length) throw invalid("GIF 保存请求包含未知字段");
            return send(req, res, 200, await gifService.save(id, { signal: responseSignal(req, res) }), undefined, {}, true);
          }
          if (action === "delete" && req.method === "POST") {
            const input = await body(); if (Object.keys(input).length) throw invalid("GIF 清理请求包含未知字段");
            return send(req, res, 200, await gifService.remove(id), undefined, {}, true);
          }
        }
        if (path === '/api/config/export' && req.method === 'POST') { const input = await body(); if (Object.keys(input).some(k => k !== 'shareMode')) throw invalid('配置导出包含未知字段'); return send(req, res, 200, configTransfer.export(input), undefined, {}, true); }
        if (path === '/api/config/save' && req.method === 'POST') {
          const input = await body(); if (Object.keys(input).some(key => key !== 'shareMode')) throw invalid('配置导出包含未知字段');
          if (savingExport || exportingBatch) throw invalid('已有导出操作，请完成后重试', 409);
          const result = await saveSnapshot(configTransfer.export(input), `magpie-model-lab-config-${metadata.version}.json`, responseSignal(req, res));
          return send(req, res, 200, result, undefined, {}, true);
        }
        if (path === '/api/config/import/preview' && req.method === 'POST') return send(req, res, 200, await configTransfer.preview(await body(3 * 1024 * 1024)), undefined, {}, true);
        if (path === '/api/config/import/apply' && req.method === 'POST') return send(req, res, 200, await configTransfer.apply(await body()), undefined, {}, true);
        if (path === '/api/config/cleanup/retry' && req.method === 'POST') {
          const input = await body(); if (Object.keys(input).length) throw invalid('配置清理请求包含未知字段');
          return send(req, res, 200, await configTransfer.retryCleanup(), undefined, {}, true);
        }
        if (req.method === "POST" && /^\/api\/(?:favorites|schedules)(?:\/|$)/.test(path) && favorites?.recoveryError) throw invalid(favorites.recoveryError, 503);
        if (path === "/api/events" && req.method === "GET") {
          res.writeHead(200, { ...baseHeaders, ...cors(req), "content-type": "text/event-stream; charset=utf-8", connection: "keep-alive", "x-accel-buffering": "no" });
          const current = history(), previous = req.headers['x-history-snapshot'];
          emit(res, "hello", previous && previous === snapshotId(current) ? { unchanged: true } : current);
          clients.add(res); res.on("close", () => clients.delete(res));
          return;
        }
        const clientPresets = url.searchParams.get('parameterVersion') === '2';
        if (path === "/api/settings" && req.method === "GET") {
          const snapshot = settings.snapshot();
          if (!clientPresets) for (const preset of snapshot.presets) delete preset.parameters.clientMode;
          return send(req, res, 200, { settings: snapshot, settingsCapabilities: settings.capabilities, recoveryError: settings.recoveryError }, undefined, {}, true);
        }
        if (path === "/api/settings/save" && req.method === "POST") {
          const input = await body();
          if (Object.keys(input).some(key => !["expectedRevision", "patch", "previewToken"].includes(key))) throw invalid("设置请求包含未知字段");
          if (!clientPresets && Object.hasOwn(input.patch?.presetUpsert?.parameters ?? {}, 'clientMode')) throw invalid('保存客户端环境需更新页面');
          const result = input.patch && Object.hasOwn(input.patch, "retention") ? await runner.saveSettings(input) : await settings.save({ expectedRevision: input.expectedRevision, patch: input.patch });
          if (!clientPresets && result.preset) delete result.preset.parameters.clientMode;
          runner.pump();
          for (const client of clients) emit(client, "settings_changed", { revision: result.revision, changedGroups: Object.keys(result.changed) });
          return send(req, res, 200, result, undefined, {}, true);
        }
        if (path === "/api/runs/annotations" && req.method === "POST") return send(req, res, 200, await runner.annotate(await body()), undefined, {}, true);
        if (path === '/api/queue/status' && req.method === 'GET') return send(req,res,200,runner.queueStatus(),undefined,{},true);
        if (path === '/api/usage' && req.method === 'GET') return send(req,res,200,usage.summary(),undefined,{},true);
        if (path === "/api/retention/preview" && req.method === "POST") {
          const input = await body(); if (Object.keys(input).some(key => key !== "days")) throw invalid("保留预览包含未知字段");
          return send(req, res, 200, await runner.previewRetention(input), undefined, {}, true);
        }
        if (path === "/api/bootstrap" && req.method === "GET") {
          let models = [], error = "";
          try { models = await runner.models(); } catch (err) { error = safeError(err); }
          const current = history();
          return send(req, res, 200, { version: metadata.version, pluginDir: PLUGIN_DIR, models, ...current, historySnapshot: snapshotId(current), defaultPrompt: DEFAULT_PROMPT, candyPrompt: CANDY_PROMPT, candyVersion: CANDY_VERSION, favorites: favoriteSnapshot(), favoritesAvailable: !favorites.recoveryError, favoritesError: favorites.recoveryError || "", candyAvailable: true, dataDir: store.dir, retentionDays: settings.snapshot().retention.days, historyTimeZone: HISTORY_TIME_ZONE,
            requestPlanVersion: 1, settings: settings.bootstrap(), settingsCapabilities: settings.capabilities, settingsError: settings.recoveryError, accountsAvailable:true, queueAvailable:true, queueStatus:runner.queueStatus(), configAvailable: !recovery.configError && !settings.recoveryError && !favorites.recoveryError && !annotations.recoveryError,
            annotationsAvailable: !annotations.recoveryError, annotationsError: annotations.recoveryError, cleanupPaused: Boolean(recovery.configError || settings.recoveryError || annotations.recoveryError), configCleanupWarning: configTransfer.cleanupWarning,
            batchCleanup: true, openDataDir: true, batchCancel: true, batchExport: true, retestAvailable: true, experimentsAvailable: true, notesAvailable: !annotations.recoveryError, suites: suiteCatalog(), fingerprintAvailable: true, bankStatus: bank.status(), error, recovery }, undefined, {}, true);
        }
        if (path === "/api/fingerprint/bank" && req.method === "GET") return send(req, res, 200, bank.status(), undefined, {}, true);
        if (path === "/api/fingerprint/bank/refresh" && req.method === "POST") {
          if (bank.status().error) await bank.checkForUpdate({ force: true });
          await bank.refresh();
          let cleanupError = "";
          try { await runner.collectFingerprintBankGarbage(); } catch (error) { cleanupError = safeError(error); }
          return send(req, res, 200, { ...bank.status(), cleanupError }, undefined, {}, true);
        }
        if (["/api/fingerprint/accounts", "/api/accounts"].includes(path) && req.method === "GET") {
          const provider = url.searchParams.get('provider'), modelId = url.searchParams.get('model');
          if (provider && /[\x00-\x1f\x7f]/.test(provider) || modelId && (!/^[^/]+\/.+/.test(modelId) || /[\x00-\x1f\x7f]/.test(modelId) || provider && modelId.split('/')[0] !== provider)) throw invalid('账号查询的供应商与完整模型标识不一致');
          const snapshot = await gateway.accountSnapshot({ modelId });
          const showKeyPrefix = path === '/api/accounts' && provider && modelId;
          const accounts = snapshot.accounts.filter(item => !provider || item.provider === provider).map(({ provider, id, name, enabled, available, kind, primary, keyHint, keyPrefix, modelIds, unavailableReason }) => ({
            ...(showKeyPrefix ? { routes: gateway.routes(modelId, { mode: 'pinned', id }) } : {}),
            provider, id, name, enabled, available, ...(kind === 'key' ? { kind, primary, keyHint, modelIds, ...(showKeyPrefix ? { keyPrefix } : {}) } : {}), ...(unavailableReason ? { unavailableReason } : {}),
          }));
          return send(req, res, 200, { accounts, warning: snapshot.warning, capabilities: await gateway.accountCapabilities() }, undefined, {}, true);
        }
        if (path === "/api/storage/open" && req.method === "POST") {
          await openStorage(store.dir);
          return send(req, res, 200, { opened: true }, undefined, {}, true);
        }
        if (path === "/api/models" && req.method === "GET") return send(req, res, 200, { models: await runner.models(true) }, undefined, {}, true);
        if (path === "/api/runs" && req.method === "GET") return send(req, res, 200, { runs: runner.list() }, undefined, {}, true);
        if (path === '/api/runs/planned/status' && req.method === 'POST') return send(req, res, 200, await runner.plannedStatus(await body()), undefined, {}, true);
        if (path === '/api/runs/planned' && req.method === 'POST') {
          const input = await body(65792);
          const { operationId, planDigest, clientMode, compareStandard, ...original } = input;
          if (Buffer.byteLength(JSON.stringify(original)) > 65536) throw invalid('原测试参数超过 64 KiB', 413);
          return send(req, res, 201, await runner.submitPlanned(input), undefined, {}, true);
        }
        if (path === "/api/runs" && req.method === "POST") {
          const input = await body();
          if (['operationId', 'planDigest', 'clientMode', 'compareStandard', 'clientSelection'].some(key => Object.hasOwn(input, key))) throw invalid('该入口不支持新版请求计划，请刷新页面');
          return send(req, res, 201, { runs: await runner.submit(input) }, undefined, {}, true);
        }
        if (path === "/api/retests/preview" && req.method === "POST") return send(req, res, 200, await runner.previewRetest(await body()), undefined, {}, true);
        if (path === "/api/retests" && req.method === "POST") return send(req, res, 201, await runner.retest(await body()), undefined, {}, true);
        if (path === "/api/runs/cleanup" && req.method === "POST") return send(req, res, 200, await runner.cleanup(await body(CLEANUP_BODY_LIMIT)), undefined, {}, true);
        if (path === "/api/favorites" && req.method === "GET") return send(req, res, 200, favoriteSnapshot(), undefined, {}, true);
        if (path === "/api/favorites/manage" && req.method === "POST") return send(req, res, 200, await favorites.manage(await body()), undefined, {}, true);
        const favoriteAction = /^\/api\/(favorites|schedules)\/(save|remove|run|settings)$/.exec(path);
        if (favoriteAction && req.method === "POST") {
          const input = await body(), action = `${favoriteAction[1]}/${favoriteAction[2]}`;
          if (action === "favorites/save") return send(req, res, 200, { favorite: await favorites.save(input) }, undefined, {}, true);
          if (action === "favorites/remove") return send(req, res, 200, await favorites.remove(input), undefined, {}, true);
          if (action === "favorites/run") throw invalid("自动测试页仅按模型计划运行；手动测试请使用独立测试页", 410);
          if (action === "schedules/save") return send(req, res, 200, { plan: await favorites.savePlan(input) }, undefined, {}, true);
          if (action === "schedules/remove") return send(req, res, 200, await favorites.removePlan(input), undefined, {}, true);
          if (action === "schedules/settings") return send(req, res, 200, await favorites.settings(input), undefined, {}, true);
        }
        if (path === "/api/batches/cancel" && req.method === "POST") {
          // A daily group can contain 24 UUIDs per model, including its completed runs.
          const { runIds } = await body(DAILY_GROUP_BODY_LIMIT);
          return send(req, res, 200, { runs: await runner.cancelDaily(runIds) }, undefined, {}, true);
        }
        if (["/api/batches/export", "/api/batches/save"].includes(path) && req.method === "POST") {
          const input = await body(DAILY_GROUP_BODY_LIMIT), shareMode = sharingOption(input.shareMode), group = runner.dailyGroup(input.runIds);
          return await sendBatch(req, res, group.id, group.runs, { source: group.source, date: group.date, timeZone: HISTORY_TIME_ZONE }, path.endsWith("/save"), shareMode);
        }
        const batchRoute = /^\/api\/batches\/([^/]+)\/(cancel|export|save)$/.exec(path);
        if (batchRoute) {
          const id = batchRoute[1]; if (!UUID.test(id)) throw invalid("批次 ID 无效");
          if (batchRoute[2] === "cancel" && req.method === "POST") return send(req, res, 200, { runs: await runner.cancelBatch(id) }, undefined, {}, true);
          if ((batchRoute[2] === "export" && req.method === "GET") || (batchRoute[2] === "save" && req.method === "POST")) {
            const save = batchRoute[2] === "save";
            let shareMode;
            if (save) shareMode = sharingOption((await body()).shareMode);
            else {
              const value = url.searchParams.get("shareMode");
              if (value !== null && !["true", "false"].includes(value)) throw invalid("分享导出选项无效");
              shareMode = value === "true";
            }
            const members = [...runner.runs.values()].filter(run => batchKey(run) === id);
            if (!members.length) throw invalid("没有找到这个批次", 404);
            return await sendBatch(req, res, id, members, {}, save, shareMode);
          }
        }
        const runRoute = /^\/api\/runs\/([^/]+)(\/(?:cancel|open))?$/.exec(path);
        if (runRoute) {
          const id = runRoute[1];
          if (!UUID.test(id)) throw invalid("运行 ID 无效");
          const run = await runner.read(id);
          if (!run) throw invalid("没有找到这个运行结果", 404);
          if (runRoute[2] === "/cancel" && req.method === "POST") return send(req, res, 200, await runner.cancel(id), undefined, {}, true);
          if (runRoute[2] === "/open" && req.method === "POST") {
            if (run.status !== "completed" || !run.html || !run.previewKey) throw invalid("本次结果尚不可预览");
            await openPreview(`http://127.0.0.1:${actualPort}/preview/${id}?key=${run.previewKey}`);
            return send(req, res, 200, { opened: true }, undefined, {}, true);
          }
          if (!runRoute[2] && req.method === "GET") {
            let previewUrl = "";
            if (run.status === "completed" && run.html) {
              previewUrl = `preview/${id}?key=${run.previewKey}`;
            }
            const { previewKey, ...detail } = runner.detailRun(run);
            return send(req, res, 200, { ...detail, ...runner.publicRun(run), previewUrl, annotation: annotations.detail(id) }, undefined, {}, true);
          }
        }
        return send(req, res, 404, { error: "没有这个接口" }, undefined, {}, true);
      }
      const preview = /^\/preview\/([a-f0-9-]+)$/i.exec(path);
      if (preview && req.method === "GET") {
        const id = preview[1];
        const indexed = runner.runs.get(id);
        if (!indexed?.previewKey || !equalSecret(url.searchParams.get("key"), indexed.previewKey)) return send(req, res, 403, "预览链接无效", "text/plain; charset=utf-8");
        const run = await runner.read(id);
        if (!run?.previewKey || !equalSecret(url.searchParams.get("key"), run.previewKey)) return send(req, res, 403, "预览链接无效", "text/plain; charset=utf-8");
        if (run?.status !== "completed" || !run.html) return send(req, res, 404, "本次结果不可预览", "text/plain; charset=utf-8");
        return send(req, res, 200, previewDocument(run), "text/html; charset=utf-8", { "content-security-policy": PREVIEW_POLICY });
      }
      const asset = req.method === 'GET' && publicAsset(path);
      if (asset) {
        const { file, type, location } = asset;
        let data = await readFile(location);
        const nonce = file === 'index.html' ? randomBytes(16).toString('hex') : '';
        if (nonce) data = data.toString('utf8').replace('<head>', `<head>\n<meta name="pelican-token" content="${token}">\n<meta name="pelican-preview-nonce" content="${nonce}">`);
        if (nonce && url.searchParams.get('web') === '1' && globalThis.Bun?.build) {
          webScript ??= buildWebScript().catch(() => {
            console.warn('[pelican-bench] 网页脚本打包失败，改用分模块加载');
            return '';
          });
          const source = await webScript;
          if (source) data = data.replace('<script src="ui/app.js" type="module"></script>', () => `<script type="module" nonce="${nonce}">${source}</script>`);
        }
        const own = `http://127.0.0.1:${actualPort} http://localhost:${actualPort}`;
        const policy = `default-src 'none'; script-src 'self' ${own}${nonce ? ` 'nonce-${nonce}'` : ''}; style-src 'self' ${own} 'unsafe-inline'; img-src 'self' ${own} data: blob:; connect-src 'self' ${own}; frame-src 'self' ${own}; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
        return send(req, res, 200, data, type, { "content-security-policy": policy }, type === JAVASCRIPT);
      }
      return send(req, res, 404, "没有这个文件", "text/plain; charset=utf-8");
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      send(req, res, error.status || 500, { error: safeError(error) }, undefined, {}, (req.url || "").startsWith("/api/"));
    }
  });
  server.requestTimeout = 30000;

  const deadline = performance.now() + startupTimeoutMs;
  const failStartup = error => { startupFailed = true; clearTimeout(retry); clearInterval(heartbeat); readyReject(error); };
  const portConflict = () => invalid(`服务端口 ${port} 持续被占用，启动等待超时；请释放端口后重新开启插件`, 503);
  let cleanup;
  const shutdown = async () => {
    await savingExport?.catch(() => {});
    clearInterval(retention); clearInterval(gifRetention); clearInterval(bankChecks); unsubscribe();
    for (const client of clients) client.end();
    const failures = [];
    const closeGroup = async resources => {
      const results = await Promise.allSettled(resources.map(async resource => resource?.close?.()));
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
    };
    await closeGroup([configTransfer, scheduler, runner]);
    await closeGroup([usage, queuePolicy, favorites, settings, annotations, bank]);
    const writersDrained = failures.length === 0;
    await closeGroup([hostSessions]);
    if (listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); listening = false; }
    await closeGroup([gifService]);
    if (writersDrained && dataOwner) {
      try { await dataOwner.release(); dataOwner = null; }
      catch (error) { failures.push(error); }
    }
    for (const error of failures.slice(1)) console.error(`[pelican-bench] shutdown: ${safeError(error)}`);
    if (failures.length) throw failures[0];
  };
  const attempt = () => new Promise((resolve) => {
    const failed = (error) => {
      server.off("listening", bound);
      const remaining = deadline - performance.now();
      if (error.code === "EADDRINUSE" && !closed && remaining > 0) retry = setTimeout(bind, Math.min(500, remaining));
      else if (!closed) failStartup(error.code === "EADDRINUSE" ? portConflict() : error);
      resolve(false);
    };
    const bound = async () => {
      server.off("error", failed); listening = true; actualPort = server.address().port;
      if (closed) { resolve(false); return; }
      try {
        // Recover only after owning the port: the previous host may still be saving its final reply.
        dataOwner = await acquireDataOwner(store.dir, { service: hostSessions?.descriptor });
        hostSessions?.setOwner(dataOwner.owner);
        const configRecovery = await recoverConfigJournal(store.dir, { remove: configTransferIO?.removeImportArtifact });
        recovery = await store.init({ owned: true });
        recovery.configError = configRecovery.recoveryError;
        settings = new Settings(store.dir, { defaultPrompt: DEFAULT_PROMPT, capabilities: { presets: true, clientPresets: true, retention: true, progressNotice: true, queue: true, usage: true } }); await settings.init();
        recovery.settingsError = settings.recoveryError;
        annotations = new Annotations(store.dir); await annotations.init();
        if (!annotations.recoveryError) recovery.deletionCleanupWarning = (await annotations.reconcileOrphanRemovals(store)).receiptError;
        recovery.annotationsError = annotations.recoveryError;
        await bank.init();
        // GIF export retries its temporary storage on demand; it must not block saved results.
        await gifService.init().catch(error => console.error(`[pelican-bench] GIF unavailable: ${safeError(error)}`));
        if (closed) { resolve(false); return; }
        usage=new UsageLedger(store.dir);await usage.init();recovery.usageError=usage.recoveryError;
        queuePolicy=new QueuePolicy(()=>settings.snapshot().queue||DEFAULT_QUEUE,{dir:store.dir});await queuePolicy.init();
        runner = new Runner({ store, gateway, bank, settings, annotations, usage, queuePolicy, timeoutMs, retentionNow });
        favorites = new Favorites({ dir: store.dir, runner });
        try { await favorites.init({ owned: Boolean(dataOwner) }); } catch (error) {
          if (!favorites.recoveryError) throw error;
          recovery.favoritesError = favorites.recoveryError;
        }
        if (recovery.configError) { settings.file.pause(recovery.configError); favorites.recoveryError = recovery.configError; }
        try { await runner.collectFingerprintBankGarbage(); }
        catch (error) { recovery.bankCleanupError = safeError(error); console.error(`[pelican-bench] reference bank cleanup: ${recovery.bankCleanupError}`); }
        let expiring = null;
        const expire = () => expiring ||= runner.expireRetention().finally(() => { expiring = null; });
        const cleanup = recovery.configError ? { removed: [], errors: [] } : await expire();
        recovery.expiredRemoved = cleanup.removed.length; recovery.cleanupErrors = cleanupFailures(cleanup);
        for (const error of recovery.cleanupErrors) console.error(`[pelican-bench] startup retention cleanup: ${error.error}`);
        unsubscribe = runner.subscribe((event) => {
          for (const client of clients) emit(client, event.type, event);
        });
        if (!closed && !favorites.recoveryError) { scheduler = new Scheduler(favorites); scheduler.start(); }
        configTransfer = new ConfigTransfer({ settings, favorites, runner, scheduler, isExternalBusy: () => savingExport || exportingBatch || Boolean(expiring), io: configTransferIO });
        configTransfer.recoveryError = recovery.configError;
        configTransfer.cleanupWarning = configRecovery.cleanupWarning || '';
        if (recovery.configError) runner.maintenance = true;
        retention = setInterval(() => { expire().then((result) => {
          for (const error of cleanupFailures(result)) console.error(`[pelican-bench] cleanup: ${error.error}`);
        }).catch((error) => console.error(`[pelican-bench] cleanup: ${safeError(error)}`)); }, 3600000);
        retention.unref?.();
        gifRetention = setInterval(() => gifService.sweep().catch(error => console.error(`[pelican-bench] GIF cleanup: ${safeError(error)}`)), 3600000);
        gifRetention.unref?.();
        bankChecks = setInterval(() => bank.checkForUpdate().catch(() => {}), 5 * 60 * 1000);
        bankChecks.unref?.();
        bank.checkForUpdate().catch(() => {});
        recovered = !closed; if (recovered) hostSessions?.setReady(); readyResolve(actualPort); resolve(true);
      } catch (error) {
        recovered = false;
        cleanup = shutdown().catch(cleanupError => console.error(`[pelican-bench] startup cleanup: ${safeError(cleanupError)}`));
        await cleanup;
        failStartup(error);
        resolve(false);
      }
    };
    server.once("error", failed); server.once("listening", bound);
    try { server.listen(port, "127.0.0.1"); } catch (error) { server.off("error", failed); failed(error); }
  });
  const bind = () => {
    if (closed || startupFailed) return;
    if (performance.now() >= deadline) { failStartup(portConflict()); return; }
    pendingAttempt = attempt();
  };
  pendingAttempt = attempt(); await pendingAttempt;
  return {
    get port() { return actualPort; }, get url() { return `http://127.0.0.1:${actualPort}/`; },
    get listening() { return listening; }, dataDir: store.dir, ready,
    close() { return closing ||= (async () => {
      closed = true; recovered = false; saveController.abort(); clearTimeout(retry); clearInterval(heartbeat); readyResolve(0);
      await pendingAttempt;
      await (cleanup ||= shutdown());
    })(); },
  };
}
