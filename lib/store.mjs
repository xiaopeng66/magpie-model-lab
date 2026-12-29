import fs, { mkdir, readdir, readFile, open, lstat, realpath, rm } from "node:fs/promises";
import { constants, readFileSync, lstatSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { invalid, safeError } from "./gateway.mjs";
import { summary, SAVED_SUMMARY } from "./result.mjs";
import { validProgress, advanceProgress } from "./progress.mjs";
import { readRunTarget } from './targets.mjs';
import { validateTask } from './suites.mjs';
import { boundedUsage } from './usage.mjs';
import { StateFile } from './state-file.mjs';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const ACTIVE = new Set(["queued", "running"]);
const uuidPattern = UUID.source.slice(1, -1);
const TOMBSTONE_NAME = new RegExp("^\\.model-lab-deleting-(" + uuidPattern + ")$", "i");
const RECEIPT_NAME = new RegExp("^\\.model-lab-deleted-(" + uuidPattern + ")\\.json$", "i");
const RECEIPT_TEMP_NAME = new RegExp("^\\.model-lab-deleted-" + uuidPattern + "\\.json\\." + uuidPattern + "\\.tmp$", "i");
const RECEIPT_MAX_BYTES = 1024;
const RECEIPT_TEMP_MIN_AGE_MS = 86400000;
const STORE_TEMP_NAME = new RegExp("^(?:run\\.json|response\\.txt|samples\\.json|reasoning\\.txt|result\\.html)\\." + uuidPattern + "\\.tmp$", "i");
const STORE_TEMP_MIN_AGE_MS = 86400000;
const receiptPhases = ["prepared", "moved", "purged"];
const diskIdentity = stat => stat.ino > 0n ? String(stat.ino) + ":" + stat.birthtimeNs : "";
const sameDiskEntry = (before, after) => Boolean(before && after && diskIdentity(before) && before.dev === after.dev && diskIdentity(before) === diskIdentity(after));
const normalizeDiskPath = path => process.platform === "win32" ? path.toLowerCase() : path;
const STATUSES = new Set([...ACTIVE, "completed", "invalid", "truncated", "cancelled", "error", "interrupted"]);
// Three 4-MiB fingerprint replies can occupy 144 MiB after JSON escaping and
// storing both raw_text and text. Keep reads and writes within one bounded budget.
const RECORD_MAX_BYTES = 160 * 1024 * 1024;
const expiredStoreTemp = (stat, now) => Boolean(stat?.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.size <= BigInt(RECORD_MAX_BYTES) && Number(stat.mtimeMs) <= now - STORE_TEMP_MIN_AGE_MS);
const object = value => value && typeof value === "object" && !Array.isArray(value);
const optionalStrings = (value, keys) => keys.every(key => value[key] == null || typeof value[key] === "string");
const optionalTime = value => value == null || value === "" || typeof value === "string" && Number.isFinite(Date.parse(value));

function validateRetestOperations(value) {
  if (!object(value) || value.schema !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
      !object(value.operations) || Object.keys(value).some(key => !['schema', 'revision', 'operations'].includes(key))) throw invalid('复测操作凭据格式无效', 503);
  const normalizedIds = new Set();
  for (const [operationId, operation] of Object.entries(value.operations)) {
    const normalizedId = operationId.toLowerCase();
    if (!UUID.test(operationId) || normalizedIds.has(normalizedId) || !object(operation)) throw invalid('复测操作凭据格式无效', 503);
    normalizedIds.add(normalizedId);
    if (operation.state === 'legacy-blocked' && Object.keys(operation).length === 1) continue;
    if (typeof operation.selectionHash !== 'string' || !/^[a-f0-9]{64}$/.test(operation.selectionHash) || !Array.isArray(operation.sourceIds) || !operation.sourceIds.length ||
        operation.sourceIds.some(id => typeof id !== 'string' || !UUID.test(id)) || new Set(operation.sourceIds).size !== operation.sourceIds.length ||
        typeof operation.roundId !== 'string' || !UUID.test(operation.roundId) || operation.state !== 'reserved' ||
        typeof operation.createdAt !== 'string' || !Number.isFinite(Date.parse(operation.createdAt)) ||
        Object.keys(operation).some(key => !['selectionHash', 'sourceIds', 'roundId', 'state', 'createdAt'].includes(key))) throw invalid('复测操作凭据格式无效', 503);
  }
}

function validPhysicalRequests(value) {
  return value == null || Array.isArray(value) && value.every(request => object(request) && ['reserved', 'started', 'released'].includes(request.state) &&
    (request.physicalRequestId == null || typeof request.physicalRequestId === 'string' && UUID.test(request.physicalRequestId)) &&
    (request.admissionPolicyHash == null || typeof request.admissionPolicyHash === 'string' && request.admissionPolicyHash.length > 0 && request.admissionPolicyHash.length <= 256) &&
    (request.sampleIndex == null || Number.isInteger(request.sampleIndex) && request.sampleIndex >= 0 && request.sampleIndex < 3) && optionalTime(request.startedAt));
}

function validRunTarget(run) {
  if (run.accountTarget == null && run.targetKey == null && run.source !== 'automatic') return true;
  try {
    const target = readRunTarget(run);
    return run.kind !== 'fingerprint' || (run.account || '') === (target.account.id || '');
  } catch { return false; }
}

function validDisplayMetadata(run) {
  if (!validPhysicalRequests(run.physicalRequests) || !validRunTarget(run)) return false;
  if (run.task != null) { try { validateTask(run.task); if (run.kind !== 'candy' || run.prompt !== run.task.prompt) return false; } catch { return false; } }
  if (run.grade != null && (!object(run.grade) || !['match', 'mismatch', 'review', 'incomplete'].includes(run.grade.verdict) || ![run.grade.answer, run.grade.expected].every(value => value == null || Number.isFinite(value) || typeof value === 'string' && value.length <= 40))) return false;
  if (run.experimentId != null && (!UUID.test(run.experimentId) || run.experimentId !== run.batchId || !Number.isSafeInteger(run.repetitionIndex) || run.repetitionIndex < 0 || !Number.isSafeInteger(run.executionIndex) || run.executionIndex < 0)) return false;
  if (run.timeoutMs != null && (!Number.isSafeInteger(run.timeoutMs) || run.timeoutMs < 0 || run.timeoutMs > 2147483647)) return false;
  if (run.samples != null && (!Array.isArray(run.samples) || run.samples.some(sample => !object(sample) || !optionalStrings(sample, ["raw_text", "text", "error"])))) return false;
  if (!["scheduledAt", "startedAt", "finishedAt", "expiresAt"].every(key => optionalTime(run[key]))) return false;
  if (!optionalStrings(run, ["model", "modelName", "provider", "providerName", "effort", "source", "prompt", "promptHash", "compareKey", "api", "requestedApi", "account", "serviceTier"])) return false;
  if (run.favoriteId != null && (typeof run.favoriteId !== "string" || !UUID.test(run.favoriteId))) return false;
  if (run.plans != null && (!Array.isArray(run.plans) || run.plans.some(plan => !object(plan) || typeof plan.id !== "string" || !UUID.test(plan.id) ||
      !optionalStrings(plan, ["name", "triggerKey", "expiresAt"]) || !optionalTime(plan.expiresAt) || (plan.revision != null && (!Number.isSafeInteger(plan.revision) || plan.revision < 1))))) return false;
  if (run.candy != null && (!object(run.candy) || !["match", "mismatch", "review", "incomplete"].includes(run.candy.verdict) ||
      (run.candy.answer != null && !Number.isFinite(run.candy.answer)) || !optionalStrings(run.candy, ["version"]))) return false;
  if (run.retest != null && (!object(run.retest) || ["sourceRunId", "sourceBatchId", "operationId"].some(key => typeof run.retest[key] !== "string" || !UUID.test(run.retest[key])) ||
      !["manual", "automatic"].includes(run.retest.sourceMode) || typeof run.retest.sourceTime !== "string" || !Number.isFinite(Date.parse(run.retest.sourceTime)) ||
      !/^[a-f0-9]{64}$/.test(run.retest.selectionHash || ""))) return false;
  if (run.files != null && (!object(run.files) || Object.values(run.files).some(path => typeof path !== "string"))) return false;
  if (run.analysis != null) {
    if (!object(run.analysis) || !optionalStrings(run.analysis, ["decision", "family_prediction_name"]) || (run.analysis.probability != null && !Number.isFinite(run.analysis.probability))) return false;
    if (run.analysis.results != null && (!Array.isArray(run.analysis.results) || run.analysis.results.some(item => !object(item) ||
        !optionalStrings(item, ["model", "display_name"]) || ["probability", "score"].some(key => item[key] != null && !Number.isFinite(item[key]))))) return false;
  }
  return true;
}

function validRecord(run, id) {
  return run && run.id === id && STATUSES.has(run.status) && typeof run.createdAt === "string" && Number.isFinite(Date.parse(run.createdAt)) &&
    ["batchId", "roundId"].every(key => run[key] == null || typeof run[key] === "string" && UUID.test(run[key])) && (run.kind == null || ["pelican", "fingerprint", "candy"].includes(run.kind)) &&
    ["content", "reasoning", "html", "error"].every(key => run[key] == null || typeof run[key] === "string") && validDisplayMetadata(run) &&
    (run.kind !== "fingerprint" || Array.isArray(run.samples) && run.samples.length === 3 && Array.isArray(run.challenges) && run.challenges.length === 3 &&
      run.samples.every(sample => sample && typeof sample.raw_text === "string" && typeof sample.text === "string" && ["queued", "waiting", "streaming", "complete", "truncated", "failed", "cancelled"].includes(sample.state)));
}

function indexRecord(run) {
  if (ACTIVE.has(run.status)) return run;
  const { content, reasoning, html, payload, samples, ...meta } = run;
  return { ...meta, ...(samples ? { samples: samples.map(({ text, raw_text, ...sample }) => sample) } : {}),
    hasHTML: Boolean(html), contentChars: content?.length || 0, reasoningChars: reasoning?.length || 0, [SAVED_SUMMARY]: summary(run) };
}

function parseRecord(bytes, id, store) {
  let run;
  try { run = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw invalid('保存记录不是有效的 JSON', 502); }
  if (!validRecord(run, id)) {
    const operationId = run?.retest?.operationId;
    if (typeof operationId === 'string' && UUID.test(operationId)) store?.unverifiedRetestOperations.add(operationId.toLowerCase());
    const planned = run?.manualOperation?.operationId;
    if (typeof planned === 'string' && UUID.test(planned)) store?.unverifiedPlannedOperations.add(planned.toLowerCase());
    throw invalid("保存记录无效，无法读取", 502);
  }
  sanitizeMetadata(run);
  sanitizeProgress(run);
  return run;
}

function sanitizeMetadata(run) {
  for (const target of [run, ...(run.samples || [])]) {
    if (target.usage !== undefined) target.usage = boundedUsage(target.usage);
    if (typeof target.error === "string" && target.error) target.error = safeError(target.error);
    if (typeof target.provenance?.routeError === "string" && target.provenance.routeError) target.provenance.routeError = safeError(target.provenance.routeError);
  }
}

function sanitizeProgress(run, strict = false) {
  for (const target of [run, ...(run.samples || [])]) {
    delete target.runtimeTiming;
    delete target.runtimeElapsedMs;
    if (target.progress !== undefined && !validProgress(target.progress)) {
      if (strict) throw invalid("新写入的运行进度格式无效");
      delete target.progress; target.progressWarning = "运行进度格式不可用，已降级明细；原始结果仍可读取";
    }
    if (target !== run && !["startedAt", "finishedAt"].every(key => optionalTime(target[key]))) {
      if (strict) throw invalid("采样进度时间无效");
      delete target.startedAt; delete target.finishedAt; target.progressWarning = "采样进度时间不可用，已降级明细";
    }
  }
}

function regularFile(stat) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > RECORD_MAX_BYTES) throw invalid("保存记录不是有效的普通文件", 502);
}

