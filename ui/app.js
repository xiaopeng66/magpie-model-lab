import './favorites.js';
import { batchKey, historyBatches, historyTime, recentTestBatches } from '../lib/history-groups.mjs';
import { renderDailyHistory } from './history-preview.mjs';
import { createBatchRetest } from './batch-retest.mjs';
import { openRetestDrawer } from './retest.mjs';
import { failureInfo, requestDiagnosticReport } from '../lib/diagnostics.mjs';
import { API_LABELS, resolveApi, apiSelectionText, actualRunApi } from '../lib/api-protocol.mjs';
import { createResultInsights } from './result-insights.mjs';
import { createSettingsUI } from './settings.mjs';
import { checkRequestBody } from '../lib/request-limits.mjs';
import { mergeProgress, createRuntimeClock, createRunProgressView } from './run-progress.mjs';
import { createAccountTargets } from './account-targets.mjs';
import { createRequestControls } from './request-controls.mjs';
import { CLIENT_LABELS, ROUTE_LABELS, chooseClient, clientText, pairEvidence, planRequests } from '../lib/request-plan.mjs';
import { createExperimentControls, repeatedResultGroups } from './experiments.mjs';
import { createRunNotes } from './run-notes.mjs';
import { targetLabel, normalizeTarget } from '../lib/targets.mjs';
import { readGrade, suiteCatalog } from '../lib/suites.mjs';
import { historyMatches } from '../lib/history-index.mjs';
import { createLabTools, savedPath } from './lab-tools.mjs';
import { createPresetManager } from './presets.mjs';
import { canRememberEffort, generationTimeoutFromSeconds, nonnegativeInteger, MESSAGES_ZERO_MAX_TOKENS } from '../lib/test-parameters.mjs';
import { createChangelog } from './changelog.mjs';
import { hostedPreview } from '../lib/preview.mjs';

