import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enhancementSetup } from './enhancement-helpers.mjs';
import { waitFor } from './helpers.mjs';
import { sampleFingerprint } from '../lib/fingerprint-sample.mjs';
import { Gateway, upstreamError } from '../lib/gateway.mjs';
const ledger = await import('../lib/usage-ledger.mjs');
const policyModule = await import('../lib/queue-policy.mjs').catch(() => ({}));
async function standalone(t, now = () => Date.parse('2026-11-22T12:00:00Z')) {
  const dir = await mkdtemp(join(tmpdir(), 'usage-bd-'));
  const usage = new ledger.UsageLedger(dir, { now, timeZone: 'UTC' }); await usage.init();
  t.after(async () => { await usage.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, usage };
}
const request = () => ({ physicalRequestId: randomUUID(), runId: randomUUID(), provider: 'fixture', accountId: 'a', admissionPolicyHash: 'test' });

test('concurrent requests are independently recorded and only unsent reservations may be released', async t => {
  const { usage } = await standalone(t), choices = await Promise.all([usage.reserve(request()), usage.reserve(request())]);
  await usage.release(choices[0].reservation.physicalRequestId);
  await usage.start(choices[1].reservation.physicalRequestId); await usage.markStarted(choices[1].reservation.physicalRequestId);
  await assert.rejects(usage.release(choices[1].reservation.physicalRequestId), /已发出/);
  assert.equal(usage.summary().knownRequests, 1);
});

test('usage is cumulative per local request, ignores late revisions and never refunds a rollback', async t => {
  const { usage } = await standalone(t);
  const { reservation } = await usage.reserve(request()); await usage.start(reservation.physicalRequestId);
  await usage.observe(reservation.physicalRequestId, { total_tokens: 30 }, 1);
  await usage.observe(reservation.physicalRequestId, { total_tokens: 30 }, 2);
  await usage.observe(reservation.physicalRequestId, { total_tokens: 10 }, 1);
  assert.equal(usage.summary().tokens, 30);
  await usage.observe(reservation.physicalRequestId, { total_tokens: 20 }, 3);
  assert.equal(usage.summary().tokens, 30); assert.equal(usage.summary().usageNeedsReview, 1);
});

test('restart releases reserved entries and conservatively counts starting with unknown usage', async t => {
  const { dir, usage } = await standalone(t);
  const a = await usage.reserve(request()), b = await usage.reserve(request());
  await usage.start(b.reservation.physicalRequestId); await usage.close();
  const restored = new ledger.UsageLedger(dir, { now: () => Date.parse('2026-11-22T12:01:00Z'), timeZone: 'UTC' }); await restored.init();
  t.after(() => restored.close());
  assert.equal(restored.summary().knownRequests, 1);
  assert.equal(restored.summary().unknownUsage, 1);
  assert.equal(restored.file.data.entries[a.reservation.physicalRequestId].state, 'released');
  assert.equal(restored.file.data.entries[b.reservation.physicalRequestId].possibleUnsent, true);
});

test('a late usage response remains attached to the fetch day after midnight', async t => {
  let now = Date.parse('2026-11-22T23:59:59Z');
  const { usage } = await standalone(t, () => now), value = await usage.reserve(request()); now += 2000;
  await usage.start(value.reservation.physicalRequestId); await usage.markStarted(value.reservation.physicalRequestId);
  now += 86400000; await usage.observe(value.reservation.physicalRequestId, { total_tokens: 45 }, 1);
  assert.equal(usage.summary().knownRequests, 0); assert.equal(usage.file.data.entries[value.reservation.physicalRequestId].day, '2026-11-23');
});

test('429 cooling scans another account instead of blocking every target', async t => {
  const { runner, seen, settings } = await enhancementSetup(t, { handler({ account, complete, res }) { if (account === 'a') { res.writeHead(429, { 'retry-after': '120' }); res.end('{}'); } else complete(); } });
  await settings.save({ expectedRevision: settings.snapshot().revision, patch: { queue: { providerConcurrency: 0, accountConcurrency: 1, minIntervalMs: 0, providers: {}, accounts: {} } } });
  const runs = await runner.submit({ kind: 'candy', concurrency: 1, targets: ['a', 'a', 'b'].map((id, index) => ({ modelId: index === 1 ? 'fixture/two' : 'fixture/one', account: { mode: 'pinned', id } })) });
  await waitFor(() => runner.get(runs[2].id)?.status === 'completed');
  assert.deepEqual(seen.map(item => item.account), ['a', 'b']);
  assert.equal(runner.get(runs[1].id).status, 'queued');
  assert.equal(runner.get(runs[1].id).queueReason, 'cooldown');
  await runner.cancel(runs[1].id);
});

test('a damaged cooldown file leaves all requests queued with a storage reason and an actionable event', async t => {
  const { runner, seen } = await enhancementSetup(t); const events = [];
  runner.subscribe(value => { if (value.type === 'queue-error') events.push(value); });
  runner.queuePolicy.file.pause(Error('damaged cooldown state'));
  const runs = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }, { id: 'fixture/two' }] });
  await waitFor(() => !runner.pumping);
  assert.equal(seen.length, 0); assert.ok(runs.every(run => runner.get(run.id).status === 'queued'));
  assert.deepEqual(runner.queueStatus().queued.map(value => value.reason), ['queue_storage', 'queue_storage']);
  assert.ok(events.some(value => /冷却|离线恢复/.test(value.error)));
});