// Overlap small reads within a 4 MiB window. Larger files wait for the
// window to drain, and all parsing, repairs and indexing stay in directory order.
async function* startupRecords(dir, unverifiedDeletions) {
  const windowSize = 16, smallLimit = 256 * 1024;
  const entries = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (UUID.test(entry.name)) entries.push(entry);
    else {
      const token = entry.name.match(TOMBSTONE_NAME)?.[1];
      if (token) unverifiedDeletions.add(normalizeDiskPath(token));
    }
  }
  for (let i = 0; i < entries.length; i += windowSize) {
    const reads = await Promise.allSettled(entries.slice(i, i + windowSize).map(async ({ name }) => {
      const path = join(dir, name, "run.json"), stat = await lstat(path);
      regularFile(stat);
      const bytes = stat.size <= smallLimit ? await fs.readFile(path) : null;
      return { id: name, path, bytes };
    }));
    for (const read of reads) yield read.status === "fulfilled" ? read.value : null;
  }
}

function recordJSON(run) {
  const text = JSON.stringify(run, null, 2);
  if (Buffer.byteLength(text) > RECORD_MAX_BYTES) throw invalid("保存记录超过 160 MiB，原有结果已保留", 413);
  return text;
}

export class RunStore {
  constructor(dataDir) {
    this.dir = resolve(dataDir);
    this.records = new Map();
    this.pending = new Map();
    this.sizes = new Map();
    this.recoveryRecords = new Map();
    this.unverifiedDeletions = new Set();
    this.unverifiedRetestOperations = new Set();
    this.unverifiedPlannedOperations = new Set();
  }

