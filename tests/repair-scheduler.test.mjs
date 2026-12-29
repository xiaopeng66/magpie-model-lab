import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Scheduler, occurrence, dailySlots } from "../lib/scheduler.mjs";
import { Favorites } from "../lib/favorites.mjs";
import { Runner } from "../lib/runner.mjs";
import { RunStore } from "../lib/store.mjs";
import { Gateway } from "../lib/gateway.mjs";
import { temporary, fakeGateway } from "./helpers.mjs";

const plan = { id: "fixture", revision: 1, enabled: true, mode: "times", times: ["00:00"], days: [0, 1, 2, 3, 4, 5, 6], timeZone: "UTC", favoriteIds: [], kinds: ["candy"] };
const planBaseline = value => ({ id: value.id, revision: value.revision, name: value.name, favoriteIds: [...value.favoriteIds], kinds: [...value.kinds],
  mode: value.mode, times: [...value.times], intervalMinutes: value.intervalMinutes, start: value.start, end: value.end, allDay: value.allDay,
  days: [...value.days], timeZone: value.timeZone, enabled: value.enabled, resumeAfter: value.resumeAfter ?? null });

test('claims compact to current schedule slots before exceeding the favorites file cap', async t => {
  const upstream = await fakeGateway(t), dir = await temporary(t), store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) }); t.after(() => runner.close());
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  const now = new Date('2026-12-22T23:59:00.000Z');
  t.mock.method(Date, 'now', () => now.getTime());
  const times = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:59`), due = [], currentClaims = [], previousClaims = [];
  await favorites.transact(state => {
    for (let index = 0; index < 100; index++) {
      const favorite = favorites.applyFavorite(state, {}, { id: `fixture/model-${index}`, name: `Model ${index}`, provider: 'fixture', providerName: 'Fixture', efforts: [] });
      const scheduled = { ...plan, id: randomUUID(), name: `Plan ${index}`, times, favoriteIds: [favorite.id] };
      state.plans.push(scheduled);
      for (let hour = 0; hour < 24; hour++) {
        const time = times[hour];
        for (const date of ['2026-12-20', '2026-12-21']) previousClaims.push({
          key: `${scheduled.id}:1:${date}:${time}`, at: `${date}T${time}:00.000Z`, state: 'started', runId: randomUUID() });
        if (hour < 23) {
          const currentAt = `2026-12-22T${time}:00.000Z`;
          currentClaims.push({ key: `${scheduled.id}:1:2026-12-22:${time}`, at: currentAt, state: 'started', runId: randomUUID() });
        }
      }
      due.push({ key: `${scheduled.id}:1:2026-12-22:23:59`, at: now.toISOString(), local: '2026-12-22 23:59',
        expiresAt: new Date(now.getTime() + 60000).toISOString(), plan: scheduled });
    }
    const bytes = claims => Buffer.byteLength(JSON.stringify({ ...state, claims }));
    let low = 0, high = previousClaims.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (bytes([...currentClaims, ...previousClaims.slice(0, middle)]) <= favorites.file.maxBytes - 5000) low = middle;
      else high = middle - 1;
    }
    state.claims.push(...currentClaims, ...previousClaims.slice(0, low));
  }, now);
  const countBefore = favorites.state.claims.length, bytesBefore = (await readFile(favorites.path)).length;
  const bytesWithoutCompaction = Buffer.byteLength(JSON.stringify({ ...favorites.state, claims: [...favorites.state.claims, ...due.map(item => ({ key: item.key, at: now.toISOString() }))] }));
  assert.ok(bytesBefore <= favorites.file.maxBytes);
  assert.ok(bytesWithoutCompaction > favorites.file.maxBytes);
  assert.equal((await favorites.claim(due, now.toISOString())).length, 100);
  assert.ok(favorites.state.claims.length < countBefore);
  assert.equal(favorites.state.claims.some(claim => claim.key === previousClaims[0].key), false);
  assert.ok(due.every(item => favorites.state.claims.some(claim => claim.key === item.key)));
  assert.ok((await readFile(favorites.path)).length <= favorites.file.maxBytes);
  await favorites.close();
  const restored = new Favorites({ dir, runner }); await restored.init(); t.after(() => restored.close());
  assert.deepEqual(await restored.claim(due, now.toISOString()), []);
});

test('hourly schedules can claim and finish new slots near the file limit without repeating recent slots after restart', async t => {
  const upstream = await fakeGateway(t), dir = await temporary(t), store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) }); t.after(() => runner.close());
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  const now = new Date(Math.floor(Date.now() / 86400000) * 86400000);
  const times = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);
  await favorites.transact(state => {
    for (let i = 0; i < 24; i++) {
      const f = favorites.applyFavorite(state, {}, { id: `fixture/${i}`, name: 'test', provider: 'fixture', providerName: 'Test', efforts: [] });
      for (const kind of ['candy', 'pelican']) state.plans.push({ ...plan, id: randomUUID(), name: kind, times, favoriteIds: [f.id], kinds: [kind] });
    }
    for (let h = 128; h >= 1; h--) {
      const at = new Date(now.getTime() - h * 3600000).toISOString();
      for (const p of state.plans) state.claims.push({ key: `${p.id}:1:${at.slice(0, 10)}:${at.slice(11, 16)}`, at, state: 'started', runId: randomUUID() });
    }
  });
  const previous = favorites.state.claims[0];
  const cache = new Map();
  const due = favorites.state.plans.map(p => occurrence(p, now, cache));
  assert.equal((await favorites.claim(due, now.toISOString())).length, 48);
  await favorites.setClaimOutcome([{ triggerKey: due[0].key }], { state: 'error', reason: 'no result' });
  await favorites.close();
  const restored = new Favorites({ dir, runner }); await restored.init(); t.after(() => restored.close());
  assert.deepEqual(await restored.claim(due, now.toISOString()), []);
  assert.equal(restored.state.plans.length, 48);
  assert.equal(restored.state.claims.some(c => c.key === previous.key), false);
  assert.equal(restored.state.claims.find(c => c.key === due[0].key).reason, 'no result');
  assert.equal(upstream.seen.requests.length, 0);
});

test('claim watermarks prevent an evicted slot from replaying after clock rollback', async t => {
  const upstream = await fakeGateway(t), dir = await temporary(t), store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) }); t.after(() => runner.close());
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  let scheduled;
  await favorites.transact(state => {
    const favorite = favorites.applyFavorite(state, {}, { id: 'fixture/model', name: 'Model', provider: 'fixture', providerName: 'Fixture', efforts: [] });
    scheduled = { ...plan, id: randomUUID(), favoriteIds: [favorite.id] };
    state.plans.push(scheduled);
  });
  const occurrence = { key: `${scheduled.id}:1:2026-12-21:00:00`, at: '2026-12-21T00:00:00.000Z', plan: scheduled };
  assert.equal((await favorites.claim([occurrence], occurrence.at)).length, 1);
  await favorites.close();
  const legacy = JSON.parse(await readFile(favorites.path, 'utf8')); delete legacy.claimWatermarks;
  legacy.claims[0].at = '2026-12-21T00:00:41.000Z';
  await writeFile(favorites.path, JSON.stringify(legacy, null, 2));
  const migrated = new Favorites({ dir, runner }); await migrated.init(); t.after(() => migrated.close());
  assert.deepEqual(migrated.state.claimWatermarks, [{ planId: scheduled.id, revision: 1, at: occurrence.at }]);
  assert.deepEqual(await migrated.claim([occurrence], occurrence.at), []);
  assert.deepEqual(JSON.parse(await readFile(migrated.path, 'utf8')).claimWatermarks, [{ planId: scheduled.id, revision: 1, at: occurrence.at }]);
  assert.equal(Object.hasOwn(migrated.snapshot(), 'claimWatermarks'), false);
  await migrated.transact(state => {
    state.claims.push(...Array.from({ length: 21000 }, (_, index) => ({ key: `old-${index}`, at: '2026-12-21T12:00:00.000Z' })));
  }, new Date('2026-12-24T00:00:00.000Z'));
  assert.equal(migrated.state.claims.some(claim => claim.key === occurrence.key), false);
  assert.equal(migrated.state.claimWatermarks.find(item => item.planId === scheduled.id)?.at, occurrence.at);
  await migrated.close();
  const restored = new Favorites({ dir, runner }); await restored.init(); t.after(() => restored.close());
  const rolledBack = { ...occurrence, at: '2026-12-21T00:00:00.000Z' };
  assert.deepEqual(await restored.claim([rolledBack], rolledBack.at), []);
  await restored.removePlan({ id: scheduled.id, expectedPlan: planBaseline(restored.state.plans.find(item => item.id === scheduled.id)) });
  assert.equal(restored.state.claimWatermarks.some(item => item.planId === scheduled.id), false);
});

test('visible claims and watermarks can still make a valid near-capacity configuration reject the next due slot', async t => {
  const upstream = await fakeGateway(t), dir = await temporary(t), store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) }); t.after(() => runner.close());
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  const dueAt = '2026-12-24T23:00:00.000Z', scheduledDate = dueAt.slice(0, 10);
  let fixtureInfo;
  await favorites.transact(state => {
    const maxBytes = favorites.file.maxBytes, baseLimit = Math.floor(maxBytes * 0.35);
    for (let index = 0; index < 500; index++) {
      const favorite = favorites.applyFavorite(state, {}, { id: 'fixture/capacity-' + index, name: 'Capacity ' + index, provider: 'fixture', providerName: 'Fixture', efforts: [] });
      const times = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0') + ':00');
      for (const kind of ['candy', 'pelican']) state.plans.push({ ...plan, id: randomUUID(), name: kind + ' ' + index, times, favoriteIds: [favorite.id], kinds: [kind] });
      if (Buffer.byteLength(JSON.stringify(state)) > baseLimit) { state.favorites.pop(); state.plans.splice(-2); break; }
    }
    state.claimWatermarks = state.plans.map(item => ({ planId: item.id, revision: item.revision, at: '2026-12-24T22:00:00.000Z' }));
    const possible = state.plans.flatMap(item => Array.from({ length: 23 }, (_, hour) => {
      const time = String(hour).padStart(2, '0') + ':00';
      return { key: item.id + ':' + item.revision + ':' + scheduledDate + ':' + time, at: '2026-12-24T' + time + ':00.000Z', state: 'started', runId: randomUUID() };
    }));
    let low = 0, high = possible.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (Buffer.byteLength(JSON.stringify({ ...state, claims: possible.slice(0, middle) })) <= maxBytes - 64) low = middle;
      else high = middle - 1;
    }
    state.claims.push(...possible.slice(0, low));
    fixtureInfo = { planCount: state.plans.length, visibleClaimCount: low, bytes: Buffer.byteLength(favorites.file.encode(state)) };
  }, new Date(dueAt));
  assert.ok(fixtureInfo.planCount > 100);
  assert.ok(fixtureInfo.visibleClaimCount > fixtureInfo.planCount);
  assert.ok(fixtureInfo.planCount >= 300 && fixtureInfo.planCount <= 450);
  assert.ok(fixtureInfo.visibleClaimCount > 2000);
  assert.ok(fixtureInfo.bytes >= favorites.file.maxBytes - 256);
  const due = favorites.state.plans.map(item => ({ key: item.id + ':' + item.revision + ':' + scheduledDate + ':23:00', at: dueAt, plan: item }));
  const before = JSON.stringify(favorites.state);
  await assert.rejects(favorites.claim(due, dueAt), error => error.status === 413);
  assert.equal(JSON.stringify(favorites.state), before);
});

test('a minute must fit every outcome before claiming, including a shared first run time and revision rollover', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: Date.parse('2032-03-01T00:00:00Z') });
  const dir = await temporary(context), store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: {} }), favorites = new Favorites({ dir, runner }); await favorites.init();
  context.after(async () => { await favorites.close(); await runner.close(); });
  const at = new Date();
  await favorites.transact(state => {
    const favorite = favorites.applyFavorite(state, {}, { id: 'fixture/one', name: 'One', provider: 'fixture', providerName: 'Fixture', efforts: [] });
    for (const kind of ['candy', 'pelican']) state.plans.push({ ...plan, id: randomUUID(), name: kind, favoriteIds: [favorite.id], kinds: [kind] });
  });
  while (favorites.state.revision < 6) await favorites.settings({ concurrency: 3 });
  const due = favorites.state.plans.map(item => occurrence(item, at));
  const projected = { ...favorites.state, revision: 11,
    favorites: favorites.state.favorites.map(item => ({ ...item, lastRunAt: at.toISOString() })),
    claims: due.map(item => ({ key: item.key, at: at.toISOString(), state: 'started', runId: randomUUID() })),
    claimWatermarks: due.map(item => ({ planId: item.plan.id, revision: item.plan.revision, at: item.at })) };
  const capacity = Buffer.byteLength(favorites.file.encode(projected));
  const original = await readFile(favorites.path, 'utf8');
  favorites.file.maxBytes = capacity - 1;
  await assert.rejects(favorites.claim(due, at.toISOString()), { status: 413 });
  assert.equal(await readFile(favorites.path, 'utf8'), original);
  assert.deepEqual([favorites.state.claims.length, favorites.state.claimWatermarks.length, favorites.state.revision], [0, 0, 6]);
  favorites.file.maxBytes = capacity;
  assert.equal((await favorites.claim(due, at.toISOString())).length, 2);
  await favorites.setClaimOutcome([{ triggerKey: due[0].key }], { state: 'error', reason: '错'.repeat(53) });
  await favorites.transact(state => { state.favorites[0].lastRunAt = at.toISOString(); });
  await favorites.setClaimOutcome([{ triggerKey: due[1].key }], { state: 'started', runId: projected.claims[1].runId });
  assert.deepEqual(favorites.state.claims.map(item => item.state), ['error', 'started']);
  assert.ok(Buffer.byteLength(await readFile(favorites.path)) <= capacity);
  assert.deepEqual(await favorites.claim(due, at.toISOString()), []);
});

test('a result write failure never relabels a submitted request or skips another claimed target', async context => {
  const attempted = [], writes = [], messages = [];
  const plans = ['candy', 'pelican'].map(kind => ({ ...plan, id: randomUUID(), favoriteIds: ['target'], kinds: [kind] }));
  const favorites = { state: { enabled: true, plans }, runner: { pump() {}, emit(type, event) { messages.push([type, event.error]); } },
    claim: async due => due,
    run: async target => { attempted.push(target.kinds[0]); return { runs: [{ id: randomUUID() }], errors: [] }; },
    setClaimOutcome: async (refs, outcome) => {
      writes.push([refs[0].id, outcome.state]);
      if (refs[0].id === plans[0].id) throw new Error('模拟写回失败');
    } };
  const scheduler = new Scheduler(favorites, () => new Date('2032-02-29T23:59:00Z'));
  context.after(() => scheduler.close());
  await scheduler.tick(new Date('2032-03-01T00:00:00Z'));
  await scheduler.tick(new Date('2032-03-01T00:00:05Z'));
  assert.deepEqual(attempted, ['candy', 'pelican']);
  assert.deepEqual(writes, plans.map(item => [item.id, 'started']));
  assert.equal(messages.length, 1); assert.equal(messages[0][0], 'schedule-error'); assert.match(messages[0][1], /模拟写回失败/);
});

test('retired plan revisions release their own claims without removing paused or unrecognized records', async context => {
  const dir = await temporary(context), store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: {} }), favorites = new Favorites({ dir, runner }); await favorites.init();
  context.after(async () => { await favorites.close(); await runner.close(); });
  const at = new Date('2032-03-01T00:00:00Z');
  await favorites.transact(state => {
    const favorite = favorites.applyFavorite(state, {}, { id: 'fixture/one', name: 'One', provider: 'fixture', providerName: 'Fixture', efforts: [] });
    for (const kind of ['candy', 'pelican']) state.plans.push({ ...plan, id: randomUUID(), name: kind, favoriteIds: [favorite.id], kinds: [kind] });
    state.claims.push({ key: 'legacy', at: at.toISOString() });
  });
  const due = favorites.state.plans.map(item => occurrence(item, at));
  await favorites.claim(due, at.toISOString());
  await favorites.savePlan({ ...due[0].plan, expectedPlan: planBaseline(due[0].plan), enabled: false });
  await favorites.savePlan({ ...due[1].plan, expectedPlan: planBaseline(due[1].plan), enabled: false, times: ['12:00'] });
  assert.deepEqual(favorites.state.claims.map(item => item.key), ['legacy', due[0].key]);
  assert.deepEqual(favorites.state.claimWatermarks, favorites.state.plans.map(item => ({ planId: item.id, revision: item.revision, at: at.toISOString() })));
  await favorites.remove({ id: due[0].plan.favoriteIds[0] });
  assert.deepEqual(JSON.parse(await readFile(favorites.path, 'utf8')).claims.map(item => item.key), ['legacy']);
  assert.deepEqual(favorites.state.claimWatermarks, []);
});

test('a favorites snapshot shares clock conversions without sharing plan state or time zones', async context => {
  const runner = { catalog: [], runs: new Map() };
  const favorites = new Favorites({ dir: await temporary(context), runner });
  for (let index = 0; index < 12; index++) {
    const model = { id: `fixture/${index}`, name: 'Model', provider: 'fixture', providerName: 'Fixture', efforts: [] };
    runner.catalog.push(model);
    const favorite = favorites.applyFavorite(favorites.state, {}, model);
    for (const kind of ['candy', 'pelican']) favorites.state.plans.push({ ...plan, id: randomUUID(),
      timeZone: index % 2 ? 'UTC' : 'America/New_York', times: ['01:30', '02:30'], enabled: kind === 'candy',
      favoriteIds: [favorite.id], kinds: [kind] });
  }
  const first = favorites.state.plans[0];
  favorites.state.claims.push({ key: `${first.id}:1:2026-03-08:01:30`, state: 'error', reason: 'fixture' });
  const conversions = context.mock.method(Intl.DateTimeFormat.prototype, 'formatToParts');
  const { plans } = favorites.snapshot(new Date('2026-03-08T06:45:00Z'));
  assert.equal(plans[0].today.slots[0].state, 'error');
  assert.equal(plans[1].today.slots[0].state, 'paused');
  assert.equal(plans[2].today.slots[1].at, '2026-03-08T02:30:00.000Z');
  assert.deepEqual(plans[4].today.slots.map(slot => [slot.at, slot.state]), [['2026-03-08T06:30:00.000Z', 'missed'], [null, 'skipped']]);
  assert.equal(new Set(plans.flatMap(item => item.today.slots.map(slot => slot.key))).size, 48);
  assert.ok(conversions.mock.callCount() < 48, `Repeated timezone conversions: ${conversions.mock.callCount()}`);
  assert.equal(favorites.snapshot(new Date('2026-03-09T05:00:00Z')).plans[4].today.slots[1].at, '2026-03-09T06:30:00.000Z');
});

test('favorites only read automatic history when there are visible slots and once across plans', async context => {
  const model = { id: 'fixture/model', name: 'Model', provider: 'fixture', providerName: 'Fixture', efforts: [] };
  const runner = { catalog: [model], runs: new Map() };
  const favorites = new Favorites({ dir: await temporary(context), runner });
  const favorite = favorites.applyFavorite(favorites.state, {}, model);
  const run = { id: randomUUID(), favoriteId: favorite.id, model: model.id, source: 'automatic', kind: 'candy',
    scheduledAt: '2026-11-02T00:00:00.000Z', status: 'completed' };
  runner.runs.set(run.id, run);
  const reads = context.mock.method(runner.runs, 'values');
  assert.deepEqual(favorites.snapshot().plans, []);
  for (const kind of ['candy', 'pelican']) favorites.state.plans.push({ ...plan, id: randomUUID(),
    days: [1], favoriteIds: [favorite.id], kinds: [kind] });
  const sunday = favorites.snapshot(new Date('2026-11-01T12:00:00Z'));
  assert.ok(sunday.plans.every(item => item.today.slots.length === 0));
  assert.equal(reads.mock.callCount(), 0);
  const monday = favorites.snapshot(new Date('2026-11-02T12:00:00Z'));
  assert.equal(monday.plans[0].today.slots[0].runId, run.id);
  assert.equal(monday.plans[1].today.slots[0].state, 'missed');
  assert.equal(reads.mock.callCount(), 1);
});

test('claim compaction keeps overnight local slots without resolving each UTC instant', async context => {
  const favorites = new Favorites({ dir: await temporary(context), runner: {} });
  const night = { ...plan, id: randomUUID(), mode: 'interval', days: [6], allDay: false, intervalMinutes: 60,
    start: '23:30', end: '03:30', timeZone: 'America/New_York', enabled: false };
  favorites.state.plans.push(night);
  const visible = ['2026-03-07:23:30', '2026-03-08:00:30', '2026-03-08:01:30', '2026-03-08:02:30'];
  const keys = visible.map(slot => `${night.id}:1:${slot}`);
  favorites.state.claims = [...keys, `${night.id}:1:2026-03-08:03:30`].map(key => ({ key, at: '2026-03-08T05:00:00.000Z' }));
  favorites.file.maxBytes = 4096;
  const conversions = context.mock.method(Intl.DateTimeFormat.prototype, 'formatToParts');
  favorites.compactClaimsIfNeeded(favorites.state, new Date('2026-03-08T06:45:00Z'));
  assert.deepEqual(favorites.state.claims.map(claim => claim.key), keys);
  assert.ok(conversions.mock.callCount() <= 1, `Unnecessary UTC resolution: ${conversions.mock.callCount()}`);
});

test("A100-007: simultaneous schedules reuse timezone/window conversion work before claiming", async t => {
  const original = Intl.DateTimeFormat.prototype.formatToParts; let calls = 0, claims;
  t.mock.method(Intl.DateTimeFormat.prototype, "formatToParts", function (...args) { calls++; return original.apply(this, args); });
  const favorites = { state: { enabled: true, plans: Array.from({ length: 200 }, (_, i) => ({ ...plan, id: String(i) })) }, runner: { pump() {} },
    claim: async due => { claims = due; return []; } };
  const scheduler = new Scheduler(favorites, () => new Date("2026-11-20T23:59:00Z")); t.after(() => scheduler.close());
  await scheduler.tick(new Date("2026-11-21T00:00:04Z"));
  assert.equal(claims.length, 200); assert.equal(new Set(claims.map(item => item.key)).size, 200);
  assert.ok(claims.every(item => item.at === "2026-11-21T00:00:00.000Z" && item.expiresAt === "2026-11-22T00:00:00.000Z"));
  assert.ok(calls < 2000, `Expected shared minute scan; observed ${calls} timezone conversions`);
});

test('a failed claim does not skip the next consecutive minute or retry an expired minute', async context => {
  const attempts = [];
  const favorites = { state: { enabled: true, plans: [{ ...plan, times: ['00:00', '00:01', '00:03'] }] }, runner: { pump() {} }, claim: async due => {
    attempts.push(due[0].at);
    if (attempts.length === 1) throw new Error('temporary claim failure');
    return [];
  } };
  const scheduler = new Scheduler(favorites, () => new Date('2026-11-20T23:59:00Z'));
  context.after(() => scheduler.close());
  await assert.rejects(scheduler.tick(new Date('2026-11-21T00:00:04Z')), /temporary claim failure/);
  for (const time of ['00:01:04', '00:01:09', '00:00:04', '00:03:04']) await scheduler.tick(new Date(`2026-11-21T${time}Z`));
  assert.deepEqual(attempts, ['2026-11-21T00:00:00.000Z', '2026-11-21T00:01:00.000Z']);
});

test('a queued scheduler tick uses the clock at execution rather than replaying a missed slot', async context => {
  let now = new Date('2026-11-20T23:59:00Z');
  const attempts = [];
  const favorites = { state: { enabled: true, plans: [plan] }, runner: { pump() {} }, claim: async due => { attempts.push(due[0].at); return []; } };
  const scheduler = new Scheduler(favorites, () => now);
  context.after(() => scheduler.close());
  now = new Date('2026-11-21T00:00:04Z');
  const pending = scheduler.tick();
  now = new Date('2026-11-21T00:03:04Z');
  await pending;
  assert.deepEqual(attempts, []);
});

test('scheduler retries a failed claim within the same minute', async t => {
  let attempts = 0;
  const duePlan = { ...plan, id: 'retry-plan', times: ['00:00'], favoriteIds: ['favorite'], kinds: ['candy'] };
  const favorites = { state: { enabled: true, plans: [duePlan] }, runner: { pump() {} }, claim: async () => {
    attempts++; if (attempts === 1) throw Object.assign(new Error('temporary claim failure'), { status: 413 });
    return [];
  } };
  const scheduler = new Scheduler(favorites, () => new Date('2026-11-20T23:59:00Z')); t.after(() => scheduler.close());
  await assert.rejects(scheduler.tick(new Date('2026-11-21T00:00:04Z')), /temporary claim failure/);
  assert.equal(attempts, 1);
  await scheduler.tick(new Date('2026-11-21T00:00:09Z'));
  assert.equal(attempts, 2);
});

for (const mode of ["times", "interval"]) test(`A100-008: ${mode} rollback slot triggers only at its first UTC mapping`, () => {
  const dst = { ...plan, mode, timeZone: "America/New_York", times: ["01:30"], allDay: false, start: "01:30", end: "02:30", intervalMinutes: 60 };
  assert.equal(occurrence(dst, new Date("2026-11-01T05:30:04Z")).at, "2026-11-01T05:30:00.000Z");
  assert.equal(dailySlots(dst, new Date("2026-11-01T06:00:00Z")).slots[0].state, "missed");
  assert.equal(occurrence(dst, new Date("2026-11-01T06:30:04Z")), null);
  assert.equal(dailySlots(dst, new Date("2026-11-02T06:00:00Z")).slots[0].at, "2026-11-02T06:30:00.000Z");
  assert.equal(occurrence(dst, new Date("2026-11-02T06:30:04Z")).at, "2026-11-02T06:30:00.000Z");
});

test("A100-008: service restarted after rollback does not claim or execute the missed first slot", async t => {
  const upstream = await fakeGateway(t), dir = await temporary(t), store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) }); t.after(() => runner.close());
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  const favorite = await favorites.save({ modelId: "fixture/one" });
  await favorites.savePlan({ ...plan, id: undefined, timeZone: "America/New_York", times: ["01:30"], favoriteIds: [favorite.id] });
  await favorites.settings({ enabled: true });
  const scheduler = new Scheduler(favorites, () => new Date("2026-11-01T06:29:00Z")); t.after(() => scheduler.close());
  await scheduler.tick(new Date("2026-11-01T06:30:04Z"));
  assert.equal(favorites.state.claims.length, 0); assert.equal(runner.list().length, 0); assert.equal(upstream.seen.requests.length, 0);
});

test("A100-007/008: DST transitions and overnight windows retain their actual expiration instants", () => {
  const ny = { ...plan, timeZone: "America/New_York", times: ["01:30", "02:30"] };
  assert.equal(occurrence(ny, new Date("2026-11-01T05:30:00Z")).expiresAt, "2026-11-02T05:00:00.000Z");
  assert.equal(occurrence(ny, new Date("2026-03-08T06:30:00Z")).expiresAt, "2026-03-09T04:00:00.000Z");
  assert.equal(dailySlots(ny, new Date("2026-03-08T12:00:00Z")).slots[1].state, "skipped");
  const overnight = { ...ny, mode: "interval", start: "23:30", end: "02:30", intervalMinutes: 60, allDay: false, days: [6] };
  assert.equal(occurrence(overnight, new Date("2026-11-01T05:30:00Z")).expiresAt, "2026-11-01T07:30:00.000Z");
  assert.equal(occurrence(overnight, new Date("2026-11-01T06:30:00Z")), null);
});
