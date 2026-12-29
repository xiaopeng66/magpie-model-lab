import { StateFile } from './state-file.mjs';
import { invalid } from './gateway.mjs';
import { UUID } from './store.mjs';
import { usageBreakdown } from './usage.mjs';
import { accountScope } from './queue-policy.mjs';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const tokenFields = { input: 'inputTokens', output: 'outputTokens', cacheRead: 'cacheReadTokens', cacheWrite: 'cacheWriteTokens' };
const observedFields = Object.entries({ total: 'tokens', ...tokenFields });
const needsReview = entry => entry.usageNeedsReview ||
  (entry.tokens != null && (entry.inputTokens > entry.tokens || entry.outputTokens > entry.tokens)) ||
  (entry.inputTokens != null && (entry.cacheReadTokens > entry.inputTokens || entry.cacheWriteTokens > entry.inputTokens));
const sum = values => { const total = values.reduce((n, value) => n + value, 0); return integer(total) ? total : null; };
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const clocks = new Map();
const archiveDefaults = () => ({ requests: 0, tokens: 0, knownUsage: 0, unknownUsage: 0, usageNeedsReview: 0, possibleUnsent: 0 });
const detailedWindowMs = 72 * 3600000;
export function usageDay(at, zone) {
  if (!clocks.has(zone)) clocks.set(zone, new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return clocks.get(zone).format(new Date(at));
}
export function dayWindow(at, zone) {
  const day = usageDay(at, zone);
  let lo = at - 48 * 3600000, hi = at;
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (usageDay(mid, zone) < day) lo = mid; else hi = mid; }
  const start = hi; lo = at; hi = at + 48 * 3600000;
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (usageDay(mid, zone) > day) hi = mid; else lo = mid; }
  return { day, start, end: hi };
}