  path(id) {
    if (!UUID.test(id)) throw invalid("运行 ID 无效");
    return join(this.dir, id);
  }

  async ensurePlannedOperations() {
    this.plannedOperationsFile ||= new StateFile(this.dir, '.planned-operations', { schema: 1, operations: {} }, value => {
      if (value?.schema !== 1 || !object(value.operations) || Object.keys(value).length !== 2 ||
          Object.entries(value.operations).some(([id, used]) => !UUID.test(id) || id !== id.toLowerCase() || used !== true)) {
        throw invalid('手动批次操作凭据格式无效', 503);
      }
    }, { maxBytes: 64 * 1024 * 1024, label: '手动批次操作凭据', compact: true });
    this.plannedOperationsInit ||= this.plannedOperationsFile.init();
    await this.plannedOperationsInit;
    if (this.plannedOperationsFile.recoveryError) throw invalid(this.plannedOperationsFile.recoveryError, 503);
    return this.plannedOperationsFile;
  }

  async protectPlannedOperations(ids, { reserve = false } = {}) {
    const file = await this.ensurePlannedOperations();
    await file.enqueue(async () => {
      const missing = new Set();
      for (const id of ids) {
        if (typeof id !== 'string' || !UUID.test(id)) throw invalid('手动批次操作标识无效', 409);
        const key = id.toLowerCase();
        if (!file.data.operations[key]) missing.add(key);
        else if (reserve) throw invalid('操作已使用或记录不完整，请核对历史和用量', 409);
      }
      if (!missing.size) return file.assertUnchanged();
      const next = file.snapshot();
      for (const key of missing) next.operations[key] = true;
      await file.commit(next);
    });
  }

