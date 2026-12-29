import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary, fakeGateway, startTestServer, waitFor } from './helpers.mjs';
import { RunStore } from '../lib/store.mjs';
import { Scheduler } from '../lib/scheduler.mjs';
import { Settings } from '../lib/settings.mjs';
import { ConfigTransfer, configDigest } from '../lib/config-transfer.mjs';
import { enhancementSetup } from './enhancement-helpers.mjs';

import { UsageLedger, usageDay } from '../lib/usage-ledger.mjs';
const oldLimits = { enabled: true, timeZone: 'UTC', activation: 'now', requests: 1, tokens: 1,
  providers: { fixture: { requests: 1, tokens: 1 } }, accounts: { '["fixture","a"]': { requests: 1, tokens: 1 } } };
const request = (provider = 'fixture', accountId = 'a') => ({ physicalRequestId: randomUUID(), runId: randomUUID(), provider, accountId });
async function ledger(t, clock = () => Date.parse('2026-11-23T10:00:00Z'), timeZone = 'UTC') {
  const dir = await temporary(t), usage = new UsageLedger(dir, { now: clock, timeZone, policy: () => oldLimits });
  await usage.init(); t.after(() => usage.close()); return { dir, usage };
}
async function occupiedBytes(dir) {
  const current = await fs.stat(join(dir, '.budgets/state.json'));
  const previous = await fs.stat(join(dir, '.budgets/state.previous.json'));
  return Math.max(current.size, previous.size);
}
async function issue(usage, input = request(), tokens = 30) {
  const { reservation } = await usage.reserve(input);
  assert.ok(reservation, 'Every request must be recordable without a daily quota');
  await usage.start(input.physicalRequestId); await usage.markStarted(input.physicalRequestId);
  if (tokens !== null) await usage.observe(input.physicalRequestId, { total_tokens: tokens }, 1);
  await usage.complete(input.physicalRequestId); return input;
}

test('duplicate settlements and releases do not clone the whole ledger', async context => {
  const { usage } = await ledger(context), done = await issue(usage), unused = request();
  await usage.reserve(unused); await usage.release(unused.physicalRequestId);
  const revision = usage.file.data.revision, snapshot = usage.file.snapshot.bind(usage.file);
  let copies = 0;
  context.mock.method(usage.file, 'snapshot', () => { copies++; return snapshot(); });
  await usage.complete(done.physicalRequestId);
  await usage.release(unused.physicalRequestId);
  await usage.release(randomUUID());
  await usage.complete(randomUUID());
  assert.equal(copies, 0);
  assert.equal(usage.file.data.revision, revision);
});

test('usage records every request even when legacy global, supplier and account quotas were exhausted', async t => {
  const { usage } = await ledger(t);
  await issue(usage); await issue(usage); await issue(usage);
  assert.equal(usage.summary().knownRequests, 3); assert.equal(usage.summary().tokens, 90);
});

test('ledger commits retain the last valid snapshot and detect same-length changes between replacements', async t => {
  const { dir, usage } = await ledger(t);
  await issue(usage);
  const current = usage.file.path, previous = join(dir, '.budgets/state.previous.json');
  const saved = JSON.parse(await readFile(current));
  await writeFile(current, JSON.stringify(saved, null, 2));
  const replace = usage.file.replace.bind(usage.file);
  let external;
  usage.file.replace = async (...args) => {
    await replace(...args);
    if (args[0] === previous) {
      external = (await readFile(current, 'utf8')).replace('fixture', 'changed');
      await writeFile(current, external);
    }
  };
  await assert.rejects(usage.reserve(request()), error => error.status === 409);
  assert.ok(usage.recoveryError);
  assert.equal(await readFile(current, 'utf8'), external);
  assert.deepEqual(JSON.parse(await readFile(previous)), saved);
});

test('restart settles interrupted entries once and leaves completed timestamps untouched', async t => {
  let at = Date.parse('2026-11-24T10:00:00Z'); const { dir, usage } = await ledger(t, () => at);
  const done = await issue(usage), pending = request(); await usage.reserve(pending); await usage.start(pending.physicalRequestId); await usage.close();
  const path = join(dir, '.budgets/state.json'), before = JSON.parse(await readFile(path));
  const reopen = async () => { at += 60000; const reopened = new UsageLedger(dir, { now: () => at, timeZone: 'UTC' }); await reopened.init(); await reopened.close(); return JSON.parse(await readFile(path)); };
  const once = await reopen(); assert.equal(once.entries[done.physicalRequestId].settledAt, before.entries[done.physicalRequestId].settledAt);
  assert.equal(once.entries[pending.physicalRequestId].possibleUnsent, true); assert.deepEqual(await reopen(), once);
});