test('disk failure refuses generation and cancellation during admission never calls fetch', async t => {
  const { runner, seen } = await enhancementSetup(t);
  assert.ok(runner.usage, 'Runner requires the real usage ledger');
  let release; const prior = runner.usage.file.commit.bind(runner.usage.file);
  runner.usage.file.commit = async next => { await new Promise(resolve => { release = resolve; }); return prior(next); };
  const [run] = await runner.submit({ kind: 'candy', targets: [{ modelId: 'fixture/one' }] });
  await waitFor(() => release);
  runner.pump(); runner.pump();
  const cancelling = runner.cancel(run.id); release();
  runner.usage.file.commit = prior; await cancelling;
  await waitFor(() => !runner.busy(run.id));
  assert.equal(seen.length, 0); assert.equal(runner.get(run.id).status, 'cancelled');
  runner.usage.file.commit = async () => { throw Error('disk full'); };
  const [failed] = await runner.submit({ kind: 'candy', targets: [{ modelId: 'fixture/two' }] });
  await waitFor(() => runner.get(failed.id)?.status === 'error');
  assert.equal(seen.length, 0); assert.equal(runner.get(failed.id).failureKind, 'usage_storage');
});

test('cancellation during durable fetch-start releases usage and never dispatches', async t => {
  const { dir, runner, seen, settings } = await enhancementSetup(t), usage = runner.usage;
  await settings.save({ expectedRevision: settings.snapshot().revision, patch: { queue: {
    ...policyModule.DEFAULT_QUEUE, minIntervalMs: 60000,
  } } });
  let enteredResolve, releaseWrite;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  const gate = new Promise(resolve => { releaseWrite = resolve; });
  const file = runner.queuePolicy.file, replace = file.replace.bind(file);
  file.replace = async (path, ...args) => {
    if (path === file.path) { enteredResolve(); await gate; }
    return replace(path, ...args);
  };
  const [run] = await runner.submit({ kind: 'candy', targets: [{ modelId: 'fixture/one' }] });
  await entered;
  const cancelling = runner.cancel(run.id);
  releaseWrite();
  await cancelling;
  file.replace = replace;
  await waitFor(() => !runner.busy(run.id));

  const saved = runner.get(run.id), physical = saved.physicalRequests[0];
  const entry = usage.file.data.entries[physical.physicalRequestId];
  assert.equal(seen.length, 0);
  assert.equal(saved.status, 'cancelled');
  assert.equal(physical.state, 'released');
  assert.equal(entry.state, 'released');
  assert.equal(entry.startedAt, null);
  assert.deepEqual(runner.queuePolicy.lastStarted, new Map());
  assert.deepEqual(JSON.parse(await readFile(join(dir, '.queue', 'state.json'))).lastStarted, {});
});

test('a slow durable start crossing midnight does not consume the next interval or shift the usage day', async context => {
  let wall = Date.parse('2026-12-01T23:59:30Z'), monotonic = 0;
  const sent = [], policy = { ...policyModule.DEFAULT_QUEUE, minIntervalMs: 60000 };
  const { runner, dir } = await enhancementSetup(context, { settings: { queue: policy }, handler: ({ complete }) => { sent.push(wall); complete(); } });
  const queue = runner.queuePolicy, usage = runner.usage, replace = queue.file.replace.bind(queue.file);
  queue.now = usage.now = () => wall;
  queue.monotonicNow = () => monotonic;
  usage.timeZone = 'UTC';
  queue.file.replace = async (path, ...args) => {
    if (path === queue.file.path && !monotonic) { wall += 50000; monotonic += 50000; }
    return replace(path, ...args);
  };
  const [first] = await runner.submit({ kind: 'candy', targets: [{ modelId: 'fixture/one' }] });
  await waitFor(() => sent.length === 1 && !runner.busy(first.id));
  const run = runner.get(first.id), physical = run.physicalRequests[0];
  assert.equal(physical.startedAt, new Date(sent[0]).toISOString());
  assert.equal(usage.file.data.entries[physical.physicalRequestId].day, '2026-12-02');
  assert.equal(usage.summary().knownRequests, 1);
  queue.noteFailure(run, { upstreamStatus: 429, retryAfterMs: 10000 });
  wall += 10001; monotonic += 10001;
  assert.deepEqual(queue.check(run, []), { allowed: false, reason: 'cooldown', until: sent[0] + 60000 });
  await runner.close();
  const restored = new policyModule.QueuePolicy(() => policy, { dir, now: () => wall, monotonicNow: () => monotonic });
  await restored.init();
  try {
    assert.deepEqual(restored.check(run, []), { allowed: false, reason: 'cooldown', until: sent[0] + 60000 });
    wall += 49998; monotonic += 49998;
    assert.equal(restored.check(run, []).allowed, false);
    wall++; monotonic++;
    assert.equal(restored.check(run, []).allowed, true);
  } finally { await restored.close(); }
});