  async ensureRetestOperations(maxBytes = 64 * 1024 * 1024) {
    this.retestOperationsFile ||= new StateFile(this.dir, '.retest-operations', { schema: 1, revision: 0, operations: {} }, validateRetestOperations,
      { maxBytes, label: '复测操作凭据', compact: true });
    this.retestOperationsInit ||= this.retestOperationsFile.init();
    await this.retestOperationsInit;
    if (this.retestOperationsFile.recoveryError) throw invalid(`${this.retestOperationsFile.recoveryError}；请核对历史记录和每日用量，不要换新操作号重试`, 503);
    return this.retestOperationsFile;
  }

  async protectRetestOperations(operationIds, maxBytes) {
    const missing = new Set(operationIds.map(id => id.toLowerCase()));
    const file = await this.ensureRetestOperations(maxBytes);
    await file.enqueue(async () => {
      for (const key of Object.keys(file.data.operations)) missing.delete(key.toLowerCase());
      if (!missing.size) return file.assertUnchanged();
      const next = file.snapshot();
      for (const operationId of missing) next.operations[operationId] = { state: 'legacy-blocked' };
      next.revision++;
      await file.commit(next);
    });
  }

  retainRecovery(run, warning) {
    run.recoveryWarning = warning;
    const { status, error, finishedAt, progress, previewKey, analysis } = run;
    this.recoveryRecords.set(run.id, { status, error, finishedAt, progress, previewKey, analysis, recoveryWarning: warning,
      ...(run.samples ? { samples: run.samples.map(({ state, error, progress, finishedAt }) => ({ state, error, progress, finishedAt })) } : {}) });
  }

  recoveredRecord(run) {
    const repair = structuredClone(this.recoveryRecords.get(run.id));
    if (!repair) return run;
    return { ...run, ...repair, ...(repair.samples ? { samples: run.samples.map((sample, index) => ({ ...sample, ...repair.samples[index] })) } : {}) };
  }

  async init({ owned = false } = {}) {
    await mkdir(this.dir, { recursive: true });
    const root = await lstat(this.dir, { bigint: true });
    if (!root.isDirectory() || root.isSymbolicLink()) throw invalid("保存目录不是普通目录");
    let interrupted = 0, unreadable = 0, progressWarnings = 0, repairWarnings = 0, scratchWarnings = 0;
    this.unverifiedDeletions.clear();
    this.unverifiedRetestOperations.clear();
    this.unverifiedPlannedOperations.clear();
    for await (const item of startupRecords(this.dir, this.unverifiedDeletions)) {
      if (!item) { unreadable++; continue; }
      try {
        const { id, path, bytes } = item;
        let size = bytes?.length;
        // Recheck deferred files after earlier repairs, immediately before reading.
        if (!bytes) {
          const stat = await lstat(path);
          regularFile(stat);
          size = stat.size;
        }
        let run = parseRecord(bytes ?? await fs.readFile(path), id, this);
        if (owned) {
          try { await this.sweepOwnedTemporaryFiles(dirname(path), root); }
          catch { scratchWarnings++; }
        }
        if (run.progressWarning || run.samples?.some(sample => sample.progressWarning)) progressWarnings++;
        if (ACTIVE.has(run.status)) {
          run.status = "interrupted"; run.error = "服务重新启动，上次测试已中断；已有输出已保留";
          run.finishedAt = new Date().toISOString();
          if (run.progress) run.progress = advanceProgress(run.progress, "end", { at: run.finishedAt });
          if (run.kind === "fingerprint") { run.analysis = null; for (const sample of run.samples) {
            if (["queued", "waiting", "streaming"].includes(sample.state)) { sample.state = "cancelled"; sample.error = "服务重新启动，采样已中断"; }
            if (sample.progress && sample.progress.phase !== "ended") { sample.progress = advanceProgress(sample.progress, "end", { at: run.finishedAt }); sample.finishedAt = run.finishedAt; }
          } }
          try { run = await this.save(run); }
          catch {
            this.retainRecovery(run, "启动恢复未能写入磁盘，当前显示已保留的输出；请检查保存目录后重新开启插件"); repairWarnings++;
          }
          interrupted++;
        }
        else if (run.status === "completed" && run.html && !/^[a-f0-9]{64}$/.test(run.previewKey || "")) {
          run.previewKey = randomBytes(32).toString("hex");
          try { await this.atomic(path, recordJSON(run)); }
          catch {
            this.retainRecovery(run, "预览凭据未能写入磁盘，当前会话仍可预览；请检查保存目录后重新开启插件"); repairWarnings++;
          }
        }
        this.records.set(run.id, indexRecord(run));
        this.sizes.set(run.id, Math.max(size, Buffer.byteLength(JSON.stringify(run, null, 2))));
      } catch { unreadable++; }
    }
    this.unreadable = unreadable; this.progressWarnings = progressWarnings;
    if (scratchWarnings) console.error(`[model-lab] ${scratchWarnings} 份记录的过期临时文件未能清理`);
    return { interrupted, unreadable, ...(repairWarnings ? { repairWarnings } : {}), ...(progressWarnings ? { progressWarnings } : {}), ...(scratchWarnings ? { scratchWarnings } : {}) };
  }