(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const token = document.querySelector('meta[name="pelican-token"]')?.content || "";
  const models = new Map(), selected = new Map(), selectedAccounts = new Map(), runs = new Map(), cards = new Map();
  const removed = new Set(), deleting = new Set(), historyItems = new Map(), pendingRenders = new Set(), previewCards = new WeakMap();
  const removedRunLimit = 256;
  const detailCache = new Map(), idleDetailLimit = 16, idleCharacterLimit = 8 * 1024 * 1024;
  const detailFields = ['content', 'reasoning', 'stalePrefix', 'html', 'previewUrl', 'samples', 'challenges', 'analysis', 'payload'];
  let detailTrimPending = false;
  const historyDays = new Map(), runningItems = new Map();
  const repeatedLayouts = new WeakMap();
  let historyGroups = new Map(), historyKeys = new Map(), dailyPreview = null, historyTimeZone;
  let historyPosition = null, historyScrollFrame = null;
  let resultDetail = null;
  const gifDrafts = new Map();
  function expireGIFDrafts() {
    const now = Date.now(), candidates = new Set(gifDrafts.values());
    if (resultDetail?.gif) candidates.add(resultDetail.gif);
    for (const gif of candidates) {
      if (!gif.id || gif.busy || !Number.isFinite(gif.expiresAt) || gif.expiresAt > now) continue;
      const id = gif.id;
      gif.id = ""; gif.expiresAt = 0; gif.keepForClipboard = false; gif.copyFeedback = null;
      if (gif.objectUrl) URL.revokeObjectURL(gif.objectUrl);
      gif.objectUrl = "";
      for (const [runId, draft] of gifDrafts) if (draft === gif) gifDrafts.delete(runId);
      api(`api/gifs/${id}/delete`, { method: "POST", body: "{}" }).catch(() => {});
      if (resultDetail?.gif === gif) {
        const lostFocus = resultDetail.gifActions.contains(document.activeElement);
        resultDetail.gifImage.removeAttribute("src"); resultDetail.gifImage.hidden = true;
        resultDetail.gifPanel.hidden = false; text(resultDetail.gifState, "临时 GIF 已过期，请重新生成。");
        resultDetail.gifButtonUpdate();
        if (lostFocus) (resultDetail.gifButton.disabled ? $("drawer-title") : resultDetail.gifButton).focus({ preventScroll: true });
      }
    }
  }
  const views = {
    current: { batchId: "", ids: [], recentIds: [], results: "results", scroll: "preview-scroll", note: "batch-note", empty: "empty-state", cancel: "cancel-all" },
    fingerprint: { batchId: "", ids: [], recentIds: [], results: "fingerprint-results", scroll: "fingerprint-scroll", note: "fingerprint-note", empty: "fingerprint-empty", cancel: "fingerprint-cancel" },
    candy: { batchId: "", ids: [], recentIds: [], results: "candy-results", scroll: "candy-scroll", note: "candy-note", empty: "candy-empty", cancel: "candy-cancel" },
    favorites: { batchId: "", ids: [], results: "favorite-results", scroll: "favorite-scroll", empty: "favorite-empty" },
    history: { batchId: "", ids: [], results: "history-results", scroll: "history-preview-scroll", note: "history-batch-note", empty: "history-empty", cancel: "history-cancel" },
  };
  const states = { queued: "排队中", running: "生成中", completed: "已完成", invalid: "非完整 HTML", truncated: "输出截断", cancelled: "已取消", error: "生成失败", interrupted: "已中断" };
  const sampleStates = { queued: "排队中", waiting: "等待响应", streaming: "采样中", complete: "已完成", truncated: "已截取", failed: "失败", cancelled: "已取消" };
  const active = (run) => ["queued", "running"].includes(run.status);
  let defaults = "", activeView = "current", batchCleanup = false, openDataDir = false, cleaning = false, streaming = false, reconnecting = false, renderFrame = null;
  let executionView = "current", creating = false, addingFavorites = false, fingerprintAvailable = false, batchCancel = false, batchExport = false, retestAvailable = false, bankUpdating = false, cachedAccounts = [], accountsLoaded = false, accountsLoading = false;
  const concurrencyDrafts = { current: "2", fingerprint: "3", candy: "3" };
  const rememberedEfforts = { pelican: {}, candy: {}, fingerprint: {} };
  const annotationByRun = new Map(), annotationRevisions = new Map();
  const annotationLocks = new WeakMap();
  const protectionWrites = new WeakMap();
  const protectionRechecks = new WeakMap();
  const comparisonPairs = new Map();
  const annotationLocalRevisions = new Map(); let notesAvailable = false, historyFilters = {};
  let annotationRevision = 0, annotationsAvailable = false, annotationsError = "", cleanupPaused = false, localSettingsPanel = null, localRetentionDraft = null;
  let updateParameterRecovery = null;
  const settingsKind = view => view === "current" ? "pelican" : view;
  const tokenLabel = run => run.maxTokens === 0 ? actualRunApi(run) === 'messages' ? `Messages 上限 ${MESSAGES_ZERO_MAX_TOKENS} Token` : "输出上限按上游默认" : `${run.maxTokens ?? 64000} Token`;
  const timeoutLabel = value => value === 0 ? "不设超时" : `超时 ${(value ?? 600000) / 1000} 秒`;
  const concurrencyLabel = run => run.concurrency === 0 ? "不设并行上限" : `并行 ${run.concurrency ?? (run.kind === "fingerprint" || run.kind === "candy" ? 3 : 2)}`;
  const kindLabel = kind => ({ pelican: "动画", fingerprint: "指纹", candy: "糖果" })[kind || "pelican"];
  const questionCatalog = suiteCatalog();
  const questionName = task => questionCatalog.find(suite => suite.id === task.suiteId && suite.version === task.suiteVersion)?.questions.find(question => question.id === task.questionId)?.name || (task.suiteId === 'reasoning-basics' ? { arithmetic: '括号与乘法（旧记录）', inventory: '库存变化（旧记录）', deduction: '条件推理（旧记录）' }[task.questionId] : '') || task.questionId;
  const runCaption = run => [run.task && (run.task.suiteId !== 'shape-choice' || run.experiment?.repeatCount > 1) ? questionName(run.task) : '', run.experiment?.repeatCount > 1 && Number.isInteger(run.repetitionIndex) ? `第 ${run.repetitionIndex + 1}/${run.experiment.repeatCount} 轮` : ''].filter(Boolean).join(' · ');
  const accountMismatch = run => run.kind === 'candy' && run.status === 'completed' && run.routing?.verification === 'mismatch';
  const candyVerdict = run => run.status !== 'completed' ? 'incomplete' : accountMismatch(run) ? 'review' : readGrade(run)?.verdict || 'review';
  const candyVerdictLabel = run => accountMismatch(run) ? '账号不符，不计入命中率' : ({ match: "答案匹配", mismatch: "答案不符", review: "待复核", incomplete: ({ error: "请求失败", cancelled: "已取消", interrupted: "已中断", truncated: "已截断" })[run.status] || "未完成" })[candyVerdict(run)];
  let favoritesAvailable = false, candyAvailable = false;
  let initialized = false, bootstrapping = false;
  let exportedBatch = "", confirmPending = null;
  let noticeOwner = "";
  const query = new URLSearchParams(location.search);
  let dark = query.get("theme") ? query.get("theme") === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  const setTheme = () => { document.documentElement.dataset.theme = dark ? "dark" : "light"; };
  setTheme();

  function rememberView(values) {
    const params = new URLSearchParams(location.search);
    for (const [key, value] of Object.entries(values)) params.set(key, value);
    try { history.replaceState(null, "", `?${params}`); } catch {}
  }

  const node = (tag, className, text) => {
    const out = document.createElement(tag); if (className) out.className = className;
    if (text !== undefined) out.textContent = text;
    return out;
  };
  const text = (element, value) => { const next = String(value ?? ""); if (element.textContent !== next) element.textContent = next; };
  const button = (text, action, className = "quiet") => {
    const out = node("button", className, text); out.type = "button"; out.addEventListener("click", action); return out;
  };
  const setIcon = (out, name, label) => {
    if (out.dataset.icon === name && out.title === label) return;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"), use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("focusable", "false");
    use.setAttribute("href", `#i-${name}`); svg.append(use); out.replaceChildren(svg);
    out.dataset.icon = name; out.setAttribute("aria-label", label); out.title = label;
  };
  const iconButton = (name, label, action) => { const out = button("", action, "icon-button"); setIcon(out, name, label); return out; };
  const notice = (text, owner = "") => { noticeOwner = owner; $("notice").textContent = text; $("notice").hidden = !text; };
  const clearNotice = owner => { if (noticeOwner === owner) notice(""); };
  function moveFocus(from, to) {
    if (document.activeElement !== from) return false;
    to.focus({ preventScroll: true });
    return true;
  }
  function expandSetup(expanded) {
    $('setup-toggle').setAttribute('aria-expanded', String(expanded));
    $('setup-label').textContent = expanded ? '收起测试设置' : '展开测试设置';
  }
  let formErrorSource = "";
  const error = (text, source = "") => {
    formErrorSource = source;
    $("form-error").textContent = text; $("form-error").hidden = !text;
    if (text) { if ($("setup-sidebar").hidden) notice(text); else { expandSetup(true); $("form-error").focus(); } }
  };
  function clearFieldError(id) {
    $(id).removeAttribute("aria-invalid");
    if (formErrorSource === id) error("");
  }
  const seconds = (value) => value === null || value === undefined ? "—" : (value / 1000).toFixed(1) + " s";
  const when = (value) => new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const batchWhen = value => new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const compactCount = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

  function makeUsage() {
    const strip = node("div", "usage-strip"); strip.fields = {};
    for (const [key, label] of [["reasoning", "思考"], ["output", "输出"]]) {
      const item = node("span", "usage-metric"), value = node("span", "usage-value", "—");
      const number = node('span', 'usage-number'), tokenUnit = node('span', 'usage-unit', 'Token');
      number.append(value, tokenUnit); item.append(node('span', 'usage-label', label), number);
      strip.append(item); strip.fields[key] = { item, value, label, tokenUnit };
    }
    return strip;
  }
  function renderUsage(strip, run = {}) {
    const tokens = run.tokens || { reasoning: run.usage?.completion_tokens_details?.reasoning_tokens ?? run.usage?.output_tokens_details?.reasoning_tokens ?? run.usage?.reasoning_tokens,
      output: run.usage?.completion_tokens ?? run.usage?.output_tokens };
    for (const [key, { item, value, label, tokenUnit }] of Object.entries(strip.fields)) {
      const reported = Number.isSafeInteger(tokens[key]) && tokens[key] >= 0, partial = reported && tokens.partial?.includes(key);
      const chars = key === "reasoning" ? run.reasoningChars ?? run.reasoning?.length : run.contentChars ?? run.content?.length;
      const count = reported ? tokens[key] : chars, unit = reported ? "Token" : "字";
      const known = reported || Number.isFinite(count) && count > 0;
      tokenUnit.hidden = !reported;
      const compact = known ? count >= 1000 ? compactCount.format(count) : count.toLocaleString() : "—";
      text(value, known ? `${partial ? "≥" : ""}${compact}${reported ? "" : " 字"}` : "—");
      item.title = known ? `${label}：${count.toLocaleString()} ${unit}${partial ? "（仅汇总已返回用量的采样）" : ""}${reported ? key === "output" ? "；接口原值，可能包含思考 Token" : "" : "；接口未提供 Token，显示已收到的文本字符数"}` : `${label}：尚无用量数据`;
      item.setAttribute("aria-label", item.title);
    }
  }
  function makeStats(card, firstLabel) {
    const stats = node("div", "card-stats"); card.metrics = [];
    for (const label of ["总耗时", firstLabel, "总 Token"]) {
      const metric = node("div"), value = node("span", "stat-value", "—");
      metric.append(node("span", "stat-label", label), value); stats.append(metric); card.metrics.push(value);
    }
    return stats;
  }
  function renderStats(card, run) {
    const elapsed = run.status === 'running' && run.startedAt
      ? runtimeClock.elapsed(run) ?? Math.max(0, Date.now() - Date.parse(run.startedAt)) : run.elapsedMs;
    text(card.metrics[0], seconds(elapsed));
    text(card.metrics[1], seconds(run.firstContentMs));
    const total = run.tokens?.total ?? run.usage?.total_tokens;
    text(card.metrics[2], total == null ? "—" : `${run.tokens?.partial?.includes("total") ? "≥" : ""}${Number(total).toLocaleString()}`);
  }

  async function request(path, options = {}) {
    const response = await fetch(path, { ...options, headers: { ...options.headers, "x-pelican-token": token } });
    if (response.status === 403 && (await response.clone().json().catch(() => ({}))).reload) {
      if (requestControls.enabled && (creating || path.startsWith('api/runs/planned'))) throw Object.assign(new Error('服务已更换，请核对后刷新页面'), { status: 403 });
      if (!reconnecting) {
        reconnecting = true;
        const params = new URLSearchParams(location.search);
        if (views.current.ids[0]) params.set("run", views.current.ids[0]); else params.delete("run");
        const historyRun = views.history.visibleIds?.[0] || views.history.ids[0];
        if (historyRun) params.set("history", historyRun); else params.delete("history");
        if (views.fingerprint.ids[0]) params.set("fingerprint", views.fingerprint.ids[0]); else params.delete("fingerprint");
        if (views.candy.ids[0]) params.set("candy", views.candy.ids[0]); else params.delete("candy");
        params.set("mode", executionView);
        params.set("view", activeView);
        params.set("theme", dark ? "dark" : "light");
        // The host's opaque sandbox can navigate to the UI, but cannot read its token through fetch.
        location.replace(`./?${params}`);
      }
      throw new Error("正在重新连接插件…");
    }
    return response;
  }

  async function api(path, options = {}) {
    checkRequestBody(path, options.body);
    const response = await request(path, { ...options, headers: { "content-type": "application/json", ...options.headers } });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw Object.assign(new Error(body?.error || `请求失败 ${response.status}`), { status: response.status, invalidResponse: !body?.error });
    }
    return response.json();
  }

  const runtimeClock = createRuntimeClock({ now: () => performance.now() });
  let progressConnected = true;
  const settingsDraftKey = "magpie-model-lab:settings-draft:v1";
  let settingsCheckpointRestored = false;
  function showCorrectionLink(mode) {
    const link = $('settings-correction');
    link.hidden = mode !== settingsKind(activeView);
    if (!link.hidden) text(link, `定位待修改的${kindLabel(mode)}参数`);
  }
  const settingsUI = createSettingsUI({ api, readFields(kind) {
    const numeric = id => {
      const raw = $(id).value, value = nonnegativeInteger(raw);
      return Number.isSafeInteger(value) ? value : raw;
    };
    const seconds = $("generation-timeout").value;
    let timeoutMs; try { timeoutMs = generationTimeoutFromSeconds(seconds); } catch { timeoutMs = seconds; }
    const efforts = rememberedEfforts[kind];
    return { maxTokens: numeric("max-tokens"), timeoutMs, concurrency: numeric("concurrency"),
      ...(kind === "pelican" ? { prompt: $("prompt").value, api: $("generation-api").value || "auto" } : kind === "fingerprint" ? { api: $("fp-api").value || "auto", strict: $("fp-strict").checked, serviceTier: $("fp-tier").value || "default" } : { api: $("generation-api").value || "auto" }),
      ...(Object.keys(efforts).length ? { effortByModel: { ...efforts } } : {}) };
  }, writeFields(value, kind, { preserveSelection = false } = {}) {
    const apiControl = $(kind === 'fingerprint' ? 'fp-api' : 'generation-api');
    const planChanged = apiControl.value !== (value.api || 'auto') || $('max-tokens').value !== String(value.maxTokens) ||
      $('concurrency').value !== String(value.concurrency) || (kind === 'fingerprint' && $('fp-tier').value !== value.serviceTier);
    requestControls.setMode(kind, value.clientMode);
    for (const [id, key] of [["max-tokens", "maxTokens"], ["generation-timeout", "timeoutMs"], ["concurrency", "concurrency"]]) {
      const field = value[key];
      $(id).value = typeof field === "string" ? field : Number.isFinite(field) ? String(id === "generation-timeout" ? field / 1000 : field) : "";
      refreshNumberError(id);
    }
    if (kind === "pelican") { $("prompt").value = value.prompt; promptSummary(); }
    if (kind === "pelican" || kind === "candy") $("generation-api").value = value.api || "auto";
    if (kind === "fingerprint") { $("fp-api").value = value.api; $("fp-tier").value = value.serviceTier; $("fp-strict").checked = value.strict; }
    const previous = rememberedEfforts[kind]; let selectionChanged = false;
    rememberedEfforts[kind] = { ...value.effortByModel };
    for (const [id, level] of selected) {
      const stored = rememberedEfforts[kind][id];
      if (preserveSelection && level && level !== previous[id] && stored === previous[id]) continue;
      if (level !== (stored || '') || stored !== previous[id]) selectionChanged = true;
      selected.set(id, stored || "");
    }
    if (!preserveSelection || selectionChanged) renderSelected();
    else if (planChanged) updateApiHelp();
  }, setSaveStatus(value) {
    const status = $("settings-save-status");
    text(status, value.message); status.dataset.error = String(["failed", "conflict"].includes(value.state));
  }, onStateChange(value) {
    if (settingsCheckpointRestored && value.state === "saved" && !value.dirty.length) {
      try { sessionStorage.removeItem(settingsDraftKey); } catch {}
    }
    $("local-settings").hidden = !value.capabilities.memory; $("settings-feedback").hidden = !value.capabilities.memory;
    showCorrectionLink(value.correctionKind);
    const retry = $("settings-retry"), hideRetry = value.resubmitOnly || value.needsCorrection || !["failed", "conflict"].includes(value.state);
    if (hideRetry) moveFocus(retry, $("settings-save-status"));
    retry.hidden = hideRetry; retry.disabled = Boolean(value.recoveryError);
    $("history-retention").disabled = !value.capabilities.retention || cleanupPaused;
    $("preset-controls").hidden = $("manage-presets").hidden = !value.capabilities.presets;
    renderPresetCatalog();
    resultDetail?.progressView?.update();
    updateParameterRecovery?.();
    if (value.capabilities.retention) retentionNote(value.retention.days);
    localSettingsPanel?.update(value);
  }, timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) } });

  function retentionNote(days) { text($("retention-note"), cleanupPaused ? "清理已暂停" : days === null ? "永久保留" : `保留 ${days === undefined ? 7 : days} 天`); }
  function currentRunRevision(id, value) {
    if (!notesAvailable) return true;
    const revision = value.runRevision ?? value.annotation?.revision;
    return Number.isSafeInteger(revision) && revision >= (annotationLocalRevisions.get(id) ?? 0);
  }
  function requireProtectionState(id, value) {
    if (value?.runId !== id || !Number.isSafeInteger(value.revision) || value.revision < (annotationRevisions.get(id) ?? 0) ||
        !currentRunRevision(id, value) || value.annotation !== null && typeof value.annotation?.protected !== "boolean") throw new Error("未读取到保护状态");
  }
  function applyAnnotation(value, updateHistory = true) {
    if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0 || !runs.has(value.runId) || removed.has(value.runId)) return;
    annotationRevision = Math.max(annotationRevision, value.revision);
    if (value.revision < (annotationRevisions.get(value.runId) ?? -1) || !currentRunRevision(value.runId, value)) return;
    annotationRevisions.set(value.runId, value.revision);
    annotationLocalRevisions.set(value.runId, value.runRevision ?? value.annotation?.revision ?? 0);
    if (value.annotation && (value.annotation.protected || value.annotation.note)) annotationByRun.set(value.runId, value.annotation); else annotationByRun.delete(value.runId);
    if (resultDetail?.id === value.runId) renderResultDetail();
    if (updateHistory) renderHistory();
  }
  function applyAnnotationProjection(value) {
    if (!value || !Array.isArray(value.scopeRunIds)) return;
    for (const runId of value.scopeRunIds) applyAnnotation({ revision: value.revision, runId, runRevision: value.runRevisions?.[runId] ?? value.byRunId?.[runId]?.revision ?? 0, annotation: value.byRunId?.[runId] || null }, false);
  }

  function openLocalSettings() {
    const content = favoritesUI.openDrawer("本地设置", $("local-settings"), "compact", () => { localSettingsPanel = null; updateParameterRecovery = null; });
    content.classList.add("phase-tool-content");
    content.append(node("p", "help", "历史保留时间可在“历史记录”页设置。"));
    const runtime = node("div", "phase-local-runtime");
    if (settingsUI.snapshot().capabilities.progressNotice) {
      const group = node("section", "phase-tool-section"), body = node("div", "phase-form-body"), label = node("label", "check-row"), enabled = node("input"), feedback = node("p", "help");
      enabled.type = "checkbox"; enabled.setAttribute("aria-label", "长时间无响应时提醒");
      label.append(enabled, node("span", "", "长时间无响应时提醒")); body.append(label, node("p", "help", "连续 120 秒没有有效响应时显示提醒。任务继续运行，停止时间仍由高级设置中的“生成超时”决定。"), feedback); group.append(node("h3", "", "生成提醒"), body); runtime.append(group);
      feedback.setAttribute("role", "status"); feedback.setAttribute("tabindex", "-1");
      let pending, effective;
      const panel = localSettingsPanel = { update(value) {
        const saved = value.progressNotice.enabled, saving = value.pendingNotice !== undefined;
        if (saving) {
          text(feedback, value.delayed ? "提醒设置尚未确认，正在核对…" : "正在保存提醒设置…");
          moveFocus(enabled, feedback);
        } else if (pending !== undefined) {
          text(feedback, saved === pending ? "提醒设置已保存" : `提醒设置未确认，当前${saved ? "已启用" : "已关闭"}。`);
        } else if (effective !== undefined && saved !== effective) text(feedback, "已同步最新提醒设置");
        effective = saved; pending = value.pendingNotice;
        enabled.checked = pending ?? saved; enabled.disabled = saving || Boolean(value.recoveryError);
        if (!enabled.disabled) moveFocus(feedback, enabled);
      } };
      panel.update(settingsUI.snapshot());
      enabled.addEventListener("change", async () => {
        if (enabled.disabled || localSettingsPanel !== panel) return;
        try {
          const saving = settingsUI.savePatch({ progressNotice: { enabled: enabled.checked } });
          panel.update(settingsUI.snapshot());
          const result = await saving;
          if (localSettingsPanel === panel && result.state === "failed" && result.message !== settingsUI.snapshot().message) text(feedback, result.message || "保存尚未确认");
        } catch (err) { if (localSettingsPanel === panel) text(feedback, err.message); }
      });
    }
    const recovery = node("section", "phase-tool-section"), recoveryBody = node("div", "phase-form-body"), recoveryMessage = node("p", "form-error"), actions = node("div", "phase-settings-actions");
    const retry = button("重试保存", () => settingsUI.retry()), local = button("使用本地草稿保存", () => settingsUI.resolveConflict("local")), server = button("使用服务器参数", () => settingsUI.resolveConflict("server"));
    recoveryMessage.setAttribute("role", "status"); actions.append(retry, local, server);
    recoveryBody.append(recoveryMessage, actions); recovery.append(node("h3", "", "参数保存异常"), recoveryBody); runtime.append(recovery);
    updateParameterRecovery = () => {
      const snapshot = settingsUI.snapshot(), conflict = snapshot.state === "conflict";
      const hide = !snapshot.recoveryError && !["failed", "conflict"].includes(snapshot.state);
      const noActions = Boolean(snapshot.recoveryError) || snapshot.resubmitOnly || snapshot.needsCorrection;
      if (hide || conflict || noActions) moveFocus(retry, $("drawer-close"));
      if (!conflict || snapshot.recoveryError || snapshot.checkingConflict) { moveFocus(local, $("drawer-close")); moveFocus(server, $("drawer-close")); }
      local.disabled = server.disabled = snapshot.checkingConflict;
      recovery.hidden = hide;
      text(recoveryMessage, snapshot.recoveryError || snapshot.message || "参数保存尚未确认，当前草稿已保留。");
      retry.hidden = conflict || noActions; local.hidden = server.hidden = !conflict;
      actions.hidden = noActions;
    };
    updateParameterRecovery(); labTools.appendLocal(content, { runtime });
    $("drawer-footer").append(button("关闭", () => favoritesUI.closeDrawer()));
  }
  function openHistoryRetention() {
    if ($("history-retention").disabled) return;
    const content = favoritesUI.openDrawer("历史保留", $("history-retention"), "compact", () => { localSettingsPanel = null; });
    content.classList.add("phase-tool-content");
    content.append(node("p", "help", "设置历史记录保存多久。重要记录可以在详情中单独保护，清理时会保留。"));
    appendRetentionSettings(content); $("drawer-footer").append(button("关闭", () => favoritesUI.closeDrawer()));
  }
  function appendRetentionSettings(content) {
    const settings = settingsUI.snapshot(), group = node("section", "phase-tool-section"), body = node("div", "phase-form-body"), select = node("select"), custom = node("input"), status = node("p", "help");
    group.append(node("h3", "", "保留时间"), body); select.setAttribute("aria-label", "保留策略");
    for (const [value, label] of [["7", "7 天"], ["30", "30 天"], ["90", "90 天"], ["custom", "自定义天数"], ["permanent", "永久保留"]]) { const option = node("option", "", label); option.value = value; select.append(option); }
    let saved = settings.retention.days;
    const selection = days => days === null ? "permanent" : [7, 30, 90].includes(days) ? String(days) : "custom";
    select.value = localRetentionDraft?.selection || selection(saved);
    custom.type = "number"; custom.min = "1"; custom.max = "36500"; custom.step = "1"; custom.value = localRetentionDraft?.custom ?? String(saved ?? 30); custom.setAttribute("aria-label", "自定义保留天数");
    const selectionRow = node("label", "editor-field"); selectionRow.append(node("span", "help", "保留策略"), select);
    const customRow = node("label", "editor-field"); customRow.append(node("span", "help", "自定义天数 · 1–36500"), custom); customRow.hidden = select.value !== "custom";
    status.setAttribute("role", "status"); status.setAttribute("tabindex", "-1"); status.id = "phase-retention-status"; select.setAttribute("aria-describedby", status.id); custom.setAttribute("aria-describedby", status.id);
    let generation = 0, proof = null, confirming = false, saving = false;
    const current = request => localSettingsPanel === panel && generation === request;
    const feedback = message => status.replaceChildren(node("span", "", message));
    const invalidate = message => {
      proof = null; moveFocus(save, preview); save.disabled = true; feedback(message);
      if (confirming) { confirmPending?.(false); preview.focus({ preventScroll: true }); }
    };
    const panel = localSettingsPanel = { update(value) {
      const changed = saved !== value.retention.days;
      saved = value.retention.days;
      if (changed && !localRetentionDraft) {
        select.value = selection(saved); custom.value = String(saved ?? 30);
        if (select.value !== "custom") moveFocus(custom, select);
        customRow.hidden = select.value !== "custom";
        if (!saving) { generation++; invalidate("设置已变化，请重新预览后保存。"); }
      } else if (proof && proof.revision !== value.revision) invalidate("设置已变化，请重新预览后保存。");
      if (saving && value.state === "pending" && value.delayed) feedback("保留策略保存尚未确认，正在核对…");
    } };
    const finish = () => {
      preview.disabled = false;
      if (localSettingsPanel === panel) moveFocus(status, preview);
    };
    const preview = button("预览影响", async () => {
      if (preview.disabled || localSettingsPanel !== panel) return;
      const request = ++generation;
      const days = select.value === "permanent" ? null : nonnegativeInteger(select.value === "custom" ? custom.value : select.value);
      invalidate("正在预览影响…");
      if (days !== null && (!Number.isInteger(days) || days < 1 || days > 36500)) {
        feedback("保留天数需为 1–36500 的整数"); custom.setAttribute("aria-invalid", "true"); custom.focus(); return;
      }
      custom.removeAttribute("aria-invalid"); moveFocus(preview, status); preview.disabled = true;
      try {
        const memory = await settingsUI.flush({ retentionPreview: true });
        if (!current(request)) return;
        if (memory.state !== "saved") throw new Error(memory.message || "参数保存尚未确认，请完成保存后再预览");
        const value = await settingsUI.read("api/retention/preview", { method: "POST", body: JSON.stringify({ days }) });
        if (!current(request)) return;
        if (settingsUI.snapshot().revision !== memory.revision) return invalidate("设置已变化，请重新预览后保存。");
        proof = { ...value, days, revision: memory.revision }; save.disabled = false;
        const amount = (count, unit = "条") => node("span", "retention-amount", `${Number(count || 0).toLocaleString()} ${unit}`);
        const label = value => node("span", "", value);
        status.replaceChildren(amount(value.candidateCount), label("到期候选；保护跳过 "), amount(value.skippedProtected), label("，活动跳过 "), amount(value.skippedActive),
          label("。元数据 "), amount(value.estimatedMetadataBytes, "字节"), label(`，实测文件${value.partial ? "至少" : ""} `), amount(value.measuredFileBytes, "字节"),
          label(`${value.partial ? "（统计未完成）" : ""}。保存不会立即删除文件。`));
      } catch (err) { if (current(request)) feedback(err.name === "TypeError" ? "预览请求失败，请检查连接后重试。" : err.message); }
      finally { finish(); }
    });
    const save = button("保存保留策略", async () => {
      if (!proof || save.disabled || confirming || localSettingsPanel !== panel) return;
      const selected = proof, { days, revision } = selected, before = settingsUI.snapshot().retention.days;
      const shorter = days !== null && (before === null || days < before);
      if (shorter) {
        confirming = true;
        const confirmed = await confirmAction("缩短历史保留期", `当前预览有 ${selected.candidateCount} 条到期候选。受保护记录保留；保存后下一清理周期重新计算，未来到期记录也适用。`, "确认缩短");
        confirming = false;
        if (!confirmed || localSettingsPanel !== panel || proof !== selected) return;
      }
      const request = ++generation, draft = localRetentionDraft;
      proof = null; saving = true; moveFocus(save, status); save.disabled = preview.disabled = true; feedback("正在保存保留策略…");
      try {
        const result = await settingsUI.savePatch({ retention: { days } }, { previewRevision: revision, previewToken: shorter ? selected.previewToken : undefined,
          onConfirmed() { if (localRetentionDraft === draft) localRetentionDraft = null; } });
        if (current(request)) feedback(result.state === "saved" ? "保留策略已保存，下一清理周期生效。" : result.message || "保存尚未确认，请查看参数保存状态。");
      } finally { saving = false; finish(); }
    }, "primary"); save.disabled = true;
    const edited = () => {
      generation++; saving = false; localRetentionDraft = { selection: select.value, custom: custom.value };
      custom.removeAttribute("aria-invalid"); customRow.hidden = select.value !== "custom"; invalidate("请预览影响后保存保留策略。");
    };
    select.addEventListener("change", edited); custom.addEventListener("input", edited);
    const actions = node("div", "phase-settings-actions"); actions.append(preview, save);
    body.append(selectionRow, customRow, node("p", "help", "按完成时间计算保留期限，启动时及每小时清理到期记录。永久保留仍可手动清理；受保护记录始终跳过。"), actions, status); content.append(group);
  }
  $("local-settings").addEventListener("click", openLocalSettings);
  $("history-retention").addEventListener("click", openHistoryRetention);
  $("settings-retry").addEventListener("click", () => settingsUI.snapshot().state === "conflict" ? openLocalSettings() : settingsUI.retry());
  function renderPresetCatalog() {
    const snapshot = settingsUI.snapshot(), currentKind = settingsKind(executionView);
    const fill = (select, filterKind) => {
      const catalog = (snapshot.presetCatalog || []).filter(p => p.kind === filterKind), signature = JSON.stringify(catalog);
      if (select.dataset.catalog === signature) return;
      const prior = select.value; select.replaceChildren(); const empty = node("option", "", catalog.length ? "选择已保存的方案" : "还没有保存的方案"); empty.value = ""; select.append(empty);
      for (const preset of catalog) { const option = node("option", "", preset.name); option.value = preset.id; select.append(option); }
      select.value = catalog.some(p => p.id === prior) ? prior : ""; select.dataset.catalog = signature; select.disabled = !catalog.length;
    };
    fill($("preset-select"), currentKind);
    presetManager.updateCatalog();
  }
  $("preset-select").addEventListener("change", async () => {
    const id = $("preset-select").value;
    try { if (await settingsUI.loadPreset(id, { isCurrent: () => $("preset-select").value === id }) || !id) clearFieldError("preset-select"); }
    catch (err) { error(err.message, "preset-select"); }
  });
  $("manage-presets").addEventListener("click", () => presetManager.open());

  function modelLabel(model, all) {
    const id = typeof model.id === "string" ? model.id : "", route = typeof model.provider === "string" ? model.provider : "";
    const provider = typeof model.providerName === "string" && model.providerName || route;
    const name = typeof model.name === "string" && model.name || id || "未知模型", suffix = ` · ${provider}`;
    const short = provider && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name === id && route && id.startsWith(route + "/") ? name.slice(route.length + 1) : name;
    return all && provider ? `${short} · ${provider}` : short;
  }

  function renderModels() {
    const provider = $("provider").value;
    $("model-search").disabled = !models.size;
    const needle = $("model-search").value.toLowerCase().trim();
    const matches = [...models.values()].filter((m) => (!provider || m.provider === provider) && (m.id + " " + m.name + " " + m.providerName).toLowerCase().includes(needle));
    const container = $("model-list"); requestControls.resetCatalog(); container.replaceChildren();
    container.dataset.all = String(!provider);
    for (const model of matches) {
      const label = node("label", "model-option");
      const input = document.createElement("input"); input.type = "checkbox"; input.value = model.id; input.checked = selected.has(model.id);
      input.dataset.modelId = model.id; input.dataset.catalogFocus = "model";
      input.addEventListener("change", () => {
        if (input.checked) selected.set(model.id, settingsUI.snapshot().capabilities.memory ? rememberedEfforts[settingsKind(executionView)]?.[model.id] || "" : ""); else { selected.delete(model.id); selectedAccounts.delete(model.id); accountTargets.remove(model.id); }
        renderSelected();
      });
      input.setAttribute("aria-label", `${modelLabel(model, true)} (${model.id})`); label.title = model.id;
      const labelText = node("span", "model-text"); labelText.append(node("strong", "model-name", modelLabel(model, false)));
      if (!provider) labelText.append(node("small", "model-provider", model.providerName || model.provider));
      label.append(input, labelText);
      if (requestControls.enabled) label.append(requestControls.modelBadge(model));
      container.append(label);
    }
    if (!matches.length) container.append(node("p", "help model-count", !models.size ? "模型列表暂不可用，请刷新" : "没有匹配的模型"));
    text($("model-visible-count"), `${matches.length} 个可选`);
  }

  function renderSelected() {
    if (selected.size) clearFieldError("model-list");
    $("selection-count").textContent = `已选 ${selected.size}`;
    $('setup-count').textContent = $('selection-count').textContent;
    $("clear-selection").disabled = !selected.size;
    $("favorite-selected").disabled = !selected.size || !favoritesAvailable || addingFavorites;
    const container = $("selected-models"), memoryEnabled = settingsUI.snapshot().capabilities.memory;
    requestControls.resetRows();
    const accountOpener = [...container.querySelectorAll('.account-target-button')].find(button => button.getAttribute('aria-expanded') === 'true');
    container.replaceChildren();
    for (const [id, effort] of selected) {
      const model = models.get(id); if (!model) continue;
      const row = node("div", "selected-row");
      const display = modelLabel(model, true), label = node("span", "selected-name");
      label.title = display.includes(id) ? display : `${display}\n${id}`;
      label.append(node("span", "selected-model-title", modelLabel(model, false)), node("span", "selected-provider", model.providerName || model.provider)); row.append(label);
      const select = document.createElement("select"); select.setAttribute("aria-label", `${display} 的思考档位`);
      select.setAttribute("aria-description", id);
      select.dataset.modelId = id; select.dataset.catalogFocus = "effort";
      for (const level of ["", ...model.efforts, ...(effort && !model.efforts.includes(effort) ? [effort] : [])]) { const option = node("option", "", level && !model.efforts.includes(level) ? `${level}（当前不支持）` : level || "默认"); option.value = level; select.append(option); }
      const temporary = node("span", "temporary-effort");
      temporary.setAttribute("role", "status"); label.append(temporary);
      const updateEffort = () => {
        select.title = select.value || "默认";
        temporary.hidden = !select.value || !memoryEnabled || rememberedEfforts[settingsKind(executionView)][id] === select.value;
        text(temporary, temporary.hidden ? "" : `超出记忆上限，以下档位仅当前选择生效，不记忆：${select.value}`);
      };
      select.value = effort; updateEffort();
      select.addEventListener("change", () => {
        const memory = rememberedEfforts[settingsKind(executionView)];
        selected.set(id, select.value);
        if (!select.value) delete memory[id];
        else if (canRememberEffort(memory, id, select.value)) memory[id] = select.value;
        updateEffort(); settingsUI.changed(); updateApiHelp();
      });
      const remove = iconButton("close", `移除 ${id}`, () => {
        const position = [...selected.keys()].indexOf(id);
        selected.delete(id); selectedAccounts.delete(id); accountTargets.remove(id); renderSelected(); renderModels();
        const remaining = [...container.querySelectorAll('.icon-button')];
        (remaining[Math.min(position, remaining.length - 1)] || $('model-search')).focus({ preventScroll: true });
      });
      remove.dataset.modelId = id; remove.dataset.catalogFocus = "remove";
      row.append(select, remove); container.append(row);
      if (accountTargets.supported) {
        const { value, name = value, fingerprint } = accountTargets.label(id);
        const control = accountOpener?.dataset.modelId === id ? accountOpener : button("", () => accountTargets.open(models.get(id), control), 'account-target-button');
        control.dataset.modelId = id; control.dataset.catalogFocus = "account";
        const chevron = document.createElementNS("http://www.w3.org/2000/svg", "svg"), use = document.createElementNS("http://www.w3.org/2000/svg", "use");
        chevron.setAttribute("class", "icon"); chevron.setAttribute("aria-hidden", "true"); use.setAttribute("href", "#i-chevron"); chevron.append(use);
        row.append(node("span", "account-target-label", fingerprint ? `账号 · ${fingerprint}` : "账号"));
        control.replaceChildren(node("span", "account-target-value", name), chevron);
        control.setAttribute('aria-label', `${display} 的账号选择：${value}`); control.setAttribute('aria-description', id); control.setAttribute('aria-haspopup', 'dialog'); control.setAttribute('aria-expanded', String(control === accountOpener)); control.title = value; row.append(control);
      }
      if (!accountTargets.supported && executionView === "fingerprint" && $("fp-pin").checked) {
        const accountRow = node("label", "account-row"), account = node("input"), datalist = node("datalist");
        const caption = "固定账号 ID（可选）";
        account.dataset.modelId = id; account.dataset.catalogFocus = "account-id";
        datalist.id = `accounts-${[...selected.keys()].indexOf(id)}`;
        account.setAttribute("list", datalist.id); account.setAttribute("aria-label", `${display} 的${caption}`); account.setAttribute("aria-description", id);
        account.placeholder = "选择或输入账号 ID"; account.value = selectedAccounts.get(id) || ""; account.maxLength = 256;
        datalist.dataset.provider = model.provider; renderAccountOptions(datalist);
        account.addEventListener("input", () => selectedAccounts.set(id, account.value.trim()));
        accountRow.append(node("span", "help", caption), account); row.append(accountRow, datalist);
      }
      if (requestControls.enabled) requestControls.addRow(id, row);
    }
    experimentControls.update();
    refreshNumberError("repeat-count");
    updateApiHelp();
  }

  function renderAccountOptions(datalist) {
    datalist.replaceChildren();
    for (const item of cachedAccounts.filter(item => item.provider === datalist.dataset.provider)) {
      const option = node("option", "", item.name); option.value = item.id; datalist.append(option);
    }
  }

  function updateModels(list) {
    models.clear(); for (const model of list) models.set(model.id, model);
    for (const [id, effort] of selected) {
      const model = models.get(id);
      if (!model) { selected.delete(id); selectedAccounts.delete(id); accountTargets.remove(id); } else if (effort && !model.efforts.includes(effort) && (!settingsUI.snapshot().capabilities.memory || rememberedEfforts[settingsKind(executionView)]?.[id] !== effort)) selected.set(id, "");
    }
    const providers = new Map();
    for (const model of models.values()) {
      const value = providers.get(model.provider) || { name: model.providerName || model.provider, count: 0 };
      value.count++; providers.set(model.provider, value);
    }
    const control = $("provider"), current = control.value;
    control.replaceChildren();
    const placeholder = node("option", "", "全部供应商"); placeholder.value = ""; control.append(placeholder);
    for (const [id, value] of [...providers].sort((a, b) => a[1].name.localeCompare(b[1].name, "zh-CN"))) {
      const option = node("option", "", `${value.name} (${value.count})`); option.value = id; control.append(option);
    }
    const initial = !modelsInitialized && query.get("provider");
    control.value = providers.has(initial || current) ? initial || current : ""; modelsInitialized = true;
    control.disabled = !providers.size;
    renderModels(); renderSelected();
  }

  let modelsInitialized = false;

  function historyQuery() {
    return { ...historyFilters, kind: $('history-filter').value, text: $('history-search').value.trim() };
  }

  function historyFiltered() {
    return Boolean($('history-source').value || $('history-filter').value || $('history-search').value.trim() || Object.keys(historyFilters).length);
  }

  function historyRunTitle(run) {
    const account = targetLabel(run);
    return modelLabel({ id: run.model, name: run.modelName, provider: run.provider, providerName: run.providerName }, false) + (account ? ' · ' + account : '');
  }

  function renderHistory() {
    const all = historyBatches(runs.values(), historyTimeZone);
    historyGroups = new Map(all.map(group => [group.id, group]));
    historyKeys = new Map(all.flatMap(group => group.runs.map(run => [run.id, group.id])));
    const sourceFilter = $("history-source").value;
    const appliedConditions = Object.keys(historyFilters);
    text($('history-tools-label'), appliedConditions.length ? `筛选中 · ${appliedConditions.length}` : '更多筛选');
    $('history-tools').dataset.filtered = String(appliedConditions.length > 0);
    $('history-tools').setAttribute('aria-label', appliedConditions.length ? `更多筛选，已应用 ${appliedConditions.length} 项条件` : '更多筛选');
    const conditionLabels = { model: '模型', account: '账号', from: '开始日期', to: '结束日期', result: '结果或诊断', protected: '保护状态', note: '备注', route: '请求通道', client: '实际客户端', role: '对照角色' };
    $('history-tools').title = appliedConditions.length ? `已应用：${appliedConditions.map(key => conditionLabels[key]).join('、')}` : '设置更多历史筛选条件';
    const lightweightFilters = historyQuery();
    const batches = new Map(all.filter(group => (!sourceFilter || group.source === sourceFilter) && group.runs.some(run => historyMatches(run, annotationByRun.get(run.id), lightweightFilters))).map(group => [group.id, group]));
    let selectedBatch = views.history.batchId;
    if (selectedBatch && !batches.has(selectedBatch)) {
      selectedBatch = views.history.ids.map(id => historyKeys.get(id)).find(id => batches.has(id));
      if (!selectedBatch) clearHistorySelection(false);
    }
    text($("history-count"), `${all.length} 批`);
    const container = $("history-list");
    for (const [id, item] of historyItems) if (!batches.has(id)) {
      if (item.root.contains(document.activeElement)) $("history-scroll").focus({ preventScroll: true });
      item.root.remove(); historyItems.delete(id);
    }
    if (exportedBatch && !batches.has(exportedBatch)) favoritesUI.closeDrawer();
    if (batches.size) container.querySelector('.history-list-empty')?.remove();
    const dayCounts = new Map();
    for (const group of batches.values()) dayCounts.set(group.date, (dayCounts.get(group.date) || 0) + 1);
    for (const [date, day] of historyDays) if (!dayCounts.has(date)) { day.root.remove(); historyDays.delete(date); }
    const dayIndices = new Map(); let dayIndex = 0;
    for (const [batchId, group] of batches) {
      const members = group.runs, daily = group.source === "automatic";
      let day = historyDays.get(group.date);
      if (!day) { const root = node('section', 'history-day'), heading = node('h3', 'history-day-heading'), list = node('div', 'history-day-items'); root.append(heading, list); day = { root, heading, list }; historyDays.set(group.date, day); }
      if (!dayIndices.has(group.date)) {
        text(day.heading, `${group.date} · ${dayCounts.get(group.date)} 批`);
        if (container.children[dayIndex] !== day.root) container.insertBefore(day.root, container.children[dayIndex] || null);
        dayIndices.set(group.date, 0); dayIndex++;
      }
      const completed = members.filter(run => run.status === "completed").length;
      const unfinished = members.filter(active).length;
      const cancelled = !unfinished && !completed && members.every(run => run.status === "cancelled");
      const status = unfinished ? (members.some(run => run.status === "running") ? "running" : "queued")
        : cancelled ? "cancelled" : completed === members.length ? "completed" : "error";
      let item = historyItems.get(batchId);
      if (!item) {
        const root = node("div", "history-item"); root.dataset.batchId = batchId;
        const row = button("", () => { if (views.history.batchId === batchId) clearHistorySelection(); else { if (activeView !== 'history') setView('history'); showBatch(batchId, "history"); } }, "history-row");
        const name = node("span", "history-name"), subtitle = node("span", "history-subtitle"), badge = node("span", "badge"), time = node("time"); row.append(name, subtitle, badge, time);
        const remove = button("删除", () => deleteBatch(batchId), "history-delete");
        const exportButton = iconButton("export", `查看 / 导出批次 JSON ${batchId}`, () => exportHistory(batchId));
        const actions = node("div", "history-actions"); actions.append(exportButton, remove); root.append(row, actions);
        item = { root, row, name, subtitle, badge, time, remove, exportButton }; historyItems.set(batchId, item);
      }
      const { root, row, name, badge, time, remove } = item;
      root.dataset.selected = String(selectedBatch === batchId);
      const label = unfinished ? `${states[status]} · ${completed}/${members.length}` : cancelled ? states.cancelled : `${completed}/${members.length} 完成`;
      row.title = members.map(run => `${run.modelName || run.model}${targetLabel(run) ? ' · ' + targetLabel(run) : ''}：${states[run.status]}`).join("\n");
      const modelCount = group.modelIds.length;
      const batchTitle = daily ? `${group.date} ${kindLabel(group.kind)}每日批次` : `${when(members[0].createdAt)} ${kindLabel(members[0].kind)}批次`;
      row.setAttribute("aria-label", `${batchTitle}，${modelCount} 个模型，${members.length} 份结果，${label}`);
      row.setAttribute("aria-pressed", String(selectedBatch === batchId));
      row.setAttribute('aria-expanded', String(selectedBatch === batchId)); row.setAttribute('aria-controls', 'history-detail');
      const kinds = [...new Set(members.map(run => run.kind || "pelican"))].map(kindLabel).join(" / ");
      const source = members[0].source === "automatic" ? "自动测试" : members[0].favoriteId ? "收藏记录" : "手动测试";
      const modelNames = [...new Set(members.map(historyRunTitle))];
      text(name, modelNames.join("、")); text(item.subtitle, `${source} · ${kinds}${daily ? '每日批次' : ''} · ${modelCount} 个模型`); badge.className = `badge ${status}`; text(badge, label);
      const timeRange = daily ? [group.times[0], group.times.at(-1)].slice(0, group.times.length === 1 ? 1 : 2).map(at => historyTime(at, historyTimeZone)).join('–') : when(group.createdAt);
      text(time, timeRange); time.dateTime = daily ? group.date : group.createdAt;
      text(remove, deleting.has(batchId) ? "删除中…" : "删除");
      remove.setAttribute("aria-label", `删除 ${batchTitle}及 ${members.length} 份结果文件`);
      const busy = unfinished > 0 || deleting.has(batchId) || cleaning;
      if (busy && (document.activeElement === remove || document.activeElement === item.exportButton)) row.focus({ preventScroll: true });
      remove.disabled = !batchCleanup || cleanupPaused || busy;
      remove.title = !batchCleanup ? "重新开启插件后可删除单批记录" : unfinished ? "本批任务结束后可删除" : "删除本批记录和生成文件";
      item.exportButton.hidden = !batchExport; item.exportButton.disabled = busy;
      item.exportButton.setAttribute("aria-label", `导出 ${batchTitle}：${modelNames.join('、')} JSON`); item.exportButton.title = item.exportButton.getAttribute('aria-label');
      const index = dayIndices.get(group.date); if (day.list.children[index] !== root) day.list.insertBefore(root, day.list.children[index] || null); dayIndices.set(group.date, index + 1);
    }
    if (!batches.size) {
      const placeholder = container.querySelector('.history-list-empty') || node('p', 'help history-list-empty');
      text(placeholder, historyFiltered() ? '暂无匹配记录' : '暂无记录');
      if (!placeholder.isConnected) container.append(placeholder);
    }
    if (selectedBatch) showBatch(selectedBatch, 'history', false);
    if (dailyPreview) dailyPreview.update(historyGroups.get(views.history.batchId));
    renderRunningBatches();
    for (const name of ['current', 'fingerprint', 'candy']) renderRecentBatches(name);
    refreshResultInsights();
  }

  function historyNotice(text, failed = false) { $("history-status").textContent = text; $("history-status").hidden = !text; $("history-status").dataset.error = String(failed); }

  function cleanupWarnings(outcome) {
    return [
      outcome.annotationErrors?.length ? "记录注释清理未完成，相关状态已保留" : "",
      outcome.receiptErrors?.length ? "部分清理凭据已保留，请检查保存目录" : "",
      outcome.bankErrors?.length ? "部分指纹参考库快照未能回收，已保留现场" : "",
      outcome.errors?.length ? "失败项可能已移入暂存区。请先另存草稿，重启插件后核对；已移入的记录可能继续删除。" : "",
    ].filter(Boolean).map(message => "；" + message).join("");
  }

  function exportHistory(batchId) {
    if (!batchExport || exportedBatch) return;
    const item = historyItems.get(batchId), group = historyGroups.get(batchId); if (!group || !item || item.exportButton.disabled) return;
    exportedBatch = batchId;
    const type = [...new Set(group.runs.map(run => kindLabel(run.kind)))].join(" / ");
    return favoritesUI.showJSON(group, type, item.exportButton, () => { exportedBatch = ""; });
  }

  function confirmAction(title, message, label, signal) {
    if (confirmPending) return Promise.resolve(false);
    const dialog = $("confirm-dialog"), opener = document.activeElement;
    const fromHistoryList = $("history-list").contains(opener);
    text($("confirm-title"), title); text($("confirm-message"), message); text($("confirm-accept"), label);
    dialog.showModal(); $("confirm-cancel").focus({ preventScroll: true });
    return new Promise(resolve => {
      const cancel = () => confirmPending(false);
      confirmPending = value => {
        signal?.removeEventListener("abort", cancel);
        confirmPending = null; dialog.close();
        if (opener?.isConnected && !opener.disabled) opener.focus({ preventScroll: true });
        else if (fromHistoryList && activeView === "history") $("history-scroll").focus({ preventScroll: true });
        resolve(value);
      };
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  $("confirm-cancel").addEventListener("click", () => confirmPending?.(false));
  $("confirm-accept").addEventListener("click", () => confirmPending?.(true));
  $("confirm-dialog").addEventListener("cancel", event => { event.preventDefault(); confirmPending?.(false); });

  function inCleanupRange(run, cutoff) {
    if (cutoff === Infinity) return true;
    const finished = Date.parse(run?.finishedAt);
    return (Number.isFinite(finished) ? finished : Date.parse(run?.createdAt)) < cutoff;
  }
  function cleanupSnapshot(request) {
    if (!annotationsAvailable) return request;
    const cutoff = request.before ? Date.parse(request.before) : Infinity;
    const expectedProtectedIds = [];
    for (const id of request.runIds || annotationByRun.keys()) {
      if (!annotationByRun.get(id)?.protected) continue;
      if (inCleanupRange(runs.get(id), cutoff)) expectedProtectedIds.push(id);
    }
    return { ...request, expectedProtectedIds };
  }
  function protectionRemoved(request) {
    const cutoff = request.before ? Date.parse(request.before) : Infinity;
    return request.expectedProtectedIds?.some(id => {
      const run = runs.get(id);
      return run && !active(run) && inCleanupRange(run, cutoff) && !annotationByRun.get(id)?.protected;
    });
  }
  const protectionChanged = "记录保护状态已变化，本次未删除。请重新核对后再确认。";

  async function deleteBatch(batchId) {
    if (!batchCleanup || cleanupPaused || cleaning || deleting.has(batchId)) return;
    const group = historyGroups.get(batchId);
    if (!group || group.runs.some(active)) return;
    const memberIds = new Set(group.runs.map(run => run.id));
    const target = group.source === "automatic" ? { mode: "daily" } : { mode: "batch", batchId };
    const request = cleanupSnapshot({ ...target, runIds: [...memberIds] });
    const protectedCount = request.expectedProtectedIds?.length ? `，${request.expectedProtectedIds.length} 份受保护` : "";
    const scope = historyFiltered() ? "按整批删除，不限于筛选结果。" : "";
    if (!await confirmAction("删除批次", `批次共有 ${group.runs.length} 份结果${protectedCount}。${scope}将删除未受保护的结果及生成文件；受保护记录及文件会保留。`, "删除批次")) return;
    const latest = historyGroups.get(batchId);
    if (!latest || latest.source !== group.source || latest.runs.length !== memberIds.size || latest.runs.some(run => !memberIds.has(run.id) || active(run))) {
      historyNotice("批次已变化，请重新核对后再删除。", true); return;
    }
    if (protectionRemoved(request)) { historyNotice(protectionChanged, true); return; }
    if ($("cleanup-status").dataset.error === "false") text($("cleanup-status"), "");
    deleting.add(batchId); renderHistory(); cleanupControls(); historyNotice("正在删除本批记录和文件…");
    try {
      const outcome = await api("api/runs/cleanup", { method: "POST", body: JSON.stringify(request) });
      removeRuns(outcome.removed);
      const warning = cleanupWarnings(outcome);
      historyNotice((outcome.errors.length ? `已删除 ${outcome.removed.length} 份，${outcome.errors.length} 份删除失败：${outcome.errors[0].error}` : `已删除本批 ${outcome.removed.length} 份记录及文件`) + (outcome.skippedProtected ? `，保留 ${outcome.skippedProtected} 份受保护记录` : "") + warning, Boolean(outcome.errors.length || warning));
    } catch (err) { historyNotice(err.message, true); }
    finally { deleting.delete(batchId); renderHistory(); cleanupControls(); }
  }

  function setView(name, { refreshFavorites = true } = {}) {
    closeCalendar();
    if (name !== activeView) $("favorite-selected-result").hidden = true;
    if ((resultDetail || exportedBatch) && name !== activeView) favoritesUI.closeDrawer();
    const returningToFavorites = name === "favorites" && activeView !== "favorites";
    if (returningToFavorites) favoritesUI.resetAnimationPosition();
    activeView = name;
    for (const view of ["current", "fingerprint", "candy", "favorites", "history"]) {
      $(`${view}-panel`).hidden = view !== name;
      $(`${view}-tab`).setAttribute("aria-selected", String(view === name));
      $(`${view}-tab`).setAttribute("tabindex", view === name ? "0" : "-1");
    }
    const tab = $(`${name}-tab`), tabs = tab.parentElement;
    if (tabs.scrollWidth > tabs.clientWidth) {
      const item = tab.getBoundingClientRect(), bounds = tabs.getBoundingClientRect();
      tabs.scrollLeft += Math.max(0, item.right - bounds.right + 3) + Math.min(0, item.left - bounds.left - 3);
    }
    if (!["history", "favorites"].includes(name)) {
      const changed = executionView !== name;
      if (changed) {
        if (!settingsUI.snapshot().capabilities.memory) {
          concurrencyDrafts[executionView] = $("concurrency").value; $("concurrency").value = concurrencyDrafts[name];
          refreshNumberError("concurrency");
        }
        settingsUI.switchKind(settingsKind(name));
        clearFieldError("preset-select");
        if (name !== "current") clearFieldError("prompt");
      }
      executionView = name; if (changed) { renderSelected(); renderPresetCatalog(); }
    }
    $("setup-sidebar").hidden = ["history", "favorites"].includes(name); $("workspace").dataset.wide = String($("setup-sidebar").hidden);
    showCorrectionLink(settingsUI.snapshot().correctionKind);
    if (name !== "favorites") favoritesUI.closeDrawer(); else { favoritesUI.render(); if (refreshFavorites) favoritesUI.refresh(); }
    updateSettings();
    for (const card of [...cards.values()]) { renderCard(card.id, card.view); if (card.view === name) fitPreview(card); }
    renderRunningBatches();
    if (initialized && !bootstrapping) rememberView({ view: name, mode: executionView });
  }

  function updateSettings() {
    const fingerprint = executionView === "fingerprint";
    const candy = executionView === "candy";
    const generate = $("generate");
    $("animation-settings").hidden = fingerprint || candy; $("fingerprint-settings").hidden = !fingerprint; $("fp-options").hidden = !fingerprint; $("candy-settings").hidden = !candy; $("generation-api-row").hidden = fingerprint;
    $('fp-api-row').hidden = !fingerprint;
    updateApiHelp();
    text($("test-mode-label"), candy ? "糖果测试" : fingerprint ? "模型指纹" : "鹈鹕动画");
    generate.hidden = ["history", "favorites"].includes(activeView);
    generate.disabled = generate.hidden || !initialized || creating || requestControls.uncertain || (fingerprint && !fingerprintAvailable) || (candy && !candyAvailable);
    text($("generate-label"), creating ? "创建中…" : candy ? "开始测试" : fingerprint ? "开始检测" : "开始生成");
    $("fingerprint-unavailable").hidden = fingerprintAvailable;
    $("bank-refresh").disabled = !fingerprintAvailable || bankUpdating;
    for (const view of Object.values(views)) {
      view.retest?.setBusy(creating);
      for (const entry of view.recentItems?.values() || []) entry.retest.setBusy(creating);
    }
    if (resultDetail) resultDetail.retest.disabled = creating || active(runs.get(resultDetail.id) || {});
  }

  function selectedEffortError() {
    const unsupported = [...selected].find(([id, effort]) => effort && !models.get(id)?.efforts.includes(effort));
    return unsupported ? `${models.get(unsupported[0])?.name || unsupported[0]} 不支持保存的思考档位，请选择当前支持的档位` : "";
  }

  function refreshSelectionError() {
    let issue;
    if (formErrorSource === "selected-models") issue = selectedEffortError();
    else if (formErrorSource === "client-environment") issue = requestControls.plan?.error;
    if (issue === "") clearFieldError(formErrorSource);
    else if (issue) text($("form-error"), issue);
  }

  function updateApiHelp() {
    requestControls.update();
    refreshSelectionError();
    renderApiHelp();
  }

  function renderApiHelp() {
    const target = $('generation-api-help');
    const configured = $(executionView === 'fingerprint' ? 'fp-api' : 'generation-api').value || 'auto';
    const maxTokens = nonnegativeInteger($('max-tokens').value);
    const choices = [...selected.keys()].map(id => models.get(id)).filter(Boolean);
    target.hidden = false;
    if (requestControls.enabled) {
      const items = requestControls.plan?.items || [];
      const apis = [...new Set(items.map(item => item.apiSelection.api))];
      const limits = [];
      if (maxTokens === 0) {
        if (apis.includes('messages')) limits.push(`Messages 请求 max_tokens=${MESSAGES_ZERO_MAX_TOKENS} Token`);
        const others = apis.filter(api => api !== 'messages').map(api => API_LABELS[api]);
        if (others.length) limits.push(`${others.join('／')} 不指定上限，由上游决定`);
      }
      const auto = '自动匹配：根据账号的直连接口和客户端选择协议；没有直连接口时按模型目录走网关。';
      const manual = `手动指定 ${API_LABELS[configured]}，不会切换接口。`;
      const missing = items.some(item => item.clientSelection.reason === 'protocol');
      text(target, (configured === 'auto' ? auto + (apis.length ? `本次接口：${apis.map(api => API_LABELS[api]).join('、')}。` : '') : manual)
        + (missing ? '缺少该直连接口的账号走 Magpie 网关。' : '')
        + (limits.length ? `输出上限为 0：${limits.join('；')}。` : ''));
      return;
    }
    text(target, choices.length ? choices.slice(0, 4).map(model => `${modelLabel(model, false)}：${apiSelectionText(resolveApi(configured, model, maxTokens))}`).join('\n') + (choices.length > 4 ? `\n另有 ${choices.length - 4} 个模型，${configured === 'auto' ? '均按各自目录标记选择' : '均使用相同的手动接口设置'}。` : '') : '选择模型后显示实际请求接口与依据。自动优先 Responses → Chat → Messages；无目录标记时默认 Chat。');
  }

  const cancelling = new Set();
  function refreshBatchCancel(view) {
    const control = $(view.cancel), hidden = !view.ids.some(id => active(runs.get(id) || {}));
    if (hidden) moveFocus(control, $(view.scroll));
    control.hidden = hidden;
    control.disabled = view.ids.some(id => cancelling.has(id));
  }

  function setCancelling(ids, busy) {
    for (const id of ids) {
      if (busy) cancelling.add(id); else cancelling.delete(id);
      if (resultDetail?.id === id && resultDetail.cancel) resultDetail.cancel.disabled = busy;
      for (const name of Object.keys(views)) {
        const card = cards.get(`${name}:${id}`);
        if (card) card.cancel.disabled = busy;
      }
    }
    for (const view of Object.values(views)) if (view.cancel) refreshBatchCancel(view);
  }

  async function cancelRun({ card, detail }) {
    const { id, cancel } = card || detail;
    if ((detail && resultDetail !== detail) || cancelling.has(id) || !active(runs.get(id) || {})) return;
    const fallback = card ? card.disclose : $("drawer-title");
    const restore = moveFocus(cancel, fallback), owner = `cancel-run:${id}`;
    if (detail) $("drawer-status").hidden = true;
    setCancelling([id], true);
    try {
      updateRun(await api(`api/runs/${id}/cancel`, { method: "POST" }));
      clearNotice(owner);
      if (detail && resultDetail === detail) favoritesUI.closeDrawer();
    } catch (err) {
      if (!active(runs.get(id) || {})) return;
      if (card) {
        notice(err.message, owner);
        if (cards.get(`${card.view}:${id}`) === card) {
          if (!card.cancelError) {
            card.cancelError = node("p", "card-cancel-error");
            card.cancelError.id = `cancel-error-${card.view}-${id}`;
            card.cancel.setAttribute("aria-describedby", card.cancelError.id);
            card.root.querySelector(".card-footer").append(card.cancelError);
          }
          text(card.cancelError, err.message);
        }
      } else if (resultDetail === detail) {
        text($("drawer-status"), err.message);
        $("drawer-status").hidden = false;
      }
    } finally {
      setCancelling([id], false);
      const current = card ? activeView === card.view && cards.get(`${card.view}:${id}`) === card : resultDetail === detail;
      if (restore && current && !cancel.hidden) moveFocus(fallback, cancel);
    }
  }

  function refreshView(name) {
    if (name === "favorites") return;
    const view = views[name];
    $(view.empty).hidden = view.ids.length > 0;
    const whenCreated = view.recentIds && view.ids.length ? `${batchWhen(runs.get(view.ids[0]).createdAt)} · ` : '';
    text($(view.note), view.ids.length ? `${whenCreated}${new Set(view.ids.map(id => runs.get(id)?.model)).size} 个模型 · ${view.ids.length} 份结果` : '');
    refreshBatchCancel(view);
    if (name === "history") {
      $("history-detail").hidden = !view.ids.length;
      const group = historyGroups.get(view.batchId); text($('history-preview-title'), group?.source === 'automatic' ? `${kindLabel(group.kind)}每日预览` : '批次预览');
    }
    refreshBatchRetest(name);
  }

  const historyScrollsWithPage = () => innerWidth <= 760;

  function locateResultCard(id, name) {
    const root = cards.get(`${name}:${id}`)?.root, scroll = $(views[name].scroll); if (!root) return;
    const top = root.getBoundingClientRect().top;
    if (historyScrollsWithPage()) window.scrollBy({ top: top - 12, behavior: "instant" });
    else scroll.scrollTop = Math.max(0, scroll.scrollTop + top - scroll.getBoundingClientRect().top - 12);
    root.setAttribute("tabindex", "-1"); root.focus({ preventScroll: true }); root.dataset.sourceFocus = "true";
    setTimeout(() => { delete root.dataset.sourceFocus; }, 1200);
  }

  function openSourceRecord(id) {
    const run = runs.get(id); if (!run) return;
    historyFilters = {}; $('history-search').value = '';
    $("history-filter").value = run.kind || "pelican";
    $("history-source").value = run.source === "automatic" ? "automatic" : run.favoriteId ? "favorites" : "manual";
    setView("history"); renderHistory(); showBatch(historyKeys.get(id), "history");
    dailyPreview?.revealRun?.(id); locateResultCard(id, "history"); rememberView({ history: id });
  }

  function makeBatchRetest() {
    const retest = createBatchRetest(document, { onRetest: openRetest, onSource: openSourceRecord, hasSource: id => runs.has(id) });
    retest.setBusy(creating); return retest;
  }

  function refreshBatchRetest(name) {
    const view = views[name], actions = $(`${name}-batch-actions`), sourceHost = $(`${name}-batch-source`); if (!actions) return;
    const members = view.ids.map(id => runs.get(id)).filter(Boolean), automatic = name === "history" && members.some(run => run.source === "automatic");
    if (!view.retest) { view.retest = makeBatchRetest(); actions.prepend(view.retest.button); sourceHost.append(view.retest.source); }
    view.retest.update(automatic ? [] : members, { canRetest: retestAvailable });
    sourceHost.hidden = view.retest.source.hidden;
  }

  function openRetest(runIds, origin) {
    if (!retestAvailable || creating || !runIds.length) return;
    return openRetestDrawer({ document, openDrawer: favoritesUI.openDrawer, closeDrawer: favoritesUI.closeDrawer, api, runIds, origin,
      names: resultNames, kindLabel, onSubmitting: value => { creating = value; updateSettings(); },
      onError: message => notice(message.startsWith('复测结果未确认') ? message : `复测结果未确认，请核对历史记录：${message}`),
      onCreated: (result, wasOpen) => {
        for (const run of result.runs) updateRun(run, false);
        renderHistory();
        if (!wasOpen) { notice("复测批次已创建，可在正在生成的列表或历史记录中查看。"); return; }
        const kind = result.runs[0]?.kind || "pelican", target = kind === "pelican" ? "current" : kind;
        setView(target); showBatch(result.batchId, target); $(views[target].scroll).scrollTop = 0;
      } });
  }

  function renderRunningBatches() {
    const groups = [...historyGroups.values()].filter(group => group.source !== 'automatic' && group.runs.some(active)), list = $('running-batch-list');
    $('running-batches').hidden = !groups.length;
    for (const [id, entry] of runningItems) if (!groups.some(group => group.id === id)) {
      if (entry.root.contains(document.activeElement)) $(`${activeView}-tab`).focus({ preventScroll: true });
      entry.root.remove(); runningItems.delete(id);
    }
    for (const [index, group] of groups.entries()) {
      const target = group.runs[0].kind === 'pelican' || !group.runs[0].kind ? 'current' : group.runs[0].kind;
      let entry = runningItems.get(group.id);
      if (!entry) {
        const root = button('', () => { showBatch(group.id, target); setView(target); }, 'running-batch'), dot = node('span', 'running-batch-dot'), name = node('span', 'running-batch-name'), label = node('span', 'running-batch-kind'), progress = node('span', 'running-batch-progress');
        dot.setAttribute('aria-hidden', 'true');
        root.append(dot, name, label, progress); entry = { root, name, label, progress }; runningItems.set(group.id, entry);
      }
      const names = [...new Set(group.runs.map(run => modelLabel({ id: run.model, name: run.modelName, provider: run.provider, providerName: run.providerName }, false)))].join('、');
      const done = group.runs.filter(run => !active(run)).length, state = group.runs.some(run => run.status === 'running') ? 'running' : 'queued';
      text(entry.name, names); text(entry.label, kindLabel(group.runs[0].kind)); text(entry.progress, `${done}/${group.runs.length}`);
      entry.root.dataset.state = state; entry.root.dataset.batchId = group.id;
      entry.root.title = `${batchWhen(group.createdAt)} · ${states[state]}\n${group.runs.map(run => `${run.modelName || run.model}：${states[run.status]}`).join('\n')}\n进度计入已结束的任务，包括失败或取消。`;
      entry.root.setAttribute('aria-label', `查看${kindLabel(group.runs[0].kind)}测试：${names}，${batchWhen(group.createdAt)}，${states[state]}，${done}/${group.runs.length} 已结束`);
      entry.root.setAttribute('aria-pressed', String(activeView === target && views[target].batchId === group.id));
      if (list.children[index] !== entry.root) list.insertBefore(entry.root, list.children[index] || null);
    }
  }

  function renderRecentBatches(name) {
    const view = views[name], container = $(`${name}-recent`), items = view.recentItems ||= new Map();
    const preferredModelOrder = new Set(view.ids.map(id => runs.get(id)?.model).filter(Boolean));
    for (const model of models.keys()) preferredModelOrder.add(model);
    const groups = recentTestBatches([...historyGroups.values()], name === 'current' ? 'pelican' : name, view.batchId, [...preferredModelOrder]);
    const ids = groups.flatMap(group => group.runs.map(run => run.id));
    removeMissingCards(name, view.recentIds, [...ids, ...view.ids]);
    view.recentIds = ids; container.hidden = !groups.length;
    $(`${name}-history-footer`).hidden = !view.ids.length && !groups.length;
    for (const [id, entry] of items) if (!groups.some(group => group.id === id)) { entry.root.remove(); items.delete(id); }
    for (const [index, group] of groups.entries()) {
      let entry = items.get(group.id);
      if (!entry) {
        const root = node('section', 'recent-batch'), heading = node('div', 'recent-batch-heading'), title = node('h3'), meta = node('span', 'help'), grid = node('div', 'results-grid');
        const retest = makeBatchRetest();
        root.dataset.batchId = group.id; heading.append(title, meta, retest.button); root.append(heading, retest.source, grid);
        entry = { root, title, meta, grid, retest }; items.set(group.id, entry);
      }
      text(entry.title, `历史批次 ${index + 1}`);
      text(entry.meta, `${batchWhen(group.createdAt)} · ${group.modelIds.length} 个模型 · ${group.runs.length} 份结果`);
      entry.retest.update(group.runs, { canRetest: retestAvailable });
      entry.root.setAttribute('aria-label', `${entry.title.textContent}，${entry.meta.textContent}`);
      mountResultBatch(group.runs, name, entry.grid);
      if (container.children[index] !== entry.root) container.insertBefore(entry.root, container.children[index] || null);
    }
  }

  function renderShown(id) {
    pendingRenders.delete(id);
    for (const [name, view] of Object.entries(views)) if (view.ids.includes(id) || view.recentIds?.includes(id)) {
      renderCard(id, name); view.retest?.updateRun(runs.get(id));
      for (const entry of view.recentItems?.values() || []) entry.retest.updateRun(runs.get(id));
    }
    if (resultDetail?.id === id) renderResultDetail(); else refreshResultInsights();
    favoritesUI.progress(id);
  }

  function scheduleRender(id) {
    pendingRenders.add(id);
    if (renderFrame !== null) return;
    renderFrame = requestAnimationFrame(() => {
      renderFrame = null;
      for (const id of [...pendingRenders]) renderShown(id);
    });
  }

  function mergeRunProgress(prior, incoming) {
    const value = { ...incoming }, progress = mergeProgress(prior.progress, incoming.progress);
    if (progress) value.progress = progress; else delete value.progress;
    const sampleProgress = (sample, index) => {
      const oldSample = prior.fingerprint?.samples?.[index] || prior.samples?.[index] || {};
      const progress = mergeProgress(mergeProgress(oldSample.progress, prior.samples?.[index]?.progress), sample.progress);
      return { ...sample, ...(progress ? { progress } : {}), ...(progress === oldSample.progress ? { startedAt: oldSample.startedAt, finishedAt: oldSample.finishedAt } : {}) };
    };
    if (incoming.samples) value.samples = incoming.samples.map(sampleProgress);
    if (incoming.fingerprint?.samples) value.fingerprint = { ...incoming.fingerprint, samples: incoming.fingerprint.samples.map(sampleProgress) };
    return value;
  }
  function indexRun(run) {
    runs.set(run.id, run);
    const pairId = run.clientSelection?.pairId;
    if (!pairId) return;
    if (!comparisonPairs.has(pairId)) comparisonPairs.set(pairId, new Set());
    comparisonPairs.get(pairId).add(run.id);
  }
  function pairedRun(run) {
    const ids = comparisonPairs.get(run.clientSelection?.pairId);
    if (ids?.size === 2) return runs.get([...ids].find(id => id !== run.id));
  }
  function touchDetail(id) {
    if (!detailCache.has(id)) return;
    const size = detailCache.get(id);
    detailCache.delete(id); detailCache.set(id, size);
  }
  function trackDetail(run) {
    if (active(run) || !run.loaded && !detailFields.some(key => run[key] != null)) return;
    let size = 0;
    for (const key of detailFields) {
      const value = run[key];
      if (value != null) size += typeof value === 'string' ? value.length : JSON.stringify(value).length;
    }
    detailCache.delete(run.id); detailCache.set(run.id, size);
    scheduleDetailTrim();
  }
  function scheduleDetailTrim() {
    if (detailTrimPending || !detailCache.size) return;
    detailTrimPending = true;
    Promise.resolve().then(() => {
      detailTrimPending = false;
      let remaining = idleCharacterLimit, slots = idleDetailLimit;
      for (const [id, size] of [...detailCache].reverse()) {
        const run = runs.get(id);
        if (run.loading || active(run) || resultDetail?.id === id) continue;
        if (Object.keys(views).some(name => {
          const card = cards.get(`${name}:${id}`);
          return card && previewCards.has(card.zone) && (card.frame || card.reloading || card.opening || visibleCard(card));
        })) continue;
        if (run.loaded && slots && size <= remaining) { slots--; remaining -= size; continue; }
        for (const key of detailFields) delete run[key];
        run.loaded = false;
        detailCache.delete(id);
      }
    });
  }
  function executionLabel(run) {
    return [clientText(run), API_LABELS[run.api], pairEvidence(run, pairedRun(run))].filter(Boolean).join(' · ');
  }
  function staleQueueTransition(prior, incoming) {
    if (!active(prior) || !active(incoming) || prior.status === incoming.status) return false;
    // A fresh progress revision distinguishes a real readmission from a delayed initial snapshot.
    if (incoming.status === 'queued') return incoming.progress?.phase !== 'queued' ||
      !(incoming.progress.revision > (prior.progress?.revision ?? 0));
    return incoming.progress?.revision < prior.progress?.revision;
  }
  function mergeRun(value) {
    if (removed.has(value.id)) return;
    const prior = runs.get(value.id) || {};
    if (staleQueueTransition(prior, value)) return;
    if (prior.status && !active(prior) && ["queued", "running"].includes(value.status)) return;
    const changed = Object.hasOwn(value, "status") && value.status !== prior.status;
    if (value.kind === "fingerprint" && Number.isFinite(value.revision) && Number.isFinite(prior.revision) && value.revision < prior.revision) return;
    const refreshSamples = prior.loaded && prior.kind === 'fingerprint' && !value.samples && value.revision > prior.revision;
    const historyChanged = !prior.id || ["status", "batchId", "roundId", "scheduledAt", "createdAt", "model", "modelName", "source", "kind"].some(key => Object.hasOwn(value, key) && value[key] !== prior[key]);
    value = mergeRunProgress(prior, value); Object.assign(prior, value); runtimeClock.observe(prior, value.runtimeTiming);
    if (!active(prior)) delete prior.runtimeTiming;
    if (changed && !active(prior)) { prior.loaded = false; prior.loadError = ""; trackDetail(prior); }
    if (refreshSamples && active(prior)) {
      prior.loaded = false;
      const detail = resultDetail;
      if (detail?.id === prior.id && !prior.loading && !prior.loadError && document.visibilityState !== 'hidden') {
        detail.refreshTimer = setTimeout(() => {
          detail.refreshTimer = null;
          if (resultDetail === detail && document.visibilityState !== 'hidden') renderResultDetail();
        }, 350);
      }
    }
    indexRun(prior);
    return { prior, changed, historyChanged };
  }
  function updateRun(value, updateHistory = true) {
    const result = mergeRun(value);
    if (!result) return;
    const { prior, changed, historyChanged } = result;
    const addedToViews = [];
    for (const [name, view] of Object.entries(views)) {
      if ((name === 'history' ? historyKeys.get(prior.id) : batchKey(prior)) === view.batchId && (name === "history" || name === "favorites" || (prior.kind || "pelican") === (name === "current" ? "pelican" : name)) && !view.ids.includes(value.id)) {
        view.ids.push(value.id); if (['current', 'fingerprint', 'candy'].includes(name)) addedToViews.push(name);
      }
      refreshView(name);
    }
    renderShown(value.id);
    const peer = pairedRun(prior);
    if (peer && (changed || value.routing)) renderShown(peer.id);
    for (const name of addedToViews) showBatch(views[name].batchId, name, false);
    if (historyChanged && updateHistory) renderHistory();
    else renderRunningBatches();
    if (prior.favoriteId) favoritesUI.render();
  }

  function removeCard(id, view) {
    const key = `${view}:${id}`, card = cards.get(key);
    if (card) { if (card.zone) { previewObserver?.unobserve(card.zone); visibilityObserver?.unobserve(card.zone); } card.root.remove(); cards.delete(key); }
    if (card?.zone) scheduleDetailTrim();
  }

  function removeRuns(ids, protectLateUpdates = true) {
    const affectsExport = exportedBatch && ids.some(id => historyKeys.get(id) === exportedBatch);
    const closingDetail = resultDetail && ids.includes(resultDetail.id);
    if (closingDetail) favoritesUI.closeDrawer();
    if (closingDetail || ids.some(id => cards.get(`${activeView}:${id}`)?.root.contains(document.activeElement))) {
      $(`${activeView}-tab`).focus({ preventScroll: true });
    }
    for (const id of ids) {
      if (protectLateUpdates) {
        removed.delete(id); removed.add(id);
        if (removed.size > removedRunLimit) removed.delete(removed.values().next().value);
      } else removed.delete(id);
      const pairId = runs.get(id)?.clientSelection?.pairId, pair = comparisonPairs.get(pairId);
      if (pair?.delete(id) && !pair.size) comparisonPairs.delete(pairId);
      runs.delete(id); detailCache.delete(id); runtimeClock.forget(id); pendingRenders.delete(id);
      if (pair?.size === 1) renderShown([...pair][0]);
      annotationByRun.delete(id); annotationRevisions.delete(id); annotationLocalRevisions.delete(id); notesUI.forget(id);
      const gif = gifDrafts.get(id); gifDrafts.delete(id);
      if (gif?.objectUrl) { URL.revokeObjectURL(gif.objectUrl); gif.objectUrl = ""; }
    }
    for (const name of Object.keys(views)) for (const id of ids) removeCard(id, name);
    if (affectsExport && exportedBatch) favoritesUI.closeDrawer();
    if (protectLateUpdates || ids.length) refreshRunViews();
    if (ids.length) favoritesUI.refresh();
  }

  function refreshRunViews() {
    for (const [name, view] of Object.entries(views)) {
      view.ids = view.ids.filter(id => runs.has(id));
      if (name === 'history' && !view.ids.length) { clearHistorySelection(false); continue; }
      if (!view.ids.length) view.batchId = "";
      if (['current', 'fingerprint', 'candy'].includes(name)) {
        mountResultBatch(view.ids.map(id => runs.get(id)), name, $(view.results)); view.mountedIds = [...view.ids];
      }
      refreshView(name);
    }
    renderHistory(); favoritesUI.render();
  }

  function clearHistorySelection(updateList = true) {
    const view = views.history, position = historyPosition;
    historyPosition = null; cancelAnimationFrame(historyScrollFrame); historyScrollFrame = null;
    for (const id of view.ids) removeCard(id, 'history');
    dailyPreview?.dispose?.();
    view.ids = []; view.batchId = ''; view.visibleIds = null; dailyPreview = null;
    $(view.results).replaceChildren(); refreshView('history');
    if (updateList) renderHistory();
    if (position) historyScrollFrame = requestAnimationFrame(() => {
      historyScrollFrame = null;
      if (view.ids.length) return;
      $('history-scroll').scrollTop = position.list;
      if (activeView === 'history') window.scrollTo({ top: position.page, behavior: 'instant' });
    });
  }

  function openManualHistory(name) {
    historyFilters = {}; $('history-search').value = '';
    $('history-filter').value = name === 'current' ? 'pelican' : name;
    $('history-source').value = 'manual';
    historyPosition = null;
    clearHistorySelection(false);
    renderHistory(); setView('history');
    $('history-scroll').scrollTop = 0;
    window.scrollTo({ top: 0, behavior: 'instant' });
    $('history-filter').focus({ preventScroll: true });
  }

  function revealHistoryRow(batchId) {
    cancelAnimationFrame(historyScrollFrame);
    historyScrollFrame = requestAnimationFrame(() => {
      historyScrollFrame = null;
      if (activeView !== 'history' || views.history.batchId !== batchId) return;
      const list = $('history-scroll'), row = historyItems.get(batchId)?.root;
      if (!row) return;
      const bounds = list.getBoundingClientRect(), selectedBounds = row.getBoundingClientRect();
      const bottom = bounds.top + list.clientHeight - 6, top = bounds.top + 2;
      if (selectedBounds.bottom > bottom) list.scrollTop += selectedBounds.bottom - bottom;
      else if (selectedBounds.top < top) list.scrollTop += selectedBounds.top - top;
      if (!historyScrollsWithPage() || $('history-results').contains(document.activeElement)) return;
      const detailTop = $('history-detail').getBoundingClientRect().top;
      if (detailTop > innerHeight - 180 || detailTop < 0 || row.getBoundingClientRect().top < 0) {
        window.scrollBy({ top: list.getBoundingClientRect().top - 16, behavior: 'instant' });
      }
    });
  }

  function removeMissingCards(name, previous, ids) {
    if (!previous?.length) return;
    const retained = new Set(ids);
    for (const id of previous) if (!retained.has(id)) removeCard(id, name);
  }

  function mountTargetRuns(name, ids, targets = new Map()) {
    const view = views[name], field = name === 'history' ? 'visibleIds' : 'ids';
    removeMissingCards(name, view[field], ids);
    view[field] = ids;
    const mounted = [];
    for (const id of ids) {
      renderCard(id, name);
      const card = cards.get(`${name}:${id}`), target = targets.get(id);
      if (!card) continue;
      if (target && !target.contains(card.root)) target.append(card.root);
      mounted.push(card);
    }
    return mounted;
  }

  function mountResultBatch(members, name, host) {
    const groups = repeatedResultGroups(members);
    host.dataset.repeated = String(Boolean(groups));
    if (!groups) {
      for (const [index, run] of members.entries()) {
        renderCard(run.id, name); const root = cards.get(`${name}:${run.id}`)?.root;
        if (root && host.children[index] !== root) host.insertBefore(root, host.children[index] || null);
      }
      for (const entry of repeatedLayouts.get(host)?.values() || []) entry.root.remove();
      repeatedLayouts.delete(host); return;
    }
    let layout = repeatedLayouts.get(host);
    if (!layout) { layout = new Map(); repeatedLayouts.set(host, layout); }
    for (const [key, entry] of layout) if (!groups.some(group => group.key === key)) { entry.root.remove(); layout.delete(key); }
    for (const [index, group] of groups.entries()) {
      let entry = layout.get(group.key);
      if (!entry) {
        const root = node('section', 'repeat-model-row'), heading = node('h3', 'repeat-model-heading'), grid = node('div', 'results-grid');
        root.setAttribute('role', 'group'); root.append(heading, grid); entry = { root, heading, grid }; layout.set(group.key, entry);
      }
      const run = group.runs[0], [label, provider] = resultNames(run, false);
      text(entry.heading, `${label} · ${provider}`); entry.root.setAttribute('aria-label', `${label} · ${provider}，${group.runs.length} 份结果，按轮次排列`);
      for (const [cardIndex, item] of group.runs.entries()) {
        renderCard(item.id, name); const root = cards.get(`${name}:${item.id}`)?.root;
        if (root && entry.grid.children[cardIndex] !== root) entry.grid.insertBefore(root, entry.grid.children[cardIndex] || null);
      }
      if (host.children[index] !== entry.root) host.insertBefore(entry.root, host.children[index] || null);
    }
  }

  function showBatch(batchId, name = "current", updateList = true) {
    const view = views[name];
    const group = name === 'history' ? historyGroups.get(batchId) : null;
    const members = group?.runs || [...runs.values()].filter(r => batchKey(r) === batchId && (name === "history" || (r.kind || "pelican") === (name === "current" ? "pelican" : name))).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const ids = members.map(r => r.id);
    const selectionChanged = view.batchId !== batchId;
    if (!selectionChanged && view.mountedIds?.join('|') === ids.join('|')) return;
    const results = $(view.results);
    const daily = group?.source === 'automatic' && ['candy', 'pelican'].includes(group.kind);
    if (name === 'history' && ids.length && !historyPosition) historyPosition = { list: $('history-scroll').scrollTop, page: window.scrollY };
    const reset = selectionChanged || (name === 'history' && Boolean(dailyPreview) !== Boolean(daily));
    removeMissingCards(name, view.ids, reset ? [] : ids);
    if (reset) { results.replaceChildren(); $(view.scroll).scrollTop = 0; view.visibleIds = null; }
    view.batchId = batchId; view.ids = ids;
    refreshView(name);
    if (name === 'history') {
      results.dataset.layout = daily ? `daily-${group.kind}` : 'runs';
      if (reset) {
        dailyPreview?.dispose?.();
        dailyPreview = daily ? renderDailyHistory(group, results, { node, text, button, title: historyRunTitle, active, timeZone: historyTimeZone, mount: mountTargetRuns.bind(null, 'history'), accountMismatch, candyVerdict, candyVerdictLabel }) : null;
      }
      if (!daily) mountResultBatch(members, name, results);
      if (updateList) renderHistory();
      if (selectionChanged) revealHistoryRow(batchId);
    } else {
      mountResultBatch(members, name, results);
      renderRecentBatches(name);
    }
    view.mountedIds = [...ids]; renderRunningBatches();
  }

  function makeCard(id, view) {
    const root = node("article", "result-card"); root.dataset.runId = id;
    const header = node("div", "card-header"), model = node("div", "card-model");
    const title = node("h3"), provider = node("p", "card-provider"), badge = node("span", "badge"); model.append(title, provider); header.append(model);
    const card = { id, view, root, title, provider, badge, frame: null, stopped: false, reloading: false, opening: false, previewError: "", width: 960, height: 600 };
    const controls = node("div", "card-actions");
    card.play = iconButton("pause", "停止预览", () => {
      if (card.stopped) return replay(card, card.play);
      card.stopped = true; renderShown(id);
    });
    card.restart = iconButton("replay", "重播", () => replay(card));
    card.open = iconButton("external", "在浏览器打开", async () => {
      if (card.opening || card.open.disabled || !runs.get(id)?.previewUrl) return;
      const restoreFocus = holdPreviewFocus(card, card.open);
      card.opening = true; card.previewError = ""; renderCard(id, view);
      try { await api(`api/runs/${id}/open`, { method: "POST" }); }
      catch (err) { card.previewError = err.message; }
      finally {
        card.opening = false;
        if (cards.get(`${view}:${id}`) === card) { renderCard(id, view); restoreFocus?.(); }
      }
    });
    card.cancel = iconButton("close", "取消生成", () => cancelRun({ card }));
    card.disclose = detailButton(card, "源码与详情");
    controls.append(card.restart, card.open, card.cancel, card.disclose);
    card.zone = node("div", "preview-zone"); card.placeholder = node("div", "preview-placeholder"); card.zone.append(card.placeholder);
    previewCards.set(card.zone, card);
    card.inViewport = !visibilityObserver; visibilityObserver?.observe(card.zone);
    card.usage = makeUsage();
    card.errorSummary = node("div", "error-summary"); card.errorSummary.hidden = true;
    card.errorLabel = node("strong");
    card.errorHint = node("span", "card-error-hint");
    card.errorButton = button("查看错误详情", () => { openResultDetail(id, card.errorButton, card); });
    card.errorButton.focusFallback = card.disclose;
    card.errorButton.setAttribute("aria-haspopup", "dialog"); card.errorButton.setAttribute("aria-controls", "favorite-drawer");
    card.errorSummary.append(card.errorLabel, card.errorHint, card.errorButton); card.zone.append(card.errorSummary);
    const footer = node("div", "card-footer"); footer.append(badge, controls);
    root.classList.add("animation-card"); root.append(header, card.zone, card.usage, footer);
    cards.set(`${view}:${id}`, card); $(views[view].results).append(root); return card;
  }

  function makeFingerprintCard(id, view) {
    const root = node("article", "result-card fingerprint-card"); root.dataset.runId = id;
    const header = node("div", "card-header"), model = node("div", "card-model");
    const title = node("h3"), provider = node("p", "card-provider"); model.append(title, provider); header.append(model);
    const card = { id, view, root, title, provider };
    card.zone = node("div", "fingerprint-zone"); card.caption = node("span", "fingerprint-caption"); card.prediction = node("strong", "fingerprint-prediction"); card.family = node("span", "fingerprint-family");
    const dots = node("div", "sample-dots"); card.dots = [0, 1, 2].map(index => { const dot = node("span", "sample-dot"); dot.setAttribute("aria-label", `采样 ${index + 1}`); dots.append(dot); return dot; });
    card.zone.append(card.caption, card.prediction, card.family, dots);
    card.badge = node("span", "badge");
    card.cancel = iconButton("close", "取消指纹检测", () => cancelRun({ card }));
    card.disclose = detailButton(card, "指纹详情");
    const controls = node("div", "card-actions"), footer = node("div", "card-footer"); controls.append(card.cancel, card.disclose); footer.append(card.badge, controls);
    card.usage = makeUsage(); root.append(header, card.zone, card.usage, footer);
    cards.set(`${view}:${id}`, card); $(views[view].results).append(root); return card;
  }

  function renderCandyCard(id, view) {
    const run = runs.get(id); let card = cards.get(`${view}:${id}`);
    if (!card) {
      const root = node("article", "result-card candy-card"), header = node("div", "card-header"), names = node("div", "card-model");
      root.dataset.runId = id;
      card = { id, view, root, title: node("h3"), provider: node("p", "card-provider") };
      names.append(card.title, card.provider); header.append(names); card.zone = node("div", "candy-zone"); card.answer = node("strong", "candy-answer"); card.verdict = node("span");
      card.placeholder = node("div", "preview-placeholder"); card.progress = node("div", "progress-line"); card.progress.setAttribute("aria-hidden", "true"); card.loadingLabel = node("strong");
      card.placeholder.append(card.progress, card.loadingLabel); card.zone.append(card.placeholder, card.answer, card.verdict);
      card.disclose = detailButton(card, "糖果详情");
      card.cancel = iconButton("close", "取消糖果测试", () => cancelRun({ card }));
      const footer = node("div", "card-footer"); card.time = node("span", "help"); const controls = node("div", "card-actions"); controls.append(card.cancel, card.disclose); footer.append(card.time, controls);
      card.usage = makeUsage(); root.append(header, card.zone, card.usage, footer);
      cards.set(`${view}:${id}`, card); $(views[view].results).append(root);
    }
    renderCardHeading(card, run); renderUsage(card.usage, run); card.root.dataset.state = run.status;
    card.zone.dataset.verdict = candyVerdict(run);
    card.placeholder.hidden = !active(run); card.progress.hidden = run.status !== "running";
    card.answer.hidden = card.verdict.hidden = active(run); text(card.loadingLabel, states[run.status]);
    const answer = String(readGrade(run)?.answer ?? "—");
    text(card.answer, answer); card.answer.title = answer;
    const diagnostic = failureInfo(run);
    text(card.verdict, diagnostic?.label || candyVerdictLabel(run)); card.verdict.title = diagnostic?.advice || candyVerdictLabel(run);
    card.verdict.dataset.tone = diagnostic?.tone || (candyVerdict(run) === "match" ? "success" : "muted");
    text(card.time, when(run.createdAt));
  }

  function resultNames(run, includeRouting = true) {
    const provider = run.provider || (typeof run.model === "string" ? run.model.split("/")[0] : "未知供应商");
    const account = targetLabel(run), verification = account && includeRouting ? ({ verified: '账号已核实', mismatch: '账号不符', unavailable: '账号未核实' })[run.routing?.verification || 'unavailable'] : '';
    return [modelLabel({ id: run.model, name: run.modelName, provider, providerName: run.providerName }, false), [run.providerName || provider, account, verification].filter(Boolean).join(' · ')];
  }

  function renderCardHeading(card, run) {
    const [name, provider] = resultNames(run);
    if (!active(run)) {
      moveFocus(card.cancel, card.disclose);
      if (card.cancelError) {
        card.cancelError.remove(); card.cancelError = null;
        card.cancel.removeAttribute("aria-describedby");
      }
      clearNotice(`cancel-run:${run.id}`);
    }
    card.cancel.hidden = !active(run); card.cancel.disabled = cancelling.has(run.id);
    text(card.title, name);
    card.title.title = `${run.modelName || run.model || name}${run.model ? `\n${run.model}` : ""}`;
    text(card.provider, provider); card.provider.title = provider;
    const caption = [runCaption(run), executionLabel(run)].filter(Boolean).join(' · ');
    if (caption && !card.context) { card.context = node('p', 'help phase-run-context'); card.provider.after(card.context); }
    if (card.context) { card.context.hidden = !caption; text(card.context, caption); }
    if (card.disclose) {
      text(card.disclose, "查看详情");
      card.disclose.title = card.disclose.detailLabel; card.disclose.setAttribute("aria-label", card.disclose.title);
    }
  }

  function renderFingerprintCard(id, view) {
    const run = runs.get(id), card = cards.get(`${view}:${id}`) || makeFingerprintCard(id, view), info = run.fingerprint || {};
    const diagnostic = failureInfo(run);
    renderCardHeading(card, run); renderUsage(card.usage, run);
    card.root.dataset.state = run.status;
    const summarizing = run.status === "running" && info.samples?.length === 3 && info.samples.every(sample => sample.progress?.phase === "ended");
    const label = active(run) ? summarizing ? "汇总中" : run.status === "running" ? "采样中" : "排队中" : info.decision === "partial" ? "部分结果" : info.decision === "scored" ? "已完成" : run.status === "invalid" ? "无法评分" : ({ cancelled: "已取消", error: "检测失败", interrupted: "已中断" })[run.status] || "已完成";
    card.badge.className = `badge ${run.status}`; text(card.badge, diagnostic?.label || label); card.badge.title = diagnostic?.advice || label;
    text(card.caption, active(run) ? `采样 ${info.completed || 0}/3` : info.prediction ? "最接近的候选" : "检测结果");
    text(card.prediction, active(run) ? (summarizing ? "正在汇总" : run.status === "running" ? "正在采样" : "等待采样") : diagnostic?.label || info.prediction || label);
    card.prediction.dataset.tone = diagnostic?.tone || "muted";
    text(card.family, active(run) ? `${info.valid || 0} 条有效回答` : diagnostic?.advice || info.family || "3 次独立采样");
    card.prediction.title = card.prediction.textContent; card.family.title = card.family.textContent;
    for (const [index, dot] of card.dots.entries()) {
      const sample = info.samples?.[index]; dot.dataset.state = sample?.state || "queued";
      const count = `${sample?.count ?? 0}/${sample?.expectedCount ?? "—"}`;
      text(dot, count); dot.title = `采样 ${index + 1}：${count} · ${sampleStates[dot.dataset.state] || dot.dataset.state}`;
      dot.setAttribute("aria-label", dot.title);
    }
  }

  function fitPreview(card) {
    if (!card.frame) return;
    const scale = Math.min((card.zone.clientWidth || 200) / card.width, (card.zone.clientHeight || 120) / card.height);
    Object.assign(card.frame.style, { width: `${card.width}px`, height: `${card.height}px`, transform: `translate(-50%, -50%) scale(${scale})` });
  }
  const previewObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => { for (const entry of entries) { const card = previewCards.get(entry.target); if (card) fitPreview(card); } });
  const visibilityObserver = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
    for (const entry of entries) { const card = previewCards.get(entry.target); if (!card) continue; card.inViewport = entry.isIntersecting; renderCard(card.id, card.view); }
  }, { rootMargin: "120px" });
  const visibleCard = card => card.view === activeView && document.visibilityState !== "hidden" && card.inViewport !== false;
  function refreshActiveDetail() {
    const run = runs.get(resultDetail?.id);
    if (!run || document.visibilityState === 'hidden') return;
    if (active(run)) { run.loaded = false; loadDetail(run.id); }
    renderResultDetail();
  }
  document.addEventListener?.("visibilitychange", () => {
    refreshCatalogIfDue();
    for (const card of [...cards.values()]) renderCard(card.id, card.view);
    if (document.visibilityState === 'hidden') resultDetail?.progressView?.update();
    else refreshActiveDetail();
  });
  addEventListener("resize", () => { for (const card of cards.values()) fitPreview(card); });

  function detailButton(card, label) {
    const control = button("查看详情", () => { openResultDetail(card.id, card.disclose, card); }, "quiet detail-button");
    control.detailLabel = label;
    control.title = label; control.setAttribute("aria-label", label);
    control.setAttribute("aria-controls", "favorite-drawer"); control.setAttribute("aria-haspopup", "dialog");
    return control;
  }

  function openResultDetail(id, origin, card) {
    const run = runs.get(id); if (!run) return;
    const kind = run.kind || "pelican";
    const failure = kind === "pelican" ? node("details", "editor-details") : null;
    const fromError = Boolean(failure && origin && origin === card?.errorButton);
    const message = failure ? node("pre", "source-view") : node("p", "form-error");
    const detail = { id: run.id, card, kind, tabs: new Map(), usage: makeUsage(), source: node("pre", "source-view"), message, failure, elapsed: node("span"), phase: node("span", "running-label") };
    const [name, provider] = resultNames(run);
    const releaseGIF = () => {
      const gif = detail.gif;
      if (!gif) return;
      gif.closed = true; gif.controller?.abort();
      if (gif.pendingId) { const pending = gif.pendingId; gif.pendingId = ""; api(`api/gifs/${pending}/delete`, { method: "POST", body: "{}" }).catch(() => {}); }
      if (gif.keepForClipboard) return;
      if (gif.objectUrl) { URL.revokeObjectURL(gif.objectUrl); gif.objectUrl = ""; }
      if (gif.id && !gif.busy) { const old = gif.id; gif.id = ""; api(`api/gifs/${old}/delete`, { method: "POST", body: "{}" }).catch(() => {}); }
    };
    const content = favoritesUI.openDrawer({ pelican: "动画详情", fingerprint: "指纹详情", candy: "糖果结果" }[kind], origin, "reading", () => {
      clearTimeout(detail.refreshTimer);
      if (detail.preview) previewObserver?.unobserve(detail.preview.zone);
      releaseGIF();
      detail.notes?.dispose();
      detail.progressView?.dispose();
      resultDetail = null;
      scheduleDetailTrim();
    });
    resultDetail = detail;
    touchDetail(id);
    const choices = kind === "pelican" ? [["preview", "动画预览", "复制源码"], ["html", "HTML 源码", "复制源码"], ["content", "原始输出", "复制输出"]] :
      kind === "fingerprint" ? [["samples", "采样", "复制采样"], ["analysis", "评分", "复制评分"], ["route", "路由", "复制路由"]] :
      [["answer", "完整回答", "复制回答"], ["reasoning", "思考", "复制思考"], ["params", "参数", "复制参数"]];
    detail.mode = choices[0][0];
    const metadata = node("div", "detail-meta"), tabs = node("div", "segments reading-tabs");
    metadata.append(node("span", "", provider), node("span", "", when(run.createdAt)), detail.elapsed, detail.phase);
    tabs.setAttribute("role", "group"); tabs.setAttribute("aria-label", "详情内容");
    detail.copyLabel = new Map(choices.map(([mode, , label]) => [mode, label]));
    const copyHint = node("p", "help"), fallback = node("textarea", "source-view");
    copyHint.setAttribute("role", "status"); copyHint.hidden = true;
    fallback.readOnly = true; fallback.hidden = true; fallback.setAttribute("aria-label", "请手动复制");
    let copyRevision = 0;
    function resetCopy() {
      copyRevision++;
      detail.copyOwner = null;
      moveFocus(fallback, $('drawer-title'));
      copyHint.hidden = fallback.hidden = true; fallback.value = "";
      text(detail.copy, detail.copyLabel.get(detail.mode)); text(detail.copyDiagnostic, "复制请求诊断");
    }
    detail.resetCopy = resetCopy;
    async function copyResult(value, control) {
      if (!value || control.disabled) return;
      resetCopy();
      detail.copyOwner = control;
      const revision = copyRevision, origin = document.activeElement, diagnostic = control === detail.copyDiagnostic;
      try {
        await navigator.clipboard.writeText(value);
        if (resultDetail === detail && copyRevision === revision) text(control, diagnostic ? "诊断已复制" : "已复制");
      } catch {
        if (resultDetail !== detail || copyRevision !== revision) return;
        text(copyHint, diagnostic ? "自动复制失败，请手动复制下方的请求诊断。" : "自动复制失败，请手动复制下方内容。");
        copyHint.hidden = fallback.hidden = false; fallback.value = value;
        if (document.activeElement !== origin) return;
        fallback.focus();
        if (fallback.setSelectionRange) fallback.setSelectionRange(0, value.length, "backward");
        else fallback.select();
        fallback.scrollTop = 0;
      }
    }
    for (const [mode, label] of choices) {
      const tab = button(label, () => {
        detail.mode = mode; detail.source.scrollTop = 0; resetCopy(); renderResultDetail();
      });
      detail.tabs.set(mode, tab); tabs.append(tab);
    }
    detail.copy = button(detail.copyLabel.get(detail.mode), () => copyResult(detail.copyText, detail.copy), "primary");
    if (kind === "pelican") wireGIF(detail);
    $("drawer-tools").append(detail.copy);
    detail.copyDiagnostic = button('复制请求诊断', () => {
      const value = runs.get(id); if (!value?.loaded) return;
      return copyResult(JSON.stringify(requestDiagnosticReport(value), null, 2), detail.copyDiagnostic);
    });
    $('drawer-tools').append(detail.copyDiagnostic);
    detail.source.setAttribute("tabindex", "0");
    detail.stats = makeStats(detail, kind === "fingerprint" ? "首次响应" : "首次正文");
    detail.parameters = node("p", "help detail-evidence"); detail.file = node("p", "path");
    detail.insights = createResultInsights(document, { onSource: openSourceRecord, timeZone: historyTimeZone });
    content.append(node("h3", "detail-name", name), metadata, tabs, copyHint, fallback);
    if (detail.gifPanel) content.append(detail.gifPanel);
    detail.progressView = createRunProgressView(document, { readState: () => {
      const current = runs.get(id); return current ? { run: current, timings: runtimeClock.read(current), noticesEnabled: settingsUI.snapshot().progressNotice.enabled, connected: progressConnected } : null;
    }, timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) } }); content.append(detail.progressView.root);
    detail.protectionNote = node("p", "help"); detail.protectionNote.setAttribute("role", "status");
    const lockAnnotations = message => {
      if (runs.get(id) !== run) return;
      protectionRechecks.delete(run);
      annotationLocks.set(run, message);
      if (resultDetail?.id === id) renderResultDetail();
    };
    detail.protect = button("保护此记录", async () => {
      if (detail.protect.disabled || resultDetail !== detail || runs.get(id) !== run) return;
      const restore = moveFocus(detail.protect, $("drawer-title"));
      const wanted = !annotationByRun.get(id)?.protected;
      protectionWrites.set(run, wanted ? "正在保护此记录…" : "正在解除记录保护…");
      detail.protect.disabled = true;
      let failed = false;
      text(detail.protectionNote, protectionWrites.get(run));
      try {
        const revision = notesAvailable ? { expectedRunRevision: annotationLocalRevisions.get(id) ?? 0 } : { expectedRevision: annotationRevision };
        const saved = await settingsUI.read("api/runs/annotations", { method: "POST", body: JSON.stringify({ runId: id, ...revision, protected: wanted }) });
        if (runs.get(id) !== run) return;
        protectionRechecks.delete(run);
        applyAnnotation(saved);
        if (!annotationLocks.has(run) && resultDetail?.id === id) showProtectionState(resultDetail);
      } catch (err) {
        if (runs.get(id) !== run) return;
        failed = true;
        if (err.status === 423) return lockAnnotations(err.message);
        if (annotationLocks.has(run)) return;
        const reason = err.status === 409 ? "此记录备注或保护状态已更新" : err.message;
        try {
          const current = await settingsUI.read(`api/runs/${id}`); if (runs.get(id) !== run) return;
          requireProtectionState(id, current.annotation);
          protectionRechecks.delete(run);
          applyAnnotation(current.annotation);
          if (!annotationLocks.has(run) && resultDetail?.id === id) text(resultDetail.protectionNote, Boolean(annotationByRun.get(id)?.protected) === wanted ? `已读取并确认：当前${wanted ? "已保护" : "未保护"}。` : `${reason}；已读取当前状态，可核对后重试。`);
        } catch {
          if (runs.get(id) !== run || annotationLocks.has(run)) return;
          protectionRechecks.set(run, { message: `${reason}；${err.status === 409 ? "未能读取当前状态" : "保存尚未确认"}，请重新打开详情核对。` });
        }
      } finally {
        protectionWrites.delete(run);
        if (runs.get(id) === run && resultDetail?.id === id) {
          renderResultDetail();
          if (resultDetail === detail && restore && document.activeElement === $("drawer-title")) {
            if (!detail.protect.disabled) moveFocus($("drawer-title"), detail.protect);
            if (failed) detail.protectionNote.scrollIntoView?.({ block: "nearest" });
          }
        }
      }
    }); detail.protect.hidden = !annotationsAvailable && !annotationsError;
    detail.protectionNote.hidden = !annotationsAvailable && !annotationsError;
    detail.protect.className = "record-protect"; $("drawer-tools").append(detail.protect); content.append(detail.protectionNote);
    if (failure) {
      failure.append(node("summary", "", "原始错误详情"), message);
      failure.open = fromError; failure.hidden = true;
      if (fromError) content.insertBefore(failure, tabs);
    }
    const footer = $("drawer-footer");
    detail.retest = button("复测此条", () => openRetest([run.id], detail.retest));
    detail.retest.hidden = !retestAvailable; footer.append(detail.retest);
    if (kind === "pelican") {
      detail.preview = { id: run.id, zone: node("div", "preview-zone reading-preview"), width: card.width, height: card.height };
      content.append(detail.preview.zone); previewCards.set(detail.preview.zone, detail.preview);
      previewObserver?.observe(detail.preview.zone); footer.append(card.play);
    }
    content.append(detail.stats, detail.usage);
    if (kind === "candy") {
      detail.headline = node("div", "record-headline"); detail.answer = node("strong"); detail.verdict = node("span");
      detail.headline.append(detail.answer, detail.verdict); content.append(detail.headline);
    }
    detail.gap = node("p", "form-error", "输出不完整，暂不可复制。仅显示片段。");
    detail.gap.setAttribute("role", "status");
    content.append(detail.gap, detail.source);
    if (!fromError) content.append(failure || message);
    detail.retry = button("重试读取", () => { run.loadError = ""; return renderResultDetail(); });
    content.append(detail.retry);
    if (kind === "fingerprint") { detail.ranking = node("div", "fingerprint-ranking"); content.append(detail.ranking); }
    if (notesAvailable) { detail.notes = notesUI.open(id, () => runs.get(id) === run, lockAnnotations); content.append(detail.notes.root); }
    content.append(detail.parameters, detail.insights.root, detail.file);
    if (!card && kind === "candy") {
      detail.cancel = button("取消本次", () => cancelRun({ detail }), "danger");
      footer.append(detail.cancel);
    }
    footer.append(button("关闭详情", favoritesUI.closeDrawer));
    detail.recheckingProtection = protectionRechecks.has(run);
    if (detail.recheckingProtection) run.loaded = false;
    if (!fromError || detail.recheckingProtection) run.loadError = "";
    const loaded = renderResultDetail();
    if (fromError && !failure.hidden) failure.firstElementChild.focus({ preventScroll: true });
    return loaded;
  }

  function forgetGIF(id, reason) {
    const stale = new Set([...gifDrafts].filter(([, gif]) => gif.id === id).map(([, gif]) => gif));
    for (const [runId, gif] of gifDrafts) if (gif.id === id) gifDrafts.delete(runId);
    const detail = resultDetail?.gif?.id === id ? resultDetail : null;
    if (detail) stale.add(detail.gif);
    for (const gif of stale) {
      if (gif.objectUrl) URL.revokeObjectURL(gif.objectUrl);
      gif.objectUrl = ""; gif.id = ""; gif.expiresAt = 0; gif.keepForClipboard = false; gif.copyFeedback = null;
    }
    if (detail) {
      detail.gifImage.removeAttribute("src"); detail.gifImage.hidden = true; detail.gifPanel.hidden = false;
      text(detail.gifState, reason); detail.gifButtonUpdate();
    }
  }

  function wireGIF(detail) {
    const gif = detail.gif = gifDrafts.get(detail.id) || { id: "", objectUrl: "", busy: false, keepForClipboard: false, closed: false, copyFeedback: null };
    gif.closed = false;
    detail.gifImage = node("img", "gif-preview"); detail.gifImage.alt = "动画 GIF 预览"; detail.gifImage.hidden = !gif.objectUrl;
    if (gif.objectUrl) detail.gifImage.src = gif.objectUrl;
    detail.gifState = node("p", "help gif-state"); detail.gifState.setAttribute("role", "status");
    if (gif.copyFeedback?.tone === "success") text(detail.gifState, "此 GIF 已复制到剪贴板。临时目录最多保留 5 个 GIF，新生成时会删除最旧的；文件也会在 24 小时后过期。使用完毕后可清理临时 GIF。");
    else if (gif.copyFeedback?.tone === "error") text(detail.gifState, "上次复制未确认成功；临时 GIF 仍可重试，或在使用完毕后清理。");
    detail.gifPanel = node("section", "gif-panel"); detail.gifPanel.hidden = !gif.id;
    detail.gifPanel.append(detail.gifImage, detail.gifState);
    detail.gifActions = node("div", "gif-actions"); detail.gifPanel.append(detail.gifActions);
    detail.gifSave = button("另存为 GIF", () => act("save"), "primary gif-save");
    detail.gifCopy = button("复制到剪贴板", () => act("copy"), "gif-copy");
    detail.gifCopyFeedback = node("span", "gif-copy-feedback");
    detail.gifCopyFeedback.setAttribute("role", "status"); detail.gifCopyFeedback.setAttribute("aria-live", "polite"); detail.gifCopyFeedback.setAttribute("aria-atomic", "true"); detail.gifCopyFeedback.hidden = true;
    detail.gifRemove = button("清理临时 GIF", () => act("remove"), "quiet gif-remove");
    detail.gifSave.title = "选择位置永久保存 GIF";
    detail.gifCopy.title = "复制 GIF 文件，可在支持文件粘贴的应用中粘贴";
    detail.gifActions.append(detail.gifSave, detail.gifCopy, detail.gifCopyFeedback, detail.gifRemove);
    detail.gifButton = button("生成 GIF", () => generate(), "gif-generate");
    detail.gifButton.title = "从已完成的动画生成 4 秒 GIF（960×600，25 帧/秒）；最多保留 5 个，新生成时自动删除最旧文件";
    detail.gifButtonUpdate = () => {
      const run = runs.get(detail.id), canGenerate = run?.status === "completed" && run.loaded && !run.loadError && Boolean(run.html);
      detail.gifButton.hidden = !canGenerate;
      detail.gifButton.disabled = gif.busy || !canGenerate;
      detail.gifButton.setAttribute("aria-busy", String(gif.busy));
      text(detail.gifButton, gif.busy ? gif.controller ? "正在生成 GIF…" : "正在处理 GIF…" : gif.id ? "重新生成 GIF" : "生成 GIF");
      if (gif.id && gif.action) text(detail.gifState, { copy: "正在复制 GIF 到剪贴板…", save: "正在另存 GIF…", remove: "正在清理临时 GIF…" }[gif.action]);
      const feedback = gif.copyFeedback;
      if (feedback) detail.gifCopyFeedback.setAttribute("data-tone", feedback.tone);
      else detail.gifCopyFeedback.removeAttribute("data-tone");
      detail.gifCopyFeedback.setAttribute("aria-live", feedback?.tone === "error" ? "assertive" : "polite");
      text(detail.gifCopyFeedback, feedback?.message); detail.gifCopyFeedback.hidden = !feedback;
      for (const control of [detail.gifSave, detail.gifCopy, detail.gifRemove]) control.disabled = gif.busy || !gif.id;
    };
    $("drawer-tools").append(detail.gifButton);
    const expireUnshared = () => {
      if (gif.closed && gif.id && !gif.keepForClipboard) { const old = gif.id; gif.id = ""; api(`api/gifs/${old}/delete`, { method: "POST", body: "{}" }).catch(() => {}); }
    };
    const parkFocus = control => moveFocus(control, $("drawer-title")) ? control : null;
    const finish = origin => {
      gif.busy = false; expireGIFDrafts(); expireUnshared();
      if (resultDetail?.gif === gif) resultDetail.gifButtonUpdate();
      if (!origin || resultDetail !== detail) return;
      const target = origin.disabled || origin.hidden ? detail.gifButton : origin;
      moveFocus($("drawer-title"), target.disabled || target.hidden ? $("drawer-close") : target);
    };
    const act = async action => {
      if (!gif.id || gif.busy) return;
      const id = gif.id;
      const origin = parkFocus({ copy: detail.gifCopy, save: detail.gifSave, remove: detail.gifRemove }[action]);
      gif.busy = true; gif.action = action;
      // A lost response can follow a successful clipboard write, so retain the temporary file for pasting.
      if (action === "copy") { gif.copyFeedback = null; gif.keepForClipboard = true; gifDrafts.set(detail.id, gif); }
      detail.gifButtonUpdate();
      try {
        const response = await api(`api/gifs/${id}/${action === "remove" ? "delete" : action}`, { method: "POST", body: "{}" });
        if (gif.id !== id) return;
        const current = resultDetail?.gif === gif ? resultDetail : null;
        if (action === "remove") {
          if (gif.objectUrl) URL.revokeObjectURL(gif.objectUrl);
          if (gifDrafts.get(detail.id) === gif) gifDrafts.delete(detail.id);
          gif.objectUrl = ""; gif.id = ""; gif.expiresAt = 0; gif.keepForClipboard = false; gif.copyFeedback = null;
          if (current) {
            current.gifImage.removeAttribute("src"); current.gifImage.hidden = true; current.gifPanel.hidden = true;
            text(current.gifState, "临时 GIF 已删除；已另存的文件保留。");
          }
        } else if (action === "copy") {
          if (response?.copied !== true) throw new Error("未收到剪贴板复制确认");
          gif.copyFeedback = { tone: "success", message: "复制成功" };
          if (current) text(current.gifState, "GIF 文件已复制到剪贴板，可在支持文件粘贴的应用中粘贴。使用完毕后可清理临时 GIF；清理后将无法继续粘贴该临时文件。");
        } else if (current) {
          const path = savedPath(response);
          text(current.gifState, path ? `GIF 已另存到：${path}` : "已取消保存；临时 GIF 仍保留。");
        }
      } catch (err) {
        if (gif.id !== id) return;
        if (err.status === 404) forgetGIF(id, "临时 GIF 已过期或因保留数量限制被清理，请重新生成。");
        else if (resultDetail?.gif === gif) text(resultDetail.gifState, `${err.message}；临时 GIF 仍可重试或手动删除。`);
        if (action === "copy") gif.copyFeedback = { tone: "error", message: err.status === 404 ? "复制失败：临时 GIF 已过期或被清理，请重新生成。" : `复制失败：${err.message || "请重试"}` };
      }
      finally { gif.action = ""; finish(origin); }
    };
    const generate = async () => {
      const run = runs.get(detail.id);
      if (gif.busy || run?.status !== "completed" || !run.loaded || run.loadError || !run.html) return;
      const origin = parkFocus(detail.gifButton);
      gif.busy = true; gif.closed = false; gif.controller = new AbortController(); detail.gifPanel.hidden = false;
      text(detail.gifState, "正在本机隔离浏览器中逐帧渲染高清 GIF，最多等待 60 秒…"); detail.gifButtonUpdate();
      try {
        const created = await api(`api/runs/${detail.id}/gif`, { method: "POST", body: "{}", signal: gif.controller.signal });
        gif.pendingId = created.id;
        const expiresAt = Date.parse(created.expiresAt || "");
        gif.pendingExpiresAt = Number.isFinite(expiresAt) ? expiresAt : Date.now() + 24 * 60 * 60 * 1000;
        for (const removed of created.removed || []) forgetGIF(removed, "此临时 GIF 因保留最新 5 个文件而已清理，请重新生成。");
        if (gif.closed || resultDetail !== detail) return;
        const response = await request(`api/gifs/${created.id}/file`, { headers: { "content-type": "application/json" }, signal: gif.controller.signal });
        if (!response.ok) {
          throw new Error(response.status === 404 ? "此次生成的临时 GIF 已过期或被清理" : "此次生成的 GIF 预览读取失败");
        }
        const objectUrl = URL.createObjectURL(await response.blob());
        if (gif.closed || resultDetail !== detail) { URL.revokeObjectURL(objectUrl); return; }
        gif.pendingId = "";
        const previous = gif.keepForClipboard ? "" : gif.id;
        if (gif.objectUrl) URL.revokeObjectURL(gif.objectUrl);
        gifDrafts.delete(detail.id);
        gif.id = created.id; gif.expiresAt = gif.pendingExpiresAt; gif.pendingExpiresAt = 0; gif.objectUrl = objectUrl; gif.keepForClipboard = false;
        gif.copyFeedback = null;
        detail.gifImage.src = objectUrl; detail.gifImage.hidden = false; detail.gifImage.alt = `GIF 预览；文件 ${created.name}`;
        const dimensions = created.width && created.height ? ` · ${created.width}×${created.height}` : "";
        text(detail.gifState, `已生成 ${Math.ceil(created.size / 1024)} KiB${dimensions} · ${(created.durationMs || 4000) / 1000} 秒 · ${created.fps || 25} 帧/秒。临时目录最多保留 5 个 GIF，新生成时会删除最旧的；文件也会在 24 小时后过期。复制后可粘贴到支持文件的应用中。`);
        if (previous) await api(`api/gifs/${previous}/delete`, { method: "POST", body: "{}" }).catch(() => {});
      } catch (err) {
        if (resultDetail === detail && !gif.closed) {
          const message = err.name === "AbortError" ? "GIF 生成已取消" : err.message;
          const next = gif.id ? "上次生成的 GIF 仍保留，可继续使用或重试生成。" : "当前无可用的 GIF，可重试生成。";
          text(detail.gifState, `${message}。${next}`);
        }
      }
      finally {
        if (gif.pendingId) { const pending = gif.pendingId; gif.pendingId = ""; api(`api/gifs/${pending}/delete`, { method: "POST", body: "{}" }).catch(() => {}); }
        gif.pendingExpiresAt = 0;
        gif.controller = null; finish(origin);
      }
    };
  }

  function animationFrame(run, title) {
    const frame = node('iframe');
    frame.title = title;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    const nonce = document.querySelector('meta[name="pelican-preview-nonce"]')?.content;
    if (run.html && nonce && /\/_magpie\/service\/(?:index\.html)?$/.test(location.pathname)) frame.srcdoc = hostedPreview(run, nonce);
    else frame.src = run.previewUrl;
    return frame;
  }

  function showProtectionState(detail) {
    text(detail.protectionNote, annotationByRun.get(detail.id)?.protected ? "此记录会跳过自动和手动清理。" : "已解除保护，之后按保留策略和手动清理处理。");
  }

  function renderParameterGroups(target, groups, suffix) {
    const value = groups.join(" · ") + suffix;
    if (!target.firstElementChild || target.textContent !== value) {
      target.replaceChildren(...groups.map((group, index) => node("span", "detail-parameter-group", index ? ` · ${group}` : group)), node("span", "", suffix));
    }
    return value;
  }

  function renderResultDetail() {
    const detail = resultDetail, run = runs.get(detail?.id); if (!run) return;
    const { mode, kind, card, preview } = detail;
    detail.progressView?.update();
    const lockMessage = annotationLocks.get(run);
    if (lockMessage) detail.notes?.lock(lockMessage, $("drawer-title"));
    detail.notes?.update({ runId: detail.id, annotation: annotationByRun.get(detail.id), runRevision: annotationLocalRevisions.get(detail.id) || 0 });
    if (detail.protect) {
      const isProtected = Boolean(annotationByRun.get(detail.id)?.protected), previous = detail.protect.getAttribute("aria-pressed");
      const saving = protectionWrites.get(run), pending = protectionRechecks.get(run), checking = detail.recheckingProtection && Boolean(pending);
      text(detail.protect, pending ? "保护状态待核对" : isProtected ? "解除记录保护" : "保护此记录");
      if (lockMessage || pending) moveFocus(detail.protect, $("drawer-title"));
      detail.protect.disabled = Boolean(lockMessage || pending || saving) || !annotationsAvailable;
      detail.protect.setAttribute("aria-pressed", pending ? "mixed" : String(isProtected));
      const checkMessage = checking ? (run.loadError ? `未能核对保护状态：${run.loadError}。请点击“重试读取”。` : "正在核对保护状态…") : pending?.message;
      detail.protect.title = lockMessage || checkMessage || (isProtected ? "此记录已保护，点击解除；保护期间跳过自动和手动清理" : "保护此记录，使其跳过自动和手动清理");
      if (lockMessage || annotationsError) text(detail.protectionNote, lockMessage || annotationsError);
      else if (checkMessage || saving) text(detail.protectionNote, checkMessage || saving);
      else if (detail.recheckingProtection && !pending) {
        detail.recheckingProtection = false;
        text(detail.protectionNote, `已读取当前状态：${isProtected ? "已保护" : "未保护"}。`);
      } else if (isProtected !== (previous === "true")) showProtectionState(detail);
    }
    detail.retest.disabled = active(run) || creating;
    detail.retest.title = active(run) ? "测试结束后可按原条件复测" : "读取本条原条件，核对后重新测试";
    detail.gifButtonUpdate?.();
    for (const [key, tab] of detail.tabs) tab.setAttribute("aria-pressed", String(key === mode));
    renderUsage(detail.usage, run); renderStats(detail, run);
    text(detail.elapsed, `耗时 ${detail.metrics[0].textContent}`);
    detail.phase.hidden = !active(run); text(detail.phase, active(run) ? states[run.status] : "");
    const parameters = [run.model, run.effort || "默认档位", tokenLabel(run), timeoutLabel(run.timeoutMs), concurrencyLabel(run)];
    const generationApi = API_LABELS[actualRunApi(run)] || '接口未知';
    const execution = `\n${executionLabel(run)}\n${apiSelectionText(run.apiSelection)}`;
    let output = run.content || "", placeholder = run.loadError ? "读取失败" : active(run) ? "等待结果…" : run.loaded ? "暂无输出" : "正在读取…";
    if (kind === "pelican") {
      if (mode !== "content") output = run.html || "";
      if (mode === "preview" && run.status === "completed" && !run.loadError) placeholder = card.stopped ? "已停止" : run.loaded ? "暂无动画预览" : "正在读取预览…";
      const url = mode === "preview" && run.status === "completed" && !card.stopped ? run.previewUrl : "";
      if (preview.sourceUrl !== run.previewUrl) { preview.error = ""; preview.sourceUrl = run.previewUrl; }
      if (preview.url !== url) { preview.frame?.remove(); preview.frame = null; }
      preview.zone.hidden = !url; preview.url = url;
      if (url && !preview.frame) {
        preview.frame = animationFrame(run, `${card.title.textContent} 的动画预览`);
        preview.zone.append(preview.frame); fitPreview(preview);
      }
      detail.source.hidden = Boolean(url); card.play.hidden = run.status !== "completed" || mode !== "preview" || (!url && !card.stopped);
      renderParameterGroups(detail.parameters, [...parameters, generationApi], execution); text(detail.file, run.files?.html || run.files?.response);
    } else if (kind === "fingerprint") {
      const info = run.fingerprint || {};
      const analysis = run.loaded ? run.analysis : null;
      if (!run.loaded && !run.loadError && run.samples) placeholder = '正在更新采样…';
      output = !run.loaded ? '' : mode === "route" ? JSON.stringify((run.samples || []).map(sample => sample.provenance || {}), null, 2) : mode === "analysis" ? (analysis ? JSON.stringify(analysis, null, 2) : "") :
        (run.samples || []).map((sample, index) => `采样 ${index + 1} · ${sample.count ?? "—"}/${sample.expected_count ?? run.challenges?.[index]?.expected_count ?? "—"} · ${sampleStates[sample.state] || "状态不可用"}\n${sample.raw_text || "暂无回答"}${sample.error ? "\n" + sample.error : ""}`).join("\n\n");
      if (analysis !== detail.renderedAnalysis) {
        detail.renderedAnalysis = analysis; detail.ranking.replaceChildren();
        for (const [index, item] of (analysis?.results || []).slice(0, 5).entries()) { const row = node("div", "ranking-row"), name = item.display_name || item.model || "未命名候选"; row.title = item.model || name;
          row.append(node("span", "", `${index + 1}. ${name}`), node("span", "", Number.isFinite(item.probability) ? `${(item.probability * 100).toFixed(1)}%` : Number.isFinite(item.score) ? `分数 ${item.score.toFixed(2)}` : "—")); detail.ranking.append(row); }
      }
      const probability = info.probability == null ? "概率不可用" : `库内概率 ${(info.probability * 100).toFixed(1)}%`;
      renderParameterGroups(detail.parameters, [...parameters, generationApi], `\n${probability} · ${info.verified ? "路由已核实" : "路由未核实"}\n参考库 ${run.bank?.builtAt || "—"}\n${run.bank?.sha256 || ""}\n候选仅供参考库内比较，不能证明模型身份。${execution}`);
      text(detail.file, run.files?.samples || run.files?.metadata);
    } else {
      if (detail.cancel) {
        if (!active(run)) {
          moveFocus(detail.cancel, $("drawer-title"));
          $("drawer-status").hidden = true;
        }
        detail.cancel.hidden = !active(run);
        detail.cancel.disabled = cancelling.has(run.id);
      }
      detail.headline.hidden = mode !== "answer" || active(run);
      detail.headline.dataset.verdict = candyVerdict(run);
      text(detail.answer, readGrade(run)?.answer ?? "—"); text(detail.verdict, candyVerdictLabel(run));
      if (mode === "reasoning") { output = run.reasoning || ""; if (run.loaded && !active(run)) placeholder = "暂无思考内容"; }
      if (mode === "params") output = renderParameterGroups(detail.source, parameters, `\n题目 ${run.task ? `${questionName(run.task)} · ${run.task.suiteId} v${run.task.suiteVersion} / ${run.task.questionId}` : run.candy?.version || "—"}${run.promptHash ? `\n${run.promptHash}` : ""}${run.prompt ? `\n\n${run.prompt}` : ""}`);
      const ruleLabel = run.task?.graderId === 'finite-enum' ? '按最终选项核对' : '按最终数字核对';
      text(detail.parameters, `${runCaption(run) ? runCaption(run) + '。' : ''}${ruleLabel}，推理过程需人工复核。\n请求接口：${generationApi}${execution}`);
    }
    const streamField = mode === 'reasoning' ? 'reasoning' : mode === 'answer' || mode === 'content' ? 'content' : null;
    if (streamField && run.stalePrefix?.[streamField]) {
      output = '';
      if (!run.loadError) placeholder = '正在更新输出…';
    }
    if (mode !== "params") {
      if (detail.source.firstElementChild) detail.source.replaceChildren();
      text(detail.source, mode === "preview" ? placeholder : output || placeholder);
    }
    const diagnosticUnavailable = !run.loaded || Boolean(run.loadError);
    if (diagnosticUnavailable && !detail.copyDiagnostic.disabled) {
      moveFocus(detail.copyDiagnostic, $('drawer-title'));
      if (detail.copyOwner === detail.copyDiagnostic) detail.resetCopy();
    }
    detail.copyDiagnostic.disabled = diagnosticUnavailable;
    const count = streamField && run[`${streamField}Chars`];
    const gap = Number.isFinite(count) && output.length !== count;
    detail.gap.hidden = !output || !gap;
    const ready = run.loaded || active(run) && Number.isFinite(count);
    const copyText = streamField && (run.loadError || gap || !ready) ? '' : output;
    if (detail.copyOwner === detail.copy && detail.copyText !== copyText) detail.resetCopy();
    if (!copyText) moveFocus(detail.copy, $('drawer-title'));
    detail.copyText = copyText; detail.copy.disabled = !copyText;
    text(detail.message, run.error || run.loadError || preview?.error || card?.previewError || "");
    (detail.failure || detail.message).hidden = !detail.message.textContent;
    if (!run.loadError && document.activeElement === detail.retry) $("drawer-title").focus({ preventScroll: true });
    detail.retry.hidden = !run.loadError;
    refreshResultInsights();
    if (document.visibilityState === 'hidden' || (active(run) && detail.refreshTimer != null)) return;
    if (!run.loaded && !run.loading && !run.loadError) return loadDetail(detail.id);
  }

  function refreshResultInsights() {
    const detail = resultDetail, run = runs.get(detail?.id); if (!run || !detail.insights) return;
    detail.insights.update(run, [...runs.values()], { loadError: run.loadError, previewError: detail.preview?.error || detail.card?.previewError });
  }

  function holdPreviewFocus(card, control) {
    if (document.activeElement !== control) return;
    const detail = control === card.play ? resultDetail : null;
    const anchor = detail ? $("drawer-title") : card.root;
    if (!detail) anchor.setAttribute("tabindex", "-1");
    anchor.focus({ preventScroll: true });
    return () => {
      if (detail ? resultDetail !== detail : card.view !== activeView || !$("favorite-drawer").hidden) return;
      if (control.disabled || control.hidden || !control.getClientRects().length) return;
      if (document.activeElement === anchor || document.activeElement === document.body) control.focus({ preventScroll: true });
    };
  }

  async function replay(card, control = card.restart) {
    const run = runs.get(card.id); if (!run || run.status !== "completed" || run.loading || card.reloading || control.disabled) return;
    const restoreFocus = holdPreviewFocus(card, control);
    card.reloading = true; card.stopped = false; card.previewError = "";
    if (card.frame) { card.frame.remove(); card.frame = null; }
    run.previewUrl = ""; run.loaded = false; run.loadError = "";
    const loaded = loadDetail(card.id); renderShown(card.id);
    try { await loaded; }
    finally {
      card.reloading = false;
      if (cards.get(`${card.view}:${card.id}`) === card) { renderShown(card.id); restoreFocus?.(); }
    }
  }

  function updatePreviewControls(card, run) {
    const busy = Boolean(run.loading || card.reloading || card.opening);
    card.play.disabled = card.restart.disabled = busy;
    card.open.disabled = busy || !run.previewUrl;
  }

  function retryVisibleDetail(run) {
    run.loaded = false; run.loading = false; run.loadError = '';
    const previewVisible = Object.keys(views).some(name => {
      const card = cards.get(`${name}:${run.id}`);
      return card && previewCards.has(card.zone) && visibleCard(card);
    });
    if ((resultDetail?.id === run.id && document.visibilityState !== 'hidden') || previewVisible) return loadDetail(run.id, false);
  }

  async function loadDetail(id, retryStale = true) {
    const run = runs.get(id); if (!run || run.loading) return;
    if (resultDetail?.id === id && resultDetail.refreshTimer != null) {
      clearTimeout(resultDetail.refreshTimer); resultDetail.refreshTimer = null;
    }
    const startedActive = active(run), request = {}, recheck = protectionRechecks.get(run);
    run.loading = request;
    if (run.status === 'completed' && (!run.kind || run.kind === 'pelican')) {
      for (const view of Object.keys(views)) {
        const card = cards.get(`${view}:${id}`);
        if (card?.restart) updatePreviewControls(card, run);
      }
    }
    try {
      const { annotation, ...detail } = await api(`api/runs/${id}`);
      if (runs.get(id) !== run || run.loading !== request) return;
      const pending = protectionRechecks.get(run);
      if (pending && pending !== recheck && resultDetail?.id === id && resultDetail.recheckingProtection) return retryVisibleDetail(run);
      if (pending && pending === recheck) requireProtectionState(id, annotation);
      applyAnnotation(annotation);
      const olderSamples = run.kind === 'fingerprint' && Number.isFinite(detail.revision) && detail.revision < run.revision;
      if (olderSamples || !active(run) && active(detail)) {
        if (retryStale) return retryVisibleDetail(run);
        throw new Error('详情尚未同步，请重试读取。');
      }
      if (staleQueueTransition(run, detail)) { detail.status = run.status; detail.startedAt = run.startedAt; }
      if ((detail.usageRevision || 0) < (run.usageRevision || 0)) {
        for (const key of ["usage", "tokens", "usageRevision"]) detail[key] = run[key];
      }
      // A detail snapshot may have been captured before later streaming chunks arrived.
      for (const [field, count] of run.kind === "fingerprint" ? [] : [["content", "contentChars"], ["reasoning", "reasoningChars"]]) {
        if (typeof detail[field] !== "string") continue;
        if (active(detail) && (detail.outputRevision || 0) < (run.lastReplacement?.[field] || 0)) {
          detail[field] = run[field]; detail[count] = run[count];
          continue;
        }
        if (active(detail) && detail.outputRevision > (run.outputRevision || 0)) {
          detail[count] = detail[field].length;
          continue;
        }
        const previous = (run[field] || '').slice(run.stalePrefix?.[field] || 0), total = run[count] || previous.length;
        const snapshotLength = detail[field].length;
        if (active(detail) && total > snapshotLength) {
          const suffixStart = total - previous.length;
          detail[field] += previous.slice(Math.max(0, snapshotLength - suffixStart));
          detail[count] = total;
        } else detail[count] = snapshotLength;
      }
      if (active(detail) && run.outputRevision > (detail.outputRevision || 0)) detail.outputRevision = run.outputRevision;
      const statusChanged = detail.status !== run.status;
      const merged = mergeRunProgress(run, detail); Object.assign(run, merged, { loaded: true, loading: false, loadError: "" }); runtimeClock.observe(run, detail.runtimeTiming);
      if (recheck && recheck === pending) protectionRechecks.delete(run);
      delete run.stalePrefix;
      if (!active(run)) delete run.runtimeTiming;
      if (statusChanged) renderHistory();
      renderShown(id);
    } catch (err) {
      if (runs.get(id) !== run || run.loading !== request) return;
      if (retryStale && startedActive && !active(run)) return retryVisibleDetail(run);
      run.loading = false; run.loadError = err.message || '读取详情失败，请重试读取。';
      renderShown(id);
    } finally {
      if (runs.get(id) === run && !run.loading) trackDetail(run);
    }
  }

  function renderCard(id, view = "current") {
    const run = runs.get(id); if (!run || !views[view].ids.includes(id) && !views[view].recentIds?.includes(id)) return;
    if (view === 'history' && views.history.visibleIds && !views.history.visibleIds.includes(id)) return;
    if (run.kind === "fingerprint") { renderFingerprintCard(id, view); return; }
    if (run.kind === "candy") { renderCandyCard(id, view); return; }
    const card = cards.get(`${view}:${id}`) || makeCard(id, view);
    renderCardHeading(card, run); renderUsage(card.usage, run);
    card.root.dataset.state = run.status;
    card.badge.className = `badge ${run.status}`; text(card.badge, ({ invalid: "无效输出", truncated: "已截断" })[run.status] || states[run.status] || run.status);
    card.badge.title = states[run.status] || run.status;
    const message = run.error || run.loadError || card.previewError;
    const diagnostic = failureInfo(run, { loadError: run.loadError, previewError: card.previewError });
    card.errorSummary.hidden = !message && !diagnostic?.abnormal;
    card.errorSummary.dataset.tone = diagnostic?.tone || "error";
    text(card.errorLabel, diagnostic?.label || (message ? run.status === "completed" ? "预览异常" : states[run.status] : ""));
    text(card.errorHint, diagnostic?.advice || ""); card.errorHint.title = diagnostic?.advice || "";
    card.restart.hidden = card.open.hidden = run.status !== "completed";
    updatePreviewControls(card, run);
    setIcon(card.play, card.stopped ? "play" : "pause", card.stopped ? "播放预览" : "停止预览");
    const visible = visibleCard(card);
    if (visible) touchDetail(id); else if (detailCache.has(id)) scheduleDetailTrim();
    if (visible && !active(run) && !run.loaded && !run.loading && !run.loadError) loadDetail(id);
    if (run.status === "completed" && run.previewUrl && !card.stopped && visible) {
      if (!card.frame) {
        card.placeholder.hidden = true;
        card.frame = animationFrame(run, `${run.modelName || run.model} 的鹈鹕动画`);
        card.zone.append(card.frame); fitPreview(card); previewObserver?.observe(card.zone);
      }
      return;
    }
    if (card.frame) { card.frame.remove(); card.frame = null; }
    card.placeholder.hidden = Boolean(message);
    const missingPreview = run.status === "completed" && run.loaded && !run.previewUrl;
    const placeholderState = active(run) ? run.status : card.stopped ? "stopped" : missingPreview ? "missing" : run.status === "completed" ? "loading" : run.status;
    if (card.placeholderState === placeholderState) return;
    card.placeholderState = placeholderState; card.placeholder.replaceChildren();
    if (active(run)) {
      if (run.status === "running") card.placeholder.append(node("div", "progress-line"));
      card.placeholder.append(node("strong", "", states[run.status]));
    } else if (card.stopped) { card.placeholder.append(node("strong", "", "已停止")); }
    else if (missingPreview) { card.placeholder.append(node("strong", "", "暂无动画预览")); }
    else if (run.status === "completed") { card.placeholder.append(node("strong", "", run.loadError ? "预览加载失败" : "加载中")); }
    else { card.placeholder.append(node("strong", "", states[run.status])); }
  }

  function syncRuns(value, knownIds) {
    const liveIds = new Set(value.runs.map(run => run.id));
    for (const id of removed) if (!liveIds.has(id)) removed.delete(id);
    for (const run of value.runs) {
      const prior = runs.get(run.id);
      if (prior && active(prior) && active(run) && run.kind !== 'fingerprint') {
        prior.loaded = false; prior.loading = false;
        if (prior.content || prior.reasoning) prior.stalePrefix = { content: prior.content?.length || 0, reasoning: prior.reasoning?.length || 0 };
      }
      mergeRun(run);
    }
    for (const name of ['current', 'fingerprint', 'candy']) {
      const view = views[name]; if (!view.batchId) continue;
      view.ids = [...runs.values()].filter(run => batchKey(run) === view.batchId && (run.kind || 'pelican') === settingsKind(name))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt)).map(run => run.id);
    }
    views.history.mountedIds = null;
    applyAnnotationProjection(value.annotations);
    const missing = [...knownIds].filter(id => !liveIds.has(id));
    if (missing.length) removeRuns(missing, false);
    else refreshRunViews();
  }

  async function events(historySnapshot) {
    if (streaming) return; streaming = true;
    let buffer = "", eventName = "message", data = [], reader;
    const knownIds = new Set(runs.keys());
    try {
      const response = await request('api/events', historySnapshot ? { headers: { 'X-History-Snapshot': historySnapshot } } : {});
      if (!response.ok) throw new Error("实时连接失效，请重新打开页面");
      clearNotice("connection");
      $("connection").setAttribute("aria-label", "已连接 Magpie"); $("connection").title = "已连接 Magpie"; $("connection").classList.add("online");
      reader = response.body.getReader(); const decoder = new TextDecoder();
      const receive = () => {
        if (!data.length) return;
        const value = JSON.parse(data.join("\n"));
        if (eventName === "hello") {
          progressConnected = true;
          if (value.unchanged !== true) syncRuns(value, knownIds);
          if (settingsUI.snapshot().capabilities.memory) settingsUI.invalidate();
          refreshActiveDetail();
          favoritesUI.refresh();
        }
        if (eventName === "run") { updateRun(value.run); if (value.run.source === "automatic" && !active(value.run)) favoritesUI.refresh(); }
        if (eventName === "removed") removeRuns(value.ids, true);
        if (eventName === "favorites") favoritesUI.refresh();
        if (eventName === "annotation") applyAnnotation(value);
        if (eventName === "settings_changed" && settingsUI.snapshot().capabilities.memory) settingsUI.invalidate(value.revision);
        if (eventName === "schedule-error") notice(value.error);
        if (eventName === "gif-progress" && resultDetail?.id === value.runId && resultDetail.gif.busy && resultDetail.gif.controller) {
          const stages = { prepare: "正在检查临时 GIF", "browser-start": "正在启动渲染浏览器", "browser-connect": "正在连接渲染浏览器", "page-load": "正在加载动画", "first-paint": "正在准备首帧", capture: `正在渲染 GIF 帧 ${value.frame}/${value.frames}`, palette: "正在计算 GIF 调色板", encode: "正在编码 GIF", retention: "正在存放临时 GIF", complete: "GIF 已生成，正在加载预览" };
          if (stages[value.stage]) text(resultDetail.gifState, `${value.attempt > 1 ? "正在重新尝试 · " : ""}${stages[value.stage]}…`);
        }
        if (eventName === 'queue-error') notice(value.error);
        if (eventName === "delta") {
          const run = runs.get(value.id);
          if (run && active(run)) {
            if (value.progress) run.progress = mergeProgress(run.progress, value.progress);
            if (value.runtimeTiming) runtimeClock.observe(run, value.runtimeTiming);
            for (const [field, count] of [["content", "contentChars"], ["reasoning", "reasoningChars"]]) {
              if ((value.outputRevision || 0) < (run.outputRevision || 0)) continue;
              if (typeof value.replace?.[field] === "string" && value.outputRevision > (run.outputRevision || 0)) {
                run[field] = value.replace[field]; run[count] = run[field].length;
                if (run.stalePrefix) delete run.stalePrefix[field];
                (run.lastReplacement ||= {})[field] = value.outputRevision;
                continue;
              }
              const chunk = value[field] || "", total = value[count];
              // A detail snapshot can already contain this chunk when the SSE message arrives late.
              if (!Number.isFinite(total)) run[field] = (run[field] || "") + chunk;
              else if (total > (run[count] || 0)) {
                const unseen = Math.min(chunk.length, total - (run[count] || 0));
                if (unseen) run[field] = (run[field] || "") + chunk.slice(-unseen);
                run[count] = total;
              }
            }
            if (value.outputRevision > (run.outputRevision || 0)) run.outputRevision = value.outputRevision;
            if (value.firstContentMs != null) run.firstContentMs = value.firstContentMs;
            if (value.tokens && (value.usageRevision || 0) >= (run.usageRevision || 0)) {
              run.tokens = value.tokens; run.usage = value.usage; run.usageRevision = value.usageRevision || 0;
            }
            scheduleRender(run.id);
          }
        }
      };
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        buffer += decoder.decode(value, { stream: true }); let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end).replace(/\r$/, ""); buffer = buffer.slice(end + 1);
          if (!line) { receive(); eventName = "message"; data = []; }
          else if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
      }
      throw new Error("实时连接已断开，正在重连…");
    } catch (err) { progressConnected = false; resultDetail?.progressView?.update(); $("connection").setAttribute("aria-label", "连接中断"); $("connection").title = "连接中断"; $("connection").classList.remove("online"); notice(err.message, "connection"); }
    finally { await reader?.cancel().catch(() => {}); reader?.releaseLock(); streaming = false; if (!reconnecting) setTimeout(events, 2500); }
  }

  const mountFavoriteRuns = mountTargetRuns.bind(null, 'favorites');
  const favoritesUI = createFavoritesUI({ $, node, text, button, iconButton, api, models, runs, modelLabel, active, makeUsage, renderUsage, mount: mountFavoriteRuns, openResultDetail, confirmAction, isVisible: () => activeView === "favorites", initialKind: query.get("automatic"), rememberView, accountLabel: targetLabel, parseTimeoutSeconds: generationTimeoutFromSeconds, nonnegativeInteger, API_LABELS, resolveApi, apiSelectionText,
    accountMismatch, candyVerdict, candyVerdictLabel, readGrade, savedPath,
    CLIENT_LABELS, ROUTE_LABELS, chooseClient, clientText, planRequests, normalizeTarget,
    onAccountTarget: (favorite, origin) => {
      const model = models.get(favorite.modelId);
      if (!model) return notice('原模型当前不可用，请刷新目录');
      const accountRetries = new Set();
      return accountTargets.open(model, origin, { initial: [{ mode: 'auto' }], onApply: accounts => favoritesUI.addSelected(
        accounts.map(account => ({ modelId: favorite.modelId, account, effort: favorite.effort })),
        { maxTokens: favorite.maxTokens, timeoutMs: favorite.timeoutMs, prompt: favorite.prompt, concurrency: favorite.concurrency,
          generationApis: favorite.generationApis, fingerprint: { ...favorite.fingerprint, account: '' } }, { accountRetries }) });
    } });
  const accountTargets = createAccountTargets({ document, api, openDrawer: (...args) => favoritesUI.openDrawer(...args), closeDrawer: () => favoritesUI.closeDrawer(), footer: () => $('drawer-footer'), onChange: modelId => { renderSelected(); return [...$('selected-models').querySelectorAll('.account-target-button')].find(control => control.dataset.modelId === modelId); } });
  const changelog = createChangelog({ $, document, openDrawer: (...args) => favoritesUI.openDrawer(...args), closeDrawer: () => favoritesUI.closeDrawer() });
  const presetManager = createPresetManager({ document, $, settingsUI, openDrawer: (...args) => favoritesUI.openDrawer(...args), closeDrawer: () => favoritesUI.closeDrawer(), confirmAction,
    getKind: () => settingsKind(executionView), models: () => [...models.values()], defaultPrompt: () => defaults });
  const experimentControls = createExperimentControls({ $, kind: () => settingsKind(executionView), targetCount: () => accountTargets.targets(selected, executionView === 'fingerprint' && $('fp-pin').checked ? selectedAccounts : null).length });
  const requestControls = createRequestControls({ $, node, api, kind: () => settingsKind(executionView), models, accounts: accountTargets,
    targets: () => accountTargets.targets(selected), experiments: experimentControls, crypto, onChange: () => { settingsUI.cancelPreset(); updateApiHelp(); } });
  $('check-history').addEventListener('click', () => setView('history'));
  $('new-operation').addEventListener('click', () => { requestControls.setUncertain(false); error(''); updateSettings(); $('generate').focus(); });
  const notesUI = createRunNotes({ document, api, confirmAction, read: id => ({ annotation: annotationByRun.get(id), revision: annotationRevisions.get(id), runRevision: annotationLocalRevisions.get(id) || 0 }), apply: applyAnnotation });
  const labTools = createLabTools({ document, $, api, settingsUI, openDrawer: (...args) => favoritesUI.openDrawer(...args), closeDrawer: () => favoritesUI.closeDrawer(), confirmAction,
    models: () => [...models.values()], records: () => [...runs.values()], readFilters: () => historyFilters,
    hasNotes: () => [...annotationByRun.values()].some(item => item.note),
    filteredIds: () => {
      const filters = historyQuery();
      return [...historyItems.keys()].flatMap(batchId => historyGroups.get(batchId).runs
        .filter(run => historyMatches(run, annotationByRun.get(run.id), filters)).map(run => run.id));
    },
    setFilters: (filters, clear) => {
      historyFilters = Object.fromEntries(Object.entries(filters).filter(([, value]) => value || value === false));
      if (clear) for (const field of ['history-search', 'history-filter', 'history-source']) $(field).value = '';
      renderHistory();
    }, onUpdated: async () => {
      const refreshed = await favoritesUI.refresh();
      if (refreshed === false) throw new Error("收藏列表刷新失败");
      renderHistory();
    } });
  $('history-tools').addEventListener('click', () => labTools.openHistoryFilters());
  const tabViews = ["current", "fingerprint", "candy", "favorites", "history"];
  for (const [index, name] of tabViews.entries()) {
    const tab = $(`${name}-tab`);
    tab.addEventListener("click", () => setView(name));
    tab.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const target = event.key === "Home" ? "current" : event.key === "End" ? "history" : tabViews[(index + (event.key === "ArrowRight" ? 1 : tabViews.length - 1)) % tabViews.length];
      setView(target); $(`${target}-tab`).focus();
    });
  }
  setView("current");
  $("clear-selection").addEventListener("click", () => {
    if (!selected.size) return;
    selected.clear(); selectedAccounts.clear(); accountTargets.clear(); renderSelected(); renderModels(); $("model-search").focus();
  });
  $("history-filter").addEventListener("change", renderHistory);
  $("history-source").addEventListener("change", renderHistory);
  $('history-search').addEventListener('input', renderHistory);
  $('setup-toggle').addEventListener('click', () => expandSetup($('setup-toggle').getAttribute('aria-expanded') !== 'true'));
  $('request-jump').addEventListener('click', () => {
    $('request-settings').scrollIntoView({ block: 'nearest' });
    $(executionView === 'fingerprint' ? 'fp-api' : 'generation-api').focus({ preventScroll: true });
  });
  for (const name of ['current', 'fingerprint', 'candy']) {
    $(`${name}-history-link`).addEventListener('click', () => openManualHistory(name));
    const recent = $(`${name}-recent`), scroll = $(views[name].scroll);
    const jump = button('历史批次', () => {
      recent.scrollIntoView({ block: 'start', inline: 'nearest' });
      recent.focus({ preventScroll: true });
    }, 'quiet desk-jump');
    recent.setAttribute('tabindex', '-1'); jump.setAttribute('aria-controls', recent.id);
    $(`${name}-batch-actions`).append(jump);
    const back = button('返回本批次', () => {
      scroll.scrollTop = 0; scroll.scrollIntoView({ block: 'start', inline: 'nearest' }); scroll.focus({ preventScroll: true });
    }, 'quiet desk-jump desk-jump-up');
    back.setAttribute('aria-controls', scroll.id); $(`${name}-history-footer`).append(back);
  }
  $("favorite-selected").addEventListener("click", async () => {
    const control = $("favorite-selected"); if (control.disabled || addingFavorites || !validateNumber("max-tokens") || !validateNumber("generation-timeout")) return;
    clearFieldError("favorite-selected");
    const originView = activeView, progress = $("favorite-selected-progress"), background = $("favorite-selected-result");
    background.hidden = true; progress.hidden = false;
    const focused = moveFocus(control, progress), originFocus = document.activeElement;
    if (focused) progress.scrollIntoView({ block: "nearest" });
    const current = () => activeView === originView && $("favorite-drawer").hidden && !$("confirm-dialog").open && document.activeElement === originFocus;
    const report = (message, success = false) => {
      text(background, message); background.dataset.tone = success ? "success" : "warning"; background.hidden = false;
    };
    addingFavorites = true; control.disabled = true; control.setAttribute("aria-busy", "true");
    try {
      const targets = accountTargets.supported ? accountTargets.targets(selected, executionView === 'fingerprint' && $('fp-pin').checked ? selectedAccounts : null) : [...selected];
      const parameters = executionView === 'fingerprint'
        ? { fingerprint: { api: $('fp-api').value || 'auto', strict: $('fp-strict').checked, serviceTier: $('fp-tier').value || 'default' } }
        : { generationApis: { [settingsKind(executionView)]: $('generation-api').value || 'auto' } };
      const result = await favoritesUI.addSelected(targets, { maxTokens: nonnegativeInteger($("max-tokens").value), timeoutMs: generationTimeoutFromSeconds($("generation-timeout").value), prompt: $("prompt").value, ...parameters });
      if (current()) {
        setView("favorites", { refreshFavorites: false });
        if (focused) $("favorites-tab").focus();
      } else report(result.message, result.refreshed);
    } catch (err) {
      if (current()) error(err.message, "favorite-selected");
      else report(err.message);
    } finally {
      addingFavorites = false; control.removeAttribute("aria-busy"); control.disabled = !selected.size || !favoritesAvailable;
      progress.hidden = true;
    }
  });
  function renderBank(value) {
    const ready = value?.state === "ready";
    $("bank-status").dataset.state = value?.state || "missing";
    text($("bank-status"), bankUpdating ? "正在更新参考库…" : ready ? `参考库就绪 · ${value.meta?.modelCount || 0} 模型${value?.checkError ? " · 检查失败" : value?.error ? " · 更新失败" : ""}` : "参考库未下载");
    const checkTime = time => new Date(time).toLocaleString();
    const checking = value?.checkingUpdate ? "正在检查更新…" : value?.lastCheckedAt ? `最近检查：${checkTime(value.lastCheckedAt)}` : "";
    const checkError = value?.checkError ? `检查失败：${value.checkError}\n${value.lastSuccessfulCheckAt ? `最近成功：${checkTime(value.lastSuccessfulCheckAt)}` : "尚未成功检查"}；约 5 分钟后自动重新检查，也可点击更新。` : "";
    const refreshError = value?.error ? `更新失败：${value.error}\n约 5 分钟后自动重新检查，也可点击更新重试。` : "";
    const cleanupError = value?.cleanupError ? `快照回收未完成：${value.cleanupError}` : "";
    text($("bank-meta"), [value?.meta ? `${value.meta.builtAt}\nSDK ${value.meta.sdkVersion || "0.2.0"}\n${value.meta.sha256}` : "首次检测前自动下载，也可点击更新。", checking, checkError, refreshError, cleanupError].filter(Boolean).join("\n"));
    if (typeof value?.updateAvailable === "boolean") $("bank-update-badge").hidden = !value.updateAvailable;
    const available = !$("bank-update-badge").hidden;
    $("bank-refresh").setAttribute("aria-label", available ? "有更新，更新参考库" : ready ? "更新参考库" : "下载参考库"); $("bank-refresh").title = available ? "上游参考库有更新，点击下载" : ready ? "更新参考库" : "下载参考库";
  }
  $("bank-refresh").addEventListener("click", async () => {
    if (!fingerprintAvailable || bankUpdating) return;
    const restore = moveFocus($("bank-refresh"), $("bank-status"));
    bankUpdating = true; updateSettings(); $("bank-status").dataset.state = "loading"; text($("bank-status"), "正在更新参考库…");
    try { const value = await api("api/fingerprint/bank/refresh", { method: "POST" }); bankUpdating = false; renderBank(value); clearNotice("bank"); }
    catch (err) { $("bank-status").dataset.state = "error"; text($("bank-status"), "参考库更新失败"); notice(err.message, "bank"); }
    finally {
      bankUpdating = false; updateSettings();
      if (restore && activeView === "fingerprint" && !$("bank-refresh").disabled) moveFocus($("bank-status"), $("bank-refresh"));
    }
  });
  $("fp-pin").addEventListener("change", async () => {
    renderSelected();
    const status = $("account-status"); status.hidden = !$("fp-pin").checked || accountsLoaded || !fingerprintAvailable;
    if (!$("fp-pin").checked || accountsLoaded || accountsLoading || !fingerprintAvailable) return;
    accountsLoading = true; text(status, "正在读取缓存账号…");
    try { cachedAccounts = (await api("api/fingerprint/accounts")).accounts; accountsLoaded = true; status.hidden = true; text(status, ""); for (const datalist of $("selected-models").querySelectorAll("datalist")) renderAccountOptions(datalist); }
    catch { status.hidden = !$("fp-pin").checked; text(status, "未获取缓存账号，可手动输入 ID"); }
    finally { accountsLoading = false; }
  });
  $("provider").addEventListener("change", () => { $("model-search").value = ""; renderModels(); renderSelected(); });
  $("model-search").addEventListener("input", renderModels);
  $("theme").addEventListener("click", () => { dark = !dark; setTheme(); rememberView({ theme: dark ? "dark" : "light" }); });
  const promptSummary = () => {
    $("prompt-summary").textContent = $("prompt").value === defaults ? "默认" : "已编辑";
    if ($("prompt").value.trim()) clearFieldError("prompt");
  };
  const togglePrompt = (expanded) => {
    $("prompt-editor").hidden = !expanded; $("edit-prompt").setAttribute("aria-expanded", String(expanded));
    $("prompt-toggle-label").textContent = "提示词";
    $("edit-prompt").setAttribute("aria-label", expanded ? "收起提示词" : "编辑提示词");
    if (expanded) $("prompt").focus();
  };
  togglePrompt(false);
  $("edit-prompt").addEventListener("click", () => togglePrompt($("prompt-editor").hidden));
  $("prompt").addEventListener("input", promptSummary);
  $("reset-prompt").addEventListener("click", () => { $("prompt").value = defaults; promptSummary(); settingsUI.changed(); });
  $("toggle-data-dir").addEventListener("click", () => {
    const expanded = $("data-dir").hidden;
    $("data-dir").hidden = !expanded; $("toggle-data-dir").setAttribute("aria-expanded", String(expanded));
    $("toggle-data-dir").setAttribute("aria-label", expanded ? "收起保存路径" : "查看保存路径");
  });
  $("open-data-dir").addEventListener("click", async () => {
    const control = $("open-data-dir"); if (!openDataDir || control.disabled) return;
    control.disabled = true; control.setAttribute("aria-busy", "true");
    const status = $("storage-status"); status.hidden = false; status.dataset.error = "false"; text(status, "正在打开文件夹…");
    try { await api("api/storage/open", { method: "POST" }); status.hidden = true; text(status, ""); }
    catch (err) { text(status, err.message); status.dataset.error = "true"; }
    finally { control.disabled = false; control.removeAttribute("aria-busy"); }
  });
  const pad = value => String(value).padStart(2, "0");
  const localDate = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const localTime = date => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  function parseLocal(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value.trim()); if (!match) return null;
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]), hour = Number(match[4]), minute = Number(match[5]);
    if (year < 1000) return null;
    const parsed = new Date(year, month - 1, day, hour, minute);
    return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day && parsed.getHours() === hour && parsed.getMinutes() === minute ? parsed : null;
  }
  let calendarDate = new Date();
  function closeCalendar(focus = false) {
    $("cleanup-calendar").hidden = true; $("choose-date").setAttribute("aria-expanded", "false");
    if (focus) $("choose-date").focus();
  }
  function positionCalendar() {
    const popup = $("cleanup-calendar"); if (popup.hidden) return;
    const edge = 12, anchor = $("cleanup-before").getBoundingClientRect(), size = popup.getBoundingClientRect();
    const height = Math.min(size.height, innerHeight - edge * 2);
    const left = Math.max(edge, Math.min(anchor.left, innerWidth - size.width - edge));
    let top = anchor.bottom + 8;
    if (top + height > innerHeight - edge) top = Math.max(edge, anchor.top - height - 8);
    Object.assign(popup.style, { left: `${left}px`, top: `${top}px`, maxHeight: `${Math.max(0, innerHeight - edge * 2)}px` });
  }
  function clearCutoffValidation() {
    const input = $("cleanup-before");
    if (input.getAttribute("aria-invalid") !== "true") return;
    input.removeAttribute("aria-invalid");
    $("cleanup-status").textContent = "";
    $("cleanup-status").dataset.error = "false";
  }
  function selectDate(date) {
    const previous = parseLocal($("cleanup-before").value), now = new Date();
    $("cleanup-before").value = `${localDate(date)} ${localTime(previous || now)}`;
    clearCutoffValidation(); closeCalendar(); $("cleanup-before").focus();
  }
  function renderCalendar() {
    const year = calendarDate.getFullYear(), month = calendarDate.getMonth(), selectedDate = parseLocal($("cleanup-before").value), today = localDate(new Date());
    text($("calendar-month"), `${year}年${month + 1}月`);
    $("calendar-prev").disabled = year <= 1000 && month === 0; $("calendar-next").disabled = year >= 9999 && month === 11;
    const days = $("calendar-days"); days.replaceChildren();
    const offset = (new Date(year, month, 1).getDay() + 6) % 7;
    for (let index = 0; index < offset; index++) days.append(node("span"));
    const focusDay = selectedDate?.getFullYear() === year && selectedDate?.getMonth() === month ? selectedDate.getDate() : 1;
    for (let day = 1; day <= new Date(year, month + 1, 0).getDate(); day++) {
      const date = new Date(year, month, day), value = localDate(date);
      const control = button(String(day), () => selectDate(date), "calendar-day"); control.dataset.date = value;
      control.dataset.today = String(value === today); control.setAttribute("aria-label", `${year}年${month + 1}月${day}日`);
      control.setAttribute("aria-pressed", String(Boolean(selectedDate && value === localDate(selectedDate)))); control.setAttribute("tabindex", day === focusDay ? "0" : "-1");
      control.addEventListener("keydown", event => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        event.preventDefault(); const next = new Date(year, month, day);
        const weekday = (next.getDay() + 6) % 7;
        const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -weekday, End: 6 - weekday }[event.key];
        next.setDate(next.getDate() + move); if (next.getFullYear() < 1000 || next.getFullYear() > 9999) return;
        if (next.getMonth() !== month || next.getFullYear() !== year) { calendarDate = new Date(next.getFullYear(), next.getMonth(), 1); renderCalendar(); }
        const target = [...$("calendar-days").children].find(element => element.dataset.date === localDate(next));
        for (const element of $("calendar-days").children) if (element.dataset.date) element.setAttribute("tabindex", element === target ? "0" : "-1");
        target?.focus();
      });
      days.append(control);
    }
    positionCalendar();
  }
  $("choose-date").addEventListener("click", () => {
    if (!$("cleanup-calendar").hidden) { closeCalendar(true); return; }
    if (cleaning) return;
    const date = parseLocal($("cleanup-before").value) || new Date(); calendarDate = new Date(date.getFullYear(), date.getMonth(), 1);
    renderCalendar(); $("cleanup-calendar").hidden = false; $("choose-date").setAttribute("aria-expanded", "true"); positionCalendar();
    [...$("calendar-days").children].find(element => element.getAttribute("tabindex") === "0")?.focus();
  });
  for (const [id, move] of [["calendar-prev", -1], ["calendar-next", 1]]) $(id).addEventListener("click", () => {
    const next = new Date(calendarDate.getFullYear(), calendarDate.getMonth() + move, 1);
    if (next.getFullYear() < 1000 || next.getFullYear() > 9999) return; calendarDate = next; renderCalendar();
  });
  $("calendar-today").addEventListener("click", () => selectDate(new Date()));
  $("calendar-close").addEventListener("click", () => closeCalendar(true));
  $("cleanup-calendar").addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); closeCalendar(true); } });
  $("cleanup-before").addEventListener("input", clearCutoffValidation);
  for (const id of ["max-tokens", "generation-timeout", "concurrency", "repeat-count"]) $(id).addEventListener("input", () => refreshNumberError(id));
  $("repeat-count").addEventListener("input", refreshSelectionError);
  for (const id of ['prompt', 'generation-timeout']) $(id).addEventListener('input', () => settingsUI.changed());
  for (const id of ["max-tokens", "concurrency"]) $(id).addEventListener("input", () => { settingsUI.changed(); updateApiHelp(); });
  for (const id of ["fp-api", "fp-tier", "fp-strict", "generation-api"]) $(id).addEventListener("change", () => { settingsUI.changed(); updateApiHelp(); });
  addEventListener("pagehide", event => {
    const completion = settingsUI.pagehide({ persisted: event.persisted, saveCheckpoint(checkpoint) {
      if (!settingsCheckpointRestored) return;
      try {
        if (checkpoint.drafts.length) sessionStorage.setItem(settingsDraftKey, JSON.stringify(checkpoint));
        else sessionStorage.removeItem(settingsDraftKey);
      } catch {}
    } });
    if (!event.persisted) Promise.resolve(completion).finally(() => settingsUI.dispose());
  });
  addEventListener("pageshow", event => settingsUI.pageshow({ persisted: event.persisted }));
  function closeOutsideCalendar(event) {
    const calendar = $("cleanup-calendar");
    if (!calendar.hidden && !calendar.contains(event.target) && !$("choose-date").contains(event.target)) closeCalendar();
  }
  addEventListener("pointerdown", closeOutsideCalendar);
  addEventListener("focusin", closeOutsideCalendar);
  addEventListener("scroll", event => { if (!$("cleanup-calendar").contains(event.target)) closeCalendar(); }, true);
  addEventListener("resize", () => closeCalendar());
  $("manage-history").addEventListener("click", () => {
    const open = $("cleanup-panel").hidden; $("cleanup-panel").hidden = !open;
    $("manage-history").setAttribute("aria-expanded", String(open));
    text($("manage-history"), open ? "关闭" : "批量清理");
    if (!open) { closeCalendar(); $("manage-history").focus(); }
  });
  function cleanupControls() {
    const busy = cleanupPaused || cleaning || deleting.size > 0;
    if (busy && [$("clear-all"), $("clear-before")].includes(document.activeElement)) $("manage-history").focus({ preventScroll: true });
    $("clear-all").disabled = $("clear-before").disabled = busy;
    $("cleanup-before").disabled = $("choose-date").disabled = cleaning;
    $("cleanup-panel").setAttribute("aria-busy", String(cleaning));
  }
  async function cleanup(mode) {
    if (cleanupPaused || cleaning || deleting.size) return;
    let before;
    if (mode === "before") {
      const parsed = parseLocal($("cleanup-before").value);
      if (!parsed) { $("cleanup-status").textContent = "请选择有效的截止时间（YYYY-MM-DD HH:mm）"; $("cleanup-status").dataset.error = "true"; $("cleanup-before").setAttribute("aria-invalid", "true"); $("cleanup-before").focus(); return; }
      clearCutoffValidation();
      before = parsed.toISOString();
    }
    const range = mode === "all" ? "" : ` ${$("cleanup-before").value} 之前`;
    const request = cleanupSnapshot({ mode, ...(before ? { before } : {}) });
    const scope = historyFiltered() ? "从全部历史中清理，不限于筛选结果。" : "";
    if (!await confirmAction(mode === "all" ? "清除全部历史" : "按时间清理", `${scope}将删除${range}已结束且未受保护的记录及生成文件；受保护记录及文件会保留。`, "确认清理")) return;
    if (protectionRemoved(request)) { text($("cleanup-status"), protectionChanged); $("cleanup-status").dataset.error = "true"; return; }
    clearCutoffValidation();
    if (batchCleanup && $("history-status").dataset.error === "false") historyNotice("");
    cleaning = true; cleanupControls(); closeCalendar(); renderHistory(); $("cleanup-status").textContent = "正在清理记录和文件…"; $("cleanup-status").dataset.error = "false";
    try {
      const outcome = await api("api/runs/cleanup", { method: "POST", body: JSON.stringify(request) });
      removeRuns(outcome.removed);
      const warning = cleanupWarnings(outcome);
      $("cleanup-status").textContent = `已清除 ${outcome.removed.length} 条记录及文件${outcome.skippedActive ? `，保留 ${outcome.skippedActive} 个未完成任务` : ""}${outcome.skippedProtected ? `，保留 ${outcome.skippedProtected} 条受保护记录` : ""}${outcome.errors.length ? `；${outcome.errors.length} 条清理失败：${outcome.errors[0].error}` : ""}${warning}`;
      $("cleanup-status").dataset.error = String(Boolean(outcome.errors.length || warning));
    } catch (err) { $("cleanup-status").textContent = err.message; $("cleanup-status").dataset.error = "true"; }
    finally { cleaning = false; cleanupControls(); renderHistory(); }
  }
  $("clear-all").addEventListener("click", () => cleanup("all"));
  $("clear-before").addEventListener("click", () => cleanup("before"));
  const catalogInterval = 5 * 60 * 1000;
  let nextCatalogRefresh = Infinity, nextBankStatus = Infinity, bankStatusLoading = false;
  function refreshCatalogIfDue() {
    if (!initialized || bootstrapping || reconnecting || document.visibilityState === 'hidden') return;
    const now = performance.now();
    if (fingerprintAvailable && !bankStatusLoading && now >= nextBankStatus) {
      nextBankStatus = now + catalogInterval; bankStatusLoading = true;
      api("api/fingerprint/bank").then(renderBank).catch(() => {}).finally(() => { bankStatusLoading = false; });
    }
    if (now >= nextCatalogRefresh) refreshCatalog(false);
  }
  function setCatalogStatus(message) {
    if (!requestControls.enabled) return;
    requestControls.catalogError(message);
    renderApiHelp();
  }
  async function refreshCatalog(manual) {
    const control = $("refresh-models"); if (control.disabled) return; control.disabled = true;
    setCatalogStatus('正在刷新模型和账号，请稍候');
    let focusTarget;
    try {
      const { models: list } = await api('api/models');
      if (!Array.isArray(list)) throw new Error('模型目录格式无效');
      if (requestControls.enabled) await accountTargets.refresh(new Map(list.map(model => [model.id, model])));
      if (JSON.stringify(list) !== JSON.stringify([...models.values()])) {
        const { modelId, catalogFocus } = document.activeElement?.dataset || {};
        updateModels(list);
        if (catalogFocus) {
          const container = $(catalogFocus === 'model' ? 'model-list' : 'selected-models');
          focusTarget = [...container.querySelectorAll('input, select, button')].find(item => item.dataset.modelId === modelId && item.dataset.catalogFocus === catalogFocus)
            || (models.size ? $('model-search') : control);
        }
      }
      setCatalogStatus('');
      if (manual) notice('');
    } catch (err) {
      setCatalogStatus('目录刷新失败，请重新刷新模型和账号。' + err.message);
      if (manual) notice(err.message);
    }
    finally { nextCatalogRefresh = performance.now() + catalogInterval; control.disabled = false; focusTarget?.focus({ preventScroll: true }); }
  }
  $("refresh-models").addEventListener("click", () => refreshCatalog(true));
  function refreshNumberError(id) {
    if ($(id).getAttribute("aria-invalid") === "true") validateNumber(id, { focus: false });
  }
  function validateNumber(id, { focus = true } = {}) {
    const control = $(id);
    try {
      if (id === 'generation-timeout') generationTimeoutFromSeconds(control.value);
      else if (id === 'repeat-count') experimentControls.capture();
      else if (!Number.isSafeInteger(nonnegativeInteger(control.value))) throw new Error(`${id === 'max-tokens' ? '输出上限' : '每批并行数'}需为非负整数，0 表示${id === 'max-tokens' ? '不设自定义输出上限' : '不设上限'}`);
    } catch (err) {
      if (focus) { $("advanced-settings").open = true; control.setAttribute("aria-invalid", "true"); error(err.message, id); control.focus(); }
      else if (formErrorSource === id) text($("form-error"), err.message);
      return false;
    }
    clearFieldError(id); return true;
  }
  $('settings-correction').addEventListener('click', () => {
    if (settingsUI.snapshot().correctionKind !== settingsKind(activeView)) return;
    expandSetup(true);
    for (const id of ['generation-timeout', 'max-tokens', 'concurrency']) {
      if (!validateNumber(id, { focus: false })) {
        $('advanced-settings').open = true;
        $(id).setAttribute('aria-invalid', 'true'); $(id).focus();
        $(id).scrollIntoView?.({ block: 'center' });
        return;
      }
    }
    if (activeView === 'current' && !$('prompt').value.trim()) {
      togglePrompt(true); $('prompt').setAttribute('aria-invalid', 'true');
      $('prompt').scrollIntoView?.({ block: 'center' });
    } else $('settings-save-status').focus();
  });
  // Magpie's sandbox blocks native submission before a form's submit event can run.
  $("generate").addEventListener("click", async () => {
    if (["history", "favorites"].includes(activeView) || $("generate").disabled) return;
    error("");
    if (!selected.size) { error("请选择至少一个模型", "model-list"); return; }
    if (executionView === "current" && !$("prompt").value.trim()) { togglePrompt(true); error("请填写测试提示词", "prompt"); $("prompt").setAttribute("aria-invalid", "true"); $('prompt').focus(); return; }
    $("prompt").removeAttribute("aria-invalid");
    for (const id of ["max-tokens", "generation-timeout", "concurrency", "repeat-count"]) {
      if (!validateNumber(id)) return;
    }
    const mode = executionView; let parameters;
    try { parameters = settingsUI.capture(settingsKind(mode)); }
    catch (err) { error(err.message); return; }
    const effortError = selectedEffortError();
    if (effortError) { error(effortError, "selected-models"); return; }
    settingsUI.flush(); creating = true; $('generate').disabled = true;
    try {
      const { effortByModel, ...captured } = parameters, experiment = experimentControls.capture();
      const targets = accountTargets.targets(selected, mode === 'fingerprint' && $('fp-pin').checked ? selectedAccounts : null);
      const body = await requestControls.submit({
        ...captured, ...experiment, ...(mode !== "current" ? { kind: mode } : {}), ...(accountTargets.supported ? { targets } : { models: [...selected].map(([id, effort]) => ({ id, effort,
          ...(mode === "fingerprint" && $("fp-pin").checked && selectedAccounts.get(id) ? { account: selectedAccounts.get(id) } : {}) })) }),
      });
      for (const run of body.runs) updateRun(run, false); renderHistory();
      showBatch(batchKey(body.runs[0]), mode); notice("");
      if (mode === "fingerprint" && body.runs[0].bank) renderBank({ state: "ready", meta: body.runs[0].bank });
    } catch (err) {
      if (requestControls.enabled && err.status === 409) await refreshCatalog(false);
      error(err.message, err.field === $("client-environment") ? "client-environment" : ""); err.field?.focus();
    }
    finally { creating = false; updateSettings(); }
  });
  const dailyCancelChanged = '每日批次已变化，本次未取消。已刷新历史，请核对后再次取消。';
  for (const view of Object.values(views).filter(view => view !== views.favorites)) $(view.cancel).addEventListener("click", async () => {
    const control = $(view.cancel); if (control.disabled || control.hidden) return;
    const batchId = view.batchId, ids = [...view.ids], daily = batchCancel && batchId?.startsWith('daily:');
    const restore = moveFocus(control, $(view.scroll)), owner = `cancel-batch:${batchId}`;
    let retryBatchId = batchId;
    setCancelling(ids, true);
    try {
      if (batchCancel && batchId) {
        const body = daily
          ? await api("api/batches/cancel", { method: "POST", body: JSON.stringify({ runIds: ids }) })
          : await api(`api/batches/${batchId}/cancel`, { method: "POST" });
        for (const run of body.runs) updateRun(run, false);
        renderHistory();
      } else for (const id of ids) if (active(runs.get(id) || {})) updateRun(await api(`api/runs/${id}/cancel`, { method: "POST" }));
      clearNotice(owner);
    } catch (err) {
      if (!daily || err.status !== 409) { notice(err.message, owner); return; }
      try {
        const known = [...runs.keys()], latest = await api('api/runs');
        const live = new Set(latest.runs.map(run => run.id));
        removeRuns(known.filter(id => !live.has(id)), false);
        for (const run of latest.runs) updateRun(run, false);
        renderHistory();
        const refreshed = ids.map(id => historyKeys.get(id)).filter(Boolean);
        retryBatchId = refreshed.includes(view.batchId) ? view.batchId : refreshed[0] || batchId;
        notice(dailyCancelChanged, `cancel-batch:${retryBatchId}`);
      } catch { notice('本次未取消，无法更新历史。请刷新页面后核对任务。', owner); }
    } finally {
      setCancelling(ids, false);
      if (restore && views[activeView] === view && view.batchId === retryBatchId && !control.hidden) moveFocus($(view.scroll), control);
    }
  });
  addEventListener("message", (event) => {
    const data = event.data;
    if (event.source === parent && data?.magpie === 1 && data.event === "action" && data.data?.id === "fingerprint") {
      const provider = data.data.provider?.id;
      if (typeof provider === "string" && [...models.values()].some(model => model.provider === provider)) {
        $("provider").value = provider; $("model-search").value = ""; renderModels();
      }
      setView("fingerprint"); return;
    }
    if (!data || data.type !== "pelican-preview") return;
    const reading = resultDetail?.preview;
    const card = reading?.id === data.id && reading.frame?.contentWindow === event.source ? reading : [...cards.values()].find(card => card.id === data.id && card.frame?.contentWindow === event.source);
    if (!card) return;
    if (data.kind === "size" && Number.isFinite(data.width) && Number.isFinite(data.height) && data.width > 0 && data.height > 0) {
      card.width = Math.ceil(data.width); card.height = Math.ceil(data.height); fitPreview(card);
    }
    if (data.kind === "error") {
      const message = `预览运行错误：${String(data.message).slice(0, 400)}`;
      if (card === reading) { card.error = message; renderResultDetail(); }
      else { card.previewError = message; renderCard(data.id, card.view); }
    }
  });
  setInterval(() => {
    expireGIFDrafts();
    refreshCatalogIfDue();
    const run = runs.get(resultDetail?.id);
    if (run && active(run) && run.startedAt) { renderStats(resultDetail, run); text(resultDetail.elapsed, `耗时 ${resultDetail.metrics[0].textContent}`); }
  }, 1000);

  async function bootstrap() {
    if (bootstrapping) return; bootstrapping = true; notice("");
    $('startup-status').hidden = false;
    $("connection").setAttribute("aria-label", "正在连接"); $("connection").title = "正在连接";
    try {
    const boot = await api("api/bootstrap"); initialized = true;
    requestControls.load(boot);
    notesAvailable = boot.notesAvailable === true; $('history-search-row').hidden = !notesAvailable; $('history-tools').hidden = !notesAvailable; accountTargets.load(boot.accountsAvailable); labTools.load(boot); $('fp-pin-row').hidden = accountTargets.supported;
    cleanupPaused = boot.cleanupPaused === true; annotationsAvailable = boot.annotationsAvailable === true; annotationsError = boot.annotationsError || "";
    defaults = boot.defaultPrompt; if (!boot.settingsCapabilities?.memory) $("prompt").value = defaults;
    settingsUI.load(boot.settings, boot.settingsCapabilities, boot.settingsError || "");
    if (boot.settingsCapabilities?.memory) {
      let checkpoint;
      try { checkpoint = JSON.parse(sessionStorage.getItem(settingsDraftKey) || "null"); } catch {}
      settingsCheckpointRestored = !checkpoint || settingsUI.restoreCheckpoint(checkpoint);
      if (settingsCheckpointRestored && !settingsUI.snapshot().dirty.length) {
        try { sessionStorage.removeItem(settingsDraftKey); } catch {}
      }
    }
    $("data-dir").textContent = boot.dataDir; $("version").textContent = boot.version; changelog.setVersion(boot.version);
    text($("plugin-dir"), boot.pluginDir || ""); $("plugin-location").hidden = !boot.pluginDir;
    promptSummary();
    retentionNote(boot.retentionDays);
    const startupCleanupFailures = (boot.recovery?.cleanupErrors?.length || 0) + Number(Boolean(boot.recovery?.bankCleanupError));
    const startupCleanupNotices = [cleanupPaused ? boot.settingsError || boot.annotationsError || "本地配置恢复失败，清理已暂停" : "",
      boot.recovery?.deletionCleanupWarning ? "部分清理凭据已保留。请备份并核对保存目录，勿手动删除不明文件。" : "",
      startupCleanupFailures ? `启动清理有 ${startupCleanupFailures} 项未完成。请检查保存目录权限与剩余空间，备份后重启插件核对。` : ""].filter(Boolean);
    if (startupCleanupNotices.length) historyNotice(startupCleanupNotices.join(" "), true);
    const now = new Date(); $("cleanup-before").value = `${localDate(now)} ${localTime(now)}`; clearCutoffValidation();
    $("cleanup-panel").hidden = true;
    text($("manage-history"), "批量清理"); closeCalendar(); cleanupControls();
    batchCleanup = boot.batchCleanup === true;
    favoritesAvailable = boot.favoritesAvailable === true; candyAvailable = boot.candyAvailable === true;
    text($("candy-prompt"), boot.candyPrompt || "重新开启插件后加载题面"); text($("candy-version"), `可选形状版 · ${boot.candyVersion || "v1"}`);
    experimentControls.load(boot);
    fingerprintAvailable = boot.fingerprintAvailable === true; batchCancel = boot.batchCancel === true; batchExport = boot.batchExport === true; retestAvailable = boot.retestAvailable === true;
    renderBank(boot.bankStatus); nextBankStatus = performance.now() + 30000; updateSettings();
    openDataDir = boot.openDataDir === true; $("open-data-dir").disabled = !openDataDir;
    $("open-data-dir").title = openDataDir ? `打开保存文件夹：${boot.dataDir}` : "重新开启插件后可打开保存文件夹";
    $("toggle-data-dir").title = boot.dataDir; $("data-dir").hidden = true;
    if (!batchCleanup && !startupCleanupNotices.length) historyNotice("单批删除需要重新开启插件；当前仍可查看历史和使用批量清理。");
    historyTimeZone = boot.historyTimeZone;
    updateModels(boot.models); nextCatalogRefresh = performance.now() + catalogInterval; for (const run of boot.runs) { indexRun(run); runtimeClock.observe(run); }
    applyAnnotationProjection(boot.annotations); renderHistory(); favoritesUI.init(boot);
    const startupErrors = [boot.error, boot.favoritesError ? `${boot.favoritesError}。自动测试已停用，原配置已保留；历史和手动测试仍可使用。恢复配置后请重新开启插件。` : "",
      boot.recovery?.unreadable ? `${boot.recovery.unreadable} 份历史无法读取，已跳过，原文件保留。请检查保存目录中的运行记录。` : "",
      boot.recovery?.repairWarnings ? `${boot.recovery.repairWarnings} 份历史的启动恢复未能写入磁盘，已有输出仍可读取。请检查保存目录权限与剩余空间后重新开启插件。` : ""].filter(Boolean);
    if (startupErrors.length) notice(startupErrors.join("；"));
    for (const [name, kind, param] of [["current", "pelican", "run"], ["fingerprint", "fingerprint", "fingerprint"], ["candy", "candy", "candy"]]) {
      const pinned = runs.get(query.get(param)), matches = run => run.source !== "automatic" && (run.kind || "pelican") === kind;
      const run = pinned && matches(pinned) ? pinned : boot.runs.find(matches); if (run) showBatch(batchKey(run), name);
    }
    if (["fingerprint", "candy"].includes(query.get("mode"))) setView(query.get("mode"));
    if (tabViews.includes(query.get("view"))) setView(query.get("view"));
    const historyRun = query.get("history"), historyId = historyKeys.get(historyRun);
    if (historyId) { showBatch(historyId, "history"); dailyPreview?.revealRun?.(historyRun); }
    events(boot.historySnapshot);
    } catch (err) {
      const webFailure = !initialized && query.get('web') === '1' && (err.invalidResponse || [401, 403].includes(err.status) || ['TypeError', 'SyntaxError'].includes(err.name));
      const status = err.status ? `（HTTP ${err.status}）` : '';
      notice(webFailure ? `无法读取 api/bootstrap${status}。请检查 Magpie 网页连接和反向代理是否拦截了插件请求，然后重试。` : err.message);
      initialized = false; updateSettings(); $("connection").setAttribute("aria-label", "连接失败"); $("connection").title = "连接失败";
      if (!reconnecting) $("notice").append(button("重试连接", bootstrap, "quiet retry-connection"));
    } finally { $('startup-status').hidden = true; bootstrapping = false; }
  }
  bootstrap();
})();