test('a crash between dispatch and confirmation restores one full interval and no more', async context => {
  let wall = 1000;
  const policy = { ...policyModule.DEFAULT_QUEUE, minIntervalMs: 60000 };
  const { runner, dir, seen } = await enhancementSetup(context, { settings: { queue: policy } });
  const queue = runner.queuePolicy, replace = queue.file.replace.bind(queue.file);
  queue.now = queue.monotonicNow = runner.usage.now = () => wall;
  let prewritten = false;
  queue.file.replace = async (path, ...args) => {
    if (path === queue.file.path) {
      if (prewritten) throw Error('confirmation unavailable');
      prewritten = true;
      wall += 70000;
    }
    return replace(path, ...args);
  };
  const [first] = await runner.submit({ kind: 'candy', targets: [{ modelId: 'fixture/one', account: { mode: 'pinned', id: 'a' } }] });
  await waitFor(() => seen.length === 1 && !runner.busy(first.id));
  const run = runner.get(first.id);
  await runner.close();
  assert.match(queue.status().recoveryError, /confirmation unavailable/);
  for (const elapsed of [0, 10000]) {
    wall += elapsed;
    const restored = new policyModule.QueuePolicy(() => policy, { now: () => wall, dir });
    await restored.init();
    try {
      assert.deepEqual(restored.check(run, []), { allowed: false, reason: 'cooldown', until: 131000 });
      assert.equal(restored.check({ ...run, provider: 'other' }, []).allowed, true);
    } finally { await restored.close(); }
  }
});

