import { randomUUID, createHash } from "node:crypto";
import { buildGenerationRequest, buildPayload, DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS, generationTimeout, invalid, safeError } from "./gateway.mjs";
import { classifyResult, summary, publicFields, SAVED_SUMMARY } from "./result.mjs";
import { ACTIVE, UUID } from "./store.mjs";
import { generateChallenges } from "../vendor/lmfpd-sdk/index.js";
import { sampleFingerprint, buildFingerprintRequest } from "./fingerprint-sample.mjs";
import { CANDY_VERSION, classifyCandy } from "./candy.mjs";
import { sumUsage, tokenUsage, usageBreakdown } from "./usage.mjs";
import { automaticResultKey, indexAutomaticResults } from "./automatic-results.mjs";
import { batchKey, historyBatches } from "./history-groups.mjs";
import { retestSources, originalConditions, abnormalRetest } from "./retest.mjs";
import { retentionCandidates, RetentionPreviews, measureRunFiles } from "./retention.mjs";
import { newProgress, advanceProgress, readRuntimeTiming, hasModelUsage } from "./progress.mjs";
import { normalizeTarget, readRunTarget, routingEvidence } from "./targets.mjs";
import { QueuePolicy, DEFAULT_QUEUE } from './queue-policy.mjs';
import { repetitionCount } from './experiments.mjs';
import { selectTasks, gradeTask } from './suites.mjs';
import { REQUEST_APIS, resolveApi } from './api-protocol.mjs';
import { chooseClient, planRequests, samePair, validClientMode } from './request-plan.mjs';

export const RETENTION_DAYS = 7;
export const HISTORY_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function checkPreparation(total) {
  if (!Number.isSafeInteger(total) || total > 8 * 1024 * 1024) throw invalid('实验展开的元数据与请求体超过 8 MiB，请减少目标或重复次数', 413);
}

function checkedRunIds(ids, label, allowEmpty = false) {
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || ids.some(id => typeof id !== "string" || !UUID.test(id))) throw invalid(`${label}记录 ID 无效`);
  const expected = new Set(ids);
  if (expected.size !== ids.length) throw invalid(`${label}有重复的记录 ID`);
  return expected;
}

const uncertainRetest = () => invalid('复测操作已开始或结果不完整，无法确认是否已发送。请核对历史记录和每日用量；不要使用新操作号重复提交。', 409);

function plannedDigest(input, operationId) {
  const canonical = JSON.stringify({ ...input, operationId }, (key, value) => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]])) : value);
  return createHash('sha256').update(canonical).digest('hex');
}