test('a completed request whose settlement write hits the size limit is later archived', async t => {
  let at = Date.parse('2026-11-23T10:00:00Z'); const { dir, usage } = await ledger(t, () => at), pending = request();
  await usage.reserve(pending); await usage.start(pending.physicalRequestId); await usage.markStarted(pending.physicalRequestId);
  const maxBytes = usage.file.maxBytes; usage.file.maxBytes = await occupiedBytes(dir);
  at += 25 * 86400000;
  try { await assert.rejects(usage.complete(pending.physicalRequestId), error => error.status === 413); }
  finally { usage.file.maxBytes = maxBytes; }
  assert.equal(usage.recoveryError, '');
  await usage.reserve(request());
  const saved = JSON.parse(await readFile(join(dir, '.budgets/state.json'), 'utf8'));
  assert.equal(Object.hasOwn(saved.entries, pending.physicalRequestId), false);
  assert.equal(saved.archive.requests, 1);
});

test('startup size rejection can compact interrupted requests after retention without another restart', async t => {
  let at = Date.parse('2026-11-23T10:00:00Z'); const { dir, usage } = await ledger(t, () => at);
  await issue(usage);
  const pending = request(); await usage.reserve(pending); await usage.start(pending.physicalRequestId); await usage.markStarted(pending.physicalRequestId);
  const maxBytes = await occupiedBytes(dir);
  await usage.close();

  at += 60 * 60000;
  const restored = new UsageLedger(dir, { now: () => at, timeZone: 'UTC' }); restored.file.maxBytes = maxBytes;
  t.after(() => restored.close()); await restored.init();
  assert.equal(restored.recoveryError, '');

  at += 4 * 86400000;
  await issue(restored, request());
  const saved = JSON.parse(await readFile(join(dir, '.budgets/state.json'), 'utf8'));
  assert.equal(Object.hasOwn(saved.entries, pending.physicalRequestId), false);
  assert.equal(saved.archive.requests, 2);
});

async function interruptedLedger(context) {
  let at = Date.parse('2026-11-23T10:00:00Z');
  const { dir, usage } = await ledger(context, () => at);
  const reserved = request(), starting = request(), started = request();
  for (const input of [reserved, starting, started]) await usage.reserve(input);
  await usage.start(starting.physicalRequestId);
  await usage.start(started.physicalRequestId);
  await usage.markStarted(started.physicalRequestId);
  await usage.observe(started.physicalRequestId, { total_tokens: 24 }, 1);
  await usage.close();
  const path = join(dir, '.budgets/state.json'), original = await readFile(path);
  const restored = new UsageLedger(dir, { now: () => at, timeZone: 'UTC' });
  context.after(() => restored.close());
  restored.file.maxBytes = await occupiedBytes(dir);
  await restored.init();
  assert.equal(restored.recoveryError, '');
  await assert.rejects(restored.reserve(request()), error => error.status === 413);
  assert.deepEqual(await readFile(path), original);
  return { path, restored, reserved, starting, started, advance: elapsed => { at += elapsed; } };
}

test('startup size rejection retries every interrupted state without counting unsent reservations', async context => {
  const { path, restored, advance } = await interruptedLedger(context);
  advance(72 * 3600000 + 1);
  const fresh = await issue(restored);
  const saved = JSON.parse(await readFile(path));
  assert.deepEqual(Object.keys(saved.entries), [fresh.physicalRequestId]);
  assert.deepEqual(saved.archive, { requests: 2, tokens: 24, knownUsage: 1, unknownUsage: 1, usageNeedsReview: 0, possibleUnsent: 1 });
  await restored.reserve(request());
  assert.deepEqual(JSON.parse(await readFile(path)).archive, saved.archive);
});