test('an overlapping cancelled preparation never replaces an earlier ticket’s actual dispatch', async context => {
  let wall = 1000, policy = { ...policyModule.DEFAULT_QUEUE };
  const dir = await mkdtemp(join(tmpdir(), 'queue-overlap-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const queue = new policyModule.QueuePolicy(() => policy, { now: () => wall, dir });
  await queue.init();
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  const first = await queue.prepareStart(run);
  assert.equal(queue.check(run, []).allowed, true);
  const second = await queue.prepareStart(run);
  wall += 70000;
  await queue.started(run, wall, first);
  await queue.cancelStarted(second);
  await queue.close();
  wall += 100;
  policy = { ...policy, minIntervalMs: 60000 };
  const restored = new policyModule.QueuePolicy(() => policy, { now: () => wall, dir });
  await restored.init();
  try {
    assert.deepEqual(restored.check(run, []), { allowed: false, reason: 'cooldown', until: 131000 });
  } finally { await restored.close(); }
});

test('a combined write protects both accounts until dispatch even if the interval elapses while preparing', async context => {
  let now = 1000;
  const { runner } = await enhancementSetup(context);
  const queue = runner.queuePolicy, revision = queue.file.data.revision;
  queue.now = queue.monotonicNow = () => now;
  queue.policy = () => ({ ...policyModule.DEFAULT_QUEUE, providers: { fixture: { concurrency: 0, intervalMs: 0 } }, minIntervalMs: 60000 });
  const runs = ['a', 'b'].map(id => ({ model: 'fixture/one', provider: 'fixture', accountTarget: { mode: 'pinned', id } }));
  const tickets = await Promise.all(runs.map(run => queue.prepareStart(run)));
  assert.equal(queue.file.data.revision, revision + 1);
  assert.equal(queue.file.data.pendingStarts.length, 3);
  now += 70000;
  for (const [index, run] of runs.entries()) {
    assert.equal(queue.check(run, []).allowed, false);
    assert.equal(queue.check(run, [], tickets[index]).allowed, true);
  }
  await Promise.all([queue.started(runs[0], now, tickets[0]), queue.cancelStarted(tickets[1])]);
  assert.equal(queue.file.data.pendingStarts, undefined);
  assert.equal(queue.check(runs[0], []).until, 131000);
  assert.equal(queue.check(runs[1], []).allowed, true);
});

test('a pinned account disabled during durable start is rejected before dispatch and releases the reservation', async context => {
  const { runner, seen, candidates } = await enhancementSetup(context);
  const queue = runner.queuePolicy, prepare = queue.prepareStart.bind(queue);
  context.mock.method(queue, 'prepareStart', async run => {
    const ticket = await prepare(run);
    candidates[0].enabled = false;
    return ticket;
  });
  const [run] = await runner.submit({ kind: 'candy', targets: [{ modelId: 'fixture/one', account: { mode: 'pinned', id: 'a' } }] });
  await waitFor(() => !runner.busy(run.id) && !['running', 'queued'].includes(runner.get(run.id).status));
  assert.equal(seen.length, 0);
  assert.equal(runner.get(run.id).failureKind, 'target_unavailable');
  assert.equal(runner.get(run.id).physicalRequests[0].state, 'released');
  assert.equal(runner.usage.summary().knownRequests, 0);
  assert.deepEqual(queue.file.data.lastStarted, {});
  assert.equal(queue.pendingStarts.size, 0);
});

for (const fingerprint of [false, true]) test(`direct ${fingerprint ? 'sample' : 'generation'} rejects a binding changed during durable start`, async context => {
  let binding = 'a'.repeat(64), dispatched = 0, sent = 0;
  const { gateway } = await enhancementSetup(context, { gatewayOptions: { directTransport: {
    capabilities: () => ({ verified: true, apis: ['chat_completions'], binding, accountId: 'a' }),
    async prepare(request) {
      if (request.binding !== binding) throw Object.assign(Error('直连绑定已变化'), { status: 409 });
      return this.send;
    },
    async send() { sent++; throw Error('stale binding was sent'); },
  } } });
  const clientSelection = { route: 'direct', effective: 'standard', binding };
  const options = { beforeFetch: async () => {}, onFetch: async () => { binding = 'b'.repeat(64); }, onDispatch: () => { dispatched++; } };
  if (fingerprint) {
    const sample = await sampleFingerprint(gateway, { model: 'fixture/one', api: 'chat_completions', effort: '', maxTokens: 1, clientSelection },
      { prompt: 'test', expected_count: 320 }, options);
    assert.equal(sample.failureKind, 'target_unavailable');
  } else {
    await assert.rejects(gateway.generate({ model: 'fixture/one', messages: [] }, { ...options, clientSelection }), { status: 409 });
  }
  assert.equal(dispatched, 0);
  assert.equal(sent, 0);
});

test('a fingerprint sample rechecks its pinned account after durable start', async context => {
  const { gateway, seen, candidates } = await enhancementSetup(context);
  let dispatched = 0;
  const sample = await sampleFingerprint(gateway, { model: 'fixture/one', account: 'a', api: 'chat_completions', effort: '', maxTokens: 1 },
    { prompt: 'test', expected_count: 320 }, { beforeFetch: async () => {}, onFetch: async () => { candidates[0].enabled = false; }, onDispatch: () => { dispatched++; } });
  assert.equal(seen.length, 0);
  assert.equal(dispatched, 0);
  assert.equal(sample.failureKind, 'target_unavailable');
});

test('direct transport does not dispatch when an async pre-fetch hook is aborted', async () => {
  let enteredResolve, releaseHook, sent = 0, dispatched = 0;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  const gate = new Promise(resolve => { releaseHook = resolve; });
  const gateway = new Gateway({ url: 'http://127.0.0.1:1', directTransport: {
    capabilities: () => ({ verified: true, apis: ['chat_completions'], clients: [], binding: 'a'.repeat(64), accountId: 'a' }),
    async send() { sent++; throw Error('cancelled direct transport must not be called'); },
  } });
  const controller = new AbortController();
  const pending = gateway.generate({ model: 'fixture/one', api: 'chat_completions', url: 'http://unused/v1/chat/completions',
    headers: {}, body: { model: 'one', messages: [] } }, {
    signal: controller.signal, clientSelection: { route: 'direct', effective: 'standard' },
    onFetch: async () => { enteredResolve(); await gate; },
    onDispatch: () => { dispatched++; },
  });
  await entered;
  controller.abort();
  releaseHook();
  await assert.rejects(pending, error => error.name === 'AbortError');
  assert.equal(sent, 0);
  assert.equal(dispatched, 0);
});

test('rolling back a cancelled start never erases a newer same-scope interval', async () => {
  let now = 1000;
  const queue = new policyModule.QueuePolicy(() => ({ ...policyModule.DEFAULT_QUEUE, minIntervalMs: 60000 }), { now: () => now });
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  const cancelled = await queue.prepareStart(run);
  now += 100;
  const confirmed = await queue.prepareStart(run);
  await queue.started(run, now, confirmed);
  await queue.cancelStarted(cancelled);
  assert.equal(queue.lastStarted.get('provider:fixture'), 1100);
  now = 61099;
  assert.deepEqual(queue.check(run, []), { allowed: false, reason: 'cooldown', until: 61100 });
  now = 61100;
  assert.deepEqual(queue.check(run, []), { allowed: true });
});

test('queue rules enforce provider/account limits and long Retry-After without timer overflow', () => {
  assert.equal(typeof policyModule.QueuePolicy, 'function', 'Missing admission policy');
  const queue = new policyModule.QueuePolicy(() => ({ providerConcurrency: 1, accountConcurrency: 1, minIntervalMs: 0, providers: {}, accounts: {} }), { now: () => 1000 });
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  assert.equal(queue.check(run, [{ run }]).reason, 'provider_limit');
  queue.noteFailure(run, { upstreamStatus: 429, retryAfterMs: 172800000 });
  const repeated = queue.noteFailure(run, { upstreamStatus: 429, retryAfterMs: 1000 });
  assert.equal(repeated.cooldownUntil, queue.status().cooldowns[0].until);
  assert.equal(queue.check(run, []).until, 172801000);
  assert.equal(queue.nextDelay(172801000), 3600000);
  assert.equal(queue.check({ ...run, accountTarget: { mode: 'pinned', id: 'b' } }, []).allowed, true);
});

test('queue checks skip active runs when concurrency is disabled but still enforce intervals and 429s', () => {
  let now = 1000, settings = policyModule.DEFAULT_QUEUE, reads = 0;
  const queue = new policyModule.QueuePolicy(() => settings, { now: () => now });
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  const active = [{ get run() { reads++; return run; } }];
  assert.deepEqual(queue.check(run, active), { allowed: true });
  queue.started(run);
  settings = policyModule.validateQueue({ ...settings, providerConcurrency: 1, accountConcurrency: 1,
    providers: { fixture: { concurrency: 0, intervalMs: 100 } },
    accounts: { [policyModule.accountScope('fixture', 'a')]: { concurrency: 0, intervalMs: 200 } } });
  assert.deepEqual(queue.check(run, active), { allowed: false, reason: 'cooldown', until: 1200 });
  queue.noteFailure(run, { upstreamStatus: 429, retryAfterMs: 2000 });
  assert.deepEqual(queue.check(run, active), { allowed: false, reason: 'cooldown', until: 3000 });
  now = 3000;
  assert.deepEqual(queue.check(run, active), { allowed: true });
  assert.equal(reads, 0);
});

test('queue checks prioritize provider limits and only resolve relevant active accounts until blocked', context => {
  let settings = { ...policyModule.DEFAULT_QUEUE, providerConcurrency: 2, accountConcurrency: 1 };
  const queue = new policyModule.QueuePolicy(() => settings);
  const scopes = context.mock.method(queue, 'scopes').mock;
  const run = { provider: 'fixture', model: 'fixture/one', clientSelection: { boundAccountId: 'a' } };
  const pinned = { provider: 'fixture', model: 'fixture/two', accountTarget: { mode: 'pinned', id: 'a' } };
  const active = [{ run: { ...pinned, provider: 'other', model: 'other/two' } }, { run: pinned },
    { run: { ...pinned, accountTarget: { mode: 'pinned', id: 'b' } } }];
  assert.deepEqual(queue.check(run, active), { allowed: false, reason: 'provider_limit' });
  assert.equal(scopes.callCount(), 1);
  scopes.resetCalls();
  settings = { ...settings, providerConcurrency: 0 };
  assert.deepEqual(queue.check(run, active), { allowed: false, reason: 'account_limit' });
  assert.deepEqual(scopes.calls.map(call => call.arguments[0]), [run, pinned]);
  active.splice(1, 1);
  assert.deepEqual(queue.check(run, active), { allowed: true });
});

test('last-started queue scopes are swept after every supported interval has expired', () => {
  let now = 1000;
  const queue = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => now });
  for (let index = 0; index < 400; index++) queue.started({ provider: 'fixture-' + index, model: 'fixture/model-' + index, accountTarget: { mode: 'pinned', id: 'account-' + index } });
  assert.equal(queue.lastStarted.size, 800);
  now += 2147483647;
  queue.status();
  assert.equal(queue.lastStarted.size, 672);
  for (let index = 0; index < 6; index++) queue.status();
  assert.equal(queue.lastStarted.size, 0);
});

