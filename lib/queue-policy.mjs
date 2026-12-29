import { identityHash, readRunTarget, validAccountId } from './targets.mjs';
import { invalid } from './gateway.mjs';
import { StateFile } from './state-file.mjs';
import { performance } from 'node:perf_hooks';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
// Bound upstream-derived cooldowns to the longest queue interval this app supports.
const MAX_QUEUE_INTERVAL_MS = 2147483647;
const maxCooldownUntil = now => Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(now + MAX_QUEUE_INTERVAL_MS));
const LAST_STARTED_SWEEP_BUDGET = 128;
const LAST_STARTED_SWEEP_INTERVAL_MS = 60000;
export const DEFAULT_QUEUE = { providerConcurrency: 0, accountConcurrency: 0, minIntervalMs: 0, providers: {}, accounts: {} };
function validQueueState(value) {
  if (!object(value) || ![1, 2].includes(value.schema) || !integer(value.revision) || !object(value.cooldowns) ||
      Object.entries(value.cooldowns).some(([key, until]) => !key || !integer(until))) return false;
  return value.schema === 1 || object(value.lastStarted) && Object.entries(value.lastStarted).every(([key, at]) => key && integer(at)) &&
    (value.pendingStarts === undefined || Array.isArray(value.pendingStarts) && value.pendingStarts.every(scope => typeof scope === 'string' && Object.hasOwn(value.lastStarted, scope)));
}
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
  constructor(policy = () => DEFAULT_QUEUE, options = {}) {
    const { now = Date.now, dir } = options, monotonicNow = options.monotonicNow ?? (options.now === undefined ? () => performance.now() : now);
    this.policy = policy; this.now = now; this.monotonicNow = monotonicNow;
    this.cooldowns = new Map(); this.lastStarted = new Map(); this.lastStartedMonotonic = new Map(); this.lastStartedSweep = null; this.lastStartedSweepAt = 0;
    this.pendingStarts = new Map();
    if (dir) this.file = new StateFile(dir, '.queue', { schema: 1, revision: 0, cooldowns: {} }, value => {
      if (!validQueueState(value)) throw invalid('本地冷却状态无效');
    }, { label: '冷却状态' });
  }
  async init() {
    if (this.file) {
      await this.file.init(); this.cooldowns.clear();
      this.lastStarted = new Map(Object.entries(this.file.data.lastStarted || {}));
      const now = this.now(), monotonicNow = this.monotonicNow(), ceiling = maxCooldownUntil(now); let changed = this.file.data.schema !== 2;
      for (const scope of this.file.data.pendingStarts || []) { this.lastStarted.set(scope, now); changed = true; }
      this.savedClockOffset = now - monotonicNow;
      for (const [scope, until] of Object.entries(this.file.data.cooldowns)) {
        if (until > ceiling) changed = true;
        this.cooldowns.set(scope, monotonicNow + (Math.min(until, ceiling) - now));
      }
      for (const [scope, at] of this.lastStarted) {
        const boundedAt = Math.min(at, ceiling);
        if (boundedAt !== at) { this.lastStarted.set(scope, boundedAt); changed = true; }
        const elapsed = Math.min(MAX_QUEUE_INTERVAL_MS, Math.max(0, now - boundedAt));
        this.lastStartedMonotonic.set(scope, monotonicNow - elapsed);
      }
      const expired = this.pruneExpired(false), stale = this.pruneLastStarted(monotonicNow, false);
      if (expired || stale || changed) await this.persist().catch(() => {});
    }
  }
  hash() { return queuePolicyHash(this.policy() || DEFAULT_QUEUE); }
  scopes(run) { const account = readRunTarget(run).account, accountId = run.clientSelection?.boundAccountId || account.id || ''; return { provider: `provider:${run.provider}`, account: accountId ? `account:${accountScope(run.provider,accountId)}` : null, accountId }; }
  cooldownUntil(deadline, wallNow, monotonicNow) {
    return deadline == null ? 0 : Math.min(maxCooldownUntil(wallNow), Math.ceil(wallNow + Math.max(0, deadline - monotonicNow)));
  }
  cooldownEntries(wallNow, monotonicNow) {
    return Array.from(this.cooldowns, ([scope, deadline]) => [scope, this.cooldownUntil(deadline, wallNow, monotonicNow)]);
  }
  pruneExpired(persist = true) {
    const now = this.monotonicNow(); let removed = false;
    for (const [scope, until] of this.cooldowns) if (until <= now) { this.cooldowns.delete(scope); removed = true; }
    if (removed && persist && this.file) this.persist().catch(() => {});
    return removed;
  }
  check(run, active, startTicket = null) {
    const decision = this.checkDeadline(run, active, startTicket);
    if (decision.deadline == null) return decision;
    return { allowed: false, reason: decision.reason, until: this.cooldownUntil(decision.deadline, this.now(), this.monotonicNow()) };
  }
  checkDeadline(run, active, startTicket = null) {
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
    const monotonicNow = this.monotonicNow();
    const lastStarted = key => {
      const pending = this.pendingStarts.get(key);
      return pending && (pending.size > 1 || !pending.has(startTicket)) ? monotonicNow : this.lastStartedMonotonic.get(key);
    };
    const deadline = Math.max(this.cooldowns.get(scope.provider) ?? -Infinity,
      scope.account ? this.cooldowns.get(scope.account) ?? -Infinity : -Infinity,
      provider.intervalMs > 0 ? (lastStarted(scope.provider) ?? -Infinity) + provider.intervalMs : -Infinity,
      scope.account && account.intervalMs > 0 ? (lastStarted(scope.account) ?? -Infinity) + account.intervalMs : -Infinity);
    return deadline > monotonicNow ? { allowed: false, reason: 'cooldown', deadline } : { allowed: true };
  }
  startScopes(run) {
    const { provider, account } = this.scopes(run);
    return account ? [provider, account] : [provider];
  }
  async prepareStart(run) {
    const ticket = { scopes: this.startScopes(run), finalized: false };
    for (const scope of ticket.scopes) {
      if (!this.pendingStarts.has(scope)) this.pendingStarts.set(scope, new Set());
      this.pendingStarts.get(scope).add(ticket);
    }
    try { await this.persist(); }
    catch (error) { this.finishTicket(ticket); throw error; }
    return ticket;
  }
  finishTicket(ticket) {
    if (!ticket || ticket.finalized) return false;
    ticket.finalized = true;
    for (const scope of ticket.scopes) {
      const pending = this.pendingStarts.get(scope);
      pending.delete(ticket);
      if (!pending.size) this.pendingStarts.delete(scope);
    }
    return true;
  }
  async started(run, at = this.now(), ticket = null) {
    if (ticket && !this.finishTicket(ticket)) return;
    const monotonicAt = this.monotonicNow(); this.pruneLastStarted(monotonicAt, false);
    for (const scope of ticket?.scopes ?? this.startScopes(run)) {
      this.lastStarted.set(scope, at); this.lastStartedMonotonic.set(scope, monotonicAt);
    }
    await this.persist();
  }
  async cancelStarted(ticket) {
    if (this.finishTicket(ticket)) await this.persist();
  }
  pruneLastStarted(now = this.monotonicNow(), persist = true) {
    if (!this.lastStarted.size) { this.lastStartedSweep = null; return false; }
    if (now < this.lastStartedSweepAt) return false;
    let removed = false;
    this.lastStartedSweep ||= this.lastStarted.entries();
    for (let inspected = 0; inspected < LAST_STARTED_SWEEP_BUDGET; inspected++) {
      const next = this.lastStartedSweep.next();
      if (next.done) { this.lastStartedSweep = null; this.lastStartedSweepAt = now + LAST_STARTED_SWEEP_INTERVAL_MS; break; }
      const [scope] = next.value, monotonicAt = this.lastStartedMonotonic.get(scope);
      if (monotonicAt != null && monotonicAt + MAX_QUEUE_INTERVAL_MS <= now) {
        this.lastStarted.delete(scope); this.lastStartedMonotonic.delete(scope); removed = true;
      }
    }
    if (removed && persist && this.file) this.persist().catch(() => {});
    return removed;
  }
  noteFailure(run, error) {
    if (error?.upstreamStatus !== 429) return null;
    this.pruneExpired(false);
    const scopes = this.scopes(run), scope = scopes.account || scopes.provider, delay = Number.isFinite(error.retryAfterMs)
      ? Math.ceil(Math.max(1000, Math.min(MAX_QUEUE_INTERVAL_MS, error.retryAfterMs))) : 30000;
    const monotonicNow = this.monotonicNow(), deadline = Math.max(this.cooldowns.get(scope) ?? -Infinity, monotonicNow + delay);
    this.cooldowns.set(scope, deadline);
    if (this.file) this.persist().catch(() => {});
    return { cooldownUntil: this.cooldownUntil(deadline, this.now(), monotonicNow), cooldownScope: scope };
  }
  persist() {
    if (!this.file) return Promise.resolve();
    this.queuedWrite ||= this.file.enqueue(() => { this.queuedWrite = null; return this.persistSnapshot(); })
      .catch(error => {
        if (!this.file.recoveryError) this.file.pause(error);
        throw invalid(`本地冷却状态持久化失败，新的请求已暂停：${this.file.recoveryError}`, error.status || 503);
      });
    return this.queuedWrite;
  }
  async persistSnapshot() {
    const next = this.file.snapshot(); next.schema = 2; next.revision++;
    const wallNow = this.now(), monotonicNow = this.monotonicNow();
    next.cooldowns = Object.fromEntries(this.cooldownEntries(wallNow, monotonicNow));
    next.lastStarted = Object.fromEntries(Array.from(this.lastStartedMonotonic, ([scope, started]) =>
      [scope, Math.max(0, Math.ceil(wallNow - (monotonicNow - started)))]));
    if (this.pendingStarts.size) {
      next.pendingStarts = [...this.pendingStarts.keys()];
      for (const scope of next.pendingStarts) next.lastStarted[scope] = wallNow;
    } else delete next.pendingStarts;
    await this.file.commit(next);
    this.savedClockOffset = wallNow - monotonicNow;
  }
  nextDelay(until, now = this.now()) { return Math.max(1, Math.min(3600000, Math.ceil(until - now))); }
  status() {
    this.pruneExpired();
    this.pruneLastStarted();
    return { cooldowns: this.cooldownEntries(this.now(), this.monotonicNow()).map(([scope,until]) => ({ scope, until })), recoveryError: this.file?.recoveryError || '' };
  }
  async close() {
    if (!this.file) return;
    await this.file.pending.catch(() => {});
    if (!this.file.closed && !this.file.recoveryError && (this.cooldowns.size || this.lastStarted.size) &&
        Math.abs(this.now() - this.monotonicNow() - this.savedClockOffset) >= 1) {
      this.pruneExpired(false);
      await this.persist().catch(() => {});
    }
    await this.file.close();
  }
}