test('a settled request is archived at the exact retention boundary before a capacity reservation', async context => {
  let at = Date.parse('2026-11-23T10:00:00Z');
  const { dir, usage } = await ledger(context, () => at), settled = await issue(usage);
  const path = join(dir, '.budgets/state.json');
  at += 72 * 3600000;
  const input = request(), expected = usage.file.snapshot();
  usage.compactState(expected);
  expected.entries[input.physicalRequestId] = { ...input, state: 'reserved', reservedAt: new Date(at).toISOString(), startedAt: null,
    day: usageDay(at, 'UTC'), timeZone: 'UTC', tokens: null, usageRevision: 0 };
  expected.revision++;
  usage.file.maxBytes = Math.max(await occupiedBytes(dir), Buffer.byteLength(JSON.stringify(expected, null, 2)));
  const next = await usage.reserve(input);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(Object.hasOwn(saved.entries, settled.physicalRequestId), false);
  assert.equal(saved.entries[next.reservation.physicalRequestId].state, 'reserved');
  assert.equal(saved.archive.requests, 1);
  assert.equal(saved.archive.tokens, 30);
});

test('released reservations expire at the exact cutoff without advancing usage coverage', async context => {
  let at = Date.parse('2026-11-23T10:00:00Z');
  const { usage } = await ledger(context, () => at), released = request();
  await usage.reserve(released);
  await usage.release(released.physicalRequestId);
  at += 72 * 3600000;
  await usage.reserve(request());

  assert.equal(Object.hasOwn(usage.file.data.entries, released.physicalRequestId), false);
  assert.equal(usage.file.data.retainedFromAt, undefined);
  assert.equal(usage.file.data.archive.requests, 0);
});

test('archiving an exact-cutoff request marks the first omitted millisecond as partial coverage', async context => {
  const startedAt = Date.parse('2026-12-02T00:00:00.000Z');
  let at = startedAt;
  const { usage } = await ledger(context, () => at), settled = await issue(usage);
  at = startedAt + 72 * 3600000;
  await usage.reserve(request());
  assert.equal(Object.hasOwn(usage.file.data.entries, settled.physicalRequestId), false);
  assert.equal(usage.file.data.retainedFromAt, new Date(startedAt + 1).toISOString());

  at = startedAt + 100;
  assert.equal(usage.summary().knownRequests, 0);
  assert.equal(usage.summary().partial, true);
});

test('usage coverage watermark never moves backward after a wall-clock rollback', async context => {
  const startedAt = Date.parse('2026-12-02T00:00:00.000Z');
  let at = startedAt;
  const { usage } = await ledger(context, () => at);
  await issue(usage);
  at = startedAt + 72 * 3600000;
  await usage.reserve(request());
  const retainedFromAt = usage.file.data.retainedFromAt;
  assert.equal(retainedFromAt, new Date(startedAt + 1).toISOString());

  at = startedAt - 4 * 3600000;
  const afterRollback = await issue(usage);
  at = startedAt + 72 * 3600000 - 3 * 3600000;
  await usage.reserve(request());

  assert.equal(Object.hasOwn(usage.file.data.entries, afterRollback.physicalRequestId), false);
  assert.equal(usage.file.data.retainedFromAt, retainedFromAt);
});

test('settled compaction distinguishes cutoff minus one, exact cutoff and cutoff plus one millisecond', async context => {
  const cutoff = Date.parse('2026-11-23T10:00:00Z');
  let at = cutoff - 1;
  const { usage } = await ledger(context, () => at);
  const before = await issue(usage), exact = request(), after = request();
  at = cutoff;
  await issue(usage, exact);
  at = cutoff + 1;
  await issue(usage, after);

  at = cutoff + 72 * 3600000;
  await usage.reserve(request());
  assert.equal(Object.hasOwn(usage.file.data.entries, before.physicalRequestId), false);
  assert.equal(Object.hasOwn(usage.file.data.entries, exact.physicalRequestId), false);
  assert.equal(Object.hasOwn(usage.file.data.entries, after.physicalRequestId), true);
  assert.equal(usage.file.data.archive.requests, 2);

  at += 1;
  await usage.reserve(request());
  assert.equal(Object.hasOwn(usage.file.data.entries, after.physicalRequestId), false);
  assert.equal(usage.file.data.archive.requests, 3);
});