test('last-started cleanup preserves intervals added later and does not apply disabled limits after a clock rollback', () => {
  let now = 2147484647, queueSettings = policyModule.DEFAULT_QUEUE;
  const queue = new policyModule.QueuePolicy(() => queueSettings, { now: () => now });
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  queue.started(run);
  now -= 1000;
  assert.deepEqual(queue.check(run, []), { allowed: true });
  now += 61000;
  queueSettings = policyModule.validateQueue({ ...queueSettings, minIntervalMs: 2147483647 });
  assert.deepEqual(queue.check(run, []), { allowed: false, reason: 'cooldown', until: 4294968294 });
  now = 4294968294;
  assert.deepEqual(queue.check(run, []), { allowed: true });
  assert.equal(queue.lastStarted.size, 0);
});

test('queued recovery time stays consistent with the actual 429 cooldown after a clock adjustment', async context => {
  const { runner, seen } = await enhancementSetup(context);
  let wall = 172800000, mono = 100;
  const policy = runner.queuePolicy;
  policy.now = () => wall; policy.monotonicNow = () => mono;
  policy.noteFailure({ provider: 'fixture', model: 'fixture/one' }, { upstreamStatus: 429, retryAfterMs: 60000 });
  const [run] = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }] });
  await waitFor(() => !runner.pumping);
  wall -= 86400000; mono += 100;
  const status = runner.queueStatus();
  assert.equal(status.cooldowns[0].until, wall + 59900);
  assert.equal(status.queued[0].until, status.cooldowns[0].until);
  assert.equal(seen.length, 0);
  await runner.cancel(run.id);
});

for (const jump of [86400000, -86400000]) test(`429 duration survives a wall-clock jump of ${jump} ms and restart`, async context => {
  let wall = 172800000, mono = 100;
  const { dir } = await standalone(context);
  const open = async () => {
    const queue = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { dir, now: () => wall, monotonicNow: () => mono });
    await queue.init();
    return queue;
  };
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  const other = { ...run, accountTarget: { mode: 'pinned', id: 'b' } };
  const queue = await open();
  queue.noteFailure(run, { upstreamStatus: 429, retryAfterMs: 60000 });
  await queue.file.pending;
  wall += jump; mono += 100;
  assert.deepEqual(queue.check(run, []), { allowed: false, reason: 'cooldown', until: wall + 59900 });
  assert.equal(queue.check(other, []).allowed, true);
  assert.equal(queue.status().cooldowns[0].until, wall + 59900);
  await queue.close();
  mono = 0;
  const restored = await open();
  try {
    assert.equal(restored.noteFailure(run, { upstreamStatus: 429, retryAfterMs: 1000 }).cooldownUntil, wall + 59900);
    mono += 59899; wall += 59899;
    assert.equal(restored.check(run, []).allowed, false);
    mono++; wall++;
    assert.deepEqual(restored.check(run, []), { allowed: true });
    assert.deepEqual(restored.status().cooldowns, []);
  } finally { await restored.close(); }
});

