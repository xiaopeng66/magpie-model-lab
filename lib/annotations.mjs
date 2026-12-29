import { StateFile } from './state-file.mjs';
import { invalid, safeError } from './gateway.mjs';
import { UUID } from './store.mjs';
import { randomUUID } from 'node:crypto';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const revision = value => Number.isSafeInteger(value) && value >= 0;
const meaningful = value => value && (value.protected || value.restoreProtection || value.note);
// Read old protection safely; explicit protection changes use the ordinary switch.
const visibleAnnotation = annotation => { const { restoreProtection, tags, ...value } = structuredClone(annotation); value.protected ||= restoreProtection === true; return value; };
function validateText(value) {
  if (value.note != null && (typeof value.note !== 'string' || [...value.note].length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value.note))) throw invalid('备注最多 2000 字，需为普通文本');
}
export function validateAnnotations(value) {
  if (!object(value) || ![1, 2, 3, 4].includes(value.schema) || !revision(value.revision) || Object.keys(value).some(key => !['schema', 'revision', 'byRunId', ...(value.schema >= 3 ? ['pendingDeletes'] : [])].includes(key)) || !object(value.byRunId) || value.schema >= 3 && !object(value.pendingDeletes) || value.schema < 3 && Object.hasOwn(value, 'pendingDeletes')) throw invalid('不支持的记录注释格式');
  if (value.schema === 3 && Object.entries(value.pendingDeletes).some(([id, pending]) => !UUID.test(id) || pending !== true) || value.schema === 4 && Object.entries(value.pendingDeletes).some(([id, pending]) => !UUID.test(id) || !object(pending) || !UUID.test(pending.token || '') || Object.keys(pending).some(key => key !== 'token'))) throw invalid('记录清理意图无效');
  for (const [id, annotation] of Object.entries(value.byRunId)) {
    if (!UUID.test(id) || !object(annotation) || typeof annotation.updatedAt !== 'string' || !Number.isFinite(Date.parse(annotation.updatedAt))) throw invalid('记录注释索引无效');
    if (value.schema === 1) { if (annotation.protected !== true || Object.keys(annotation).some(key => !['protected', 'updatedAt'].includes(key))) throw invalid('记录保护索引无效'); }
    else {
      if (typeof annotation.protected !== 'boolean' || !revision(annotation.revision) || Object.hasOwn(annotation, 'restoreProtection') && typeof annotation.restoreProtection !== 'boolean' || Object.keys(annotation).some(key => !['protected', 'note', 'tags', 'restoreProtection', 'revision', 'updatedAt'].includes(key))) throw invalid('记录注释字段无效');
      validateText(annotation);
      // RYP: legacy tags are read-only compatibility; views and new writes omit them.
      if (annotation.tags != null && (!Array.isArray(annotation.tags) || annotation.tags.length > 10 || new Set(annotation.tags).size !== annotation.tags.length || annotation.tags.some(tag => typeof tag !== 'string' || !tag.trim() || [...tag].length > 20 || /[\x00-\x1f\x7f]/.test(tag)))) throw invalid('旧版记录注释格式无效');
    }
  }
  return value;
}
const recordDefaults = () => ({ protected: false, note: '', revision: 0 });
const scrubRuns = (value, ids) => {
  const next = structuredClone(value);
  for (const id of ids) {
    delete next.byRunId[id];
    if (next.pendingDeletes && typeof next.pendingDeletes === 'object') delete next.pendingDeletes[id];
  }
  return next;
};
function upgrade(state) {
  if (state.schema === 4) return;
  state.pendingDeletes = Object.fromEntries(Object.keys(state.pendingDeletes || {}).map(id => [id, { token: randomUUID() }]));
  state.schema = 4;
  for (const [id, value] of Object.entries(state.byRunId)) state.byRunId[id] = { ...recordDefaults(), ...value };
}
function availableDeletionIntents(file, state) {
  const bytes = value => Buffer.byteLength(JSON.stringify(value, null, file.compact ? 0 : 2));
  const footprint = (...ids) => bytes({ pendingDeletes: Object.fromEntries(ids.map(id => [id, { token: id }])) });
  const sampleId = '0'.repeat(36), secondSampleId = '1'.repeat(36), single = footprint(sampleId);
  const first = single - footprint(), following = footprint(sampleId, secondSampleId) - single;
  const available = file.maxBytes - bytes({ ...state, revision: state.revision + 1 });
  const count = Object.keys(state.pendingDeletes).length ? Math.floor(available / following) : 1 + Math.floor((available - first) / following);
  return Math.max(0, count);
}
export class Annotations {
  constructor(dataDir) { this.file = new StateFile(dataDir, '.annotations', { schema: 1, revision: 0, byRunId: {} }, validateAnnotations, { maxBytes: 64 * 1024 * 1024, label: '记录注释' }); }
  get revision() { return this.file.data.revision; }
  get recoveryError() { return this.file.recoveryError; }
  init() { return this.file.init(); }
  snapshot() { return this.file.snapshot(); }
  isProtected(id) { const value = this.file.data.byRunId[id]; return value?.protected === true || value?.restoreProtection === true; }
  detail(runId) { const value = this.file.data.byRunId[runId]; return { revision: this.revision, runId, runRevision: value?.revision || 0, annotation: meaningful(value) ? visibleAnnotation(value) : null }; }
  projection(scopeRunIds) { return { revision: this.revision, scopeRunIds: [...scopeRunIds], runRevisions: Object.fromEntries(scopeRunIds.filter(id => this.file.data.byRunId[id]?.revision > 0).map(id => [id, this.file.data.byRunId[id].revision])), byRunId: Object.fromEntries(scopeRunIds.filter(id => meaningful(this.file.data.byRunId[id])).map(id => [id, visibleAnnotation(this.file.data.byRunId[id])])) }; }
  save(request) {
    const input = structuredClone(request);
    return this.file.enqueue(async () => {
      if (!object(input) || Object.keys(input).some(key => !['runId', 'expectedRevision', 'expectedRunRevision', 'protected', 'note'].includes(key)) || !UUID.test(input.runId || '') ||
        Object.hasOwn(input, 'protected') && typeof input.protected !== 'boolean' || Object.hasOwn(input, 'note') && typeof input.note !== 'string' || !['protected', 'note'].some(key => Object.hasOwn(input, key))) throw invalid('记录注释参数无效');
      validateText(input);
      if (Object.hasOwn(this.file.data.pendingDeletes || {}, input.runId)) throw invalid('此记录清理尚未完成，无法保存备注或保护。请先另存草稿，再重启插件核对。', 423);
      if (input.expectedRunRevision != null) {
        if (!revision(input.expectedRunRevision)) throw invalid('记录注释 revision 无效');
        if (input.expectedRunRevision !== (this.file.data.byRunId[input.runId]?.revision || 0)) throw invalid('此记录注释已更新，草稿保留，请核对后再保存', 409);
      } else if (!revision(input.expectedRevision)) throw invalid('记录注释 revision 无效');
      else if (input.expectedRevision !== this.revision) throw invalid('记录保护已更新，请读取当前状态后再保存', 409);
      const next = this.snapshot(); next.revision++;
      const enhanced = next.schema >= 2 || input.note != null || input.expectedRunRevision != null;
      if (enhanced) {
        upgrade(next); const value = { ...recordDefaults(), ...next.byRunId[input.runId] };
        delete value.tags;
        for (const key of ['protected', 'note']) if (Object.hasOwn(input, key)) value[key] = structuredClone(input[key]);
        if (Object.hasOwn(input, 'protected')) delete value.restoreProtection;
        value.updatedAt = new Date().toISOString(); value.revision++; next.byRunId[input.runId] = value;
      } else if (input.protected) next.byRunId[input.runId] = { protected: true, updatedAt: new Date().toISOString() };
      else delete next.byRunId[input.runId];
      await this.file.commit(next); return this.detail(input.runId);
    });
  }
  removeOrphans(ids) {
    return this.file.enqueue(async () => { const next = this.snapshot(); let changed = next.schema !== 4; upgrade(next); for (const id of ids) { if (Object.hasOwn(next.byRunId, id)) { delete next.byRunId[id]; changed = true; } if (Object.hasOwn(next.pendingDeletes, id)) { delete next.pendingDeletes[id]; changed = true; } } if (changed) { next.revision++; await this.file.commit(next, { previousTransform: value => scrubRuns(value, ids) }); } });
  }
  prepareOrphanRemoval(ids, { fit = false } = {}) {
    return this.file.enqueue(async () => {
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !UUID.test(id))) throw invalid('记录清理意图无效');
      const next = this.snapshot(); let changed = next.schema !== 4; upgrade(next); const intents = {};
      let available = fit && ids.some(id => !Object.hasOwn(next.pendingDeletes, id)) ? availableDeletionIntents(this.file, next) : Infinity;
      for (const id of ids) {
        if (!Object.hasOwn(next.pendingDeletes, id)) {
          if (!available) continue;
          available--; next.pendingDeletes[id] = { token: randomUUID() }; changed = true;
        }
        intents[id] = next.pendingDeletes[id].token;
      }
      if (ids.length && !Object.keys(intents).length) throw invalid(`本地记录注释总大小超出 ${this.file.maxBytes / 1024 / 1024} MiB，无法写入清理凭据。请缩短不需要的备注后重试`, 413);
      if (changed) { next.revision++; await this.file.commit(next); }
      else if (ids.length) await this.file.assertUnchanged();
      return intents;
    });
  }
  reconcileOrphanRemovals(store) {
    return this.file.enqueue(async () => {
      const next = this.snapshot(), upgraded = next.schema !== 4; upgrade(next);
      const removed = [], ids = Object.keys(next.pendingDeletes);
      for (const id of ids) {
        try {
          const result = await store.reconcileDeletion(id, next.pendingDeletes[id].token, { preserve: this.isProtected(id) });
          if (result === 'deleted') { delete next.byRunId[id]; removed.push(id); }
          delete next.pendingDeletes[id];
        } catch (error) { this.file.pause(error); return { removed: [], paused: true }; }
      }
      if (upgraded || ids.length) {
        next.revision++;
        try { await this.file.commit(next, { previousTransform: value => scrubRuns(value, removed) }); }
        catch (error) {
          if (!this.file.recoveryError) this.file.pause(error);
          return { removed, paused: true };
        }
      }
      let receiptError = '';
      try {
        for (const token of await store.deletionReceipts()) {
          try { await store.completeDeletion(token); }
          catch (error) { receiptError ||= safeError(error); }
        }
      } catch (error) { receiptError ||= safeError(error); }
      try { await store.sweepDeletionTemps(); }
      catch (error) { receiptError ||= safeError(error); }
      return { removed, ...(receiptError ? { receiptError } : {}) };
    });
  }
  close() { return this.file.close(); }
}