export class UsageLedger {
  constructor(dir, { now = Date.now, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
    this.now = now; this.timeZone = timeZone;
    this.pendingFinalizations = new Map();
    new Intl.DateTimeFormat('en', { timeZone });
    // RYP: keep the existing ledger location so removing quotas preserves observed usage.
    this.file = new StateFile(dir, '.budgets', { schema: 1, revision: 0, coverageStartAt: new Date(now()).toISOString(), entries: {}, archive: archiveDefaults() }, value => {
      if (value?.schema !== 1 || !integer(value.revision) || !time(value.coverageStartAt) || !object(value.entries)) throw invalid('用量账本格式无效');
      if (value.archive && (!object(value.archive) || Object.entries(value.archive).some(([key, count]) =>
        !Object.hasOwn(archiveDefaults(), key) || !(integer(count) || key === 'tokens' && count === null)))) throw invalid('用量归档格式无效');
      if (value.retainedFromAt != null && !time(value.retainedFromAt)) throw invalid('用量统计覆盖时间无效');
      for (const [id, e] of Object.entries(value.entries)) {
        if (!UUID.test(id) || !object(e) || e.physicalRequestId !== id || !UUID.test(e.runId || '') || typeof e.provider !== 'string' || typeof e.accountId !== 'string' || !['reserved', 'starting', 'started', 'released'].includes(e.state) || !time(e.reservedAt) || !/^\d{4}-\d{2}-\d{2}$/.test(e.day) || !integer(e.usageRevision) || e.tokens != null && !integer(e.tokens) || Object.values(tokenFields).some(key => e[key] != null && !integer(e[key])) || e.startedAt != null && !time(e.startedAt) || e.settledAt != null && !time(e.settledAt)) throw invalid('请求用量条目无效');
      }
    }, { maxBytes: 16 * 1024 * 1024, label: '用量账本', compact: true });
  }
  get recoveryError() { return this.file.recoveryError; }
  async init() {
    await this.file.init(); if (this.recoveryError) return;
    const interrupted = e => e.state === 'reserved' || !e.settledAt && ['starting', 'started'].includes(e.state);
    if (!Object.values(this.file.data.entries).some(interrupted)) return;
    await this.file.enqueue(async () => {
      const next = this.file.snapshot(), settledAt = new Date(this.now()).toISOString();
      for (const [id, entry] of Object.entries(next.entries)) {
        if (!interrupted(entry)) continue;
        const changes = entry.state === 'reserved' ? { state: 'released' } : { settledAt };
        if (entry.state === 'starting') changes.possibleUnsent = true;
        this.pendingFinalizations.set(id, changes);
      }
      this.compactState(next); next.revision++;
      // Keep history readable and retry only a safe pre-write size rejection on later reservations.
      try { await this.file.commit(next); this.pendingFinalizations.clear(); }
      catch (error) {
        if (error.status === 413 && !this.recoveryError) return;
        this.pendingFinalizations.clear();
        if (!this.recoveryError) this.file.pause(error);
      }
    });
  }
  reserve(input) {
    return this.file.enqueue(async () => {
      if (!UUID.test(input.physicalRequestId || '') || !UUID.test(input.runId || '') || typeof input.provider !== 'string' || !input.provider || typeof input.accountId !== 'string') throw invalid('请求用量身份无效');
      const next = this.file.snapshot(); if (next.entries[input.physicalRequestId]) throw invalid('请求用量身份重复');
      const at = this.now(), reservation = { ...input, state: 'reserved', reservedAt: new Date(at).toISOString(), startedAt: null,
        day: usageDay(at, this.timeZone), timeZone: this.timeZone, tokens: null, usageRevision: 0 };
      this.compactState(next); next.entries[input.physicalRequestId] = reservation; next.revision++; await this.file.commit(next);
      this.pendingFinalizations.clear();
      return { reservation: structuredClone(reservation) };
    });
  }
  start(id) {
    return this.file.enqueue(async () => {
      const next = this.file.snapshot(), entry = next.entries[id];
      if (!entry || entry.state !== 'reserved' || this.pendingFinalizations.has(id)) throw invalid('请求用量记录已失效', 409);
      entry.state = 'starting'; entry.startedAt = new Date(this.now()).toISOString(); next.revision++; await this.file.commit(next);
      return structuredClone(entry);
    });
  }
  markStarted(id, at = this.now()) {
    return this.file.enqueue(async () => {
      const next = this.file.snapshot(), entry = next.entries[id]; if (!entry || entry.state === 'released' || this.pendingFinalizations.has(id)) return;
      if (entry.state !== 'starting') throw invalid('请求开始状态无效');
      entry.state = 'started'; entry.startedAt = new Date(at).toISOString(); entry.timeZone = this.timeZone;
      entry.day = usageDay(at, this.timeZone); delete entry.possibleUnsent; next.revision++; await this.file.commit(next);
    });
  }
  release(id) {
    return this.file.enqueue(async () => {
      const entry = this.file.data.entries[id]; if (!entry || entry.state === 'released') return;
      if (entry.state === 'started') throw invalid('已发出的请求不能移除用量记录', 409);
      await this.commitFinalization(id, { state: 'released', startedAt: null });
    });
  }
  observe(id, usage, revision) {
    const observation = { id, revision, counts: usageBreakdown(usage) };
    // Only join a not-yet-started write at the queue tail. Never cross a start, settlement or close.
    let batch = this.observationBatch;
    if (!batch || batch.promise !== this.file.pending || this.file.closed || this.recoveryError || batch.items.length >= 256) {
      batch = this.observationBatch = { items: [] };
      const detach = () => { if (this.observationBatch === batch) this.observationBatch = null; };
      batch.promise = this.file.enqueue(() => { detach(); return this.commitObservations(batch.items); });
      batch.promise.catch(detach);
    }
    batch.items.push(observation);
    return batch.promise.then(() => { if (observation.error) throw observation.error; });
  }
  async commitObservations(items) {
    const next = this.file.snapshot();
    let changed = false;
    for (const { id, revision, counts } of items) {
      const entry = next.entries[id];
      if (!entry || !['started', 'starting'].includes(entry.state) || !integer(revision) || revision <= entry.usageRevision) continue;
      for (const [name, key] of observedFields) {
        const count = counts[name]; if (count == null) continue;
        if (entry[key] != null && count < entry[key]) entry.usageNeedsReview = true;
        entry[key] = Math.max(entry[key] || 0, count);
      }
      entry.usageRevision = revision; changed = true;
    }
    if (!changed) return;
    next.revision++;
    try { await this.file.commit(next); }
    catch (error) {
      // Only a pre-write size rejection can be split safely. Keep order and isolate the rejected observations.
      if (error.status !== 413 || this.recoveryError) throw error;
      if (items.length === 1) { items[0].error = error; return; }
      const middle = Math.floor(items.length / 2);
      await this.commitObservations(items.slice(0, middle));
      await this.commitObservations(items.slice(middle));
    }
  }
  complete(id) {
    return this.file.enqueue(async () => {
      const entry = this.file.data.entries[id]; if (!entry || entry.settledAt) return;
      await this.commitFinalization(id, { settledAt: new Date(this.now()).toISOString() });
    });
  }
  async commitFinalization(id, changes) {
    const next = this.file.snapshot(), pending = this.pendingFinalizations.get(id) || changes;
    Object.assign(next.entries[id], pending); next.revision++;
    try { await this.file.commit(next); this.pendingFinalizations.delete(id); }
    catch (error) {
      if (error.status === 413 && !this.recoveryError) this.pendingFinalizations.set(id, pending);
      throw error;
    }
  }
  compactState(next) {
    const cutoff = this.now() - detailedWindowMs; let removed = false, archived = false;
    const archive = { ...archiveDefaults(), ...next.archive };
    for (const [id, changes] of this.pendingFinalizations) Object.assign(next.entries[id], changes);
    for (const [id, entry] of Object.entries(next.entries)) {
      if (entry.state === 'released') { if (Date.parse(entry.reservedAt) <= cutoff) { delete next.entries[id]; removed = true; } continue; }
      if (!entry.settledAt || Date.parse(entry.startedAt || entry.reservedAt) > cutoff) continue;
      archive.requests++; archive[entry.tokens == null ? 'unknownUsage' : 'knownUsage']++;
      if (archive.tokens != null && entry.tokens != null) archive.tokens = sum([archive.tokens, entry.tokens]);
      if (needsReview(entry)) archive.usageNeedsReview++; if (entry.possibleUnsent) archive.possibleUnsent++;
      delete next.entries[id]; removed = true; archived = true;
    }
    if (archived) {
      next.archive = archive;
      next.retainedFromAt = new Date(Math.max(cutoff + 1, Date.parse(next.coverageStartAt), Date.parse(next.retainedFromAt || next.coverageStartAt))).toISOString();
    }
    return removed;
  }
  summary() {
    const window = dayWindow(this.now(), this.timeZone), entries = Object.values(this.file.data.entries).map(entry => {
      const pending = this.pendingFinalizations.get(entry.physicalRequestId);
      return pending ? { ...entry, ...pending } : entry;
    }).filter(entry => {
      const at = Date.parse(entry.startedAt || entry.reservedAt);
      return ['starting', 'started'].includes(entry.state) && at >= window.start && at < window.end;
    });
    const usage = selected => {
      const tokenDetails = {};
      for (const [name, key] of Object.entries(tokenFields)) {
        const known = selected.filter(entry => entry[key] != null);
        tokenDetails[name] = known.length ? sum(known.map(entry => entry[key])) : null;
        tokenDetails[name + 'Requests'] = known.length;
      }
      const covered = selected.filter(entry => !needsReview(entry) && entry.inputTokens != null && entry.cacheReadTokens != null);
      const input = sum(covered.map(entry => entry.inputTokens)), cache = sum(covered.map(entry => entry.cacheReadTokens));
      tokenDetails.cacheCoverageRequests = covered.length;
      tokenDetails.cacheHitRate = input > 0 && cache != null ? cache / input : null;
      const known = selected.filter(entry => entry.tokens != null);
      return { knownRequests: selected.length, tokens: !selected.length ? 0 : known.length ? sum(known.map(entry => entry.tokens)) : null,
        knownUsage: known.length, unknownUsage: selected.length - known.length, tokenDetails };
    };
    const providers = new Map(), accounts = new Map();
    for (const entry of entries) {
      if (!providers.has(entry.provider)) providers.set(entry.provider, []); providers.get(entry.provider).push(entry);
      if (entry.accountId) { const key = accountScope(entry.provider, entry.accountId); if (!accounts.has(key)) accounts.set(key, []); accounts.get(key).push(entry); }
    }
    const byRequests = ([a, first], [b, second]) => second.length - first.length || a.localeCompare(b);
    return { timeZone: this.timeZone, day: window.day,
      partial: Math.max(Date.parse(this.file.data.coverageStartAt), Date.parse(this.file.data.retainedFromAt || this.file.data.coverageStartAt)) > window.start,
      coverageStartAt: this.file.data.coverageStartAt, ...usage(entries),
      usageNeedsReview: entries.filter(needsReview).length, possibleUnsent: entries.filter(e => e.possibleUnsent).length,
      providers: [...providers].sort(byRequests).map(([provider, selected]) => ({ provider, ...usage(selected) })),
      accounts: [...accounts].sort(byRequests).map(([key, selected]) => { const [provider, accountId] = JSON.parse(key); return { provider, accountId, ...usage(selected) }; }),
      recoveryError: this.recoveryError };
  }
  close() { return this.file.close(); }
}