test('a live clock jump before a clean restart preserves the remaining start interval', async context => {
  const { dir } = await standalone(context);
  let wall = 172800000, mono = 0;
  const policy = { ...policyModule.DEFAULT_QUEUE, minIntervalMs: 60000 };
  const open = async () => {
    const queue = new policyModule.QueuePolicy(() => policy, { dir, now: () => wall, monotonicNow: () => mono });
    await queue.init();
    return queue;
  };
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  const queue = await open();
  await queue.started(run);
  wall += 86400000; mono += 100;
  await queue.close();
  mono = 0;
  const restored = await open();
  try {
    assert.deepEqual(restored.check(run, []), { allowed: false, reason: 'cooldown', until: wall + 59900 });
    wall += 59900; mono += 59900;
    assert.deepEqual(restored.check(run, []), { allowed: true });
  } finally { await restored.close(); }
});

test('minimum intervals use elapsed monotonic time instead of expiring on wall-clock jumps', async () => {
  let wall = 1000, monotonic = 0;
  const queue = new policyModule.QueuePolicy(() => ({ ...policyModule.DEFAULT_QUEUE, minIntervalMs: 60000 }), {
    now: () => wall, monotonicNow: () => monotonic,
  });
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  await queue.started(run, wall);

  wall += 60000;
  monotonic += 100;
  assert.deepEqual(queue.check(run, []), { allowed: false, reason: 'cooldown', until: wall + 59900 });
  wall = 2000;
  assert.deepEqual(queue.check(run, []), { allowed: false, reason: 'cooldown', until: wall + 59900 });
  monotonic = 60000;
  assert.deepEqual(queue.check(run, []), { allowed: true });
});

