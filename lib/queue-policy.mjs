import { identityHash, readRunTarget, validAccountId } from './targets.mjs';
import { invalid } from './gateway.mjs';
import { StateFile } from './state-file.mjs';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
// Bound upstream-derived cooldowns to the longest queue interval this app supports.
const MAX_QUEUE_INTERVAL_MS = 2147483647;
const maxCooldownUntil = now => Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(now + MAX_QUEUE_INTERVAL_MS));
const LAST_STARTED_SWEEP_BUDGET = 128;
const LAST_STARTED_SWEEP_INTERVAL_MS = 60000;
export const DEFAULT_QUEUE = { providerConcurrency: 0, accountConcurrency: 0, minIntervalMs: 0, providers: {}, accounts: {} };
// RYP: retain the old disabled marker only in digests so historical comparisons remain compatible.
export const queuePolicyHash = queue => identityHash(JSON.stringify({ queue, budget: { enabled: false } }));
export const accountScope = (provider, id) => JSON.stringify([provider, id]);
export function validateQueue(value) {
  if (!object(value) || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_QUEUE,key)) || !['providerConcurrency','accountConcurrency','minIntervalMs'].every(key => integer(value[key])) || value.minIntervalMs > MAX_QUEUE_INTERVAL_MS) throw invalid('队列规则需为非负整数，0 取消对应限制');
  for (const group of ['providers','accounts']) {
    if (!object(value[group]) || Object.keys(value[group]).length > 500) throw invalid('队列目标规则无效或超过 500 项');
    for (const [key, rule] of Object.entries(value[group])) {
      if (!key || key.length > 600 || /[\x00-\x1f\x7f]/.test(key) || !object(rule) || Object.keys(rule).some(k => !['concurrency','intervalMs'].includes(k)) || !integer(rule.concurrency) || !integer(rule.intervalMs) || rule.intervalMs > MAX_QUEUE_INTERVAL_MS) throw invalid('供应商或账号队列规则无效');
      if (group === 'accounts') { let pair; try { pair = JSON.parse(key); } catch { throw invalid('账号队列标识无效'); } if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !validAccountId(pair[1])) throw invalid('账号队列标识无效'); }
    }
  }
  return structuredClone(value);
}
export class QueuePolicy {
  constructor(policy = () => DEFAULT_QUEUE, { now = Date.now, dir } = {}) {
    this.policy = policy; this.now = now; this.cooldowns = new Map(); this.lastStarted = new Map(); this.lastStartedSweep = null; this.lastStartedSweepAt = 0;
    if (dir) this.file = new StateFile(dir, '.queue', { schema: 1, revision: 0, cooldowns: {} }, value => {
      if (value?.schema !== 1 || !integer(value.revision) || !object(value.cooldowns) || Object.entries(value.cooldowns).some(([key, until]) => !key || !Number.isSafeInteger(until) || until < 0)) throw invalid('本地冷却状态无效');
    }, { label: '冷却状态' });
  }
  async init() {
    if (this.file) {
      await this.file.init(); this.cooldowns = new Map(Object.entries(this.file.data.cooldowns));
      const ceiling = maxCooldownUntil(this.now()); let changed = false;
      for (const [scope, until] of this.cooldowns) if (until > ceiling) { this.cooldowns.set(scope, ceiling); changed = true; }
      if (this.pruneExpired(false) || changed) await this.persist().catch(() => {});
    }
  }
  hash() { return queuePolicyHash(this.policy() || DEFAULT_QUEUE); }
  scopes(run) { const account = readRunTarget(run).account, accountId = run.clientSelection?.boundAccountId || account.id || ''; return { provider: `provider:${run.provider}`, account: accountId ? `account:${accountScope(run.provider,accountId)}` : null, accountId }; }
  pruneExpired(persist = true) {
    const now = this.now(); let removed = false;
    for (const [scope, until] of this.cooldowns) if (until <= now) { this.cooldowns.delete(scope); removed = true; }
    if (removed && persist && this.file) this.persist().catch(() => {});
    return removed;
  }
  check(run, active) {
    this.pruneExpired();
    this.pruneLastStarted();
    if (this.file?.recoveryError) throw invalid('本地冷却状态不可写，新的请求已暂停：' + this.file.recoveryError, 503);
    const value = this.policy() || DEFAULT_QUEUE, scope = this.scopes(run), accountKey = accountScope(run.provider, scope.accountId);
    const provider = Object.hasOwn(value.providers || {}, run.provider) ? value.providers[run.provider] : { concurrency: value.providerConcurrency || 0, intervalMs: value.minIntervalMs || 0 };
    const account = Object.hasOwn(value.accounts || {}, accountKey) ? value.accounts[accountKey] : { concurrency: value.accountConcurrency || 0, intervalMs: value.minIntervalMs || 0 };
    if (provider.concurrency > 0) {
      let providerCount = 0;
      for (const { run: peer } of active) {
        if (peer.provider !== run.provider) continue;
        if (++providerCount >= provider.concurrency) return { allowed: false, reason: 'provider_limit' };
      }
    }
    if (scope.account && account.concurrency > 0) {
      let accountCount = 0;
      for (const { run: peer } of active) {
        if (peer.provider !== run.provider || this.scopes(peer).account !== scope.account) continue;
        if (++accountCount >= account.concurrency) return { allowed: false, reason: 'account_limit' };
      }
    }
    const until = Math.max(this.cooldowns.get(scope.provider) || 0, scope.account ? this.cooldowns.get(scope.account) || 0 : 0,
      provider.intervalMs > 0 ? (this.lastStarted.get(scope.provider) ?? -Infinity) + provider.intervalMs : 0,
      scope.account && account.intervalMs > 0 ? (this.lastStarted.get(scope.account) ?? -Infinity) + account.intervalMs : 0);
    return until > this.now() ? { allowed: false, reason: 'cooldown', until } : { allowed: true };
  }
  started(run) { const scopes = this.scopes(run), now = this.now(); this.pruneLastStarted(now); this.lastStarted.set(scopes.provider, now); if (scopes.account) this.lastStarted.set(scopes.account, now); }
  pruneLastStarted(now = this.now()) {
    if (!this.lastStarted.size) { this.lastStartedSweep = null; return; }
    if (now < this.lastStartedSweepAt) return;
    this.lastStartedSweep ||= this.lastStarted.entries();
    for (let inspected = 0; inspected < LAST_STARTED_SWEEP_BUDGET; inspected++) {
      const next = this.lastStartedSweep.next();
      if (next.done) { this.lastStartedSweep = null; this.lastStartedSweepAt = now + LAST_STARTED_SWEEP_INTERVAL_MS; return; }
      const [scope, startedAt] = next.value;
      if (startedAt + MAX_QUEUE_INTERVAL_MS <= now) this.lastStarted.delete(scope);
    }
  }
  noteFailure(run, error) {
    if (error?.upstreamStatus !== 429) return null;
    this.pruneExpired(false);
    const scopes = this.scopes(run), scope = scopes.account || scopes.provider, delay = Number.isFinite(error.retryAfterMs)
      ? Math.ceil(Math.max(1000, Math.min(MAX_QUEUE_INTERVAL_MS, error.retryAfterMs))) : 30000;
    const until = Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(this.now() + delay)); this.cooldowns.set(scope, Math.max(this.cooldowns.get(scope) || 0, until));
    if (this.file) this.persist().catch(() => {});
    return { cooldownUntil: until, cooldownScope: scope };
  }
  persist() {
    if (!this.file) return Promise.resolve();
    return this.file.enqueue(async () => { const next = this.file.snapshot(); next.revision++; next.cooldowns = Object.fromEntries(this.cooldowns); await this.file.commit(next); })
      .catch(error => {
        if (!this.file.recoveryError) this.file.pause(error);
        throw invalid(`本地冷却状态持久化失败，新的请求已暂停：${this.file.recoveryError}`, error.status || 503);
      });
  }
  nextDelay(until) { return Math.max(1, Math.min(3600000, until - this.now())); }
  status() {
    this.pruneExpired();
    this.pruneLastStarted();
    return { cooldowns: [...this.cooldowns].map(([scope,until]) => ({ scope, until })), recoveryError: this.file?.recoveryError || '' };
  }
  close() { return this.file?.close(); }
}
