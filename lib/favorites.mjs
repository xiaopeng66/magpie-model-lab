import { mkdir, lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { DEFAULT_PROMPT, DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS, generationTimeout, buildPayload, invalid, safeError } from "./gateway.mjs";
import { UUID } from "./store.mjs";
import { CANDY_VERSION } from "./candy.mjs";
import { dailyTimes, dailySlots, localSlots, MAX_DAILY_SLOTS } from "./scheduler.mjs";
import { automaticResultKey, indexAutomaticResults } from "./automatic-results.mjs";
import { normalizeTarget, readFavoriteTarget } from './targets.mjs';
import { StateFile, parsePrivateJSON } from './state-file.mjs';
import { REQUEST_APIS } from './api-protocol.mjs';
import { chooseClient, planRequests, resolveTargetApi, validClientMode } from './request-plan.mjs';

export const TEST_KINDS = ["candy", "fingerprint", "pelican"];
const FAVORITES_TEMP_NAME = new RegExp("^state(?:\\.json)?\\." + UUID.source.slice(1, -1) + "\\.tmp$", "i");
const V2_BACKUP_NAME = new RegExp("^state-v2-backup-" + UUID.source.slice(1, -1) + "\\.json$", "i");
const SLOT_KEY = /^([0-9a-f-]{36}):([1-9][0-9]*):\d{4}-\d{2}-\d{2}:([01]\d|2[0-3]):[0-5]\d$/i;
const positive = (value, name) => { if (!Number.isSafeInteger(value) || value < 1) throw invalid(`${name}需为正整数`); return value; };
const concurrencyLimit = (value, name) => { if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${name}需为非负整数，0 表示不设上限`); return value; };
const clock = value => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const weekday = value => Number.isInteger(value) && value >= 0 && value <= 6;
const kindsOf = values => { if (!Array.isArray(values) || !values.length || values.some(kind => !TEST_KINDS.includes(kind))) throw invalid("请选择测试类型"); return [...new Set(values)]; };
const idsOf = values => { if (!Array.isArray(values) || !values.length || values.some(id => typeof id !== "string" || !UUID.test(id))) throw invalid("请选择收藏模型"); return [...new Set(values)]; };
const object = value => value && typeof value === "object" && !Array.isArray(value);
function clientOptions(value = {}, previous = {}, allowRemoval = false) {
  if (!object(value)) throw invalid('收藏客户端参数无效');
  const modes = { ...previous };
  for (const [kind, mode] of Object.entries(value)) {
    if (!['pelican', 'candy'].includes(kind)) throw invalid('收藏客户端测试类型无效');
    if (mode === null && allowRemoval) delete modes[kind];
    else if (validClientMode(mode)) modes[kind] = mode;
    else throw invalid('收藏客户端环境无效');
  }
  return Object.keys(modes).length ? modes : undefined;
}
function generationOptions(value = {}) {
  if (!object(value) || Object.keys(value).some(key => !['pelican', 'candy'].includes(key))) throw invalid('生成接口参数无效');
  const result = { pelican: 'auto', candy: 'auto', ...value };
  if (Object.values(result).some(api => !REQUEST_APIS.includes(api))) throw invalid('请求接口无效');
  return result;
}
const favoriteRouteState = favorite => JSON.stringify([favorite.modelId, favorite.targetKey, favorite.effort, favorite.maxTokens,
  favorite.generationApis, favorite.clientModes]);
const planDefaults = () => ({ name: "自动测试", mode: "times", times: ["09:00"], intervalMinutes: 60, start: "09:00", end: "18:00", allDay: false,
  days: [1, 2, 3, 4, 5], timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, enabled: false });

export function scheduleLists(plan) {
  return { times: [...new Set(plan.times)].sort(), days: [...new Set(plan.days)].sort() };
}
function planWriteState(plan) {
  if (!object(plan) || !Array.isArray(plan.favoriteIds) || !Array.isArray(plan.kinds) || !Array.isArray(plan.times) || !plan.times.every(clock) ||
      !Array.isArray(plan.days) || !plan.days.every(weekday)) return null;
  return { id: plan.id, revision: plan.revision, name: plan.name, favoriteIds: [...plan.favoriteIds], kinds: [...plan.kinds], mode: plan.mode,
    ...scheduleLists(plan), intervalMinutes: plan.intervalMinutes, start: plan.start, end: plan.end, allDay: plan.allDay,
    timeZone: plan.timeZone, enabled: plan.enabled, resumeAfter: plan.resumeAfter ?? null };
}
function samePlanWriteState(current, expected) {
  const actual = planWriteState(current), baseline = planWriteState(expected);
  return Boolean(actual && baseline && JSON.stringify(actual) === JSON.stringify(baseline));
}
function favoriteWriteState(favorite) {
  return { modelId: favorite.modelId, targetKey: favorite.targetKey, account: favorite.account, effort: favorite.effort, maxTokens: favorite.maxTokens,
    timeoutMs: favorite.timeoutMs, prompt: favorite.prompt, generationApis: favorite.generationApis, clientModes: favorite.clientModes ?? null,
    concurrency: favorite.concurrency, fingerprint: favorite.fingerprint };
}
function sameFavoriteWriteState(current, expected) {
  return Boolean(object(expected) && JSON.stringify(favoriteWriteState(current)) === JSON.stringify(expected));
}

function fingerprintOptions(value = {}) {
  if (!object(value)) throw invalid("指纹参数无效");
  const fp = { api: "auto", strict: false, serviceTier: "default", account: "", ...value };
  if (!REQUEST_APIS.includes(fp.api) || typeof fp.strict !== "boolean" || !["default", "flex", "fast", "ultrafast"].includes(fp.serviceTier) ||
      typeof fp.account !== "string" || fp.account.length > 256 || /[\x00-\x1f\x7f]/.test(fp.account)) throw invalid("指纹参数无效");
  return { api: fp.api, strict: fp.strict, serviceTier: fp.serviceTier, account: fp.account };
}

export function validateSchedule(value) {
  if (typeof value.name !== "string" || !value.name.trim() || value.name.length > 80) throw invalid("计划名称需为 1–80 字");
  if (!["times", "interval"].includes(value.mode) || typeof value.enabled !== "boolean" || typeof value.allDay !== "boolean") throw invalid("计划设置无效");
  if (!Array.isArray(value.days) || !value.days.length || !value.days.every(weekday)) throw invalid("请选择重复日期");
  if (!Array.isArray(value.times) || !value.times.length || value.times.some(time => !clock(time))) throw invalid("时间需为 HH:mm");
  if (!clock(value.start) || !clock(value.end) || (!value.allDay && value.mode === "interval" && value.start === value.end)) throw invalid("请设置不同的开始和结束时间，或选择全天");
  positive(value.intervalMinutes, "间隔分钟数");
  try { if (typeof value.timeZone !== "string") throw new Error(); new Intl.DateTimeFormat("en", { timeZone: value.timeZone }); } catch { throw invalid("时区无效"); }
}

function scheduleKey(plan) {
  const days = [...new Set(plan.days)].sort();
  const times = plan.mode === 'times' ? [...new Set(plan.times)].sort()
    : [plan.intervalMinutes, plan.allDay, ...(plan.allDay ? [] : [plan.start, plan.end])];
  return JSON.stringify([plan.mode, plan.timeZone, days, times]);
}

export function scheduleRevision(prior, plan) {
  if (!prior) return 1;
  return scheduleKey(prior) === scheduleKey(plan) ? prior.revision : prior.revision + 1;
}

export function restoreFavoritesState(saved) {
  if (!object(saved) || ![1, 2, 3].includes(saved.schema) || typeof saved.enabled !== "boolean" || !Array.isArray(saved.favorites) || !Array.isArray(saved.plans) || !Array.isArray(saved.claims)) throw invalid("收藏配置格式无效");
  if (saved.schema === 3 && (!Number.isSafeInteger(saved.revision) || saved.revision < 0)) throw invalid('收藏配置 revision 无效');
  concurrencyLimit(saved.concurrency, "自动并行数");
  const ids = new Set(), models = new Set(), planIds = new Set(), pairs = new Set(), claimKeys = new Set();
  const favorites = saved.favorites.map(value => {
    if (!object(value) || typeof value.id !== "string" || !UUID.test(value.id) || typeof value.modelId !== "string" || !value.modelId || ids.has(value.id)) throw invalid("收藏模型配置无效");
    const target = normalizeTarget({ modelId: value.modelId, account: saved.schema === 3 ? value.account : undefined, ...(saved.schema === 3 ? { targetKey: value.targetKey } : {}) });
    if (models.has(target.targetKey)) throw invalid('收藏模型账号目标重复');
    ids.add(value.id); models.add(target.targetKey);
    const favorite = { effort: "", maxTokens: DEFAULT_MAX_TOKENS, timeoutMs: DEFAULT_TIMEOUT_MS, prompt: DEFAULT_PROMPT, ...value };
    generationTimeout(favorite.timeoutMs);
    for (const key of ["modelName", "provider", "providerName", "createdAt", "lastRunAt"]) if (favorite[key] != null && typeof favorite[key] !== "string") throw invalid("收藏模型信息无效");
    buildPayload({ id: favorite.modelId, efforts: [favorite.effort] }, favorite);
    favorite.fingerprint = fingerprintOptions(favorite.fingerprint);
    favorite.generationApis = generationOptions(favorite.generationApis);
    if (!clientOptions(favorite.clientModes)) delete favorite.clientModes;
    if (target.account.mode === 'pinned' && favorite.fingerprint.account) throw invalid('固定账号收藏不能包含旧指纹账号 override');
    if (saved.schema === 3) { favorite.account = target.account; favorite.targetKey = target.targetKey; }
    if (favorite.concurrency !== undefined && !object(favorite.concurrency)) throw invalid("收藏并行数无效");
    favorite.concurrency = Object.fromEntries([["candy", 3], ["pelican", 2], ["fingerprint", 3]].map(([kind, fallback]) => [kind, concurrencyLimit(favorite.concurrency?.[kind] ?? fallback, "收藏并行数")]));
    return favorite;
  });
  const plans = saved.plans.map(value => {
    if (!object(value) || typeof value.id !== "string" || !UUID.test(value.id) || planIds.has(value.id)) throw invalid("计划 ID 无效");
    planIds.add(value.id);
    if (typeof value.enabled !== "boolean" || !["times", "interval"].includes(value.mode) || !Array.isArray(value.days) || typeof value.timeZone !== "string" ||
        (value.mode === "times" && !Array.isArray(value.times)) || (value.mode === "interval" && (!Number.isSafeInteger(value.intervalMinutes) || typeof value.allDay !== "boolean" ||
          (!value.allDay && (!clock(value.start) || !clock(value.end)))))) throw invalid("计划缺少有效的执行时间");
    const plan = { ...planDefaults(), ...value, favoriteIds: idsOf(value.favoriteIds), kinds: kindsOf(value.kinds) };
    positive(plan.revision, "计划版本"); validateSchedule(plan);
    if (plan.resumeAfter != null && (typeof plan.resumeAfter !== 'string' || !Number.isFinite(Date.parse(plan.resumeAfter)))) throw invalid('计划恢复边界无效');
    if (plan.migrationReason != null && (typeof plan.migrationReason !== "string" || plan.enabled)) throw invalid("迁移计划需重新设置");
    if (plan.favoriteIds.some(id => !ids.has(id))) throw invalid("计划包含不存在的模型");
    if (saved.schema >= 2) {
      if (plan.favoriteIds.length !== 1 || plan.kinds.length !== 1 || !["candy", "pelican"].includes(plan.kinds[0])) throw invalid("计划需对应一个模型的一种自动测试");
      const pair = `${plan.favoriteIds[0]}:${plan.kinds[0]}`;
      if (pairs.has(pair)) throw invalid("同模型测试计划重复"); pairs.add(pair); dailyTimes(plan);
    }
    return { ...plan, times: [...new Set(plan.times)], days: [...new Set(plan.days)] };
  });
  for (const claim of saved.claims) {
    if (!object(claim) || typeof claim.key !== "string" || !claim.key || claimKeys.has(claim.key) || typeof claim.at !== "string" || !Number.isFinite(Date.parse(claim.at)) ||
        (claim.state !== undefined && !["started", "error", "skipped", "missed"].includes(claim.state)) || (claim.runId !== undefined && (typeof claim.runId !== "string" || !UUID.test(claim.runId))) ||
        (claim.reason !== undefined && typeof claim.reason !== "string")) throw invalid("计划执行记录无效");
    claimKeys.add(claim.key);
  }
  const planVersions = new Map(plans.map(plan => [plan.id, plan.revision]));
  const watermarkKeys = new Set();
  const claimWatermarks = saved.claimWatermarks === undefined ? [] : saved.claimWatermarks;
  if (!Array.isArray(claimWatermarks)) throw invalid('计划执行水位无效');
  for (const watermark of claimWatermarks) {
    if (!object(watermark) || typeof watermark.planId !== 'string' || !UUID.test(watermark.planId) || !Number.isSafeInteger(watermark.revision) || watermark.revision < 1 ||
        typeof watermark.at !== 'string' || !Number.isFinite(Date.parse(watermark.at)) || new Date(watermark.at).toISOString() !== watermark.at ||
        planVersions.get(watermark.planId) !== watermark.revision || watermarkKeys.has(watermark.planId)) throw invalid('计划执行水位无效');
    watermarkKeys.add(watermark.planId);
  }
  if (saved.claimWatermarks === undefined) {
    const latest = new Map();
    for (const claim of saved.claims) {
      const match = SLOT_KEY.exec(claim.key);
      if (!match) continue;
      const planId = match[1], revision = planVersions.get(planId);
      if (!revision || Number(match[2]) > revision) continue;
      const minute = new Date(Math.floor(Date.parse(claim.at) / 60000) * 60000).toISOString();
      const prior = latest.get(planId);
      if (prior === undefined || Date.parse(minute) > Date.parse(prior)) latest.set(planId, minute);
    }
    for (const [planId, at] of latest) claimWatermarks.push({ planId, revision: planVersions.get(planId), at });
  }
  return { ...saved, favorites, plans, claimWatermarks };
}

export function comparisonKey(favorite, kind, model, routes = model?.routes, confirmed, actualApi) {
  const mode = favorite.clientModes?.[kind] ?? 'standard';
  const configured = kind === 'fingerprint' ? favorite.fingerprint?.api : favorite.generationApis?.[kind];
  const api = actualApi || resolveTargetApi(configured, model, favorite.maxTokens, routes, mode).api;
  const choice = confirmed ? { clientSelection: confirmed } : chooseClient(model, routes, { api }, mode);
  const params = { model: favorite.modelId, effort: favorite.effort, maxTokens: favorite.maxTokens, kind,
    ...(favorite.timeoutMs != null && favorite.timeoutMs !== DEFAULT_TIMEOUT_MS ? { timeoutMs: favorite.timeoutMs } : {}),
    ...(kind === "candy" ? { version: CANDY_VERSION } : kind === "pelican" ? { prompt: favorite.prompt } : favorite.fingerprint),
    ...(favorite.account?.mode === 'pinned' ? { targetKey: readFavoriteTarget(favorite, kind).targetKey } : {}),
    ...(kind === 'fingerprint' ? { actualApi: api } : api !== 'chat_completions' ? { api } : {}),
    ...(choice?.error ? { unavailable: mode } : choice?.clientSelection.route === 'direct' ? { route: 'direct', client: choice.clientSelection.effective } : {}) };
  return createHash("sha256").update(JSON.stringify(params)).digest("hex");
}

export class Favorites {
  constructor({ dir, runner }) {
    this.dir = join(dir, ".favorites"); this.path = join(this.dir, "state.json"); this.runner = runner;
    this.state = { schema: 3, revision: 0, favorites: [], plans: [], enabled: true, concurrency: 3, claims: [], claimWatermarks: [] };
    this.file = new StateFile(dir, '.favorites', this.state, value => restoreFavoritesState(value), { compact: true });
    this.pending = Promise.resolve(); this.dispatches = Promise.resolve(); this.closed = false; this.recoveryError = "";
    runner.automaticEligible = run => this.eligible(run);
  }

  async checkDirectory() {
    for (const dir of [this.runner.store.dir, this.dir]) {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid("收藏保存目录不是普通目录");
    }
  }

  async init({ owned = false } = {}) {
    const createdDirectory = await mkdir(this.dir, { recursive: true }); await this.checkDirectory();
    try {
      await this.file.regular(this.path);
      const saved = parsePrivateJSON(await readFile(this.path)), restored = restoreFavoritesState(saved);
      this.state = saved.schema === 1 ? await this.migrate(restored, saved) : restored;
      if (this.state.schema === 2) this.state = await this.migrateTargets(this.state, saved.schema === 2 ? saved : this.state);
    } catch (error) { if (error.code !== "ENOENT" || !createdDirectory) {
      this.state.enabled = false; this.recoveryError = `收藏配置读取失败：${safeError(error)}`;
      throw invalid(this.recoveryError, 500);
    } }
    this.recoveryError = "";
    if (!await this.file.regular(this.path, true)) await this.file.replace(this.path, this.state);
    const persisted = parsePrivateJSON(await readFile(this.path));
    restoreFavoritesState(persisted);
    this.file.data = persisted;
    if (owned) await this.file.sweepTemporaryFiles(FAVORITES_TEMP_NAME).catch(error => console.error("[model-lab] favorites temporary cleanup: " + safeError(error)));
    this.runner.automaticConcurrency = this.state.concurrency;
  }

  async migrate(saved, original = saved) {
    const backupText = JSON.stringify(original, null, 2), backupName = /^state-v1-backup(?:-[0-9a-f-]{36})?\.json$/i;
    const sameBackup = async path => {
      try {
        const stat = await lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink()) return false;
        const value = JSON.parse(await readFile(path, "utf8"));
        return JSON.stringify(value) === JSON.stringify(original);
      } catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return false; throw error; }
    };
    let backup = join(this.dir, "state-v1-backup.json");
    if (!await sameBackup(backup)) {
      for (const name of (await readdir(this.dir)).filter(value => backupName.test(value)).sort()) {
        const candidate = join(this.dir, name);
        if (await sameBackup(candidate)) { backup = candidate; break; }
      }
    }
    if (!await sameBackup(backup)) {
      try { await writeFile(backup, backupText, { flag: "wx", mode: 0o600 }); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (!await sameBackup(backup)) {
          backup = join(this.dir, "state-v1-backup-" + randomUUID() + ".json");
          await writeFile(backup, backupText, { flag: "wx", mode: 0o600 });
        }
      }
    }
    const groups = new Map();
    for (const plan of saved.plans) for (const id of plan.favoriteIds || []) for (const kind of plan.kinds || []) {
      if (!["candy", "pelican"].includes(kind) || !saved.favorites.some(f => f.id === id)) continue;
      const key = id + ":" + kind; if (!groups.has(key)) groups.set(key, { id, kind, originals: [] }); groups.get(key).originals.push(plan);
    }
    const entries = [...groups.values()];
    const plans = entries.map(({ id, kind, originals }) => {
      let reason = originals.length > 1 ? "旧计划重叠，请重新设置" : "";
      try { dailyTimes(originals[0]); } catch { reason ||= "旧计划超过每天 24 次，请重新设置"; }
      return { ...originals[0], id: randomUUID(), revision: 1, favoriteIds: [id], kinds: [kind],
        enabled: !reason && saved.enabled && originals[0].enabled,
        ...(reason ? { mode: "times", times: ["09:00"], migrationReason: reason } : {}) };
    });
    const sourceToTargets = new Map();
    for (const [index, group] of entries.entries()) for (const source of group.originals) {
      const key = source.id + ":" + source.revision, targets = sourceToTargets.get(key) || [];
      targets.push(plans[index]); sourceToTargets.set(key, targets);
    }
    const claims = new Map();
    for (const claim of saved.claims) {
      const match = /^([0-9a-f-]{36}):([1-9][0-9]*):(.+)$/i.exec(claim.key);
      const targets = match && sourceToTargets.get(match[1] + ":" + Number(match[2]));
      for (const target of targets?.length ? targets : [null]) {
        const key = target ? target.id + ":" + target.revision + ":" + claim.key.split(":").slice(2).join(":") : claim.key;
        const mapped = target ? { ...claim, key } : claim, prior = claims.get(key);
        if (!prior || Date.parse(mapped.at) >= Date.parse(prior.at)) claims.set(key, mapped);
      }
    }
    const watermarks = new Map();
    for (const watermark of saved.claimWatermarks || []) {
      const targets = sourceToTargets.get(watermark.planId + ":" + watermark.revision) || [];
      for (const target of targets) {
        const key = target.id + ":" + target.revision, prior = watermarks.get(key);
        if (!prior || Date.parse(watermark.at) > Date.parse(prior.at)) watermarks.set(key,
          { ...watermark, planId: target.id, revision: target.revision });
      }
    }
    const next = { ...saved, schema: 2, plans, claims: [...claims.values()], claimWatermarks: [...watermarks.values()], enabled: true, migrationBackup: backup };
    const checked = restoreFavoritesState(next);
    await this.file.replace(this.path, checked); return checked;
  }
  async ensureTargetBackup(original) {
    const expected = JSON.stringify(original);
    for (const name of await readdir(this.dir)) {
      if (!V2_BACKUP_NAME.test(name)) continue;
      const path = join(this.dir, name);
      let bytes;
      try {
        const stat = await lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > this.file.maxBytes) continue;
        bytes = await readFile(path);
      } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      try { if (JSON.stringify(parsePrivateJSON(bytes)) === expected) return; }
      catch { continue; }
    }
    await this.file.replace(join(this.dir, `state-v2-backup-${randomUUID()}.json`), original);
  }
  async migrateTargets(saved, original) {
    await this.ensureTargetBackup(original);
    const next = { ...saved, schema: 3, revision: 0, favorites: saved.favorites.map(f => ({ ...f, ...normalizeTarget({ modelId: f.modelId }), modelId: f.modelId })) };
    restoreFavoritesState(next); await this.file.replace(this.path, next); return next;
  }

  snapshot(at = new Date()) {
    const visible = { ...this.state }; delete visible.claims; delete visible.claimWatermarks;
    const state = structuredClone(visible);
    if (this.recoveryError) { state.readOnly = true; state.error = this.recoveryError; }
    state.favorites = state.favorites.map(favorite => {
      const model = this.runner.catalog.find(item => item.id === favorite.modelId);
      const routes = this.runner.gateway?.routes?.(favorite.modelId, favorite.account) ?? { gateway: true };
      return { ...favorite, routes, available: Boolean(model && (!favorite.effort || model.efforts.includes(favorite.effort))),
        compareKeys: Object.fromEntries(TEST_KINDS.map(kind => [kind, comparisonKey(favorite, kind, model, routes)])) };
    });
    state.maxDailySlots = MAX_DAILY_SLOTS;
    const clockCache = new Map();
    for (const plan of state.plans) plan.today = dailySlots(plan, at, clockCache);
    const scheduled = state.plans.filter(plan => plan.today.slots.length);
    if (!scheduled.length) return state;
    const claims = new Map(this.state.claims.map(claim => [claim.key, claim]));
    const models = new Map(state.favorites.map(favorite => [favorite.id, favorite]));
    const results = indexAutomaticResults(this.runner.runs.values());
    for (const plan of scheduled) {
      const favorite = models.get(plan.favoriteIds[0]), kind = plan.kinds[0], target = readFavoriteTarget(favorite, kind);
      for (const slot of plan.today.slots) {
        const run = results.get(automaticResultKey(favorite.id, favorite.modelId, kind, slot.at, target));
        if (run) { slot.state = "started"; slot.runId = run.id; continue; }
        const claim = claims.get(slot.key);
        if (!claim) continue;
        slot.state = claim.state || "missed"; slot.reason = claim.reason || "";
        if (claim.runId) slot.runId = claim.runId;
      }
    }
    return state;
  }

  fitsState(state, reserve = 0) {
    try {
      const text = this.file.encode(state);
      return !reserve || Buffer.byteLength(text) <= this.file.maxBytes - reserve;
    } catch (error) {
      if (error.status === 413) return false;
      throw error;
    }
  }

  compactClaimsIfNeeded(state, at = new Date()) {
    const activeVersions = new Map(state.plans.map(plan => [plan.id, plan.revision]));
    state.claimWatermarks = (state.claimWatermarks || []).filter(item => activeVersions.has(item.planId));
    for (const item of state.claimWatermarks) item.revision = activeVersions.get(item.planId);
    state.claims = state.claims.filter(claim => {
      const match = SLOT_KEY.exec(claim.key);
      return !match || !UUID.test(match[1]) || activeVersions.get(match[1]) === Number(match[2]);
    });
    const reserve = 4096;
    if (!state.claims.length || this.fitsState(state, reserve)) return;
    const clockCache = new Map();
    const visibleKeys = new Set(state.plans.flatMap(plan => localSlots(plan, at, clockCache).slots.map(slot => slot.key)));
    const cutoff = at.getTime() - 48 * 3600000;
    const removable = state.claims.filter(claim => !visibleKeys.has(claim.key))
      .sort((left, right) => Number(Date.parse(left.at) >= cutoff) - Number(Date.parse(right.at) >= cutoff) || Date.parse(left.at) - Date.parse(right.at));
    if (!removable.length) return;
    let low = 1, high = removable.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const remove = new Set(removable.slice(0, middle).map(claim => claim.key));
      const candidate = { ...state, claims: state.claims.filter(claim => !remove.has(claim.key)) };
      if (this.fitsState(candidate, reserve)) high = middle;
      else low = middle + 1;
    }
    const remove = new Set(removable.slice(0, low).map(claim => claim.key));
    state.claims = state.claims.filter(claim => !remove.has(claim.key));
  }

  fitsClaimBatch(state, batchAt) {
    const pending = state.claims.filter(claim => claim.at === batchAt && !claim.state);
    const versions = new Set(pending.map(claim => claim.key.split(':', 2).join(':')));
    const targets = new Set(state.plans.filter(plan => versions.has(`${plan.id}:${plan.revision}`)).flatMap(plan => plan.favoriteIds));
    const projected = { ...state, revision: state.revision + 1 + pending.length * 2,
      favorites: state.favorites.map(item => targets.has(item.id) && !item.lastRunAt ? { ...item, lastRunAt: batchAt } : item),
      claims: state.claims.map(claim => claim.at === batchAt && !claim.state ? { ...claim, state: 'started', runId: claim.key.slice(0, 36) } : claim) };
    if (this.fitsState(projected)) return true;
    this.compactClaimsIfNeeded(projected, new Date(batchAt));
    if (!this.fitsState(projected)) return false;
    const retained = new Set(projected.claims.map(claim => claim.key));
    state.claims = state.claims.filter(claim => retained.has(claim.key));
    return true;
  }

  transact(change, at = new Date()) {
    const task = this.pending.catch(() => {}).then(async () => {
      if (this.closed) throw invalid("服务正在关闭", 503);
      if (this.recoveryError) throw invalid(this.recoveryError, 503);
      const next = structuredClone(this.state), value = await change(next);
      next.revision = (this.state.revision || 0) + 1;
      this.compactClaimsIfNeeded(next, at);
      await this.checkDirectory();
      try { await this.file.commit(next); }
      catch (error) {
        // A failed replacement may be retried only when the original complete state is still on disk.
        try {
          await this.file.regular(this.path);
          const disk = parsePrivateJSON(await readFile(this.path)); restoreFavoritesState(disk);
          if (JSON.stringify(disk) === JSON.stringify(this.file.data)) this.file.recoveryError = '';
          else this.recoveryError = this.file.recoveryError || '收藏配置出现外部修改，请重启核对';
        } catch { this.recoveryError = this.file.recoveryError || '收藏配置无法核对，写入与调度已暂停'; }
        throw error;
      }
      this.state = next; this.runner.automaticConcurrency = next.concurrency;
      this.runner.pump(); this.runner.emit("favorites", {});
      return structuredClone(value);
    });
    this.pending = task; return task;
  }

  async save(input) {
    if (!input || typeof input.modelId !== "string") throw invalid("请选择模型");
    return this.transact(async state => {
      const existing = input.id ? state.favorites.find(favorite => favorite.id === input.id) : null;
      const models = await this.runner.models(true), model = models.find(model => model.id === input.modelId);
      if (!model) throw invalid("收藏模型已不可用，请刷新模型目录");
      if (input.account?.mode === 'pinned') input = { ...input, account: await this.runner.gateway.assertAccount(model.provider, input.account, model.id) };
      const favorite = this.applyFavorite(state, input, model);
      if (!existing || favoriteRouteState(existing) !== favoriteRouteState(favorite)) {
        await this.validatePlans(state, state.plans.filter(plan => plan.favoriteIds.includes(favorite.id)), models);
      }
      return favorite;
    });
  }

  async validatePlans(state, plans, models) {
    const enabled = plans.filter(plan => plan.enabled);
    if (!enabled.length) return;
    models ||= await this.runner.models(true);
    for (const plan of enabled) {
      const favorite = state.favorites.find(item => item.id === plan.favoriteIds[0]), kind = plan.kinds[0];
      const model = models.find(item => item.id === favorite.modelId);
      if (!model || favorite.effort && !model.efforts.includes(favorite.effort)) throw invalid('计划模型或思考档位已不可用，请调整后再启用', 409);
      const target = readFavoriteTarget(favorite, kind);
      if (target.account.mode === 'pinned') await this.runner.gateway.assertAccount(model.provider, target.account, model.id);
      const planned = planRequests({ kind, targets: [{ modelId: model.id, account: target.account }],
        api: favorite.generationApis?.[kind] || 'auto', maxTokens: favorite.maxTokens,
        clientMode: favorite.clientModes?.[kind] ?? 'standard', compareStandard: false }, models,
      (model, target) => this.runner.gateway.routes?.(model.id, target.account));
      if (planned.error) throw invalid(`计划“${plan.name}”无法启用：${planned.error}`, 409);
    }
  }

  applyFavorite(state, input, model, { replacePolicies = false } = {}) {
    const original = input.id ? state.favorites.find(f => f.id === input.id) : null;
    const target = normalizeTarget({ modelId: model.id, account: input.account ?? original?.account });
    const existing = input.id ? original : state.favorites.find(f => f.targetKey === target.targetKey);
    if (input.id && !existing) throw invalid("收藏不存在", 404);
    if (!input.id && existing) return existing;
    if (existing && existing.targetKey !== target.targetKey) throw invalid('更改账号绑定请添加为新账号目标');
    if (state.favorites.some(f => f.targetKey === target.targetKey && f !== existing)) throw invalid("这个模型账号目标已在收藏中");
    const effort = input.effort ?? existing?.effort ?? "", maxTokens = input.maxTokens ?? existing?.maxTokens ?? DEFAULT_MAX_TOKENS;
    const timeoutMs = generationTimeout(input.timeoutMs ?? existing?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const prompt = input.prompt ?? existing?.prompt ?? DEFAULT_PROMPT;
    buildPayload(model, { prompt, maxTokens, effort });
    if (input.fingerprint !== undefined && !object(input.fingerprint)) throw invalid("指纹参数无效");
    if (input.concurrency !== undefined && !object(input.concurrency)) throw invalid("收藏并行数无效");
    if (input.generationApis !== undefined) generationOptions(input.generationApis);
    const generationApis = generationOptions({ ...existing?.generationApis, ...input.generationApis });
    const clientModes = clientOptions(input.clientModes, replacePolicies ? {} : existing?.clientModes, !replacePolicies);
    const fp = fingerprintOptions({ ...existing?.fingerprint, ...input.fingerprint });
    if (target.account.mode === 'pinned' && fp.account) throw invalid('固定账号收藏不能同时设置旧指纹账号');
    const favorite = { id: existing?.id || randomUUID(), modelId: model.id, modelName: model.name, provider: model.provider, providerName: model.providerName,
      account: target.account, targetKey: target.targetKey, ...(clientModes ? { clientModes } : {}),
      effort, maxTokens, timeoutMs, prompt, generationApis, fingerprint: { api: fp.api, strict: fp.strict, serviceTier: fp.serviceTier, account: fp.account },
      concurrency: { candy: concurrencyLimit(input.concurrency?.candy ?? existing?.concurrency?.candy ?? 3, "糖果并行数"),
        pelican: concurrencyLimit(input.concurrency?.pelican ?? existing?.concurrency?.pelican ?? 2, "动画并行数"),
        fingerprint: concurrencyLimit(input.concurrency?.fingerprint ?? existing?.concurrency?.fingerprint ?? 3, "指纹并行数") },
      createdAt: existing?.createdAt || new Date().toISOString(), lastRunAt: existing?.lastRunAt || "" };
    if (existing) state.favorites[state.favorites.indexOf(existing)] = favorite; else state.favorites.push(favorite);
    return favorite;
  }

  async manage(input) {
    if (!object(input) || !Array.isArray(input.edits ?? []) || !Array.isArray(input.removeIds ?? [])) throw invalid("管理设置格式无效");
    const edits = input.edits ?? [], removeIds = input.removeIds ?? [];
    if (edits.some(edit => !object(edit) || !UUID.test(edit.id || "") || typeof edit.modelId !== "string") ||
        removeIds.some(id => typeof id !== "string" || !UUID.test(id)) || new Set(removeIds).size !== removeIds.length ||
        new Set(edits.map(edit => edit.id)).size !== edits.length || edits.some(edit => removeIds.includes(edit.id))) throw invalid("管理设置包含无效或重复模型");
    return this.transact(async state => {
      const expected = input.expected, affectedIds = [...new Set([...edits.map(edit => edit.id), ...removeIds])].sort();
      if (!object(expected) || !Array.isArray(expected.favorites) ||
          input.concurrency !== undefined && expected.concurrency !== state.concurrency) throw invalid("收藏或并行设置已在其他页面更改，请刷新后重试", 409);
      if (expected.favorites.some(item => !object(item) || typeof item.id !== "string" || !UUID.test(item.id) || !object(item.value) ||
          !Array.isArray(item.plans) || item.plans.some(plan => {
            const baseline = planWriteState(plan);
            return !baseline || typeof baseline.id !== "string" || !UUID.test(baseline.id);
          }))) throw invalid("管理设置缺少有效的编辑基线，请刷新后重试", 409);
      const expectedById = new Map(expected.favorites.map(item => [item?.id, item]));
      if (expectedById.size !== expected.favorites.length) throw invalid("管理设置缺少有效的编辑基线，请刷新后重试", 409);
      for (const id of removeIds) if (!state.favorites.some(favorite => favorite.id === id)) throw invalid("收藏不存在，请刷新模型列表", 404);
      if (expectedById.size !== affectedIds.length || affectedIds.some(id => !expectedById.has(id))) {
        throw invalid("管理设置缺少有效的编辑基线，请刷新后重试", 409);
      }
      for (const id of affectedIds) {
        const current = state.favorites.find(favorite => favorite.id === id), baseline = expectedById.get(id);
        const currentPlans = state.plans.filter(plan => plan.favoriteIds.includes(id)).map(planWriteState).sort((a, b) => a.id.localeCompare(b.id));
        const expectedPlans = baseline.plans.map(planWriteState).sort((a, b) => a.id.localeCompare(b.id));
        if (!current || !sameFavoriteWriteState(current, baseline?.value) || !expectedPlans ||
            expectedPlans.some(plan => !plan) || JSON.stringify(currentPlans) !== JSON.stringify(expectedPlans)) {
          throw invalid("收藏参数或计划已在其他页面更改，请刷新后重试", 409);
        }
      }
      const previous = new Map(edits.map(edit => [edit.id, state.favorites.find(favorite => favorite.id === edit.id)]));
      const models = edits.length ? await this.runner.models(true) : [];
      for (const edit of edits) {
        const model = models.find(model => model.id === edit.modelId);
        if (!model) throw invalid("收藏模型已不可用，请刷新模型目录");
        this.applyFavorite(state, edit, model);
      }
      state.favorites = state.favorites.filter(favorite => !removeIds.includes(favorite.id));
      state.plans = state.plans.filter(plan => !plan.favoriteIds.some(id => removeIds.includes(id)));
      if (input.concurrency !== undefined) state.concurrency = concurrencyLimit(input.concurrency, "自动并行数");
      const routeChanged = new Set(edits.filter(edit => favoriteRouteState(previous.get(edit.id)) !== favoriteRouteState(state.favorites.find(favorite => favorite.id === edit.id))).map(edit => edit.id));
      await this.validatePlans(state, state.plans.filter(plan => plan.favoriteIds.some(id => routeChanged.has(id))), models);
      return { edited: edits.map(edit => edit.id), removed: removeIds, concurrency: state.concurrency };
    });
  }

  remove({ id }) {
    return this.transact(state => {
      if (!state.favorites.some(f => f.id === id)) throw invalid("收藏不存在", 404);
      state.favorites = state.favorites.filter(f => f.id !== id);
      state.plans = state.plans.filter(plan => !plan.favoriteIds.includes(id));
      return { removed: id };
    });
  }

  async savePlan(input) {
    const parameters = input?.parameters;
    if (parameters !== undefined && !object(parameters)) throw invalid("模型参数格式无效");
    return this.transact(async state => {
      const models = parameters ? await this.runner.models(true) : null;
      if (!input || typeof input !== "object") throw invalid("计划格式无效");
      const prior = input.id ? state.plans.find(plan => plan.id === input.id) : null;
      if (input.id && !prior) throw invalid("计划不存在", 404);
      if (prior && !samePlanWriteState(prior, input.expectedPlan)) throw invalid("计划已在其他页面更改，请刷新后重试", 409);
      const value = { ...planDefaults(), ...prior, ...input };
      const favoriteIds = idsOf(value.favoriteIds), kinds = kindsOf(value.kinds);
      if (favoriteIds.length !== 1) throw invalid("每个计划只能设置一个模型");
      if (kinds.length !== 1) throw invalid("每个计划只能设置一种测试");
      if (!["candy", "pelican"].includes(kinds[0])) throw invalid("自动计划只支持糖果和动画测试");
      if (state.plans.some(p => p.id !== prior?.id && p.favoriteIds[0] === favoriteIds[0] && p.kinds[0] === kinds[0])) throw invalid("这个模型的同类计划已存在，请编辑原计划", 409);
      if (prior && (prior.favoriteIds[0] !== favoriteIds[0] || prior.kinds[0] !== kinds[0])) throw invalid("不能更改计划所属的模型或测试类型");
      if (favoriteIds.some(id => !state.favorites.some(f => f.id === id))) throw invalid("计划包含已取消的收藏");
      validateSchedule(value);
      let routeChanged = false;
      if (parameters) {
        const favorite = state.favorites.find(f => f.id === favoriteIds[0]), model = models.find(model => model.id === favorite.modelId);
        if (!model) throw invalid("收藏模型已不可用，请刷新模型目录");
        if (!sameFavoriteWriteState(favorite, input.expectedFavorite)) throw invalid("模型参数已在其他页面更改，请刷新后重试", 409);
        const routeState = favoriteRouteState(favorite);
        const patch = Object.fromEntries(["effort", "maxTokens", "timeoutMs", "prompt"].filter(key => Object.hasOwn(parameters, key)).map(key => [key, parameters[key]]));
        if (Object.hasOwn(parameters, 'api')) patch.generationApis = { [kinds[0]]: parameters.api };
        if (Object.hasOwn(parameters, 'clientMode')) patch.clientModes = { [kinds[0]]: parameters.clientMode };
        this.applyFavorite(state, { ...patch, id: favorite.id, modelId: favorite.modelId }, model);
        routeChanged = routeState !== favoriteRouteState(state.favorites.find(item => item.id === favorite.id));
      }
      const plan = { id: prior?.id || randomUUID(), revision: scheduleRevision(prior, value), name: value.name.trim(), favoriteIds, kinds,
        mode: value.mode, ...scheduleLists(value), intervalMinutes: value.intervalMinutes, start: value.start, end: value.end,
        allDay: value.allDay, timeZone: value.timeZone, enabled: value.enabled };
      dailyTimes(plan);
      if (prior) state.plans[state.plans.indexOf(prior)] = plan; else state.plans.push(plan);
      if (plan.enabled) await this.validatePlans(state, state.plans.filter(item => item.id === plan.id), models);
      else if (routeChanged) await this.validatePlans(state, state.plans.filter(item => item.favoriteIds.includes(favoriteIds[0])), models);
      if (plan.enabled && (!prior?.enabled || plan.revision !== prior.revision)) plan.resumeAfter = new Date(Date.now()).toISOString();
      else if (prior?.resumeAfter) plan.resumeAfter = prior.resumeAfter;
      return plan;
    });
  }

  removePlan({ id, expectedPlan }) { return this.transact(state => {
    const current = state.plans.find(plan => plan.id === id);
    if (!current) throw invalid("计划不存在", 404);
    if (!samePlanWriteState(current, expectedPlan)) throw invalid("计划已在其他页面更改，请刷新后重试", 409);
    state.plans = state.plans.filter(plan => plan.id !== id); return { removed: id };
  }); }
  settings(input) { return this.transact(async state => {
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw invalid('自动开关无效');
    if (input.concurrency !== undefined) state.concurrency = concurrencyLimit(input.concurrency, "自动并行数");
    if (input.enabled === true) await this.validatePlans(state, state.plans);
    if (!state.enabled && input.enabled) {
      const resumedAt = new Date(Date.now()).toISOString();
      for (const plan of state.plans) if (plan.enabled) plan.resumeAfter = resumedAt;
    }
    if (input.enabled !== undefined) state.enabled = input.enabled;
    return { enabled: state.enabled, concurrency: state.concurrency };
  }); }

  eligible(run) {
    const favorite = this.state.favorites.find(item => item.id === run.favoriteId);
    if (!favorite || !this.state.enabled || this.recoveryError) return false;
    if (run.source === 'automatic' && (run.targetKey !== favorite.targetKey || run.effort !== favorite.effort ||
        run.maxTokens !== favorite.maxTokens || run.timeoutMs !== favorite.timeoutMs ||
        run.requestedApi !== (favorite.generationApis?.[run.kind] ?? 'auto') ||
        run.clientSelection?.mode !== (favorite.clientModes?.[run.kind] ?? 'standard') ||
        run.kind === 'pelican' && run.prompt !== favorite.prompt)) return false;
    return Date.parse(run.expiresAt) > Date.now() &&
      run.plans?.some(ref => Date.parse(ref.expiresAt || run.expiresAt) > Date.now() && this.state.plans.some(p => p.id === ref.id && p.revision === ref.revision && p.enabled && (!p.resumeAfter || Date.parse(run.scheduledAt)>Date.parse(p.resumeAfter)) && p.favoriteIds.includes(run.favoriteId) && p.kinds.includes(run.kind)));
  }

  run(input, context = {}) {
    const task = this.dispatches.catch(() => {}).then(() => this.dispatch(input, context)); this.dispatches = task; return task;
  }

  async dispatch(input, context) {
    if (this.closed) throw invalid("服务正在关闭", 503);
    if (this.recoveryError) throw invalid(this.recoveryError, 503);
    const ids = idsOf(input?.ids), kinds = kindsOf(input?.kinds), state = this.state;
    const favorites = ids.map(id => state.favorites.find(f => f.id === id));
    if (favorites.some(f => !f)) throw invalid("所选收藏不存在，请刷新");
    if (input.continueRound && (context.source === "automatic" || !UUID.test(input.continueRound) || ![...this.runner.runs.values()].some(run => run.roundId === input.continueRound && run.source === "manual"))) throw invalid("关联轮次已失效，请重新开始");
    const roundId = context.roundId || input.continueRound || randomUUID(), result = { roundId, runs: [], linked: [], errors: [] }, groups = new Map();
    const catalog = await this.runner.models();
    for (const favorite of favorites) for (const kind of kinds) {
      if (!catalog.some(m => m.id === favorite.modelId && (!favorite.effort || m.efforts.includes(favorite.effort)))) { result.errors.push({ favoriteId: favorite.id, kind, error: "模型或思考档位已不可用" }); continue; }
      const target = readFavoriteTarget(favorite, kind);
      const params = { kind, maxTokens: favorite.maxTokens, timeoutMs: favorite.timeoutMs, concurrency: favorite.concurrency[kind], ...(kind !== 'fingerprint' ? { api: favorite.generationApis?.[kind] || 'auto' } : {}), ...(kind === "pelican" ? { prompt: favorite.prompt } : kind === "fingerprint" ? { api: favorite.fingerprint.api, strict: favorite.fingerprint.strict, serviceTier: favorite.fingerprint.serviceTier } : {}) };
      const clientMode = favorite.clientModes?.[kind] ?? 'standard';
      const key = JSON.stringify([params, clientMode]);
      if (!groups.has(key)) groups.set(key, { request: { ...params, targets: [] }, members: {}, clientMode });
      const group = groups.get(key);
      if (group.members[target.targetKey]) throw invalid('两个收藏在此测试中解析为重复账号目标，请调整旧指纹绑定');
      group.request.targets.push({ modelId: favorite.modelId, effort: favorite.effort, account: target.account });
      group.members[target.targetKey] = (model, selection, api) => ({
        favoriteId: favorite.id, compareKey: comparisonKey(favorite, kind, model, undefined, selection, api),
      });
    }
    for (const { request, members, clientMode } of groups.values()) {
      try {
        const runs = await this.runner.submit(request, { ...context, clientMode, source: context.source || "manual", roundId, members });
        for (const run of runs) (run.linked ? result.linked : result.runs).push(run);
      } catch (error) { result.errors.push({ kind: request.kind, error: safeError(error) }); }
    }
    if (result.runs.length) {
      try {
        await this.transact(next => {
          for (const favorite of next.favorites) if (result.runs.some(run => run.favoriteId === favorite.id)) favorite.lastRunAt = new Date().toISOString();
        });
      } catch (error) {
        if (context.source !== 'automatic') throw error;
        this.runner.emit('schedule-error', { error: `测试已创建，但最近运行时间未保存：${safeError(error)}` });
      }
    }
    return result;
  }

  claim(occurrences, at) {
    return this.transact(state => {
      const cutoff = Date.parse(at) - 8 * 86400000; state.claims = state.claims.filter(claim => Date.parse(claim.at) >= cutoff);
      const fresh = occurrences.filter(item => {
        const current = state.plans.find(plan => plan.id === item.plan.id && plan.revision === item.plan.revision);
        if (!state.enabled || !current?.enabled || state.claims.some(claim => claim.key === item.key)) return false;
        if (current.resumeAfter && Date.parse(item.at) <= Date.parse(current.resumeAfter)) return false;
        const watermark = state.claimWatermarks.find(value => value.planId === item.plan.id && value.revision === item.plan.revision);
        return !watermark || Date.parse(item.at) > Date.parse(watermark.at);
      });
      for (const item of fresh) {
        const watermark = state.claimWatermarks.find(value => value.planId === item.plan.id && value.revision === item.plan.revision);
        if (watermark) { if (Date.parse(item.at) > Date.parse(watermark.at)) watermark.at = item.at; }
        else state.claimWatermarks.push({ planId: item.plan.id, revision: item.plan.revision, at: item.at });
      }
      state.claims.push(...fresh.map(item => ({ key: item.key, at })));
      if (fresh.length && !this.fitsClaimBatch(state, at)) throw invalid('收藏配置空间不足，未启动本分钟的自动测试；请缩短提示词或移除不需要的收藏', 413);
      return fresh;
    }, new Date(at));
  }
  setClaimOutcome(refs, outcome) {
    return this.transact(state => {
      const keys = new Set(refs.map(ref => ref.triggerKey));
      const claims = state.claims.filter(claim => keys.has(claim.key));
      for (const claim of claims) Object.assign(claim, outcome);
      if (claims.length && outcome.reason && !this.fitsClaimBatch(state, claims[0].at)) {
        for (const claim of claims) claim.reason = '配置空间不足，详情已省略';
      }
    });
  }
  async close() { this.closed = true; await this.dispatches.catch(() => {}); await this.pending.catch(() => {}); }
}