  async sweepOwnedTemporaryFiles(directoryPath, root, now = Date.now()) {
    const entries = await readdir(directoryPath, { withFileTypes: true });
    const candidates = entries.filter(entry => entry.isFile() && STORE_TEMP_NAME.test(entry.name));
    if (!candidates.length) return;
    const directory = await this.deletionEntry(directoryPath, "directory");
    if (!directory) return;
    for (const { name } of candidates) {
      const path = join(directoryPath, name);
      const before = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (!expiredStoreTemp(before, now)) continue;
      if (!sameDiskEntry(root, await this.deletionEntry(this.dir, "directory")) || !sameDiskEntry(directory, await this.deletionEntry(directoryPath, "directory"))) {
        throw invalid("保存目录在临时文件清理期间发生变化，现场已保留");
      }
      const current = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (sameDiskEntry(before, current) && before.mtimeNs === current.mtimeNs && expiredStoreTemp(current, now)) {
        await fs.unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    }
  }

  async atomic(path, text) {
    const temp = `${path}.${randomUUID()}.tmp`;
    const file = await open(temp, "wx", 0o600);
    try {
      try { await file.writeFile(text, "utf8"); } finally { await file.close(); }
      // Windows can briefly reject replacing a just-written file; keep the original until rename succeeds.
      for (let attempt = 0; ; attempt++) {
        try { await fs.rename(temp, path); break; }
        catch (error) {
          if (process.platform !== "win32" || error.code !== "EPERM" || attempt === 5) throw error;
          await delay(50);
        }
      }
    } finally { await rm(temp, { force: true }).catch(() => {}); }
  }

  async save(run) {
    const dir = this.path(run.id);
    const snapshot = structuredClone(run);
    sanitizeMetadata(snapshot);
    const valid = snapshot.accountTarget != null || snapshot.targetKey != null
      ? validDisplayMetadata(snapshot) : validPhysicalRequests(snapshot.physicalRequests) && validRunTarget(snapshot);
    if (!valid) throw invalid('运行账号目标或元数据无效');
    sanitizeProgress(snapshot, true);
    if (snapshot.status === "completed" && snapshot.html) {
      if (!/^[a-f0-9]{64}$/.test(snapshot.previewKey || "")) snapshot.previewKey = randomBytes(32).toString("hex");
    } else delete snapshot.previewKey;
    snapshot.files = { metadata: join(dir, "run.json"), response: join(dir, "response.txt"),
      ...(run.kind === "fingerprint" ? { samples: join(dir, "samples.json") } : {}),
      ...(run.reasoning ? { reasoning: join(dir, "reasoning.txt") } : {}),
      ...(run.html ? { html: join(dir, "result.html") } : {}) };
    // Validate the serialized size before creating or replacing any companion file.
    const metadata = recordJSON(snapshot);
    const prior = this.pending.get(run.id) || Promise.resolve();
    const task = prior.catch(() => {}).then(async () => {
      const root = await lstat(this.dir);
      if (!root.isDirectory() || root.isSymbolicLink()) throw invalid("保存目录不是普通目录");
      await mkdir(dir, { recursive: true });
      const stat = await lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid("运行目录不是普通目录");
      await this.atomic(snapshot.files.response, snapshot.kind === "fingerprint" ? snapshot.samples.map((sample, index) => `--- 采样 ${index + 1} ---\n${sample.raw_text}`).join("\n\n") : snapshot.content || "");
      if (snapshot.files.samples) await this.atomic(snapshot.files.samples, JSON.stringify(snapshot.samples, null, 2));
      if (snapshot.reasoning) await this.atomic(snapshot.files.reasoning, snapshot.reasoning);
      if (snapshot.html) await this.atomic(snapshot.files.html, snapshot.html);
      await this.atomic(snapshot.files.metadata, metadata);
      this.records.set(run.id, indexRecord(snapshot)); this.sizes.set(run.id, Buffer.byteLength(metadata));
      this.recoveryRecords.delete(run.id);
      return snapshot;
    });
    this.pending.set(run.id, task);
    try { return await task; }
    finally { if (this.pending.get(run.id) === task) this.pending.delete(run.id); }
  }

  async get(id) {
    this.path(id);
    await this.pending.get(id);
    const run = this.records.get(id);
    if (!run?.[SAVED_SUMMARY]) return run || null;
    const dir = this.path(id), stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid("保存记录目录无效", 502);
    const path = join(dir, "run.json"); regularFile(await lstat(path));
    return this.recoveredRecord(parseRecord(await readFile(path), id));
  }

  // Preserve the runner's synchronous in-process accessor; HTTP reads use get().
  getSync(id) {
    const run = this.records.get(id);
    if (!run?.[SAVED_SUMMARY]) return run || null;
    const dir = this.path(id), stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid("保存记录目录无效", 502);
    const path = join(dir, "run.json"); regularFile(lstatSync(path));
    return this.recoveredRecord(parseRecord(readFileSync(path), id));
  }

  async remove(id, token = "") {
    if (token) return this.removeWithIntent(id, token);
    const dir = this.path(id);
    const prior = this.pending.get(id) || Promise.resolve();
    const task = prior.catch(() => {}).then(async () => {
      try {
        const [rootStat, stat] = await Promise.all([lstat(this.dir), lstat(dir)]);
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !stat.isDirectory() || stat.isSymbolicLink()) {
          throw invalid("清理目录不是普通目录，已跳过");
        }
        const [root, target] = await Promise.all([realpath(this.dir), realpath(dir)]);
        const normalize = (path) => process.platform === "win32" ? path.toLowerCase() : path;
        // Verify the physical UUID directory is directly inside the configured output root before deletion.
        if (normalize(dirname(target)) !== normalize(root)) throw invalid("清理目标不在结果目录内，已跳过");
        await rm(target, { recursive: true, force: true });
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      this.records.delete(id);
      this.sizes.delete(id);
      this.recoveryRecords.delete(id);
    });
    this.pending.set(id, task);
    try { await task; }
    finally { if (this.pending.get(id) === task) this.pending.delete(id); }
  }

  deletionPaths(token) {
    if (!UUID.test(token || "")) throw invalid("记录清理令牌无效");
    return { tombstone: join(this.dir, ".model-lab-deleting-" + token), receipt: join(this.dir, ".model-lab-deleted-" + token + ".json") };
  }

  async deletionEntry(path, type) {
    try {
      const stat = await lstat(path, { bigint: true });
      if (stat.isSymbolicLink() || (type === "directory" ? !stat.isDirectory() : !stat.isFile())) throw invalid("记录清理现场不是普通文件或目录");
      return stat;
    } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }

  async readDeletionReceipt(token) {
    const { receipt } = this.deletionPaths(token);
    const before = await this.deletionEntry(receipt, "file");
    if (!before) return null;
    if (before.size > RECEIPT_MAX_BYTES || before.nlink !== 1n) throw invalid("记录清理凭据过大或不是独立文件");
    const file = await open(receipt, (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    let value;
    try {
      const opened = await file.stat({ bigint: true });
      if (!opened.isFile() || !sameDiskEntry(before, opened) || opened.nlink !== 1n || opened.size > RECEIPT_MAX_BYTES) throw invalid("记录清理凭据在读取前发生变化");
      const buffer = Buffer.alloc(RECEIPT_MAX_BYTES + 1), { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const current = await this.deletionEntry(receipt, "file");
      if (bytesRead > RECEIPT_MAX_BYTES || !sameDiskEntry(opened, current) || current.mtimeNs !== opened.mtimeNs || current.size !== BigInt(bytesRead)) throw invalid("记录清理凭据在读取中发生变化");
      try { value = JSON.parse(buffer.toString("utf8", 0, bytesRead)); }
      catch { throw invalid("记录清理凭据无效，现场已保留"); }
    } finally { await file.close(); }
    if (!object(value) || value.schema !== 1 || typeof value.id !== "string" || !UUID.test(value.id) || value.token !== token ||
        value.phase != null && !receiptPhases.includes(value.phase) || value.directoryId != null && (typeof value.directoryId !== "string" || !/^\d+:-?\d+$/.test(value.directoryId)) ||
        value.phase === "prepared" && !value.directoryId || Object.keys(value).some(key => !["schema", "id", "token", "phase", "directoryId"].includes(key))) throw invalid("记录清理凭据无效，现场已保留");
    return { ...value, phase: value.phase || "moved", stat: before };
  }

  async writeDeletionReceipt(id, token, phase, directoryId) {
    const { receipt } = this.deletionPaths(token), temp = receipt + "." + randomUUID() + ".tmp";
    const existing = await this.readDeletionReceipt(token);
    if (existing && (existing.id !== id || existing.directoryId !== directoryId)) throw invalid("记录清理凭据与记录不匹配，现场已保留");
    if (existing?.phase === phase) return;
    if (receiptPhases.indexOf(phase) !== receiptPhases.indexOf(existing?.phase) + 1) throw invalid("记录清理凭据阶段无效，现场已保留");
    try {
      const file = await open(temp, "wx", 0o600);
      try { await file.writeFile(JSON.stringify({ schema: 1, id, token, phase, directoryId }), "utf8"); await file.sync(); }
      finally { await file.close(); }
      for (let attempt = 0; ; attempt++) {
        const current = await this.deletionEntry(receipt, "file");
        if (existing ? !sameDiskEntry(existing.stat, current) || existing.stat.mtimeNs !== current.mtimeNs : current) throw invalid("记录清理凭据在写入前发生变化，现场已保留");
        try { await fs.rename(temp, receipt); break; }
        catch (error) {
          if (process.platform !== "win32" || error.code !== "EPERM" || attempt === 5) throw error;
          await delay(50);
        }
      }
      await this.syncDataDirectory();
    } finally { await fs.unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error; }); }
  }

  async checkDeletionDirectory(path, expected) {
    const before = await this.deletionEntry(path, "directory"), root = await this.deletionEntry(this.dir, "directory");
    if (!sameDiskEntry(expected, before) || !root) throw invalid("记录清理目录发生变化，现场已保留");
    const [physicalRoot, target] = await Promise.all([realpath(this.dir), realpath(path)]);
    if (normalizeDiskPath(dirname(target)) !== normalizeDiskPath(physicalRoot)) throw invalid("记录清理目录不在结果目录内，已保留");
    if (!sameDiskEntry(root, await this.deletionEntry(this.dir, "directory")) || !sameDiskEntry(before, await this.deletionEntry(path, "directory"))) throw invalid("记录清理目录发生变化，现场已保留");
    return target;
  }

  async syncDataDirectory(path = this.dir) {
    if (process.platform === "win32") return;
    const directory = await open(path, "r");
    try { await directory.sync(); }
    finally { await directory.close(); }
  }

  async reconcileDeletion(id, token, { preserve = false } = {}) {
    const source = this.path(id), { tombstone } = this.deletionPaths(token);
    if (!await this.deletionEntry(this.dir, "directory")) throw invalid("保存目录不是普通目录");
    const [original, moved] = await Promise.all([this.deletionEntry(source, "directory"), this.deletionEntry(tombstone, "directory")]);
    const receipt = await this.readDeletionReceipt(token);
    if (receipt && receipt.id !== id) throw invalid("记录清理凭据与记录不匹配，现场已保留");
    if (original && !moved) {
      if (!receipt) return "notStarted";
      if (receipt.phase === "prepared" && receipt.directoryId === diskIdentity(original)) {
        await this.unlinkDeletionReceipt(token, receipt.stat);
        return "notStarted";
      }
    }
    if (!original && moved && receipt?.directoryId === diskIdentity(moved)) {
      if (receipt.phase !== "purged") {
        await this.checkDeletionDirectory(tombstone, moved);
        const path = join(tombstone, "run.json"), stat = await this.deletionEntry(path, "file");
        if (stat) {
          regularFile(stat);
          const { retest, manualOperation } = parseRecord(await readFile(path), id);
          if (retest) await this.protectRetestOperations([retest.operationId]);
          if (manualOperation) await this.protectPlannedOperations([manualOperation.operationId]);
          this.unverifiedDeletions.delete(normalizeDiskPath(token));
        }
      }
      if (!preserve) return this.purgeDeletion(id, token, moved, receipt.phase);
    }
    if (preserve) throw invalid("待清理记录已受保护，未继续删除；请核对数据目录");
    if (!original && !moved && receipt?.phase === "purged") {
      this.unverifiedDeletions.delete(normalizeDiskPath(token));
      this.records.delete(id); this.sizes.delete(id); this.recoveryRecords.delete(id);
      return "deleted";
    }
    throw invalid("记录清理状态无法确认，记录与备注已保留；请核对数据目录");
  }

  async deletionReceipts() {
    const names = await readdir(this.dir);
    return names.map(name => name.match(RECEIPT_NAME)?.[1]).filter(Boolean);
  }

  async sweepDeletionTemps(now = Date.now()) {
    const root = await this.deletionEntry(this.dir, "directory");
    if (!root) throw invalid("保存目录不是普通目录");
    const entries = await readdir(this.dir, { withFileTypes: true });
    const expired = stat => stat?.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.size <= RECEIPT_MAX_BYTES && Number(stat.mtimeMs) <= now - RECEIPT_TEMP_MIN_AGE_MS;
    for (const entry of entries) {
      if (!entry.isFile() || !RECEIPT_TEMP_NAME.test(entry.name)) continue;
      const path = join(this.dir, entry.name), before = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (!expired(before)) continue;
      if (!sameDiskEntry(root, await this.deletionEntry(this.dir, "directory"))) throw invalid("保存目录发生变化，现场已保留");
      const current = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (sameDiskEntry(before, current) && expired(current)) await fs.unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }

  async unlinkDeletionReceipt(token, expected) {
    const { receipt } = this.deletionPaths(token), current = await this.deletionEntry(receipt, "file");
    if (!sameDiskEntry(expected, current) || current.mtimeNs !== expected.mtimeNs) throw invalid("记录清理凭据在移除前发生变化，现场已保留");
    await fs.unlink(receipt);
    await this.syncDataDirectory();
  }

  async completeDeletion(token) {
    if (!await this.deletionEntry(this.dir, "directory")) throw invalid("保存目录不是普通目录");
    const receipt = await this.readDeletionReceipt(token);
    if (!receipt) return;
    if (receipt.phase !== "purged" || await this.deletionEntry(this.path(receipt.id), "directory") || await this.deletionEntry(this.deletionPaths(token).tombstone, "directory")) throw invalid("残留清理凭据无法确认，现场已保留");
    await this.unlinkDeletionReceipt(token, receipt.stat);
  }

  async emptyDeletionDirectory(tombstone, expected) {
    const target = await this.checkDeletionDirectory(tombstone, expected);
    for (const entry of await readdir(tombstone, { withFileTypes: true })) {
      const path = join(tombstone, entry.name);
      if (!sameDiskEntry(expected, await this.deletionEntry(tombstone, "directory")) || dirname(path) !== tombstone ||
          entry.isDirectory() && normalizeDiskPath(dirname(await realpath(path))) !== normalizeDiskPath(target)) throw invalid("记录清理目录发生变化，现场已保留");
      await rm(path, { recursive: entry.isDirectory() });
    }
    await this.checkDeletionDirectory(tombstone, expected);
    await this.syncDataDirectory(tombstone);
  }

  async purgeDeletion(id, token, expected, phase = "prepared") {
    const { tombstone } = this.deletionPaths(token), directoryId = diskIdentity(expected);
    if (phase !== "purged") {
      await this.writeDeletionReceipt(id, token, "moved", directoryId);
      await this.emptyDeletionDirectory(tombstone, expected);
      if (await this.deletionEntry(this.path(id), "directory")) throw invalid("记录清理目录发生变化，凭据和备注已保留");
      await this.writeDeletionReceipt(id, token, "purged", directoryId);
    }
    await this.checkDeletionDirectory(tombstone, expected);
    try { await fs.rmdir(tombstone); }
    catch (error) {
      if (error.code === "ENOTEMPTY" || error.code === "EEXIST") throw invalid("记录清理目录出现新增文件，现场已保留");
      throw error;
    }
    await this.syncDataDirectory();
    if (await this.deletionEntry(this.path(id), "directory") || await this.deletionEntry(tombstone, "directory")) throw invalid("记录清理目录发生变化，凭据和备注已保留");
    this.unverifiedDeletions.delete(normalizeDiskPath(token));
    this.records.delete(id); this.sizes.delete(id); this.recoveryRecords.delete(id);
    return "deleted";
  }

  async removeWithIntent(id, token) {
    const dir = this.path(id), { tombstone } = this.deletionPaths(token);
    const prior = this.pending.get(id) || Promise.resolve();
    const task = prior.catch(() => {}).then(async () => {
      const state = await this.reconcileDeletion(id, token);
      if (state === "deleted") return;
      const expected = await this.deletionEntry(dir, "directory"), directoryId = expected && diskIdentity(expected);
      if (!directoryId) throw invalid("无法确认清理目录身份，现场已保留");
      await this.writeDeletionReceipt(id, token, "prepared", directoryId);
      if (await this.deletionEntry(tombstone, "directory")) throw invalid("记录回收目录已存在，现场已保留");
      await this.checkDeletionDirectory(dir, expected);
      await fs.rename(dir, tombstone);
      await this.checkDeletionDirectory(tombstone, expected);
      await this.purgeDeletion(id, token, expected);
    });
    this.pending.set(id, task);
    try { await task; }
    finally { if (this.pending.get(id) === task) this.pending.delete(id); }
  }

  list() {
    return [...this.records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(summary);
  }
}