test('a wall-clock jump cannot sweep a persisted maximum interval before monotonic time expires', async t => {
  let wall = 1000, monotonic = 0;
  const dir = await mkdtemp(join(tmpdir(), 'queue-monotonic-sweep-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const policy = { ...policyModule.DEFAULT_QUEUE, minIntervalMs: 2147483647 };
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  const queue = new policyModule.QueuePolicy(() => policy, { now: () => wall, monotonicNow: () => monotonic, dir });
  await queue.init();
  await queue.started(run, wall);

  wall += 2147483647;
  monotonic = 100;
  assert.equal(queue.check(run, []).allowed, false);
  wall = 2000;
  assert.equal(queue.check(run, []).allowed, false);
  monotonic = 2147483647;
  assert.deepEqual(queue.check(run, []), { allowed: true });
  assert.equal(queue.lastStarted.size, 0);
  await queue.close();
});

test('minimum interval restoration after a clock rollback waits one bounded interval using monotonic time', async t => {
  let wall = 1000, monotonic = 0;
  const dir = await mkdtemp(join(tmpdir(), 'queue-monotonic-restart-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const policy = { ...policyModule.DEFAULT_QUEUE, minIntervalMs: 60000 };
  const run = { provider: 'fixture', model: 'fixture/one', accountTarget: { mode: 'pinned', id: 'a' } };
  const first = new policyModule.QueuePolicy(() => policy, { now: () => wall, monotonicNow: () => monotonic, dir });
  await first.init();
  await first.started(run, wall);
  await first.close();

  wall = 900;
  monotonic = 0;
  const restored = new policyModule.QueuePolicy(() => policy, { now: () => wall, monotonicNow: () => monotonic, dir });
  t.after(() => restored.close());
  await restored.init();
  assert.deepEqual(restored.check(run, []), { allowed: false, reason: 'cooldown', until: 60900 });
  wall = 61000;
  monotonic = 100;
  assert.deepEqual(restored.check(run, []), { allowed: false, reason: 'cooldown', until: 120900 });
  monotonic = 60000;
  assert.deepEqual(restored.check(run, []), { allowed: true });
});

test('provider and account minimum request intervals survive restart without shortening their remaining wait', async t => {
  let now = 1000;
  const dir = await mkdtemp(join(tmpdir(), 'queue-last-started-restart-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const run = { model: 'fixture/one', provider: 'fixture', accountTarget: { mode: 'pinned', id: 'a' } };
  const policy = { ...policyModule.DEFAULT_QUEUE, providers: { fixture: { concurrency: 0, intervalMs: 60000 } },
    accounts: { [policyModule.accountScope('fixture', 'a')]: { concurrency: 0, intervalMs: 120000 } } };
  const first = new policyModule.QueuePolicy(() => policy, { now: () => now, dir });
  await first.init();
  assert.deepEqual(first.check(run, []), { allowed: true });
  await first.started(run);
  await first.close();

  now += 10001;
  const restored = new policyModule.QueuePolicy(() => policy, { now: () => now, dir });
  await restored.init(); t.after(() => restored.close());
  assert.deepEqual(restored.check(run, []), { allowed: false, reason: 'cooldown', until: 121000 });
  assert.deepEqual(restored.check({ ...run, accountTarget: { mode: 'pinned', id: 'b' } }, []), { allowed: false, reason: 'cooldown', until: 61000 });
  assert.deepEqual(restored.check({ ...run, provider: 'other', model: 'other/one' }, []), { allowed: true });
  now = 120999;
  assert.equal(restored.check(run, []).allowed, false);
  now = 121000;
  assert.deepEqual(restored.check(run, []), { allowed: true });
});

test('persisted last-started admission fails closed when the write cannot be committed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'queue-last-started-failure-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const queue = new policyModule.QueuePolicy(() => ({ ...policyModule.DEFAULT_QUEUE, minIntervalMs: 60000 }), { now: () => 1000, dir });
  await queue.init(); t.after(() => queue.close());
  queue.file.replace = async () => { throw Error('fixture start persistence failure'); };
  const run = { model: 'fixture/one', provider: 'fixture', accountTarget: { mode: 'pinned', id: 'a' } };
  await assert.rejects(queue.started(run), /fixture start persistence failure/);
  assert.throws(() => queue.check(run, []), /冷却状态不可写|持久化失败|fixture start persistence failure/);
});

test('a failed durable start-time write prevents the upstream request from being sent', async t => {
  const { runner, seen } = await enhancementSetup(t);
  runner.queuePolicy.file.replace = async () => { throw Error('fixture start persistence failure'); };
  const [run] = await runner.submit({ kind: 'candy', targets: [{ modelId: 'fixture/one' }] });
  await waitFor(() => runner.get(run.id)?.status === 'error');
  assert.equal(seen.length, 0);
  assert.match(runner.queueStatus().recoveryError, /fixture start persistence failure/);
});

test('compaction retains current time-zone windows and all observed lifetime totals',async t=>{
  let at=Date.parse('2026-11-22T12:00:00Z');const {usage}=await standalone(t,()=>at);
  const first=await usage.reserve(request());await usage.start(first.reservation.physicalRequestId);await usage.markStarted(first.reservation.physicalRequestId,at);await usage.observe(first.reservation.physicalRequestId,{total_tokens:30},1);await usage.complete(first.reservation.physicalRequestId);
  at+=4*86400000;const second=await usage.reserve(request());await usage.start(second.reservation.physicalRequestId);await usage.markStarted(second.reservation.physicalRequestId,at);await usage.observe(second.reservation.physicalRequestId,{total_tokens:45},1);await usage.complete(second.reservation.physicalRequestId);
  assert.ok(!usage.file.data.entries[first.reservation.physicalRequestId]);assert.ok(usage.file.data.entries[second.reservation.physicalRequestId]);
  assert.equal(usage.summary().knownRequests,1);assert.equal(usage.summary().tokens,45);assert.equal(usage.file.snapshot().archive.requests,1);assert.equal(usage.file.snapshot().archive.tokens,30);
});

test('failed cooldown persistence preserves the active local block and corrupt restart fails closed',async t=>{
  const {dir,runner}=await enhancementSetup(t),queue=runner.queuePolicy,run={model:'fixture/one',provider:'fixture',accountTarget:{mode:'pinned',id:'a'}};
  queue.noteFailure(run,{upstreamStatus:429,retryAfterMs:120000});await queue.file.pending;
  const scope=queue.status().cooldowns[0].scope;queue.file.replace=async()=>{throw Error('disk full');};queue.noteFailure(run,{upstreamStatus:429,retryAfterMs:180000});await queue.file.pending.catch(()=>{});assert.ok(queue.status().cooldowns.some(item=>item.scope===scope));assert.throws(()=>queue.check(run,[]),/冷却|恢复|写入/);
  await queue.close();await writeFile(join(dir,'.queue','state.json'),'broken');const restored=new policyModule.QueuePolicy(()=>policyModule.DEFAULT_QUEUE,{dir});await restored.init();t.after(()=>restored.close());assert.throws(()=>restored.check(run,[]),/冷却|恢复|写入/);
});

test('concurrent cooldown write failures preserve the first recovery cause without error growth', async t => {
  const { runner } = await enhancementSetup(t), queue = runner.queuePolicy;
  queue.file.replace = async () => { throw Error('first disk failure'); };
  for (const provider of ['fixture-a', 'fixture-b', 'fixture-c', 'fixture-d']) {
    queue.noteFailure({ model: provider + '/one', provider, accountTarget: { mode: 'pinned', id: 'a' } }, { upstreamStatus: 429, retryAfterMs: 120000 });
  }
  await queue.file.pending.catch(() => {});
  const recoveryError = queue.status().recoveryError;
  assert.match(recoveryError, /first disk failure/);
  assert.equal(recoveryError.length < 300, true);
  assert.equal((recoveryError.match(/first disk failure/g) || []).length, 1);
});

test('expired cooldown cleanup failure keeps startup available and pauses queue admissions', async t => {
  let now = 2000;
  const dir = await mkdtemp(join(tmpdir(), 'queue-cooldown-startup-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const queueDir = join(dir, '.queue');
  await mkdir(queueDir);
  await writeFile(join(queueDir, 'state.json'), JSON.stringify({ schema: 1, revision: 3, cooldowns: { 'provider:fixture': 1000 } }));
  const queue = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => now, dir });
  queue.file.replace = async () => { throw Error('fixture cleanup write failed'); };
  await assert.doesNotReject(queue.init());
  t.after(() => queue.close());
  assert.match(queue.status().recoveryError, /持久化失败|cleanup write failed|fixture cleanup write failed/);
  assert.throws(() => queue.check({ model: 'fixture/one', provider: 'fixture', accountTarget: { mode: 'auto' } }, []), /冷却状态不可写|持久化失败/);
});

test('fractional Retry-After is rounded to durable integer milliseconds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'queue-cooldown-fraction-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const queue = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => 1000, dir });
  await queue.init();
  t.after(() => queue.close());
  const run = { model: 'fixture/one', provider: 'fixture', accountTarget: { mode: 'pinned', id: 'a' } };
  queue.noteFailure(run, { upstreamStatus: 429, retryAfterMs: 1234.5 });
  await queue.file.pending;
  assert.equal(queue.check(run, []).until, 2235);
  assert.equal(Number.isSafeInteger(queue.check(run, []).until), true);
});

test('untrusted Retry-After cannot persist a cooldown beyond the supported timer interval', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'queue-cooldown-retry-cap-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const now = 1000, maxDelay = 2147483647;
  const response = new Response('{}', { status: 429, headers: { 'retry-after': '999999999999' } });
  const error = upstreamError('fixture', response);
  assert.equal(error.retryAfterMs, 999999999999000);
  const queue = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => now, dir });
  await queue.init();
  const run = { model: 'fixture/one', provider: 'fixture', accountTarget: { mode: 'pinned', id: 'a' } };
  queue.noteFailure(run, error);
  await queue.file.pending;
  const expectedUntil = now + maxDelay;
  assert.equal(queue.check(run, []).until, expectedUntil);
  const scope = queue.status().cooldowns[0].scope;
  const statePath = join(dir, '.queue', 'state.json');
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).cooldowns[scope], expectedUntil);
  await queue.close();

  await writeFile(statePath, JSON.stringify({ schema: 1, revision: 2, cooldowns: { [scope]: 1000000000000000 } }));
  const restored = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => now, dir });
  await restored.init();
  assert.equal(restored.check(run, []).until, expectedUntil);
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).cooldowns[scope], expectedUntil);
  await restored.close();
});