test('interrupted usage keeps its uncertainty visible until and after an early capacity retry', async context => {
  const { path, restored, reserved, starting, started, advance } = await interruptedLedger(context);
  assert.equal(restored.summary().knownRequests, 2);
  assert.equal(restored.summary().possibleUnsent, 1);
  restored.file.maxBytes *= 2;
  await assert.rejects(restored.start(reserved.physicalRequestId), error => error.status === 409);
  advance(60000);
  await restored.reserve(request());
  const saved = JSON.parse(await readFile(path));
  assert.equal(saved.entries[reserved.physicalRequestId].state, 'released');
  assert.equal(saved.entries[starting.physicalRequestId].possibleUnsent, true);
  assert.equal(saved.entries[started.physicalRequestId].settledAt, '2026-11-23T10:00:00.000Z');
  assert.equal(restored.summary().possibleUnsent, 1);
});

test('a release rejected when the revision grows is retried without expiring other live reservations', async context => {
  let at = Date.parse('2026-11-23T10:00:00Z');
  const { dir, usage } = await ledger(context, () => at);
  const inputs = Array.from({ length: 9 }, () => request());
  for (const input of inputs) await usage.reserve(input);
  const path = join(dir, '.budgets/state.json');
  usage.file.maxBytes = (await readFile(path)).length;
  await assert.rejects(usage.release(inputs[0].physicalRequestId), error => error.status === 413);
  at += 4 * 86400000;
  usage.file.maxBytes *= 2;
  await usage.reserve(request());
  const saved = JSON.parse(await readFile(path));
  assert.equal(Object.hasOwn(saved.entries, inputs[0].physicalRequestId), false);
  for (const input of inputs.slice(1)) assert.equal(saved.entries[input.physicalRequestId].state, 'reserved');
  assert.equal(saved.archive.requests, 0);
});

async function startAtCapacity(dir, usage) {
  const input = request();
  for (let index = 0; index < 7; index++) await usage.reserve(request());
  await usage.reserve(input); await usage.start(input.physicalRequestId);
  assert.equal(usage.file.data.revision, 9);
  usage.file.maxBytes = await occupiedBytes(dir);
  return input.physicalRequestId;
}

test('a full ledger records the actual midnight fetch even when the revision grows', async context => {
  let at = Date.parse('2026-11-01T03:59:59.900Z');
  const timeZone = 'America/New_York', now = () => at;
  const { dir, usage } = await ledger(context, now, timeZone);
  const maxBytes = usage.file.maxBytes, id = await startAtCapacity(dir, usage);
  at += 200;
  await usage.markStarted(id);
  await usage.observe(id, { total_tokens: 27 }, 1);
  await assert.rejects(usage.release(id), error => error.status === 409);
  await assert.rejects(usage.complete(id), error => error.status === 413);
  usage.file.maxBytes = maxBytes;
  at += 25 * 3600000 - 200;
  await usage.complete(id); await usage.close();
  const saved = JSON.parse(await readFile(join(dir, '.budgets/state.json'))).entries[id];
  assert.equal(saved.day, '2026-11-01');
  assert.equal(saved.startedAt, '2026-11-01T04:00:00.100Z');
  assert.equal(saved.settledAt, '2026-11-01T04:00:00.100Z');
  const restored = new UsageLedger(dir, { now, timeZone });
  context.after(() => restored.close()); await restored.init();
  assert.equal(restored.summary().knownRequests, 1);
  assert.equal(restored.summary().tokens, 27);
  assert.equal(restored.summary().possibleUnsent, 0);
  at += 200;
  assert.equal(restored.summary().knownRequests, 0);
});

test('a full ledger persists cancellation after preflight instead of counting it on restart', async context => {
  let at = Date.parse('2026-11-23T10:00:00Z');
  const { dir, usage } = await ledger(context, () => at);
  const id = await startAtCapacity(dir, usage);
  await usage.release(id); await usage.release(id); await usage.close();
  const restored = new UsageLedger(dir, { now: () => at, timeZone: 'Asia/Shanghai' });
  restored.file.maxBytes = usage.file.maxBytes;
  context.after(() => restored.close()); await restored.init();
  assert.equal(restored.recoveryError, '');
  assert.equal(restored.summary().knownRequests, 0);
  at += 4 * 86400000;
  await restored.reserve(request()); await restored.reserve(request());
  const saved = JSON.parse(await readFile(join(dir, '.budgets/state.json')));
  assert.equal(Object.hasOwn(saved.entries, id), false);
  assert.equal(saved.archive.requests, 0);
  assert.equal(saved.archive.possibleUnsent, 0);
});

