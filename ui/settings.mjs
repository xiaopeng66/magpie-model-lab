import { generationTimeout, generationTimeoutFromSeconds, nonnegativeInteger, normalizeParameters, parameterDefaults } from "../lib/test-parameters.mjs";
import { KEEPALIVE_BYTES } from '../lib/request-limits.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = value => structuredClone(value);
const kinds = ["pelican", "candy", "fingerprint"];
const modeNames = { pelican: "鹈鹕动画", candy: "糖果测试", fingerprint: "模型指纹" };
const failureReason = (error, fallback) => (error.message || fallback).replace(/[。；]+$/, "").replace(/[，。；]请稍后重试$/, "");
export function createSettingsUI({ api, defaultPrompt = "", readFields, writeFields, setSaveStatus = () => {}, onStateChange = () => {}, timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) } }) {
  let kind = "pelican", revision = 0, presetGeneration = 0, debounce, job = null, failedJob = null, pendingCommand = null, retrying = null, stopped = false, disposed = false, pageClosing = false, state = "saved", message = "", recoveryError = "";
  let capabilities = { memory: false }, server = { manual: Object.fromEntries(kinds.map(k => [k, parameterDefaults(k, defaultPrompt)])), retention: { days: 7 }, progressNotice: { enabled: true }, presets: [], presetCatalog: [] };
  const drafts = new Map(), dirty = new Map();
  let conflict = null, correctionKind = null, deferredRevision = null, checkingDeferred = null, notificationRead = null;
  const resubmitOnly = () => state === "failed" && failedJob?.outcome === "rejected" && !failedJob.kind && !failedJob.patch.retention && !dirty.size;
  const status = (next, detail = "", { correction = null } = {}) => {
    if (next === "failed" || next === "conflict") cancelPending("前一项设置尚未保存，排队的操作已取消，请核对后重新提交");
    correctionKind = correction;
    state = next; message = detail; setSaveStatus({ state, message, revision, kind }); onStateChange(snapshot());
  };
  const snapshot = () => ({ ...clone(server), revision, capabilities: { ...capabilities }, dirty: [...dirty.keys()], state, message, recoveryError, resubmitOnly: resubmitOnly(), delayed: Boolean(job?.delayed), checkingConflict: Boolean(conflict?.checking),
    needsCorrection: Boolean(correctionKind), correctionKind,
    pendingNotice: pendingCommand?.patch.progressNotice?.enabled ?? (!job?.confirmed && !job?.outcome ? job?.patch.progressNotice?.enabled : undefined) });
  const bounded = async (path, options, milliseconds, controller = new AbortController()) => {
    if (capabilities.clientPresets && ['api/settings', 'api/settings/save'].includes(path)) path += '?parameterVersion=2';
    let timer, rejectAbort;
    const abandon = new Promise((_, reject) => {
      rejectAbort = () => reject(Object.assign(new Error("设置请求已放弃，需读取服务器状态确认"), { abandoned: true }));
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
      timer = timers.setTimeout(() => { controller.abort(); }, milliseconds);
    });
    try { return await Promise.race([Promise.resolve().then(() => api(path, { ...options, signal: controller.signal })), abandon]); }
    finally { timers.clearTimeout(timer); controller.signal.removeEventListener("abort", rejectAbort); }
  };
  function requireGroup(mode, parameters) {
    if (!parameters || Object.keys(parameterDefaults(mode, defaultPrompt)).some(key => key !== "api" && !Object.hasOwn(parameters, key))) throw new Error("参数组不完整");
  }
  function checkedSettings(value, requiredMode) {
    if (!Number.isSafeInteger(value?.revision) || value.revision < 0) throw new Error("服务器设置版本无效");
    const days = value.retention?.days;
    if (value.retention !== undefined && days !== null && (!Number.isInteger(days) || days < 1 || days > 36500)) throw new Error("服务器保留天数无效");
    if (value.progressNotice !== undefined && typeof value.progressNotice?.enabled !== "boolean") throw new Error("服务器提醒开关无效");
    for (const key of ["presets", "presetCatalog"]) {
      if (value[key] === undefined) continue;
      if (!Array.isArray(value[key]) || value[key].some(item => !item || typeof item.id !== "string" || typeof item.name !== "string" || !kinds.includes(item.kind))) throw new Error("服务器方案列表无效");
    }
    for (const mode of kinds) {
      const parameters = value.manual?.[mode];
      if (parameters === undefined && mode !== requiredMode) continue;
      requireGroup(mode, parameters);
      try { generationTimeout(parameters.timeoutMs); }
      catch { throw new Error("服务器返回的生成超时无效（页面按秒填写）"); }
      const validated = normalizeParameters(mode, parameters, { defaultPrompt });
      if (mode === requiredMode) value = { ...value, manual: { ...value.manual, [mode]: validated } };
    }
    return value;
  }
  function applyServer(value) {
    if (!value || value.revision < revision) return;
    revision = value.revision;
    if (deferredRevision !== null && revision >= deferredRevision) deferredRevision = null;
    for (const key of ["retention", "progressNotice", "presets", "presetCatalog", 'queue']) if (value[key] !== undefined) server[key] = clone(value[key]);
    if (value.presets) server.presetCatalog = value.presets.map(({ id, name, kind, createdAt, updatedAt }) => ({ id, name, kind, createdAt, updatedAt }));
    for (const k of kinds) if (value.manual?.[k]) {
      server.manual[k] = clone(value.manual[k]);
      if (!dirty.has(k)) drafts.set(k, clone(value.manual[k]));
    }
    if (capabilities.memory && !dirty.has(kind)) writeFields(clone(drafts.get(kind) || server.manual[kind]), kind, { preserveSelection: true });
    onStateChange(snapshot());
  }
  function record() {
    if (!capabilities.memory || disposed) return;
    const value = clone(readFields(kind)); if (same(value, drafts.get(kind))) return; drafts.set(kind, value);
    const wasResubmitOnly = resubmitOnly(), unknown = failedJob?.kind === kind && failedJob.outcome === "unknown";
    if (same(value, server.manual[kind]) && !job && !unknown) dirty.delete(kind);
    else dirty.set(kind, { base: dirty.get(kind)?.base ?? server.manual[kind] });
    if (wasResubmitOnly !== resubmitOnly()) onStateChange(snapshot());
  }
  function showConflict(mode, reason = "服务器参数已变化", action = "本次选择只影响此模式") {
    stopped = true; conflict = { mode, value: server.manual[mode] };
    status("conflict", `「${modeNames[mode]}」${reason}。草稿已保留，${action}。`);
  }
  function checkDrafts() {
    for (const [mode, edit] of dirty) {
      if (same(server.manual[mode], drafts.get(mode))) dirty.delete(mode);
      else if (!same(server.manual[mode], edit.base)) {
        showConflict(mode); return false;
      }
    }
    return true;
  }
  function confirmSave(current) {
    current.confirmed = true;
    current.onConfirmed?.();
    const edit = dirty.get(current.kind);
    if (!edit) return;
    if (edit === current.edit) dirty.delete(current.kind);
    else edit.base = current.value;
  }
  function acknowledge(current, result) {
    const changed = result?.changed === undefined ? {} : result.changed;
    if (!Number.isSafeInteger(result?.revision) || result.revision !== current.expectedRevision + 1 || result.revision < revision || result.recoveryError ||
        !changed || typeof changed !== 'object' || Array.isArray(changed)) throw new Error('保存结果未确认');
    for (const [group, value] of Object.entries(changed)) {
      if (group === 'presetCatalog' && (current.patch.presetUpsert || current.patch.presetDelete)) continue;
      if (!Object.hasOwn(current.patch, group) || !same(current.patch[group], value)) throw new Error('保存结果与提交内容不符');
    }
    for (const group of ['retention', 'progressNotice', 'queue']) {
      if (current.patch[group] && !Object.hasOwn(changed, group)) throw new Error('保存结果缺少已提交的设置');
    }
    checkedSettings({ ...changed, revision: result.revision });
    if (current.patch.presetUpsert) {
      const preset = result.preset, requested = current.patch.presetUpsert;
      if (!preset?.id || typeof preset.id !== 'string' || preset.kind !== requested.kind ||
          commandState(current, { revision: result.revision, presets: [preset] }) !== 'applied') throw new Error('保存的方案与提交内容不符');
    } else if (result.preset) throw new Error('保存结果包含未提交的方案');
    confirmSave(current);
    revision = result.revision;
    if (current.kind) server.manual[current.kind] = clone(current.value);
    applyServer({ revision, ...changed });
    if (result.preset) server.presets = [...server.presets.filter(p => p.id !== result.preset.id), clone(result.preset)];
    if (current.patch?.presetDelete) server.presets = server.presets.filter(p => p.id !== current.patch.presetDelete.id);
    if (result.preset || current.patch?.presetDelete) {
      server.presetCatalog = server.presets.map(({ id, name, kind, createdAt, updatedAt }) => ({ id, name, kind, createdAt, updatedAt }));
      onStateChange(snapshot());
    }
  }
  function cancelPending(reason) {
    if (!pendingCommand) return;
    pendingCommand.settleFeedback({ state: "failed", revision, message: reason });
    pendingCommand = null;
  }
  function commandState(current, remote, submitted = true) {
    if (submitted && remote.revision === current.expectedRevision) return "unchanged";
    if (current.kind) {
      const value = remote.manual[current.kind];
      if (same(value, current.value)) return "applied";
      return same(value, current.base) ? "unchanged" : "conflict";
    }
    const patch = current.patch;
    const wanted = patch.presetUpsert || patch.presetDelete;
    if (wanted) {
      if (!Array.isArray(remote.presets)) throw new Error("未能读取完整方案，请重试核对");
      const matches = preset => wanted.id ? preset.id === wanted.id : preset.kind === wanted.kind && preset.name === wanted.name.trim();
      const found = remote.presets.find(matches), old = current.base.presets.find(matches);
      if (!submitted) return same(found, old) ? "unchanged" : "conflict";
      if (patch.presetDelete) return !found ? "applied" : same(found, old) ? "unchanged" : "conflict";
      const expected = { ...wanted.parameters };
      if (expected.clientMode === null) delete expected.clientMode;
      else if (old?.parameters.clientMode && !Object.hasOwn(expected, 'clientMode')) expected.clientMode = old.parameters.clientMode;
      if (found && found.name === wanted.name.trim() && same(found.parameters, expected)) return "applied";
      return same(found, old) ? "unchanged" : "conflict";
    }
    const groups = Object.keys(patch);
    if (submitted && groups.every(group => same(remote[group], patch[group]))) return "applied";
    return groups.every(group => same(remote[group], current.base[group])) ? "unchanged" : "conflict";
  }
  function draftParameters(mode, fields) {
    if (typeof fields.timeoutMs === "string") generationTimeoutFromSeconds(fields.timeoutMs);
    return normalizeParameters(mode, fields, { defaultPrompt });
  }
  function restoreDraft(mode, input) {
    requireGroup(mode, input);
    const fields = clone(input), unfinished = {};
    const defer = key => {
      const raw = fields[key];
      unfinished[key] = key !== "prompt" && typeof raw === "string" && raw.length > 128 ? "" : raw ?? "";
      fields[key] = server.manual[mode][key];
    };
    for (const key of ["maxTokens", "timeoutMs", "concurrency"]) {
      const raw = fields[key];
      if (raw === null || raw === "" || Number.isFinite(raw) && (!Number.isSafeInteger(raw) || raw < 0)) defer(key);
      else if (typeof raw === "string" && Number.isFinite(Number(raw))) {
        if (key === "timeoutMs") {
          try { generationTimeoutFromSeconds(raw); } catch { defer(key); }
        } else if (!Number.isSafeInteger(nonnegativeInteger(raw))) defer(key);
      }
    }
    if (mode === "pelican" && typeof fields.prompt === "string" && fields.prompt.length <= 12000 && !fields.prompt.trim()) defer("prompt");
    return { ...normalizeParameters(mode, fields, { defaultPrompt }), ...unfinished };
  }
  function manualJob(mode) {
    const value = draftParameters(mode, drafts.get(mode));
    const patch = { manual: { [mode]: value } };
    return { kind: mode, value, edit: dirty.get(mode), base: clone(server.manual[mode]), patch };
  }
  async function reconcile(current, explicit = false) {
    const loaded = await bounded("api/settings", {}, 5000);
    if (disposed || current !== job && current !== failedJob) return null;
    if (loaded.recoveryError) throw new Error(loaded.recoveryError);
    const remote = checkedSettings(loaded.settings, current.kind);
    if (remote.revision < revision) throw new Error("设置已变化，请重新核对");
    const disposition = commandState(current, remote);
    applyServer(remote);
    if (disposition === "applied") {
      confirmSave(current);
      return true;
    }
    if (disposition === "unchanged" && !current.patch.retention && (!current.retried || explicit && current.kind)) {
      if (current.kind && current.edit !== dirty.get(current.kind)) {
        if (revision > current.expectedRevision) return true;
        try { Object.assign(current, manualJob(current.kind)); }
        catch (error) { throw new Error(`请修改「${modeNames[current.kind]}」参数：${error.message}；上次保存未确认`); }
      }
      current.retried = true; current.expectedRevision = revision; return false;
    }
    failedJob = current; stopped = true;
    if (current.patch.retention && remote.revision > current.expectedRevision) {
      current.outcome = "rejected"; status("failed", "服务器设置已变化，当前保留策略与提交值不同，请重新预览后保存");
    } else if (!current.kind && (disposition === "conflict" || remote.revision > current.expectedRevision)) {
      current.outcome = "rejected"; status("failed", "设置已被其他页面修改，本次未保存；请回到原设置核对后重新提交");
    } else if (disposition === "conflict") {
      current.outcome = "conflict"; showConflict(current.kind);
    } else { current.outcome = "unknown"; status("failed", "原操作尚未确认，已停止自动重发；请稍后重试或刷新核对服务器状态"); }
    return null;
  }
  async function execute(current) {
    let deferred = false;
    const pendingTimer = timers.setTimeout(() => { if (job === current) { current.delayed = true; status("pending", "保存尚未确认，生成可继续；草稿已保留"); } }, 5000);
    try {
      for (;;) {
        let received = false;
        try {
          const body = JSON.stringify({ expectedRevision: current.expectedRevision, patch: current.patch, ...(current.previewToken ? { previewToken: current.previewToken } : {}) });
          if (current.keepalive && new TextEncoder().encode(body).byteLength > KEEPALIVE_BYTES) {
            if (!current.kind) throw Object.assign(new Error('设置超过离页保存上限 64 KiB'), { status: 413 });
            deferred = true;
            status('pending', '草稿超过离页保存上限，页面恢复后再保存');
            return;
          }
          const result = await bounded("api/settings/save", { method: "POST", body, ...(current.keepalive ? { keepalive: true } : {}) }, 10000, current.controller = new AbortController());
          if (disposed) return;
          received = true;
          acknowledge(current, result);
          failedJob = null; break;
        } catch (error) {
          if (disposed) return;
          if (!received && ([400, 404, 413, 503].includes(error.status) || current.patch.retention && error.status === 409)) { current.outcome = "rejected"; throw error; }
          const reconciled = await reconcile(current);
          if (reconciled === null) return;
          if (reconciled) { failedJob = null; break; }
        }
      }
      if (!disposed) {
        if (dirty.size || pendingCommand) status("pending", pendingCommand ? "正在保存排队的设置…" : "正在保存最新草稿…");
        else status("saved", "参数已保存到本地");
      }
    } catch (error) {
      if (disposed) return;
      failedJob = current; current.outcome ||= "unknown"; stopped = true;
      let help = "草稿已保留，点击重试先核对服务器状态";
      if (current.outcome === "rejected") {
        help = "本次未保存，请修改后重新提交";
        if (error.status === 503) help = current.kind ? "本次未保存，可稍后点击“重试保存”" : "本次未保存，请稍后回到原设置重新提交";
        if (current.patch.retention) help = error.message.includes("请重新预览") ? "本次未保存" : "本次未保存，请重新预览后再提交";
      }
      status("failed", `${failureReason(error, "设置保存出错")}；${help}`);
    } finally {
      timers.clearTimeout(pendingTimer);
      if (job === current) job = null;
      current.settleFeedback?.(current.confirmed ? { state: "saved", revision, message: "本组设置已保存到本地" }
        : { state: "failed", revision, message: disposed ? "页面已关闭，保存结果尚未确认" : message });
      if (!deferred && !stopped && !disposed) pump({ keepalive: pageClosing });
    }
  }
  function showCorrection(mode, error) {
    status('failed', `请修改「${modeNames[mode]}」参数：${error.message}`, { correction: mode });
  }
  async function refreshDeferred() {
    status('pending', '正在核对其他页面更新的设置…');
    const expected = deferredRevision;
    try {
      const loaded = await (notificationRead ?? bounded('api/settings', {}, 5000));
      if (disposed || deferredRevision === null) return;
      if (loaded.recoveryError) throw Error(loaded.recoveryError);
      const remote = checkedSettings(loaded.settings, kind);
      if (remote.revision < expected) throw Error('服务器设置尚未同步，请重试核对');
      if (remote.revision >= deferredRevision) applyServer(remote);
    } catch (error) {
      if (!disposed && deferredRevision === expected) {
        stopped = true; status('failed', `${error.message}；请重试核对设置`);
      }
    } finally {
      checkingDeferred = null;
      if (!stopped && !disposed) pump();
    }
  }
  function pump({ keepalive = false } = {}) {
    if (job || checkingDeferred || stopped || disposed || recoveryError || !checkDrafts()) return;
    if (pendingCommand && commandState(pendingCommand, server, false) === "conflict") cancelPending("排队期间设置已变化，操作未提交，请核对后再试");
    let current = pendingCommand;
    if (current) pendingCommand = null;
    else {
      let correction;
      for (const mode of dirty.keys()) {
        try { current = manualJob(mode); break; }
        catch (error) {
          if (!correction || mode === kind) correction = { mode, error };
        }
      }
      if (!current) {
        if (correction) return showCorrection(correction.mode, correction.error);
        if (deferredRevision !== null) { checkingDeferred = refreshDeferred(); return; }
        if (state !== "saved") status("saved", "当前参数与本地设置一致");
        return;
      }
    }
    current.expectedRevision = revision; current.keepalive = keepalive || pageClosing; job = current; status("pending", "正在保存到本地…"); current.promise = execute(current);
  }
  async function waitFeedback(current = job || (checkingDeferred && { promise: checkingDeferred }), feedback) {
    if (!current) return { state, revision, message };
    let timer;
    try {
      const result = await Promise.race([feedback ?? current.promise, new Promise(resolve => { timer = timers.setTimeout(resolve, 5000); })]);
      if (result) return result;
      if (feedback) return { state: "pending", revision, message: "本次保存尚未确认，请稍后核对" };
    }
    finally { timers.clearTimeout(timer); }
    return { state, revision, message };
  }
  async function retrySave(preview) {
    const current = failedJob;
    try {
      if (current && current.outcome !== "rejected") {
        const reconciled = await reconcile(current, true);
        if (reconciled === null && current.outcome !== "rejected") return { state, revision, message };
        if (reconciled === false) {
          failedJob = null; stopped = false; current.outcome = undefined; current.delayed = false; job = current; status("pending", "核对后重试保存…"); current.promise = execute(current); return waitFeedback();
        }
      } else {
        const loaded = await bounded("api/settings", {}, 5000);
        if (disposed || job || failedJob !== current) return { state, revision, message };
        if (loaded.recoveryError) throw new Error(loaded.recoveryError);
        if (loaded.settings.revision < revision) throw new Error("设置已变化，请重新核对");
        applyServer(checkedSettings(loaded.settings));
      }
      if (!checkDrafts()) return { state, revision, message };
      if (resubmitOnly() && !preview) { status("failed", "原操作已被拒绝，本次未保存；请回到原设置检查后重新提交"); return { state, revision, message }; }
      failedJob = null; stopped = false;
      if (current?.outcome === "rejected" && !current.kind && !dirty.size) status("saved", current.patch.retention
        ? "已核对服务器设置，当前保留策略与草稿可能不同，请重新预览后保存"
        : "已核对服务器设置，原操作未保存，如有需要请回到原设置重新提交");
      else pump();
      return waitFeedback();
    } catch (error) {
      if (!disposed && !job && failedJob === current) {
        stopped = true;
        const help = preview ? "请稍后重新预览" : "请稍后重试核对";
        const reason = failureReason(error, "核对设置失败");
        status("failed", `${reason}；${dirty.size ? "草稿已保留，" : ""}${help}`);
      }
      return { state, revision, message };
    }
  }
  return {
    load(value, enabled = {}, error = "") {
      presetGeneration++;
      capabilities = { ...enabled }; recoveryError = error; if (value) applyServer(value);
      if (recoveryError) { stopped = true; status("failed", `${recoveryError}；手动测试使用明确的默认值或当前草稿`); }
    },
    switchKind(next) {
      if (next === kind) return;
      presetGeneration++; record(); kind = next;
      if (capabilities.memory) writeFields(clone(drafts.get(kind) || server.manual[kind]), kind);
      if (correctionKind && dirty.has(kind)) {
        try { manualJob(kind); } catch (error) { showCorrection(kind, error); }
      }
    },
    changed() { presetGeneration++; record(); timers.clearTimeout(debounce); if (!stopped && !disposed) debounce = timers.setTimeout(pump, 600); },
    cancelPreset() { presetGeneration++; },
    capture(k = kind) { if (k === kind && capabilities.memory) record(); return draftParameters(k, k === kind ? readFields(k) : drafts.get(k) || server.manual[k]); },
    async flush({ keepalive = false, retentionPreview = false, configPreview = false } = {}) {
      timers.clearTimeout(debounce); debounce = undefined;
      if ((retentionPreview || configPreview) && state === "failed" && failedJob?.outcome === "rejected" && !failedJob.kind) return this.retry({ preview: true });
      pump({ keepalive }); return waitFeedback();
    },
    checkpoint() {
      record();
      return { version: 1, drafts: [...dirty].map(([mode, edit]) => ({ kind: mode, base: clone(edit.base), value: clone(drafts.get(mode)) })) };
    },
    restoreCheckpoint(checkpoint) {
      if (!capabilities.memory || checkpoint?.version !== 1 || !Array.isArray(checkpoint.drafts)) return false;
      for (const item of checkpoint.drafts.slice(0, kinds.length)) {
        if (!kinds.includes(item?.kind) || !item.base || !item.value) continue;
        let value;
        try { value = restoreDraft(item.kind, item.value); }
        catch { continue; }
        const current = server.manual[item.kind];
        if (same(current, value)) { drafts.set(item.kind, clone(current)); dirty.delete(item.kind); continue; }
        drafts.set(item.kind, value); dirty.set(item.kind, { base: clone(item.base) });
      }
      if (!dirty.size) return true;
      if (dirty.has(kind)) writeFields(clone(drafts.get(kind)), kind);
      if (checkDrafts()) { status("pending", "已恢复未保存草稿，正在核对后保存…"); pump(); }
      return true;
    },
    pagehide({ persisted = false, saveCheckpoint = () => {} } = {}) {
      record();
      if (!persisted) {
        try { saveCheckpoint(this.checkpoint()); } catch {}
      }
      pageClosing = true;
      timers.clearTimeout(debounce); debounce = undefined;
      if (!job) pump({ keepalive: true });
      return job?.promise;
    },
    pageshow({ persisted = false } = {}) {
      if (!persisted) return;
      pageClosing = false;
      if (job) job.keepalive = false;
      record();
      if (!job && !stopped && dirty.size) pump();
    },
    snapshot,
    async refresh() {
      presetGeneration++;
      const loaded = await bounded("api/settings", {}, 5000); if (loaded.recoveryError) throw new Error(loaded.recoveryError);
      applyServer(checkedSettings(loaded.settings)); return snapshot();
    },
    async invalidate(nextRevision) {
      if (disposed) return;
      if (conflict?.checking) conflict.invalidated = true;
      if (Number.isSafeInteger(nextRevision) && nextRevision <= revision) return;
      deferredRevision = Math.max(deferredRevision ?? revision, Number.isSafeInteger(nextRevision) ? nextRevision : revision);
      notificationRead = null;
      if (stopped || correctionKind || checkingDeferred) return;
      if (dirty.size || job) { status("pending", "其他页面更新了设置；当前草稿已保留，保存时会核对冲突"); return; }
      const request = notificationRead = bounded('api/settings', {}, 5000);
      const current = () => request === notificationRead && deferredRevision !== null && !disposed && !stopped &&
        !correctionKind && !checkingDeferred && !dirty.size && !job && !retrying;
      presetGeneration++;
      try {
        const loaded = await request;
        if (!current()) return;
        if (loaded.recoveryError) throw Error(loaded.recoveryError);
        const remote = checkedSettings(loaded.settings);
        if (remote.revision < deferredRevision) throw Error('服务器设置尚未同步，请重试核对');
        applyServer(remote);
      } catch (error) {
        if (current()) status('failed', error.message);
      } finally {
        if (notificationRead === request) notificationRead = null;
      }
    },
    async retry({ preview = false } = {}) {
      if (job || disposed || recoveryError || state === "conflict") return { state, revision, message };
      retrying ||= retrySave(preview).finally(() => { retrying = null; });
      return retrying;
    },
    async resolveConflict(source) {
      if (disposed || job || !["local", "server"].includes(source) || state !== "conflict" || !conflict || conflict.checking) return;
      presetGeneration++;
      const choice = conflict, mode = choice.mode, edit = dirty.get(mode);
      if (source === "server") {
        choice.checking = true;
        status("conflict", `正在核对「${modeNames[mode]}」最新服务器参数…`);
        try {
          const loaded = await bounded("api/settings", {}, 5000);
          if (disposed || conflict !== choice) return;
          if (loaded.recoveryError) throw new Error(loaded.recoveryError);
          const remote = loaded.settings;
          if (choice.invalidated || !Number.isSafeInteger(remote?.revision) || remote.revision < revision) return showConflict(mode, "服务器参数需再次核对");
          if (dirty.get(mode) !== edit) return showConflict(mode, "本地输入已变化，未采用服务器参数");
          const validated = checkedSettings(remote, mode);
          dirty.delete(mode);
          applyServer(validated);
        } catch (error) {
          if (!disposed && conflict === choice) showConflict(mode, failureReason(error, "服务器参数读取失败"), "请重新选择参数来源");
          return;
        }
      } else if (edit) {
        if (!same(choice.value, server.manual[mode])) return showConflict(mode, "服务器参数再次变化");
        edit.base = server.manual[mode];
      }
      conflict = null; failedJob = null;
      stopped = false; pump();
    },
    async savePatch(patch, { previewToken, previewRevision, onConfirmed } = {}) {
      if (previewRevision !== undefined && (job || deferredRevision !== null || revision !== previewRevision)) return { state: "failed", message: "设置已变化，请重新预览" };
      if (retrying || state === "conflict") return { state: "failed", message: "请先核对当前设置" };
      if (failedJob?.outcome === "rejected" && !job) { failedJob = null; stopped = false; }
      if (disposed || pendingCommand || job && !job.kind || stopped || recoveryError || !job && !checkDrafts()) return { state: "failed", message: "请先完成或重试当前设置保存" };
      const command = pendingCommand = { patch: clone(patch), base: clone(server), previewToken, onConfirmed };
      const feedback = new Promise(resolve => { command.settleFeedback = resolve; }); pump();
      return previewRevision === undefined ? waitFeedback(command, feedback) : feedback;
    },
    async loadPreset(id, { isCurrent = () => true } = {}) {
      const request = ++presetGeneration;
      if (!id) return null;
      if (!capabilities.presets) throw new Error("当前后端未开放参数预设");
      const requestedKind = kind, fields = clone(readFields(kind));
      const current = () => !disposed && request === presetGeneration && kind === requestedKind && isCurrent() && same(fields, readFields(kind));
      let loaded;
      try { loaded = await bounded("api/settings", {}, 5000); }
      catch (error) { if (!current()) return null; throw error; }
      if (!current()) return null;
      if (loaded.recoveryError) throw new Error(loaded.recoveryError);
      if (loaded.settings.revision < revision) return null;
      const preset = loaded.settings.presets?.find(p => p.id === id);
      if (!preset || preset.kind !== requestedKind) throw new Error("预设已删除或不属于当前测试模式，当前输入已保留");
      const value = normalizeParameters(requestedKind, clone(preset.parameters), { defaultPrompt, preset: capabilities.clientPresets === true });
      checkedSettings(loaded.settings);
      record(); applyServer(loaded.settings); writeFields(clone(value), kind); record();
      timers.clearTimeout(debounce); if (!stopped) debounce = timers.setTimeout(pump, 600);
      return clone(value);
    },
    read(path, options = {}) { return bounded(path, options, 5000); },
    dispose() { presetGeneration++; disposed = true; pageClosing = false; timers.clearTimeout(debounce); cancelPending("页面已关闭，排队操作已取消"); job?.controller?.abort(); },
  };
}