test('cooldown persistence size overflow sets the same fail-closed recovery state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'queue-cooldown-capacity-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const queue = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => 1000, dir });
  await queue.init();
  t.after(() => queue.close());
  queue.file.maxBytes = 64;
  const run = { model: 'fixture/one', provider: 'fixture', accountTarget: { mode: 'pinned', id: 'a' } };
  queue.noteFailure(run, { upstreamStatus: 429, retryAfterMs: 120000 });
  await queue.file.pending.catch(() => {});
  assert.match(queue.status().recoveryError, /413|超出|持久化失败/);
  assert.throws(() => queue.check(run, []), /冷却状态不可写|持久化失败/);
});

test('queue cooldown persistence drops expired scopes while keeping active scopes after restart', async t => {
  let now = 1000;
  const dir = await mkdtemp(join(tmpdir(), 'queue-cooldown-gc-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const queue = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => now, dir });
  await queue.init();
  const expired = { model: 'fixture/one', provider: 'fixture', accountTarget: { mode: 'pinned', id: 'a' } };
  const active = { ...expired, accountTarget: { mode: 'pinned', id: 'b' } };
  const statePath = join(dir, '.queue', 'state.json');
  queue.noteFailure(expired, { upstreamStatus: 429, retryAfterMs: 1000 });
  await queue.file.pending;
  assert.equal(queue.check(expired, []).until, 2000);

  now = 2000;
  queue.noteFailure(active, { upstreamStatus: 429, retryAfterMs: 2000 });
  await queue.close();
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).cooldowns, { 'account:["fixture","b"]': 4000 });

  const restored = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => now, dir });
  await restored.init();
  assert.equal(restored.check(expired, []).allowed, true);
  assert.equal(restored.check(active, []).until, 4000);
  await restored.close();

  now = 4000;
  const restarted = new policyModule.QueuePolicy(() => policyModule.DEFAULT_QUEUE, { now: () => now, dir });
  await restarted.init();
  assert.equal(restarted.check(active, []).allowed, true);
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).cooldowns, {});
  await restarted.close();
});

test('fingerprint propagates a not-yet-fetched readmission decision without turning it into sample failure',async()=>{
  const gateway=Object.assign(new Gateway({url:'http://127.0.0.1:9',key:'fixture'}),{route:async()=>({})});
  await assert.rejects(sampleFingerprint(gateway,{model:'fixture/one',api:'chat_completions',effort:'',maxTokens:1},{prompt:'test',expected_count:320},{beforeFetch:()=>{throw Object.assign(Error('readmit'),{readmit:true});}}),error=>error.readmit===true);
});

test('cancelled unstarted physical metadata is persisted as released',async t=>{
  const {runner,store,seen}=await enhancementSetup(t);const generate=runner.gateway.generate.bind(runner.gateway);
  runner.gateway.generate=async(payload,options)=>{runner.cancel(runner.list()[0].id).catch(()=>{});await Promise.resolve();return generate(payload,options);};
  const [run]=await runner.submit({kind:'candy',targets:[{modelId:'fixture/one'}]});await waitFor(()=>!runner.busy(run.id)&&runner.get(run.id)?.status==='cancelled');
  const disk=JSON.parse(await readFile(join(store.dir,run.id,'run.json'),'utf8'));assert.equal(disk.physicalRequests[0].state,'released');assert.equal(seen.length,0);
});