test('compaction keeps an old request whose completion has not been confirmed', async t => {
  let at = Date.parse('2026-11-23T10:00:00Z'); const { usage } = await ledger(t, () => at), pending = request();
  await usage.reserve(pending); await usage.start(pending.physicalRequestId); await usage.markStarted(pending.physicalRequestId);
  at += 25 * 86400000; await usage.reserve(request());
  const entry = usage.file.data.entries[pending.physicalRequestId];
  assert.ok(entry); assert.equal(entry.state, 'started'); assert.equal(entry.settledAt, undefined);
});

test('a refused recovery write keeps history available and blocks manual and scheduled generation until restart', async t => {
  const { dir, usage } = await ledger(t, Date.now), pending = request();
  await usage.reserve(pending); await usage.start(pending.physicalRequestId); await usage.close();
  const path = join(dir, '.budgets', 'state.json'), original = await readFile(path);
  const store = new RunStore(dir); await store.init();
  const saved = await store.save({ id: randomUUID(), kind: 'candy', model: 'fixture/one', status: 'completed',
    createdAt: new Date().toISOString(), content: 'saved answer', candy: { verdict: 'match', answer: 21 } });
  const rename = fs.rename, blocked = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path) throw Object.assign(new Error('fixture ledger write refused'), { code: 'EACCES' });
    return rename(from, to);
  });
  let scheduler;
  t.mock.method(Scheduler.prototype, 'start', function () { scheduler = this; });
  const upstream = await fakeGateway(t);
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url, bankSource: dir });
  t.after(() => service.close()); await service.ready;
  const token = (await (await fetch(service.url)).text()).match(/name="pelican-token" content="([^"]+)"/)[1];
  const headers = { 'x-pelican-token': token, 'content-type': 'application/json' };
  const api = async (route, body) => {
    const response = await fetch(service.url + 'api/' + route, { headers, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    assert.ok(response.ok, `${route} ${response.status}`); return response.json();
  };
  assert.match((await api('bootstrap')).recovery.usageError, /用量账本/);
  assert.equal((await api('runs/' + saved.id)).content, 'saved answer');
  blocked.mock.restore(); // Even if the disk recovers, this service must keep the original ledger paused.
  const { runs: [manual] } = await api('runs', { kind: 'candy', models: [{ id: 'fixture/one' }] });
  const { favorite } = await api('favorites/save', { modelId: 'fixture/two' });
  const due = new Date((scheduler.lastMinute + 1) * 60000);
  await api('schedules/save', { favoriteIds: [favorite.id], kinds: ['candy'], enabled: true, mode: 'times',
    timeZone: 'UTC', days: [due.getUTCDay()], times: [due.toISOString().slice(11, 16)] });
  await api('schedules/settings', { enabled: true }); await scheduler.tick(due);
  const failed = await waitFor(async () => {
    const runs = (await api('runs')).runs.filter(run => run.id !== saved.id);
    return runs.length === 2 && runs.every(run => run.status === 'error') && runs;
  });
  assert.ok(failed.some(run => run.id === manual.id));
  assert.ok(failed.some(run => run.id !== manual.id && run.source === 'automatic'));
  for (const run of failed) assert.equal((await api('runs/' + run.id)).failureKind, 'usage_storage');
  assert.equal(upstream.seen.requests.length, 0);
  await service.close(); assert.deepEqual(await readFile(path), original);
  const restored = new UsageLedger(dir); await restored.init(); t.after(() => restored.close());
  assert.equal(restored.recoveryError, '');
  assert.equal(JSON.parse(await readFile(path)).entries[pending.physicalRequestId].possibleUnsent, true);
  await issue(restored);
});

test('an unstarted request may cross midnight and is counted on the actual fetch date', async t => {
  let at = Date.parse('2026-11-23T23:59:59Z'); const { usage } = await ledger(t, () => at), input = request();
  await usage.reserve(input); at += 2000; await usage.start(input.physicalRequestId); await usage.markStarted(input.physicalRequestId);
  await usage.observe(input.physicalRequestId, { total_tokens: 30 }, 1);
  assert.equal(usage.summary().day, '2026-11-24'); assert.equal(usage.summary().knownRequests, 1);
});