function generationPayload(gateway, model, conditions) {
  // Small injected gateways used by unit tests (and embedders) may only
  // implement `models`/`generate`; keep their legacy payload contract while
  // the real Gateway receives the fully built protocol-specific request.
  if (typeof gateway?.url !== "string" || !/^https?:\/\//i.test(gateway.url)) return buildPayload(model, conditions);
  return buildGenerationRequest(gateway.url + "/v1", model, conditions);
}

const freshRun = fields => ({ ...fields, status: "queued", startedAt: null, finishedAt: null, firstContentMs: null, elapsedMs: null,
  finishReason: "", usage: null, requestId: "", content: "", reasoning: "", html: "", error: "", progress: newProgress(), ...(fields.clientSelection ? { physicalRequests: [] } : {}) });
const fingerprintFields = (conditions, loadedBank) => ({ api: conditions.api, requestedApi: conditions.requestedApi, strict: conditions.strict,
  serviceTier: conditions.serviceTier, account: conditions.account, challenges: conditions.challenges,
  samples: conditions.challenges.map(challenge => ({ state: "queued", text: "", raw_text: "", count: 0, expected_count: challenge.expected_count,
    first_byte_ms: null, response_model: null, response_id: null, error: null, startedAt: null, finishedAt: null, progress: newProgress() })), analysis: null, bank: loadedBank.meta, revision: 0 });

export class Runner {
  constructor({ store, gateway, bank, annotations, settings, usage, queuePolicy, retentionNow = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS, monoNow = () => performance.now(), progressNow = () => new Date().toISOString(), retestOperationsMaxBytes }) {
    this.store = store; this.gateway = gateway; this.timeoutMs = generationTimeout(timeoutMs);
    this.bank = bank; this.schedulingPaused = 0; this.pendingFinishes = new Map();
    this.runs = new Map(store.records);
    this.queue = []; this.active = new Map(); this.listeners = new Set(); this.payloads = new Map();
    this.catalog = []; this.catalogAt = 0; this.submissions = Promise.resolve(); this.closed = false;
    this.annotations = annotations; this.settings = settings; this.retentionNow = retentionNow; this.retentionPreviews = new RetentionPreviews({ now: retentionNow, monoNow });
    this.monoNow = monoNow; this.progressNow = progressNow; this.runStarts = new WeakMap();
    this.usage = usage; this.queuePolicy = queuePolicy || new QueuePolicy(() => this.settings?.snapshot().queue || DEFAULT_QUEUE);
    this.retestOperationsMaxBytes = retestOperationsMaxBytes;
    this.pumping = null; this.pumpAgain = false; this.queueTimer = null; this.queueDeadlines = new WeakMap();
  }

  get(id) { const run = this.runs.get(id); return run?.[SAVED_SUMMARY] ? this.store.getSync(id) : run || null; }
  async read(id) { const run = this.runs.get(id); return run?.[SAVED_SUMMARY] ? this.store.get(id) : run || null; }
  busy(id) {
    if (this.pendingFinishes.has(id)) return true;
    for (const [key, control] of this.active) if ((control.id || key) === id) return true;
    return false;
  }
  queuedId(key) { return key.split(":")[0]; }
  runtimeTiming(run, monoNow = this.monoNow()) {
    if (!ACTIVE.has(run.status)) return undefined;
    const read = (control, progress) => control && Number.isFinite(control.startedMonoMs) && !['queued', 'ended'].includes(progress?.phase) ? readRuntimeTiming({ ...control, progressRevision: progress?.revision ?? 0 }, { monoNow }) : null;
    if (run.kind === "fingerprint") return run.samples.map((sample, index) => read(this.active.get(`${run.id}:${index}`), sample.progress));
    return read(this.active.get(run.id), run.progress) || undefined;
  }
  runtimeFields(run) {
    const now = this.monoNow(), runtimeTiming = this.runtimeTiming(run, now);
    if (!runtimeTiming) return {};
    if (run.kind === 'fingerprint' && this.runStarts.has(run)) return { runtimeTiming, runtimeElapsedMs: this.elapsed(run, now) };
    return { runtimeTiming };
  }
  publicRun(run) { return { ...summary(run), ...this.runtimeFields(run) }; }
  detailRun(run) {
    const outputRevision = this.active.get(run.id)?.outputRevision;
    return { ...publicFields(run), ...this.runtimeFields(run), ...(outputRevision ? { outputRevision } : {}) };
  }
  list() { return [...this.runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(run => this.publicRun(run)); }
  aggregateProgress(run) {
    const samples = run.samples.map(sample => sample.progress), moving = samples.filter(p => !["queued", "ended"].includes(p.phase));
    const phase = ["output", "reasoning", "waiting_response"].find(phase => moving.some(p => p.phase === phase)) ||
      (moving.length ? "waiting_response" : samples.some(p => p.phase === "queued") ? "queued" : "saving");
    if (run.progress.phase !== "ended" && run.progress.phase !== phase) run.progress = { ...run.progress, phase, revision: run.progress.revision + 1 };
  }
  stopProgress(control) { control.finishing = true; clearTimeout(control.progressTimer); control.progressTimer = null; control.stopEmission?.(); }
  recordProgress(run, control, event, sampleIndex = null) {
    if (control.finishing || !ACTIVE.has(run.status) || !(event.modelEvent || event.content || event.reasoning || hasModelUsage(event.usage))) return;
    const target = sampleIndex === null ? run : run.samples[sampleIndex], before = target.progress, at = this.progressNow();
    let next = before;
    if (event.reasoning) next = advanceProgress(next, "reasoning", { at });
    if (event.content) next = advanceProgress(next, "output", { at });
    if (!event.reasoning && !event.content) next = advanceProgress(next, "model_event", { at });
    target.progress = next; control.lastDataMonoMs = this.monoNow();
    if (sampleIndex !== null) {
      if (event.reasoning) run.progress = advanceProgress(run.progress, "reasoning", { at });
      if (event.content) run.progress = advanceProgress(run.progress, "output", { at });
      if (!event.reasoning && !event.content) run.progress = advanceProgress(run.progress, "model_event", { at });
      this.aggregateProgress(run); run.revision++;
    }
    const force = ["phase", "firstEventAt", "firstReasoningAt", "firstOutputAt"].some(key => next[key] !== before[key]);
    const publish = () => {
      clearTimeout(control.progressTimer); control.progressTimer = null;
      if (control.finishing || !ACTIVE.has(run.status)) return;
      control.progressPublishedMonoMs = this.monoNow();
      if (sampleIndex === null) this.emit("delta", { id: run.id, progress: run.progress, runtimeTiming: this.runtimeTiming(run) });
      else control.publishProgress?.();
    };
    const elapsed = this.monoNow() - (control.progressPublishedMonoMs ?? -Infinity);
    if (force || elapsed >= 1000) publish(); else control.progressTimer ||= setTimeout(publish, Math.max(1, 1000 - elapsed));
  }
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(type, value) {
    for (const fn of this.listeners) { try { fn({ type, ...value }); } catch { /* a disconnected UI cannot stop generation */ } }
  }

  async models(refresh = false) {
    if (!refresh && this.catalog.length && this.monoNow() - this.catalogAt < 30000) return this.catalog;
    if (!this.catalogLoad) this.catalogLoad = this.gateway.models().then((models) => {
      this.catalog = models; this.catalogAt = this.monoNow(); return models;
    }).finally(() => { this.catalogLoad = null; });
    return this.catalogLoad;
  }

  submit(request, context = {}) {
    const snapshot = structuredClone(request); return this.mutate(() => this.create(snapshot, context));
  }
  priorOperation(operationId, input) {
    const key = operationId.toLowerCase();
    const prior = [...this.runs.values()].filter(run => typeof run.manualOperation?.operationId === 'string' && run.manualOperation.operationId.toLowerCase() === key);
    if (this.store?.unverifiedPlannedOperations?.has(key)) throw invalid('操作记录不完整，请核对历史和用量', 409);
    if (!prior.length) return null;
    const first = prior[0], digest = input ? plannedDigest(input, first.manualOperation.operationId) : first.manualOperation.inputDigest;
    prior.sort((left, right) => left.manualOperation.index - right.manualOperation.index);
    if (!/^[a-f0-9]{64}$/.test(digest) || prior.some((run, index) => run.batchId !== first.batchId || run.manualOperation.inputDigest !== digest || run.manualOperation.count !== prior.length || run.manualOperation.index !== index)) {
      throw invalid('操作已使用或记录不完整，请核对历史和用量', 409);
    }
    return { batchId: first.batchId, runs: prior.map(run => this.publicRun(run)) };
  }
  plannedStatus(input) {
    if (Object.keys(input).length !== 1 || typeof input.operationId !== 'string' || !UUID.test(input.operationId)) throw invalid('操作标识无效');
    return this.mutate(() => {
      const result = this.priorOperation(input.operationId);
      if (!result) throw invalid('发送状态待核对，请检查历史和用量', 404);
      return result;
    });
  }
  submitPlanned(input) {
    const snapshot = structuredClone(input);
    return this.mutate(async () => {
      const { operationId, planDigest, clientMode, compareStandard } = snapshot;
      if (typeof operationId !== 'string' || !UUID.test(operationId) || typeof planDigest !== 'string' || !/^[a-f0-9]{64}$/.test(planDigest) || !validClientMode(clientMode) || typeof compareStandard !== 'boolean') throw invalid('操作标识、预估摘要或客户端设置无效');
      const prior = this.priorOperation(operationId, snapshot);
      if (prior) return prior;
      const key = operationId.toLowerCase();
      if ((await this.store.ensurePlannedOperations()).data.operations[key]) throw invalid('操作已使用或记录不完整，请核对历史和用量', 409);
      if (this.store.unverifiedDeletions.size) throw invalid('历史清理有未核对的记录，无法确认手动批次是否已发送，请核对保存目录后重启', 503);
      const runs = await this.create(snapshot, { clientMode, compareStandard, manualOperation: { operationId: key, inputDigest: plannedDigest(snapshot, key) } });
      return { batchId: runs[0].batchId, runs };
    });
  }
  mutate(task) { if (this.closed) return Promise.reject(invalid("服务正在关闭", 503)); if (this.maintenance) return Promise.reject(invalid('配置维护期间请稍后重试', 409)); const pending = this.submissions.catch(() => {}).then(task); this.submissions = pending; return pending; }

  async previewRetest(request) {
    const { items } = await this.checkRetest(request);
    return { items };
  }

  async checkRetest(request) {
    if (this.closed) throw invalid("服务正在关闭", 503);
    const sources = retestSources(this.runs, request?.runIds), catalog = new Map((await this.models(true)).map(model => [model.id, model]));
    const checkedBanks = new Map(), items = [];
    for (const source of sources) {
      let conditions = null, reason = "";
      try {
        if (ACTIVE.has(source.status) || this.busy(source.id)) throw invalid("原测试尚未结束，请结束后再复测");
        conditions = originalConditions(source, catalog.get(source.model));
        if (conditions.accountTarget?.mode === 'pinned') await this.gateway.assertAccount(source.provider, conditions.accountTarget, source.model);
        if (conditions.clientSelection) {
          const routes = this.gateway.routes?.(source.model, conditions.accountTarget);
          const { route, effective } = conditions.clientSelection;
          const choice = chooseClient(catalog.get(source.model), routes, { api: conditions.api }, effective);
          if (route === 'gateway' ? routes?.gateway === false : choice.error || choice.clientSelection.route !== route) throw invalid('原通道或客户端当前不可用，请另开新测试', 409);
          if (source.clientSelection.binding && source.clientSelection.binding !== routes?.binding) throw invalid('原直连配置或账号已变化，请另开新测试', 409);
        } else if (this.gateway.routes?.(source.model, conditions.accountTarget)?.gateway === false) {
          throw invalid('原网关通道当前不可用，请另开新测试', 409);
        }
        if (conditions.kind === "fingerprint") {
          if (!this.bank) throw invalid("当前后端不支持指纹检测");
          const sha = conditions.bank.sha256;
          if (!checkedBanks.has(sha)) checkedBanks.set(sha, this.bank.snapshotBytes(sha));
          await checkedBanks.get(sha);
        }
      } catch (error) { reason = safeError(error); }
      items.push({ id: source.id, kind: source.kind || "pelican", run: summary(source), conditions, available: !reason, reason, abnormal: abnormalRetest(source) });
    }
    return { items, catalog };
  }

  retest(request) {
    const snapshot = structuredClone(request); return this.mutate(() => this.createRetest(snapshot));
  }

  ensureRetestOperations() { return this.store.ensureRetestOperations(this.retestOperationsMaxBytes); }

  async saveRetestOperation(operationId, operation) {
    operationId = operationId.toLowerCase();
    const file = await this.ensureRetestOperations();
    return file.enqueue(async () => {
      const next = file.snapshot();
      if (next.operations[operationId]) throw invalid('复测操作号已登记，请核对历史记录和每日用量', 409);
      next.operations[operationId] = operation;
      next.revision++;
      try { await file.commit(next); }
      catch (error) {
        throw invalid(`复测操作凭据未能持久化，未发送请求。请检查本地存储并核对历史记录和每日用量；不要换新操作号重试。${safeError(error)}`, error.status || 503);
      }
    });
  }

  retestOperationResults(operationId) {
    const normalizedId = operationId.toLowerCase();
    return [...this.runs.values()].filter(run => typeof run.retest?.operationId === 'string' && run.retest.operationId.toLowerCase() === normalizedId);
  }

  validatedRetestResults(operation, prior, selectionHash) {
    if (!prior.length || prior.length !== operation.sourceIds.length || operation.selectionHash !== selectionHash ||
        prior.some(run => run.retest.selectionHash !== selectionHash || !operation.sourceIds.includes(run.retest.sourceRunId)) ||
        new Set(prior.map(run => run.retest.sourceRunId)).size !== operation.sourceIds.length || prior.some(run => run.roundId !== operation.roundId)) throw uncertainRetest();
    const bySource = new Map(prior.map(run => [run.retest.sourceRunId, run]));
    const ordered = operation.sourceIds.map(id => bySource.get(id));
    if (ordered.some(run => !run)) throw uncertainRetest();
    return { batchId: operation.roundId, runs: ordered.map(run => this.publicRun(run)) };
  }

  async createRetest(request) {
    if (this.closed) throw invalid("服务正在关闭", 503);
    if (typeof request?.operationId !== "string" || !UUID.test(request.operationId)) throw invalid("复测操作标识无效");
    if (!Array.isArray(request.runIds) || !request.runIds.length || request.runIds.some(id => typeof id !== "string" || !UUID.test(id)) || new Set(request.runIds).size !== request.runIds.length) throw invalid("复测源记录无效或重复");
    const operationId = request.operationId.toLowerCase();
    const selectionHash = createHash("sha256").update([...request.runIds].sort().join("\n")).digest("hex");
    const operationFile = await this.ensureRetestOperations(), prior = this.retestOperationResults(operationId);
    const receiptKey = Object.keys(operationFile.data.operations).find(key => key.toLowerCase() === operationId);
    const receipt = receiptKey ? operationFile.data.operations[receiptKey] : undefined;
    if (receipt) {
      if (receipt.state === 'legacy-blocked') throw uncertainRetest();
      if (receipt.selectionHash !== selectionHash || receipt.sourceIds.length !== request.runIds.length ||
          !request.runIds.every(id => receipt.sourceIds.includes(id))) throw invalid('复测操作号已用于不同的选择，请核对历史记录和每日用量', 409);
      return this.validatedRetestResults(receipt, prior, selectionHash);
    }
    if (this.store.unverifiedRetestOperations?.has(operationId)) throw uncertainRetest();
    if (prior.length) {
      const legacy = { selectionHash, sourceIds: request.runIds, roundId: prior[0].roundId, state: 'reserved', createdAt: new Date().toISOString() };
      const adopted = this.validatedRetestResults(legacy, prior, selectionHash);
      await this.saveRetestOperation(request.operationId, legacy);
      return adopted;
    }
    if (this.store.unverifiedDeletions?.size) throw invalid('历史清理有未核对的记录，无法确认复测是否已发送。请备份并核对保存目录后重启，不要换新操作号重试。', 503);
    const { items, catalog } = await this.checkRetest(request);
    if (new Set(items.map(item => item.kind)).size !== 1) throw invalid("一次复测只能运行一种测试类型");
    const unavailable = items.find(item => !item.available);
    if (unavailable) throw invalid(unavailable.reason, 409);
    const roundId = randomUUID(), createdAt = new Date().toISOString(), batches = new Map(), snapshots = new Map(), entries = [];
    const pairs = new Map(), members = new Map();
    for (const { id, conditions } of items) {
      const pair = conditions.clientSelection?.pairId;
      if (!pair) continue;
      if (!members.has(pair)) members.set(pair, []);
      members.get(pair).push(this.runs.get(id));
    }
    for (const [pair, sources] of members) {
      if (sources.length === 2 && samePair(...sources)) pairs.set(pair, randomUUID());
    }
    for (const item of items) {
      const source = this.runs.get(item.id), conditions = item.conditions;
      if (!source || ACTIVE.has(source.status) || this.busy(source.id)) throw invalid("原记录已变化，请重新打开复测", 409);
      const model = catalog.get(source.model), key = source.batchId || source.id;
      if (!batches.has(key)) batches.set(key, randomUUID());
      let loadedBank = null;
      if (conditions.kind === "fingerprint") {
        const sha = conditions.bank.sha256;
        if (!snapshots.has(sha)) snapshots.set(sha, this.bank.loadSnapshot(sha));
        loadedBank = await snapshots.get(sha);
      }
      const run = freshRun({ id: randomUUID(), batchId: batches.get(key), roundId, source: "manual", createdAt, kind: conditions.kind,
        model: source.model, modelName: model.name, provider: model.provider, providerName: model.providerName,
        effort: conditions.effort, maxTokens: conditions.maxTokens, concurrency: conditions.concurrency, timeoutMs: conditions.timeoutMs,
        apiSelection: { ...resolveApi(conditions.api, model, conditions.maxTokens), requestedApi: conditions.requestedApi, source: 'retest', reason: 'retest-original' },
        targetKey: readRunTarget(source).targetKey, accountTarget: conditions.accountTarget, routing: routingEvidence(conditions.accountTarget),
        ...(loadedBank ? fingerprintFields(conditions, loadedBank) : { api: conditions.api, requestedApi: conditions.requestedApi, prompt: conditions.prompt,
          promptHash: createHash("sha256").update(conditions.prompt).digest("hex"),
          ...(conditions.kind === "candy" ? conditions.task ? { task: structuredClone(conditions.task), grade: { expected: conditions.task.expected, answer: null, verdict: 'incomplete' }, candy: { version: CANDY_VERSION, expected: 21, answer: null, verdict: 'incomplete' } } : { candy: { version: conditions.candyVersion, expected: 21, answer: null, verdict: "incomplete" } } : {}) }),
        retest: { sourceRunId: source.id, sourceBatchId: batchKey(source), sourceTime: conditions.sourceTime,
          sourceMode: source.source === "automatic" ? "automatic" : "manual", operationId, selectionHash } });
      if (conditions.clientSelection) {
        const { pairId, role, ...selection } = conditions.clientSelection;
        run.clientSelection = { ...selection, ...(source.clientSelection.binding ? { binding: source.clientSelection.binding, boundAccountId: source.clientSelection.boundAccountId } : {}),
          ...(pairs.get(pairId) ? { pairId: pairs.get(pairId), role } : {}) };
        run.physicalRequests = [];
      }
      const payload = loadedBank ? { detector: loadedBank.detector, finishing: false, cancelReason: "" }
        : generationPayload(this.gateway, model, conditions);
      entries.push({ run, payload });
    }
    await this.saveRetestOperation(operationId, { selectionHash, sourceIds: [...request.runIds], roundId,
      state: 'reserved', createdAt: createdAt });
    const created = await this.persistPrepared(entries);
    return { batchId: roundId, runs: created.map(run => this.publicRun(run)) };
  }

  cleanup(request) {
    const snapshot = structuredClone(request); return this.mutate(() => this.prune(snapshot));
  }
  assertCleanupHealth() {
    const error = this.settings?.recoveryError || this.annotations?.recoveryError;
    if (error) throw invalid(error, 503);
  }
  annotate(request) {
    const input = structuredClone(request);
    return this.mutate(async () => {
      if (!this.annotations) throw invalid("当前后端未开放记录保护", 503);
      if (!UUID.test(input?.runId || "")) throw invalid("运行 ID 无效");
      if (!this.runs.has(input.runId)) throw invalid("没有找到这个运行结果", 404);
      const result = await this.annotations.save(input); this.emit("annotation", result); return result;
    });
  }
  retentionContext(days, previewAt = this.retentionNow()) {
    this.assertCleanupHealth();
    const activeIds = new Set();
    if (days !== null) for (const [key, control] of this.active) activeIds.add(control.id || key);
    const candidates = retentionCandidates(this.runs.values(), { days, now: previewAt,
      isBusy: id => this.pendingFinishes.has(id) || activeIds.has(id), isProtected: id => this.annotations?.isProtected(id) });
    return { days, previewAt, settingsRevision: this.settings?.snapshot().revision || 0, annotationsRevision: this.annotations?.revision || 0, ...candidates };
  }
  async previewRetention({ days } = {}) {
    if (!this.settings?.capabilities.retention) throw invalid("当前后端未开放保留策略", 409);
    const context = await this.mutate(() => this.retentionContext(days));
    const estimatedMetadataBytes = context.candidateIds.reduce((sum, id) => sum + (this.store.sizes.get(id) || 0), 0);
    const measured = await measureRunFiles(this.store, context.candidateIds);
    return this.mutate(() => {
      const checked = this.retentionContext(days, context.previewAt);
      if (checked.settingsRevision !== context.settingsRevision || checked.annotationsRevision !== context.annotationsRevision || JSON.stringify([...checked.candidateIds].sort()) !== JSON.stringify([...context.candidateIds].sort())) throw invalid("预览期间记录或保护已变化，请重新预览", 409);
      return { days, previewAt: new Date(context.previewAt).toISOString(), candidateCount: context.candidateIds.length, estimatedMetadataBytes, ...measured,
        skippedActive: context.skippedActive, skippedProtected: context.skippedProtected, ...this.retentionPreviews.issue(context) };
    });
  }
  saveSettings(request) {
    const input = structuredClone(request);
    return this.mutate(async () => {
      this.assertCleanupHealth(); let consumed = false;
      const result = await this.settings.save({ expectedRevision: input.expectedRevision, patch: input.patch }, { authorizeRetentionChange: ({ before, after }) => {
        this.assertCleanupHealth();
        const shorter = after.retention.days !== null && (before.retention.days === null || after.retention.days < before.retention.days);
        if (shorter || input.previewToken !== undefined) {
          const old = this.retentionPreviews.context(input.previewToken), current = this.retentionContext(after.retention.days, old.previewAt);
          this.retentionPreviews.verify(input.previewToken, current); consumed = true;
        }
      } });
      if (consumed) this.retentionPreviews.consume(input.previewToken); return result;
    });
  }
  expireRetention() {
    return this.mutate(async () => {
      if (this.settings?.recoveryError || this.annotations?.recoveryError || this.settings && !this.settings.capabilities.retention) return { removed: [], errors: [], paused: true };
      const context = this.retentionContext(this.settings ? this.settings.snapshot().retention.days : RETENTION_DAYS);
      const result = await this.prune({ mode: "all" }, context.candidateIds.map(id => this.runs.get(id)));
      return { ...result, skippedActive: result.skippedActive + context.skippedActive, skippedProtected: result.skippedProtected + context.skippedProtected, invalidTimes: context.invalidTimes };
    });
  }

  dailyGroup(runIds) {
    const expected = checkedRunIds(runIds, "每日批次");
    // Recompute under the submission lock for deletion: a scheduled run may have joined the group since it was displayed.
    const group = historyBatches(this.runs.values(), HISTORY_TIME_ZONE).find(item => item.source === "automatic" && item.runs.some(run => run.id === runIds[0]));
    if (!group || group.runs.length !== expected.size || !group.runs.every(run => expected.has(run.id))) throw invalid("每日批次已变化，请重新选择后再操作", 409);
    return group;
  }

  async prune(request, selectedCandidates = null) {
    if (this.closed) throw invalid("服务正在关闭", 503);
    this.assertCleanupHealth();
    if (!request || !["all", "before", "batch", "daily"].includes(request.mode)) throw invalid("请选择有效的清理方式");
    let candidates = selectedCandidates || [...this.runs.values()];
    if (request.mode === "batch") {
      if (typeof request.batchId !== "string" || !UUID.test(request.batchId)) throw invalid("批次 ID 无效");
      candidates = candidates.filter(run => batchKey(run) === request.batchId);
      if (!candidates.length) throw invalid("没有找到这个批次", 404);
      if (Object.hasOwn(request, "runIds")) {
        const expected = checkedRunIds(request.runIds, "批次");
        if (candidates.length !== expected.size || candidates.some(run => !expected.has(run.id))) throw invalid("批次已变化，请重新核对后再删除", 409);
      }
    }
    if (request.mode === "daily") candidates = this.dailyGroup(request.runIds).runs;
    const grouped = request.mode === "batch" || request.mode === "daily";
    const expectedProtected = Object.hasOwn(request, "expectedProtectedIds") ? checkedRunIds(request.expectedProtectedIds, "受保护", true) : null;
    if (grouped && expectedProtected?.size) {
      const members = new Set(candidates.map(run => run.id));
      for (const id of expectedProtected) if (!members.has(id)) throw invalid("受保护记录不属于这个批次");
    }
    if (grouped && candidates.some(run => ACTIVE.has(run.status) || this.busy(run.id))) throw invalid("本批仍有任务未完成，请结束后再删除", 409);
    let cutoff = Infinity;
    if (request.mode === "before") {
      if (typeof request.before !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(request.before)) throw invalid("清理时间需为有效 UTC 时间");
      cutoff = Date.parse(request.before);
      if (!Number.isFinite(cutoff) || new Date(cutoff).toISOString().slice(0, 19) !== request.before.slice(0, 19)) throw invalid("清理时间无效");
    }
    const outcome = { removed: [], skippedActive: 0, skippedProtected: 0, errors: [] }, eligible = [];
    for (const run of candidates) {
      if (ACTIVE.has(run.status) || this.busy(run.id)) { outcome.skippedActive++; continue; }
      const finished = Date.parse(run.finishedAt), retainedAt = Number.isFinite(finished) ? finished : Date.parse(run.createdAt);
      if (request.mode === "before" && !(retainedAt < cutoff)) continue;
      if (this.annotations?.isProtected(run.id)) { outcome.skippedProtected++; continue; }
      if (expectedProtected?.has(run.id)) throw invalid("记录保护状态已变化，本次未删除。请刷新历史后重新确认。", 409);
      eligible.push(run);
    }
    const retained = new Set();
    const planned = eligible.filter(run => run.manualOperation);
    if (planned.length) {
      try { await this.store.protectPlannedOperations(planned.map(run => run.manualOperation.operationId)); }
      catch (error) {
        const reason = `手动批次操作凭据未能确认，已保留记录：${safeError(error)}`;
        for (const run of planned) { retained.add(run.id); outcome.errors.push({ id: run.id, error: reason }); }
      }
    }
    const retests = eligible.filter(run => run.retest);
    if (retests.length) {
      try { await this.store.protectRetestOperations(retests.map(run => run.retest.operationId), this.retestOperationsMaxBytes); }
      catch (error) {
        const reason = `复测操作凭据未能确认，已保留记录：${safeError(error)}`;
        for (const run of retests) { retained.add(run.id); outcome.errors.push({ id: run.id, error: reason }); }
      }
    }
    let remaining = eligible.filter(run => !retained.has(run.id)).map(run => run.id);
    while (remaining.length) {
      let deletionIntents, segment = remaining;
      if (this.annotations) {
        try {
          deletionIntents = await this.annotations.prepareOrphanRemoval(remaining, { fit: true });
          segment = Object.keys(deletionIntents);
          if (!segment.length) throw invalid("没有可用的记录清理凭据", 503);
        } catch (error) { outcome.annotationErrors = [safeError(error)]; break; }
      }
      const removed = [];
      for (const id of segment) {
        try {
          const token = deletionIntents?.[id];
          if (this.annotations && (typeof token !== "string" || !UUID.test(token))) throw invalid("记录清理凭据无效", 503);
          await this.store.remove(id, token); this.runs.delete(id); removed.push(id); outcome.removed.push(id);
        } catch (error) { outcome.errors.push({ id, error: safeError(error) }); }
      }
      if (removed.length && this.annotations) {
        try { await this.annotations.removeOrphans(removed); }
        catch (error) { outcome.annotationErrors = [safeError(error)]; break; }
        for (const id of removed) {
          try { await this.store.completeDeletion(deletionIntents[id]); }
          catch (error) { (outcome.receiptErrors ||= []).push(safeError(error)); }
        }
      }
      remaining = segment.length < remaining.length ? remaining.filter(id => !Object.hasOwn(deletionIntents, id)) : [];
    }
    if (outcome.removed.length && this.bank?.collectGarbage) {
      try { await this.bank.collectGarbage(this.runs.values()); }
      catch (error) { outcome.bankErrors = [safeError(error)]; }
    }
    if (outcome.removed.length) this.emit("removed", { ids: outcome.removed });
    return outcome;
  }

  async collectFingerprintBankGarbage() {
    if (!this.bank?.collectGarbage) return { removed: [] };
    return this.bank.collectGarbage(this.runs.values());
  }

  async create(request, context = {}) {
    if (this.closed) throw invalid("服务正在关闭", 503);
    const repeat = repetitionCount(request?.repeat);
    if (!request || request.models && request.targets) throw invalid('只能选择 models 或 targets 其中一种目标协议');
    const picks = request.targets ?? request.models;
    if (!Array.isArray(picks) || picks.length < 1) throw invalid("请选择至少一个模型");
    const kind = request.kind || "pelican";
    if (!["pelican", "fingerprint", "candy"].includes(kind)) throw invalid("测试模式无效");
    if (kind !== "fingerprint" && !REQUEST_APIS.includes(request.api || "auto")) throw invalid("请求接口无效");
    if (kind !== 'candy' && request.suite != null) throw invalid('题集仅用于糖果测试');
    if (context.source === 'automatic' && (repeat !== 1 || request.suite != null)) throw invalid('自动计划仅运行一次原题');
    const tasks = kind === 'candy' ? selectTasks(request.suite) : [null];
    const prompt = kind === "candy" ? tasks[0].prompt : request.prompt;
    const concurrency = request.concurrency ?? (kind === "pelican" ? 2 : 3), maxTokens = request.maxTokens ?? DEFAULT_MAX_TOKENS;
    const timeoutMs = generationTimeout(request.timeoutMs ?? this.timeoutMs);
    if (!Number.isSafeInteger(concurrency) || concurrency < 0) throw invalid("并行数需为非负整数，0 表示不设上限");
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) throw invalid("输出上限需为非负整数，0 表示不设自定义上限");
    if (kind === "fingerprint") {
      if (request.strict != null && typeof request.strict !== "boolean") throw invalid("严格模式参数无效");
      if (!REQUEST_APIS.includes(request.api || "auto")) throw invalid("指纹请求接口无效");
      if (!["default", "flex", "fast", "ultrafast"].includes(request.serviceTier || "default")) throw invalid("服务档位无效");
      if (!this.bank) throw invalid("当前后端不支持指纹检测，请重新开启插件", 503);
    }
    if (this.catalogLoad) await this.catalogLoad.catch(() => {});
    const catalog = await this.models(true);
    const byId = new Map(catalog.map(model => [model.id, model]));
    const selected = picks.map((pick) => {
      const model = byId.get(request.targets ? pick?.modelId : pick?.id);
      if (!model) throw invalid("所选模型不在当前目录中，请刷新模型列表", 409);
      const effort = pick.effort || "";
      buildPayload(model, { ...request, prompt: kind === "fingerprint" ? "数字指纹采样" : prompt, maxTokens, effort });
      if (!request.targets && kind !== 'fingerprint' && pick.account) throw invalid('旧 models.account 仅用于指纹；普通测试请迁移为 targets 账号目标');
      const target = normalizeTarget({ modelId: model.id, account: request.targets ? pick.account : kind === 'fingerprint' && pick.account ? { mode: 'pinned', id: pick.account } : { mode: 'auto' } });
      return { model, effort, account: target.account.mode === 'pinned' ? target.account.id : '', target };
    });
    if (new Set(selected.map(item => item.target.targetKey)).size !== selected.length) throw invalid('同一批次不能重复选择相同模型账号目标');
    for (const item of selected) if (item.target.account.mode === 'pinned') item.target.account = await this.gateway.assertAccount(item.model.provider, item.target.account, item.model.id);
    const plan = planRequests({ ...request, clientMode: context.clientMode ?? 'standard', compareStandard: context.compareStandard ?? false }, byId,
      (model, target) => this.gateway.routes?.(model.id, target.account));
    if (context.manualOperation && plan.planDigest !== request.planDigest) throw invalid('发送条件已变化，请刷新并重新确认发送预估', 409);
    if (plan?.error) throw invalid(plan.error, 409);
    // Build the payload from the exact per-account plan verified above. Resolving
    // from nativeEndpoints a second time could send Chat to a Responses endpoint.
    for (const [index, item] of selected.entries()) {
      const { apiSelection } = plan.items[index];
      const { api, requestedApi } = apiSelection;
      const generation = kind === 'fingerprint' ? null : generationPayload(this.gateway, item.model, { prompt, maxTokens, effort: item.effort, api });
      Object.assign(item, { apiSelection, api, requestedApi, generation });
    }
    const expanded = repeat > 1 || request.suite != null || context.compareStandard === true;
    const plannedRunCount = (plan?.plannedRunCount ?? repeat * selected.length) * tasks.length;
    const loadedBank = kind === "fingerprint" ? await this.bank.load() : null;
    const challenges = kind === "fingerprint" ? generateChallenges(3) : null;
    if (this.closed) throw invalid("服务正在关闭", 503);
    const batchId = randomUUID(), createdAt = new Date().toISOString();
    const entries = [], linked = [];
    const experiment = expanded ? { repeatCount: repeat, targetCount: selected.length, questionIds: tasks.filter(Boolean).map(task => task.questionId),
      plannedRunCount, plannedRequests: plannedRunCount * (kind === 'fingerprint' ? 3 : 1), preparedBytes: 0 } : null;
    if (experiment && !Number.isSafeInteger(experiment.plannedRequests)) throw invalid('实验请求规模超出安全范围', 413);
    const preparedSize = entry => Buffer.byteLength(JSON.stringify(entry.run)) + Buffer.byteLength(JSON.stringify(kind === 'fingerprint'
      ? entry.run.challenges.map(challenge => buildFingerprintRequest(entry.run, challenge).body) : entry.payload.body ?? entry.payload));
    let preparedBytes = 0;
    const automaticResults = context.source === "automatic" ? indexAutomaticResults(this.runs.values()) : null;
    for (let repetitionIndex = 0; repetitionIndex < repeat; repetitionIndex++) for (const task of tasks) {
      const executions = plan ? selected.flatMap((item, index) => {
        const { clientSelection, canCompare } = plan.items[index];
        if (!context.compareStandard || !canCompare) return [{ ...item, clientSelection }];
        const pairId = randomUUID();
        return [{ ...item, clientSelection: { ...clientSelection, pairId, role: 'primary' } },
          { ...item, clientSelection: { ...clientSelection, pairId, role: 'control', effective: 'standard', reason: 'control' } }];
      }) : selected;
      for (const { model, effort, account, target, api, requestedApi, apiSelection, generation, clientSelection } of executions) {
        const member = context.members?.[target.targetKey]?.(model, clientSelection, api);
        if (member) {
          const triggerKeys = new Set((context.plans || []).map(ref => ref.triggerKey).filter(Boolean));
          const prior = automaticResults?.get(automaticResultKey(member.favoriteId, model.id, kind, context.scheduledAt, target)) || [...this.runs.values()].find(run => run.favoriteId === member.favoriteId && readRunTarget(run).targetKey === target.targetKey && run.kind === kind &&
            (context.source === "automatic"
              ? run.source === "automatic" && run.plans?.some(ref => triggerKeys.has(ref.triggerKey))
              : run.compareKey === member.compareKey && ACTIVE.has(run.status)));
          if (prior) { linked.push({ ...summary(prior), linked: true }); continue; }
        }
        const run = freshRun({ id: randomUUID(), batchId, kind, model: model.id, modelName: model.name, provider: model.provider, providerName: model.providerName, effort,
          ...(expanded ? { experimentId: batchId, repetitionIndex, executionIndex: entries.length, experiment } : {}),
          targetKey: target.targetKey, accountTarget: target.account, routing: routingEvidence(target.account), apiSelection,
          ...(clientSelection ? { clientSelection } : {}),
          ...(context.manualOperation ? { manualOperation: { ...context.manualOperation, count: plannedRunCount, index: entries.length } } : {}),
          ...(member ? { ...member, roundId: context.roundId, source: context.source, plans: context.plans || [], expiresAt: context.expiresAt, scheduledAt: context.scheduledAt } : {}),
          ...(kind === "fingerprint" ? fingerprintFields({ api, requestedApi, strict: request.strict || false, serviceTier: request.serviceTier || "default", account, challenges }, loadedBank)
            : { api, requestedApi }),
          ...(kind === "fingerprint" ? {} : { prompt: task?.prompt || prompt, promptHash: createHash("sha256").update(task?.prompt || prompt).digest("hex"), ...(kind === "candy" ? expanded ? { task, grade: { expected: task.expected, answer: null, verdict: 'incomplete' }, candy: { version: CANDY_VERSION, expected: 21, answer: null, verdict: 'incomplete' } } : { candy: { version: CANDY_VERSION, expected: 21, answer: null, verdict: "incomplete" } } : {}) }), maxTokens, concurrency, timeoutMs,
          createdAt });
        const taskRequest = task && expanded ? generationPayload(this.gateway, model, { prompt: task.prompt, effort, maxTokens, api }) : generation;
        const entry = { run, payload: kind === "fingerprint" ? { detector: loadedBank.detector, finishing: false, cancelReason: "" } : taskRequest };
        if (expanded) { preparedBytes += preparedSize(entry); checkPreparation(preparedBytes); }
        entries.push(entry);
      }
    }
    if (expanded) {
      let last = -1, total = 0;
      for (let pass = 0; pass < 6 && total !== last; pass++) {
        last = total; experiment.preparedBytes = total;
        total = entries.reduce((sum, entry) => sum + preparedSize(entry), 0);
        checkPreparation(total);
      }
      experiment.preparedBytes = total;
    }
    if (context.manualOperation) await this.store.protectPlannedOperations([context.manualOperation.operationId], { reserve: true });
    const created = await this.persistPrepared(entries);
    return [...created.map(run => this.publicRun(run)), ...linked];
  }

  async persistPrepared(entries) {
    const created = [], attempted = [];
    try {
      for (const { run, payload } of entries) {
        attempted.push(run.id);
        const saved = await this.store.save(run);
        created.push(saved); this.payloads.set(saved.id, payload);
      }
      if (this.closed) throw invalid("服务正在关闭", 503);
    } catch (error) {
      const failures = [];
      for (const id of attempted) {
        this.payloads.delete(id);
        try { await this.store.remove(id); }
        catch (rollbackError) {
          failures.push(safeError(rollbackError));
          const run = created.find(run => run.id === id) || this.store.records.get(id);
          if (run) { this.runs.set(id, run); await this.finish(run, { status: "error", error: `批次未创建：${safeError(error)}` }); }
        }
      }
      if (failures.length) throw invalid(`${safeError(error)}；部分文件清理失败：${failures[0]}`, 500);
      throw error;
    }
    for (const run of created) this.runs.set(run.id, run);
    for (const run of created) { this.queue.push(...(run.kind === "fingerprint" ? run.challenges.map((_, index) => `${run.id}:${index}`) : [run.id])); this.emit("run", { run: this.publicRun(run) }); }
    this.pump();
    return created;
  }

  pump() {
    if (this.closed || this.schedulingPaused) return;
    if (this.pumping) { this.pumpAgain = true; return; }
    this.pumping = this.scanQueue().catch(error => this.emit('queue-error', { error: safeError(error) })).finally(() => {
      this.pumping = null; if (this.pumpAgain) { this.pumpAgain = false; this.pump(); }
    });
  }
  admissionHash() { return this.queuePolicy.hash(); }
  queueStatus() {
    const wall = this.queuePolicy.now(), mono = this.queuePolicy.monotonicNow();
    const queued = this.queue.map(key => {
      const run = this.runs.get(this.queuedId(key)), deadline = this.queueDeadlines.get(run);
      const until = deadline == null ? null : this.queuePolicy.cooldownUntil(deadline, wall, mono);
      return { key, runId: run?.id, reason: run?.queueReason || 'concurrency', until };
    });
    return { queued, ...this.queuePolicy.status() };
  }
  async scanQueue() {
    clearTimeout(this.queueTimer);
    let nextDeadline = Infinity;
    const counts = new Map(); let automaticCount = 0;
    for (const [key, control] of this.active) {
      if (!control.admitted) continue;
      const batchId = this.runs.get(control.id || key)?.batchId;
      if (this.runs.get(control.id || key)?.source === "automatic") automaticCount++;
      counts.set(batchId, (counts.get(batchId) || 0) + 1);
    }
    for (let index = 0; index < this.queue.length && !this.closed && !this.schedulingPaused;) {
      const key = this.queue[index], id = this.queuedId(key), sampleIndex = key.includes(":") ? Number(key.split(":")[1]) : null;
      const run = this.runs.get(id);
      if (this.active.has(key)) { index++; continue; }
      const eligible = run?.kind === "fingerprint" ? ACTIVE.has(run.status) && run.samples[sampleIndex]?.state === "queued" : run?.status === "queued";
      if (!eligible) { if (run?.kind !== "fingerprint") this.payloads.delete(id); this.queue.splice(index, 1); continue; }
      if (run.source === "automatic" && !this.automaticEligible?.(run)) {
        this.queue = this.queue.filter(queued => this.queuedId(queued) !== id);
        if (run.kind === "fingerprint") {
          const config = this.payloads.get(id); if (config) config.cancelReason = "cancelled";
          for (const sample of run.samples) if (sample.state === "queued") this.endQueuedSample(sample, "计划已暂停、修改或超出时间窗");
          if (!this.busy(id) && config) this.saveSkipped(id, this.finishFingerprint(run, config));
        } else this.saveSkipped(id, this.finish(run, { status: "cancelled", error: "计划已暂停、修改或超出时间窗" }));
        continue;
      }
      const count = counts.get(run.batchId) || 0;
      const batchLimit = run.concurrency ?? 2, automaticLimit = this.automaticConcurrency ?? 3;
      this.queueDeadlines.delete(run);
      if ((batchLimit > 0 && count >= batchLimit) || (run.source === "automatic" && automaticLimit > 0 && automaticCount >= automaticLimit)) { run.queueReason = 'concurrency'; index++; continue; }
      const active=[...this.active.values()].filter(c=>c.admitted).map(c=>({run:this.runs.get(c.id)}));
      let decision;
      try { decision = this.queuePolicy.checkDeadline(run, active); }
      catch (error) { run.queueReason = 'queue_storage'; this.emit('queue-error', { error: safeError(error) }); index++; continue; }
      if (!decision.allowed) {
        run.queueReason = decision.reason;
        if (Number.isFinite(decision.deadline)) {
          this.queueDeadlines.set(run, decision.deadline);
          nextDeadline = Math.min(nextDeadline, decision.deadline);
        }
        index++; continue;
      }
      this.queue.splice(index, 1); delete run.queueReason;
      const control = { id, sampleIndex, abort: new AbortController(), reason: "", promise: null, admitted:false, fetchCalled:false, physicalRequestId:randomUUID(), policyHash:this.admissionHash() };
      this.active.set(key, control);
      let admitResolve; const admitted=new Promise(resolve=>{admitResolve=resolve;});
      control.promise = this.admitAndExecute(run,control,key,admitResolve).finally(() => {
        admitResolve(false);
        this.active.delete(key);
        // Cancellation removes queued samples before it waits for this worker.
        // Keep the detector until the whole run has a terminal state.
        if (!ACTIVE.has(run.status) && !this.busy(id)) this.payloads.delete(id);
        this.pump();
      });
      if (await admitted) {counts.set(run.batchId,count+1);if(run.source==='automatic')automaticCount++;}
    }
    if (this.queue.length) {
      let nextExpiry = Infinity;
      for (const key of this.queue) {
        const run = this.runs.get(this.queuedId(key));
        if (run?.source !== 'automatic') continue;
        const expiry = Date.parse(run.expiresAt);
        if (Number.isFinite(expiry)) nextExpiry = Math.min(nextExpiry, expiry);
      }
      if (Number.isFinite(nextDeadline) || Number.isFinite(nextExpiry)) {
        const delay = Math.min(this.queuePolicy.nextDelay(nextDeadline, this.queuePolicy.monotonicNow()), this.queuePolicy.nextDelay(nextExpiry));
        this.queueTimer = setTimeout(() => this.pump(), delay); this.queueTimer.unref?.();
      }
    }
  }
  stoppedAdmission(run,control) { if(this.closed&&!control.reason)control.reason='shutdown';if(run.source==='automatic'&&!this.automaticEligible?.(run)&&!control.reason)control.reason='cancelled';return Boolean(control.reason||control.abort.signal.aborted); }
  automaticLimitReached(run) {
    const limit = this.automaticConcurrency ?? 3;
    if (run.source !== 'automatic' || limit === 0) return false;
    let issued = 0;
    for (const peer of this.active.values()) {
      if (peer.fetchCalled && this.runs.get(peer.id)?.source === 'automatic' && ++issued >= limit) return true;
    }
    return false;
  }
  async admitAndExecute(run,control,key,resolve) {
    try {
      const choice=this.usage?await this.usage.reserve({physicalRequestId:control.physicalRequestId,runId:run.id,provider:run.provider,accountId:run.clientSelection?.boundAccountId||readRunTarget(run).account.id||'',admissionPolicyHash:control.policyHash}):{};
      control.reservation=choice.reservation;
      if(this.stoppedAdmission(run,control)) {if(control.reservation)await this.usage.release(control.physicalRequestId);resolve(false);if(run.kind==='fingerprint'){this.endQueuedSample(run.samples[control.sampleIndex],'采样未开始，已取消');const config=this.payloads.get(run.id);if(config&&run.samples.every(s=>s.progress.phase==='ended'))await this.finishFingerprint(run,config);}else await this.finish(run,{status:control.reason==='shutdown'?'interrupted':'cancelled',error:'任务未发出，已取消'});return;}
      if (control.policyHash !== this.admissionHash() || this.automaticLimitReached(run)) {
        if (control.reservation) await this.usage.release(control.physicalRequestId);
        this.queue.unshift(key); this.pumpAgain = true; resolve(false); return;
      }
      control.admitted=true;
      const physical={physicalRequestId:control.physicalRequestId,admissionPolicyHash:control.policyHash,state:'reserved',sampleIndex:control.sampleIndex};
      (run.physicalRequests ||= []).push(physical);control.physical=physical;resolve(true);
      await (run.kind==='fingerprint'?this.executeSample(run,control.sampleIndex,control):this.execute(run,control));
    } catch(error) {
      resolve(false);
      if (run.kind === 'fingerprint') {
        const sample = run.samples[control.sampleIndex], at = this.progressNow();
        run.samples[control.sampleIndex] = { ...sample, state: 'failed', failureKind: 'usage_storage', error: safeError(error), finishedAt: at,
          progress: advanceProgress(sample.progress || newProgress(), 'end', { at }) };
        run.revision++; this.aggregateProgress(run); this.emit('run', { run: this.publicRun(run) });
        const config = this.payloads.get(run.id);
        if (config && run.samples.every(sample => sample.progress.phase === 'ended')) await this.finishFingerprint(run, config);
      } else await this.finish(run,{status:'error',failureKind:'usage_storage',error:safeError(error)});
    }
    finally {
      if (control.startTicket && !control.fetchCalled) {
        await this.queuePolicy.cancelStarted(control.startTicket).catch(error => this.emit('queue-error', { error: safeError(error) }));
        control.startTicket = null;
      }
      if (control.reservation && !control.fetchCalled) {
        try { await this.usage.release(control.physicalRequestId); } catch (error) { this.emit('queue-error', { error: safeError(error) }); }
        if (control.physical) control.physical.state = 'released';
      }
    }
  }
  checkFetch(run, control, startTicket = null) {
    if (this.stoppedAdmission(run, control)) { control.abort.abort(); throw invalid('请求已取消'); }
    if (run.clientSelection?.route === 'gateway' && this.gateway.routes?.(run.model, run.accountTarget)?.gateway === false) throw invalid('网关通道已不可用，未发送', 409);
    if (control.policyHash !== this.admissionHash() || this.automaticLimitReached(run)) throw Object.assign(invalid('请求控制已变化，重新排队', 409), { readmit: true });
    const active = [...this.active.values()].filter(item => item !== control && item.admitted).map(item => ({ run: this.runs.get(item.id) }));
    if (!this.queuePolicy.check(run, active, startTicket).allowed) throw Object.assign(invalid('请求限制或冷却已变化，重新排队', 409), { readmit: true });
  }
  async prepareFetch(run, control) {
    this.checkFetch(run, control);
    if (control.reservation) try { await this.usage.start(control.physicalRequestId); } catch (error) { if (error.status === 409) error.readmit = true; else error.usageStorage = true; throw error; }
    this.checkFetch(run, control);
  }
  physicalFor(run, control) { return run.physicalRequests?.find(item => item.physicalRequestId === control.physicalRequestId) || control.physical; }
  async fetched(run, control) {
    this.checkFetch(run, control);
    let startTicket;
    try {
      startTicket = await this.queuePolicy.prepareStart(run);
      this.checkFetch(run, control, startTicket);
      control.startTicket = startTicket;
      return startTicket;
    } catch (error) {
      if (startTicket) await this.queuePolicy.cancelStarted(startTicket).catch(failure => this.emit('queue-error', { error: safeError(failure) }));
      throw error;
    }
  }
  dispatched(run, control, startTicket) {
    this.checkFetch(run, control, startTicket);
    const at = this.usage?.now() ?? this.queuePolicy.now();
    control.fetchCalled = true;
    control.startTicket = null;
    this.queuePolicy.started(run, at, startTicket).catch(error => this.emit('queue-error', { error: safeError(error) }));
    control.physical = this.physicalFor(run, control);
    control.physical.state = 'started';
    control.physical.startedAt = new Date(at).toISOString();
    if (control.reservation) this.usage.markStarted(control.physicalRequestId, at).catch(error => this.emit('queue-error', { error: safeError(error) }));
  }
  observeUsage(control, usage, revision) {
    if (!control.reservation || !usage) return;
    const snapshot = JSON.stringify(usageBreakdown(usage));
    if (snapshot === control.lastUsage) return;
    control.lastUsage = snapshot;
    this.usage.observe(control.physicalRequestId, usage, revision).catch(error => {
      if (control.lastUsage === snapshot) delete control.lastUsage;
      this.emit('queue-error', { error: safeError(error) });
    });
  }
  async readmit(run, control) {
    if (control.reservation) await this.usage.release(control.physicalRequestId);
    this.physicalFor(run, control).state = 'released';
    const sample = control.sampleIndex === null ? null : run.samples[control.sampleIndex];
    const target = sample || run;
    target.startedAt = null;
    target.progress = { ...newProgress(), revision: target.progress.revision + 1 };
    if (sample) {
      sample.state = 'queued';
      run.revision++;
      this.aggregateProgress(run);
    }
    if (!sample || run.samples.every(item => item.state === 'queued')) {
      run.status = 'queued';
      run.startedAt = null;
      this.runStarts.delete(run);
    }
    await this.store.save(run);
    this.queue.unshift(sample ? `${run.id}:${control.sampleIndex}` : run.id);
    this.pumpAgain = true;
    this.emit('run', { run: this.publicRun(run) });
  }

  elapsed(run, now = this.monoNow()) {
    return Math.max(0, Math.floor(now - (this.runStarts.get(run) ?? now)));
  }

  async finish(run, patch) {
    for (const [key, control] of this.active) if ((control.id || key) === run.id) this.stopProgress(control);
    for (const control of this.active.values()) if (control.id === run.id && control.fetchCalled && control.reservation) await this.usage.complete(control.physicalRequestId).catch(error => this.emit('queue-error', { error: safeError(error) }));
    for (const control of this.active.values()) if (control.id === run.id && !control.fetchCalled && control.physical) {
      if (control.reservation) await this.usage.release(control.physicalRequestId).catch(error => this.emit('queue-error', { error: safeError(error) }));
      this.physicalFor(run, control).state = 'released';
    }
    run.progress = advanceProgress(run.progress || newProgress(), "saving", { at: this.progressNow() });
    this.emit("run", { run: this.publicRun(run) });
    const done = { ...run, ...patch, finishedAt: new Date().toISOString(),
      elapsedMs: this.elapsed(run),
      progress: advanceProgress(run.progress, "end", { at: this.progressNow() }) };
    let saved = false;
    try { Object.assign(run, await this.store.save(done)); saved = true; }
    catch (error) { Object.assign(run, done, { status: "error", error: `结果保存失败：${safeError(error)}` }); }
    this.emit("run", { run: this.publicRun(run) });
    if (saved) this.runs.set(run.id, this.store.records.get(run.id));
  }

  saveSkipped(id, task) {
    const pending = task.finally(() => { this.pendingFinishes.delete(id); this.payloads.delete(id); });
    this.pendingFinishes.set(id, pending);
    return pending;
  }

  startGenerationTimer(run, control) {
    const timeoutMs = run.timeoutMs ?? this.timeoutMs;
    control.startedMonoMs = this.monoNow(); control.lastDataMonoMs = null; control.timeoutMs = timeoutMs; control.progressPublishedMonoMs = control.startedMonoMs;
    if (!this.runStarts.has(run)) this.runStarts.set(run, control.startedMonoMs);
    return timeoutMs ? setTimeout(() => {
      if (control.abort.signal.aborted) return;
      control.reason = "timeout"; control.abort.abort();
    }, timeoutMs) : null;
  }

  async execute(run, control) {
    run.status = "running"; run.startedAt = new Date().toISOString();
    run.progress = advanceProgress(run.progress, "start", { at: this.progressNow() });
    const timer = this.startGenerationTimer(run, control);
    let bytes = 0, lastCheckpoint = control.startedMonoMs;
    try {
      Object.assign(run, await this.store.save(run));
      this.emit("run", { run: this.publicRun(run) });
      const meta = await this.gateway.generate(this.payloads.get(run.id), {
        signal: control.abort.signal,
        onGenerationEnd: () => { clearTimeout(timer); control.timeoutMs = 0; },
        onDiagnostic: ({ requestId, ...diagnostic }) => { run.requestDiagnostic = diagnostic; if (requestId) run.requestId = requestId; },
        account: readRunTarget(run).account, clientSelection: run.clientSelection,
        session:control.physicalRequestId,beforeFetch:()=>this.prepareFetch(run,control),onFetch:()=>this.fetched(run,control),onDispatch:ticket=>this.dispatched(run,control,ticket),
        onChunk: ({ content = "", reasoning = "", replace, usage, modelEvent = false }) => {
          if (control.finishing || !ACTIVE.has(run.status)) return;
          const nextContent = replace?.content ?? run.content + content;
          const nextReasoning = replace?.reasoning ?? run.reasoning + reasoning;
          bytes = replace ? Buffer.byteLength(nextContent) + Buffer.byteLength(nextReasoning)
            : bytes + Buffer.byteLength(content) + Buffer.byteLength(reasoning);
          if (bytes > 4 * 1024 * 1024) { control.reason = "oversize"; control.abort.abort(); throw invalid("生成输出超过 4 MiB，已停止"); }
          const now = this.monoNow();
          if (nextContent && run.firstContentMs === null) run.firstContentMs = this.elapsed(run, now);
          run.content = nextContent; run.reasoning = nextReasoning;
          if (replace) control.outputRevision = (control.outputRevision || 0) + 1;
          if (usage) { run.usage = usage; run.usageRevision = (run.usageRevision || 0) + 1; this.observeUsage(control,usage,run.usageRevision); }
          this.recordProgress(run, control, { content: replace?.content ?? content, reasoning: replace?.reasoning ?? reasoning, usage, modelEvent });
          if (content || reasoning || usage || replace) this.emit("delta", { id: run.id, content, reasoning, contentChars: run.content.length, reasoningChars: run.reasoning.length, firstContentMs: run.firstContentMs,
            ...(replace ? { replace } : {}), ...(control.outputRevision ? { outputRevision: control.outputRevision } : {}),
            ...(usage ? { usage, tokens: tokenUsage(run), usageRevision: run.usageRevision } : {}) });
          if (now - lastCheckpoint >= 2000) {
            lastCheckpoint = now;
            this.store.save(run).catch((error) => { control.reason = "storage"; control.error = error; control.abort.abort(); });
          }
        },
      });
      if (control.reason) throw new Error("Aborted");
      if(meta.usage)this.observeUsage(control,meta.usage,(run.usageRevision||0)+1);
      await this.finish(run, { ...meta, ...(run.kind === "candy" ? run.task ? gradeTask(run.task, run.content, meta.finishReason) : classifyCandy(run.content, meta.finishReason) : classifyResult(run.content, meta.finishReason)) });
    } catch (error) {
      if(error.readmit&&!control.fetchCalled){await this.readmit(run,control);return;}
      const status = ["cancelled", "shutdown"].includes(control.reason) ? (control.reason === "shutdown" ? "interrupted" : "cancelled") : "error";
      const message = { timeout: "生成超时，已终止上游请求", cancelled: "已取消生成，已有输出已保留", shutdown: "服务重新启动，生成已中断",
        oversize: "生成输出超过 4 MiB，已停止", storage: `结果保存失败：${safeError(control.error)}` }[control.reason] || safeError(error);
      const cooling=this.queuePolicy.noteFailure(run,error);
      await this.finish(run, { status, error: message, ...(cooling||{}), ...(error.upstreamStatus ? { upstreamStatus: error.upstreamStatus, retryAfterMs: error.retryAfterMs, requestId: error.requestId } : {}), failureKind: control.reason || (!control.fetchCalled ? error.usageStorage ? 'usage_storage' : 'target_unavailable' : error.upstreamStatus === 401 || error.upstreamStatus === 403 ? 'auth' : error.upstreamStatus === 429 ? 'rate' : 'gateway') });
    } finally { clearTimeout(timer); this.stopProgress(control); }
  }

  async executeSample(run, index, control) {
    run.status = "running"; run.startedAt ||= new Date().toISOString();
    const config = this.payloads.get(run.id); let lastSaved = this.monoNow(), lastEmitted = 0, pendingEmission = null;
    const publish = () => { clearTimeout(pendingEmission); pendingEmission = null; if (!ACTIVE.has(run.status)) return; lastEmitted = this.monoNow(); this.emit("run", { run: this.publicRun(run) }); };
    const current = run.samples[index]; current.startedAt = new Date().toISOString(); current.state = "waiting";
    current.progress = advanceProgress(current.progress, "start", { at: this.progressNow() }); this.aggregateProgress(run);
    control.publishProgress = publish; control.stopEmission = () => { clearTimeout(pendingEmission); pendingEmission = null; };
    const timer = this.startGenerationTimer(run, control);
    const checkpoint = (value = run) => this.store.save(value).then(saved => { run.files = saved.files; });
    try {
      if (run.accountTarget?.mode === 'pinned') await this.gateway.assertAccount(run.provider, run.accountTarget, run.model);
      await checkpoint(); publish();
      const sample = await sampleFingerprint(this.gateway, { model: run.model, api: run.api, effort: run.effort, maxTokens: run.maxTokens,
        strict: run.strict, serviceTier: run.serviceTier, account: run.account, clientSelection: run.clientSelection }, run.challenges[index], {
        signal: control.abort.signal, monoNow: this.monoNow,
        onGenerationEnd: () => { clearTimeout(timer); control.timeoutMs = 0; },
        beforeFetch:()=>this.prepareFetch(run,control),onFetch:()=>this.fetched(run,control),onDispatch:ticket=>this.dispatched(run,control,ticket),
        onProgress: event => this.recordProgress(run, control, event, index),
        onUpdate: value => {
          if (control.finishing || !ACTIVE.has(run.status)) return;
          const previous = run.samples[index], changed = Object.entries(value).some(([key, item]) => ["usage", "provenance"].includes(key) ? JSON.stringify(item) !== JSON.stringify(previous[key]) : item !== previous[key]);
          run.samples[index] = { ...previous, ...value }; if (!changed) return; run.revision++;
          if(value.usage){control.usageRevision=(control.usageRevision||0)+1;this.observeUsage(control,value.usage,control.usageRevision);}
          const now = this.monoNow();
          if (value.first_byte_ms != null && run.firstContentMs === null) run.firstContentMs = this.elapsed(run, now);
          if (now - lastEmitted >= 100 || !["waiting", "streaming"].includes(value.state)) publish();
          else pendingEmission ||= setTimeout(publish, 100 - (now - lastEmitted));
          if (now - lastSaved >= 2000) {
            lastSaved = now; checkpoint().catch(error => { control.reason = "storage"; control.error = error; control.abort.abort(); });
          }
        },
      });
      this.stopProgress(control);
      if(sample.upstreamStatus)this.queuePolicy.noteFailure(run,sample);
      if (control.reason === "timeout") { sample.state = "failed"; sample.failureKind = 'timeout'; sample.error = "指纹采样超时，已终止上游请求"; }
      if (control.reason === "storage") { sample.state = "failed"; sample.failureKind = 'storage'; sample.error = `采样保存失败：${safeError(control.error)}`; }
      const previous = run.samples[index];
      run.samples[index] = { ...previous, ...sample, progress: advanceProgress(previous.progress, "saving", { at: this.progressNow() }) }; run.revision++; publish();
      const ended = { ...run.samples[index], finishedAt: new Date().toISOString(), progress: advanceProgress(run.samples[index].progress, "end", { at: this.progressNow() }) };
      await checkpoint({ ...run, samples: run.samples.map((value, i) => i === index ? ended : value) });
      run.samples[index] = ended; run.revision++; this.aggregateProgress(run); publish();
    } catch (error) {
      if (error.readmit && !control.fetchCalled) { await this.readmit(run, control); return; }
      this.stopProgress(control);
      run.samples[index] = { ...run.samples[index], state: control.reason === "cancelled" || control.reason === "shutdown" ? "cancelled" : "failed", error: safeError(error),
        failureKind: control.reason || (!control.fetchCalled ? error.usageStorage ? 'usage_storage' : 'target_unavailable' : [401, 403].includes(error.upstreamStatus) ? 'auth' : error.upstreamStatus === 429 ? 'rate' : 'gateway'), ...(error.upstreamStatus ? { upstreamStatus: error.upstreamStatus } : {}),
        finishedAt: new Date().toISOString(), progress: advanceProgress(run.samples[index].progress, "end", { at: this.progressNow() }) };
      run.revision++; this.aggregateProgress(run); publish();
    } finally { clearTimeout(timer); this.stopProgress(control); if (control.fetchCalled && control.reservation) await this.usage.complete(control.physicalRequestId).catch(error => this.emit('queue-error', { error: safeError(error) })); }
    if (config && run.samples.every(sample => sample.progress.phase === "ended")) await this.finishFingerprint(run, config);
  }

  endQueuedSample(sample, message) {
    sample.state = "cancelled"; sample.error = message; sample.finishedAt = new Date().toISOString(); sample.elapsed_ms = 0;
    sample.progress = advanceProgress(sample.progress || newProgress(), "end", { at: this.progressNow() });
  }

  async finishFingerprint(run, config) {
    if (config.finishing) return;
    config.finishing = true;
    const routes = run.samples.map(sample => sample.routing), evidence = routes.find(route => route?.verification === 'mismatch') || routes.find(route => route?.reportedAccountId);
    run.routing = { ...routingEvidence(readRunTarget(run).account, { accountId: evidence?.reportedAccountId, provider: evidence?.provider, model: evidence?.model }, evidence?.source || null),
      verification: routes.some(route => route?.verification === 'mismatch') ? 'mismatch' : routes.every(route => route?.verification === 'verified') ? 'verified' : 'unavailable' };
    if (run.clientSelection?.pairId) {
      const ids = routes.map(route => route?.reportedAccountId).filter(Boolean);
      if (new Set(ids).size > 1) run.routing.samplesConsistent = false;
      else if (ids.length === 3) run.routing.samplesConsistent = true;
    }
    const cancelled = config.cancelReason || (run.samples.some(sample => sample.state === "cancelled") ? "cancelled" : "");
    let status = "completed", error = "", analysis = null;
    if (cancelled) { status = cancelled === "shutdown" ? "interrupted" : "cancelled"; error = cancelled === "shutdown" ? "服务关闭，采样已中断；已有回答保留" : "指纹检测已取消，已有回答保留"; }
    else if (run.samples.some(sample => sample.provenance?.mismatch)) { status = "error"; error = "实际账号、供应商或模型路由与所选目标不一致，本次不评分"; }
    else {
      const accepted = run.samples.filter(sample => sample.state === "complete" || (!run.strict && sample.state === "truncated"));
      if (!accepted.length || (run.strict && accepted.length !== 3)) { status = "error"; error = run.strict ? "严格模式需要三次完整、未截断的采样" : "没有有效采样，原始回答和错误已保留"; }
      else {
        try {
          analysis = config.detector.analyze(accepted.map(sample => ({ text: sample.text, expected_count: sample.expected_count })), { strict: run.strict });
          if (["unscorable", "not_model"].includes(analysis.decision)) { status = "invalid"; error = analysis.decision === "not_model" ? "数字变化方式与参考库不符，未生成排名" : "有效回答不足，无法评分"; }
        } catch (err) { status = "error"; error = `指纹评分失败：${safeError(err)}`; }
      }
    }
    run.revision++;
    await this.finish(run, { status, error, analysis, usage: sumUsage(run.samples) });
  }

  async cancel(id) {
    const run = this.get(id);
    if (!run) throw invalid("没有找到这个运行结果", 404);
    await this.cancelMany([run], "cancelled");
    return this.publicRun(run);
  }

  async cancelBatch(batchId) {
    if (!UUID.test(batchId)) throw invalid("批次 ID 无效");
    const members = [...this.runs.values()].filter(run => batchKey(run) === batchId);
    if (!members.length) throw invalid("没有找到这个批次", 404);
    await this.cancelMany(members, "cancelled"); return members.map(run => this.publicRun(run));
  }

  async cancelDaily(runIds) {
    const members = this.dailyGroup(runIds).runs.filter(run => ACTIVE.has(run.status));
    await this.cancelMany(members, "cancelled");
    return members.map(run => this.publicRun(run));
  }

  async cancelMany(members, reason) {
    this.schedulingPaused++;
    try {
      const unfinished = members.filter(run => ACTIVE.has(run.status)), ids = new Set(unfinished.map(run => run.id));
      this.queue = this.queue.filter(key => !ids.has(this.queuedId(key)));
      const waits = [];
      for (const run of unfinished) {
        const config = this.payloads.get(run.id);
        if (run.kind === "fingerprint" && config) {
          config.cancelReason = reason;
          for (const sample of run.samples) if (sample.state === "queued") this.endQueuedSample(sample, "采样未开始，已取消");
        }
      }
      for (const [key, control] of this.active) if (ids.has(control.id || key)) { control.reason = reason; control.abort.abort(); waits.push(control.promise); }
      for (const id of ids) if (this.pendingFinishes.has(id)) waits.push(this.pendingFinishes.get(id));
      await Promise.all(waits);
      // A policy change may finish saving a readmission after the first queue removal.
      this.queue = this.queue.filter(key => !ids.has(this.queuedId(key)));
      const finishing = [];
      for (const run of unfinished) {
        // Another stop operation may have begun the final save after our first wait.
        const pending = this.pendingFinishes.get(run.id);
        if (pending) { finishing.push(pending); continue; }
        if (!ACTIVE.has(run.status) || this.busy(run.id)) continue;
        if (run.kind === "fingerprint") {
          const config = this.payloads.get(run.id);
          for (const sample of run.samples) if (sample.state === "queued") this.endQueuedSample(sample, "采样未开始，已取消");
          if (config) finishing.push(this.saveSkipped(run.id, this.finishFingerprint(run, config)));
        } else finishing.push(this.saveSkipped(run.id, this.finish(run, { status: reason === "shutdown" ? "interrupted" : "cancelled", error: reason === "shutdown" ? "服务关闭，任务未开始" : "已取消排队" })));
      }
      await Promise.all(finishing);
      for (const id of ids) this.payloads.delete(id);
    } finally { this.schedulingPaused--; this.pump(); }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.queueTimer);
    const stopping = this.cancelMany([...this.runs.values()], "shutdown");
    await this.bank?.close();
    await this.submissions.catch(() => {});
    await Promise.all([...this.pendingFinishes.values()]);
    await stopping;
    await Promise.all([...this.active.values()].map(control => control.promise?.catch(() => {})));
    await this.pumping;
    await Promise.all([...this.store.pending.values()].map(task => task.catch(() => {})));
    this.queue = []; this.payloads.clear();
    await this.store.retestOperationsFile?.close();
    await this.store.plannedOperationsFile?.close();
    await this.usage?.close();await this.queuePolicy.close();
  }
}