test('releasing an unsent request leaves a certain zero while unknown issued tokens stay unknown', async t => {
  const { usage } = await ledger(t), pending = request(); await usage.reserve(pending); await usage.release(pending.physicalRequestId);
  assert.equal(usage.summary().knownRequests, 0); assert.equal(usage.summary().tokens, 0);
  await issue(usage, request(), null);
  assert.equal(usage.summary().knownRequests, 1); assert.equal(usage.summary().tokens, null); assert.equal(usage.summary().unknownUsage, 1);
});

test('the ledger keeps accepting requests after an unrepresentable token total is archived', async t => {
  let at = Date.parse('2026-11-23T10:00:00Z'); const { dir, usage } = await ledger(t, () => at);
  await issue(usage, request('fixture', ''), Number.MAX_SAFE_INTEGER);
  await issue(usage, request(), 1);
  assert.equal(usage.summary().providers[0].tokens, null);

  at += 4 * 86400000;
  await issue(usage, request(), 30);
  await usage.close();
  const restored = new UsageLedger(dir, { now: () => at, timeZone: 'UTC' });
  t.after(() => restored.close()); await restored.init();
  assert.equal(restored.recoveryError, '');
  assert.equal(restored.summary().tokens, 30);

  at += 4 * 86400000;
  await issue(restored, request(), 45);
  assert.equal(restored.summary().tokens, 45);
  const { archive } = JSON.parse(await readFile(join(dir, '.budgets', 'state.json'), 'utf8'));
  assert.equal(archive.requests, 3);
  assert.equal(archive.tokens, null);
});

test('stored quota configuration is migrated away without changing manual parameters or queue rules', async t => {
  const dir = await temporary(t), settings = new Settings(dir); await settings.init();
  const before = settings.snapshot(); await settings.close();
  const queue = { providerConcurrency: 2, accountConcurrency: 0, minIntervalMs: 1001, providers: {}, accounts: {} };
  await writeFile(join(dir, '.settings', 'state.json'), JSON.stringify({ ...before, schema: 2, revision: 9, queue, budget: oldLimits }));
  const restored = new Settings(dir, { capabilities: { usage: true, queue: true } }); await restored.init(); t.after(() => restored.close());
  assert.equal(Object.hasOwn(restored.snapshot(), 'budget'), false);
  assert.deepEqual(restored.snapshot().manual, before.manual); assert.deepEqual(restored.snapshot().queue, queue);
  assert.equal(restored.snapshot().revision, 10);
  const saved = JSON.parse(await readFile(join(dir, '.settings', 'state.json'), 'utf8'));
  assert.equal(Object.hasOwn(saved, 'budget'), false);
  await assert.rejects(restored.save({ expectedRevision: 10, patch: { budget: oldLimits } }), /未知|无效/);
});

test('old configuration imports ignore deleted quota settings and new exports contain no quota group', async t => {
  const env = await enhancementSetup(t), transfer = new ConfigTransfer({ ...env, dir: env.dir });
  const document = transfer.export(); document.payload.settings.budget = oldLimits; document.digest = configDigest(document.payload);
  const preview = await transfer.preview({ document, choices: { settings: { budget: 'overwrite' } } });
  await transfer.apply({ token: preview.token, confirm: true });
  assert.equal(Object.hasOwn(env.settings.snapshot(), 'budget'), false);
  assert.equal(Object.hasOwn(transfer.export().payload.settings, 'budget'), false);
});

test('the read-only daily usage endpoint reports issued requests without starting a model request', async t => {
  const dir = await temporary(t), upstream = await fakeGateway(t), service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  const page = await (await fetch(service.url)).text(), token = page.match(/name="pelican-token" content="([^"]+)"/)[1];
  const response = await fetch(service.url + 'api/usage', { headers: { 'x-pelican-token': token } });
  assert.equal(response.status, 200); const value = await response.json();
  assert.equal(value.knownRequests, 0); assert.equal(value.tokens, 0); assert.equal(upstream.seen.requests.length, 0);
});
