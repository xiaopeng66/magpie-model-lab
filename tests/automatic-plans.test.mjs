import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Gateway } from "../lib/gateway.mjs";
import { Runner } from "../lib/runner.mjs";
import { RunStore } from "../lib/store.mjs";
import { Favorites, comparisonKey } from "../lib/favorites.mjs";
import * as scheduling from "../lib/scheduler.mjs";
import { temporary, fakeGateway, waitFor, FIXTURE_HTML } from "./helpers.mjs";
import { fingerprintGateway } from './fingerprint-helpers.mjs';
import { enhancementSetup } from './enhancement-helpers.mjs';

async function setup(t, handler) {
  const dir = await temporary(t), upstream = await fakeGateway(t, handler || (({ complete }) => complete("最终答案：21")));
  const store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) }); t.after(() => runner.close());
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  const one = await favorites.save({ modelId: "fixture/one" }), two = await favorites.save({ modelId: "fixture/two" });
  return { dir, upstream, runner, favorites, one, two };
}
const config = { mode: "times", times: ["09:00", "12:00", "18:00"], days: [0, 1, 2, 3, 4, 5, 6], timeZone: "Asia/Shanghai" };
const futureMinute = () => new Date((Math.floor(Date.now() / 60000) + 2) * 60000);
const planBaseline = plan => ({ id: plan.id, revision: plan.revision, name: plan.name, favoriteIds: [...plan.favoriteIds], kinds: [...plan.kinds],
  mode: plan.mode, times: [...plan.times], intervalMinutes: plan.intervalMinutes, start: plan.start, end: plan.end, allDay: plan.allDay,
  days: [...plan.days], timeZone: plan.timeZone, enabled: plan.enabled, resumeAfter: plan.resumeAfter ?? null });
const favoriteBaseline = favorite => ({ modelId: favorite.modelId, targetKey: favorite.targetKey, account: favorite.account, effort: favorite.effort,
  maxTokens: favorite.maxTokens, timeoutMs: favorite.timeoutMs, prompt: favorite.prompt, generationApis: favorite.generationApis,
  clientModes: favorite.clientModes ?? null, concurrency: favorite.concurrency, fingerprint: favorite.fingerprint });
const managementBaseline = (favorites, ids) => ({ concurrency: favorites.state.concurrency, favorites: ids.map(id => {
  const favorite = favorites.state.favorites.find(item => item.id === id);
  return { id, value: favoriteBaseline(favorite), plans: favorites.state.plans.filter(plan => plan.favoriteIds.includes(id)).map(planBaseline).sort((a, b) => a.id.localeCompare(b.id)) };
}) });
const updatePlan = (favorites, plan, patch = {}) => {
  const favorite = favorites.state.favorites.find(item => item.id === plan.favoriteIds[0]);
  return favorites.savePlan({ ...plan, ...patch, expectedPlan: planBaseline(plan), ...(patch.parameters ? { expectedFavorite: favoriteBaseline(favorite) } : {}) });
};
const createPlan = (favorites, input) => {
  const favorite = favorites.state.favorites.find(item => item.id === input.favoriteIds[0]);
  return favorites.savePlan({ ...input, ...(input.parameters ? { expectedFavorite: favoriteBaseline(favorite) } : {}) });
};

test("stale plan edits cannot restore a pause or delete a changed plan", async context => {
  const { favorites, one } = await setup(context);
  const original = await favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ["candy"], enabled: true });
  const stale = planBaseline(original);
  const paused = await favorites.savePlan({ ...original, expectedPlan: stale, enabled: false });
  assert.equal(paused.enabled, false);
  await assert.rejects(favorites.savePlan({ ...original, expectedPlan: stale, enabled: true, times: ["10:00"] }), error => error.status === 409);
  assert.equal(favorites.state.plans[0].enabled, false);
  await assert.rejects(favorites.removePlan({ id: original.id, expectedPlan: stale }), error => error.status === 409);
  assert.equal(favorites.state.plans[0].enabled, false);
});

test('a legacy schedule with repeated entries keeps the original backup and compares the effective lists after restart', async context => {
  const { dir, favorites, runner, one, upstream } = await setup(context);
  const plan = await favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ['candy'], enabled: false });
  await favorites.close();
  const legacy = structuredClone(favorites.state), [stored] = legacy.plans;
  stored.times = Array(35000).fill('09:00').concat(['18:00', '12:00']);
  stored.days = Array(35000).fill(1).concat(config.days);
  const original = JSON.stringify(legacy);
  await writeFile(favorites.path, original);
  const restored = new Favorites({ dir, runner });
  await restored.init(); context.after(() => restored.close());
  assert.equal(await readFile(favorites.path, 'utf8'), original);
  const [visible] = restored.snapshot().plans;
  assert.ok(Buffer.byteLength(JSON.stringify(planBaseline(visible))) < 65536);
  for (const change of [{ times: ['09:00'] }, { days: [1] }, { times: ['09:00', { toString: null }] }]) {
    await assert.rejects(restored.removePlan({ id: plan.id, expectedPlan: { ...planBaseline(plan), ...change } }), { status: 409 });
  }
  const edited = await restored.savePlan({ id: plan.id, expectedPlan: planBaseline(stored), name: 'updated' });
  assert.equal(edited.revision, plan.revision);
  assert.deepEqual(edited.times, config.times);
  assert.deepEqual(edited.days, config.days);
  assert.deepEqual(JSON.parse(await readFile(join(restored.dir, 'state.previous.json'), 'utf8')), legacy);
  await restored.removePlan({ id: plan.id, expectedPlan: planBaseline(edited) });
  assert.equal(upstream.seen.requests.length, 0);
});

test("stale favorite parameters and automatic concurrency cannot overwrite newer values", async context => {
  const { favorites, one } = await setup(context);
  const expected = managementBaseline(favorites, [one.id]);
  await favorites.manage({ edits: [{ id: one.id, modelId: one.modelId, maxTokens: 2048 }], removeIds: [], concurrency: 1, expected });
  await assert.rejects(favorites.manage({ edits: [{ id: one.id, modelId: one.modelId, maxTokens: 8192 }], removeIds: [], concurrency: 3, expected }), error => error.status === 409);
  assert.equal(favorites.state.favorites.find(item => item.id === one.id).maxTokens, 2048);
  assert.equal(favorites.state.concurrency, 1);
});

test("malformed expected plan baselines fail with a conflict instead of throwing during sorting", async context => {
  const { favorites, one } = await setup(context);
  const plan = await createPlan(favorites, { ...config, favoriteIds: [one.id], kinds: ["candy"] });
  const expected = managementBaseline(favorites, [one.id]);
  const originalMaxTokens = favorites.state.favorites[0].maxTokens;
  for (const plans of [null, {}, [null], [{ id: plan.id, favoriteIds: [], kinds: [] }]]) {
    const stale = structuredClone(expected);
    stale.favorites[0].plans = plans;
    const revision = favorites.state.revision;
    await assert.rejects(favorites.manage({ edits: [{ id: one.id, modelId: one.modelId, maxTokens: 2048 }], expected: stale }),
      error => error.status === 409);
    assert.equal(favorites.state.revision, revision);
    assert.equal(favorites.state.favorites[0].maxTokens, originalMaxTokens);
  }
});

test("removing an unknown favorite returns 404 inside the management transaction", async context => {
  const { favorites, one } = await setup(context);
  const expected = managementBaseline(favorites, [one.id]), revision = favorites.state.revision;
  await assert.rejects(favorites.manage({ edits: [], removeIds: [randomUUID()], expected }), error => error.status === 404);
  assert.equal(favorites.state.revision, revision);
  assert.ok(favorites.state.favorites.some(item => item.id === one.id));
});

test("automatic claim churn does not conflict with an unrelated favorite edit", async context => {
  const { favorites, one } = await setup(context);
  const due = futureMinute();
  const plan = await favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ["candy"], enabled: true, times: [due.toISOString().slice(11, 16)], timeZone: "UTC" });
  const occurrence = scheduling.occurrence(plan, due);
  assert.ok(occurrence);
  const expected = managementBaseline(favorites, [one.id]);
  await favorites.claim([occurrence], due.toISOString());
  const result = await favorites.manage({ edits: [{ id: one.id, modelId: one.modelId, maxTokens: 4096 }], removeIds: [], concurrency: expected.concurrency, expected });
  assert.deepEqual(result.edited, [one.id]);
  assert.equal(favorites.state.favorites.find(item => item.id === one.id).maxTokens, 4096);
});

for (const action of ['create', 'resume', 'reschedule', 'master']) test(`plan ${action} between minute start and polling never issues a past request`, async context => {
  const { favorites, runner, upstream, one } = await setup(context);
  const due = futureMinute().getTime();
  const times = [due, due + 60000].map(instant => new Date(instant).toISOString().slice(11, 16));
  const definition = { ...config, favoriteIds: [one.id], kinds: ['candy'], enabled: true, timeZone: 'UTC', times };
  if (action === 'master') await favorites.settings({ enabled: false });
  const prior = action === 'create' ? null : await createPlan(favorites, { ...definition, enabled: action !== 'resume', times: action === 'reschedule' ? times.slice(1) : times });
  const scheduler = new scheduling.Scheduler(favorites, () => new Date(due - 1000));
  context.after(() => scheduler.close());
  const clock = context.mock.method(Date, 'now', () => due + 1000);
  try {
    if (action === 'master') await favorites.settings({ enabled: true });
    else if (prior) await updatePlan(favorites, prior, definition);
    else await createPlan(favorites, definition);
  } finally { clock.mock.restore(); }
  await scheduler.tick(new Date(due + 4000));
  assert.deepEqual(runner.list(), []);
  assert.deepEqual(favorites.state.claims, []);
  await scheduler.tick(new Date(due + 64000));
  await waitFor(() => runner.list()[0]?.status === 'completed');
  assert.equal(upstream.seen.requests.length, 1);
  assert.equal(runner.list()[0].scheduledAt, new Date(due + 60000).toISOString());
});

test('claim rechecks a resumed plan without excluding unrelated or cosmetically edited plans', async context => {
  const { favorites, runner, dir, one, two } = await setup(context);
  const due = futureMinute();
  const definition = { ...config, timeZone: 'UTC', kinds: ['candy'], enabled: true, times: [due.toISOString().slice(11, 16)] };
  const first = await favorites.savePlan({ ...definition, favoriteIds: [one.id] });
  const second = await favorites.savePlan({ ...definition, favoriteIds: [two.id] });
  const stale = [first, second].map(plan => scheduling.occurrence(plan, due));
  assert.ok(stale.every(Boolean));
  const clock = context.mock.method(Date, 'now', () => due.getTime());
  try {
    const paused = await updatePlan(favorites, first, { enabled: false });
    await updatePlan(favorites, paused, { enabled: true });
    await updatePlan(favorites, second, { name: 'renamed' });
    await favorites.settings({ enabled: true });
  } finally { clock.mock.restore(); }
  await favorites.close();
  const restored = new Favorites({ dir, runner }); await restored.init();
  context.after(() => restored.close());
  const claimed = await restored.claim(stale, due.toISOString());
  assert.deepEqual(claimed.map(item => item.plan.id), [second.id]);
  assert.equal(scheduling.occurrence(restored.state.plans.find(plan => plan.id === first.id), due), null);
});

for (const stage of ['reserve', 'start']) {
  test(`lowering automatic concurrency during usage ${stage} defers the unsent request`, async t => {
    const replies = [];
    const { favorites, runner, seen } = await enhancementSetup(t, { handler: ({ complete }) => replies.push(complete) });
    const start = futureMinute(), next = new Date(+start + 60000);
    for (const [modelId, at] of [['fixture/one', start], ['fixture/two', next]]) {
      const favorite = await favorites.save({ modelId });
      await favorites.savePlan({ ...config, timeZone: 'UTC', times: [at.toISOString().slice(11, 16)],
        favoriteIds: [favorite.id], kinds: ['candy'], enabled: true });
    }
    await favorites.settings({ concurrency: 2 });
    const scheduler = new scheduling.Scheduler(favorites, () => new Date(+start - 60000));
    t.after(() => scheduler.close());
    await scheduler.tick(start);
    await waitFor(() => replies.length === 1);
    // Allow the first request to stay in flight while the second is awaiting a ledger write.
    const write = runner.usage[stage].bind(runner.usage);
    let entered = false, release;
    const gate = new Promise(resolve => { release = resolve; });
    t.mock.method(runner.usage, stage, async (...args) => {
      const result = await write(...args);
      entered = true; await gate;
      return result;
    });
    try {
      await scheduler.tick(next);
      await waitFor(() => entered);
      await favorites.settings({ concurrency: 1 });
    } finally { release(); }
    await waitFor(() => seen.length > 1 || runner.queueStatus().queued.some(item => item.reason === 'concurrency'));
    assert.equal(seen.length, 1, 'The second request must wait for the new automatic limit');
    replies[0]('最终答案：21');
    await waitFor(() => replies.length === 2);
    replies[1]('最终答案：21');
    await waitFor(() => runner.list().every(run => run.status === 'completed'));
    assert.equal(seen.length, 2);
    assert.equal(runner.usage.summary().knownRequests, 2);
  });
}

test('two automatic requests sharing a start write respect a lowered limit at dispatch', async context => {
  const replies = [];
  const { favorites, runner, seen } = await enhancementSetup(context, { handler: ({ complete }) => replies.push(complete) });
  const start = futureMinute();
  for (const modelId of ['fixture/one', 'fixture/two']) {
    const favorite = await favorites.save({ modelId });
    await favorites.savePlan({ ...config, timeZone: 'UTC', times: [start.toISOString().slice(11, 16)],
      favoriteIds: [favorite.id], kinds: ['candy'], enabled: true });
  }
  await favorites.settings({ enabled: true, concurrency: 2 });
  const scheduler = new scheduling.Scheduler(favorites, () => new Date(+start - 60000));
  context.after(() => scheduler.close());
  const queue = runner.queuePolicy, prepare = queue.prepareStart.bind(queue);
  let waiting = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  context.mock.method(queue, 'prepareStart', async run => {
    waiting++;
    await gate;
    return prepare(run);
  });
  try {
    await scheduler.tick(start);
    await waitFor(() => waiting === 2);
    await favorites.settings({ concurrency: 1 });
  } finally { release(); }
  await waitFor(() => replies.length > 1 || replies.length === 1 && runner.queueStatus().queued.some(item => item.reason === 'concurrency'));
  assert.equal(seen.length, 1);
  await waitFor(() => queue.pendingStarts.size === 0);
  replies[0]('最终答案：21');
  await waitFor(() => replies.length === 2);
  replies[1]('最终答案：21');
  await waitFor(() => runner.list().every(run => run.status === 'completed'));
  assert.equal(seen.length, 2);
  assert.equal(runner.usage.summary().knownRequests, 2);
  assert.equal(Object.values(runner.usage.file.data.entries).filter(entry => entry.state === 'released').length, 1);
});

for (const parameters of [{ api: 'responses' }, { maxTokens: 32 }, { prompt: 'changed' }, { effort: 'high' }, { timeoutMs: 0 }]) {
  test(`editing ${Object.keys(parameters)[0]} cancels an unsent automatic request without repeating the claimed slot`, async t => {
    const releases = [];
    const { favorites, runner, upstream, one, two } = await setup(t, ({ complete }) => releases.push(complete));
    const start = futureMinute();
    const schedule = { ...config, timeZone: 'UTC', times: [start.toISOString().slice(11, 16)], kinds: ['pelican'], enabled: true };
    await favorites.savePlan({ ...schedule, favoriteIds: [one.id] });
    const plan = await favorites.savePlan({ ...schedule, favoriteIds: [two.id] });
    await favorites.settings({ enabled: true, concurrency: 1 });
    const scheduler = new scheduling.Scheduler(favorites, () => new Date(start.getTime() - 60000));
    t.after(() => scheduler.close());
    await scheduler.tick(start);
    await waitFor(() => releases.length === 1);
    const queued = runner.list().find(run => run.favoriteId === two.id);
    assert.equal(queued.status, 'queued');
    const updated = await updatePlan(favorites, plan, { parameters });
    assert.equal(updated.revision, plan.revision);
    releases[0](FIXTURE_HTML);
    await waitFor(() => runner.get(queued.id).status === 'cancelled' || releases.length > 1);
    assert.equal(upstream.seen.requests.length, 1, 'A queued request with stale parameters must not start');
    assert.equal(runner.get(queued.id).status, 'cancelled');
    await waitFor(() => runner.list().some(run => run.favoriteId === one.id && run.status === 'completed'));
    assert.equal(favorites.snapshot(start).plans.find(current => current.id === plan.id).today.slots[0].runId, queued.id);
    assert.equal(favorites.state.claims.length, 2);
  });
}

test('editing only animation settings does not drop a queued automatic candy run', async t => {
  const releases = [];
  const { favorites, runner, upstream, one, two } = await setup(t, ({ complete }) => releases.push(complete));
  const start = futureMinute();
  const schedule = { ...config, timeZone: 'UTC', times: [start.toISOString().slice(11, 16)], kinds: ['candy'], enabled: true };
  for (const favorite of [one, two]) await favorites.savePlan({ ...schedule, favoriteIds: [favorite.id] });
  await favorites.settings({ enabled: true, concurrency: 1 });
  const scheduler = new scheduling.Scheduler(favorites, () => new Date(start.getTime() - 60000));
  t.after(() => scheduler.close());
  await scheduler.tick(start);
  await waitFor(() => releases.length === 1);
  assert.equal(runner.list().find(run => run.favoriteId === two.id).status, 'queued');
  await createPlan(favorites, { ...schedule, enabled: false, favoriteIds: [two.id], kinds: ['pelican'],
    parameters: { clientMode: 'codex', api: 'responses', prompt: 'changed animation only' } });
  releases[0]('最终答案：21');
  await waitFor(() => releases.length === 2);
  releases[1]('最终答案：21');
  await waitFor(() => runner.list().every(run => run.status === 'completed'));
  assert.equal(upstream.seen.requests.length, 2);
});

test("plans belong to exactly one model and one supported automatic test, with no duplicate kind", async t => {
  const { favorites, one, two } = await setup(t);
  await assert.rejects(favorites.savePlan({ ...config, favoriteIds: [one.id, two.id], kinds: ["candy"] }), /一个模型/);
  await assert.rejects(favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ["candy", "pelican"] }), /一种测试/);
  await assert.rejects(favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ["fingerprint"] }), /糖果.*动画/);
  const first = await favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ["candy"], enabled: true });
  await assert.rejects(favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ["candy"] }), /已存在/);
  const second = await favorites.savePlan({ ...config, favoriteIds: [two.id], kinds: ["candy"], times: ["10:00"], enabled: true });
  await updatePlan(favorites, first, { enabled: false });
  assert.equal(favorites.snapshot().plans.find(p => p.id === second.id).enabled, true);
  assert.deepEqual(favorites.snapshot().plans.find(p => p.id === second.id).times, ["10:00"]);
});

test("both schedule modes enforce 24 actual daily starts and deduplicate explicit times", async t => {
  const { favorites, one } = await setup(t), hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0") + ":00");
  const plan = await favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ["candy"], times: [...hours, "00:00"] });
  assert.equal(plan.times.length, 24);
  await assert.rejects(updatePlan(favorites, plan, { times: [...hours, "00:30"] }), /24/);
  await assert.rejects(updatePlan(favorites, plan, { mode: "interval", allDay: true, intervalMinutes: 59 }), /24/);
  const interval = await updatePlan(favorites, plan, { mode: "interval", allDay: true, intervalMinutes: 60 });
  await assert.rejects(updatePlan(favorites, interval, { mode: "interval", start: "09:00", end: "18:00", intervalMinutes: 20, allDay: false }), /27.*24/);
  const changed = await updatePlan(favorites, interval, { mode: "interval", start: "09:00", end: "18:00", intervalMinutes: 30, allDay: false });
  assert.equal(scheduling.dailySlots(changed, new Date("2026-11-16T01:00:00Z")).slots.length, 18);
});

test("slots correspond to start-day local times, including midnight and DST", () => {
  assert.equal(typeof scheduling.dailySlots, "function", "Missing daily slot projection");
  const plan = { ...config, id: "p", revision: 2, enabled: true, mode: "interval", intervalMinutes: 30, start: "23:00", end: "01:00", allDay: false, days: [1] };
  const day = scheduling.dailySlots(plan, new Date("2026-11-16T16:30:00Z"));
  assert.equal(day.date, "2026-11-16"); assert.deepEqual(day.slots.map(s => s.label), ["23:00", "23:30", "次日 00:00", "次日 00:30"]);
  assert.equal(day.slots[3].key, scheduling.occurrence(plan, new Date("2026-11-16T16:30:00Z")).key);
  assert.equal(day.slots[3].at, "2026-11-16T16:30:00.000Z");
  assert.equal(scheduling.dailySlots(plan, new Date("2026-11-17T12:00:00Z")).slots.length, 0);
  const dst = { ...config, id: "dst", revision: 1, timeZone: "America/New_York", times: ["01:30", "02:30"], enabled: true };
  const spring = scheduling.dailySlots(dst, new Date("2026-03-08T12:00:00Z"));
  assert.equal(spring.slots[1].at, null); assert.equal(spring.slots[1].state, "skipped");
  const fall = scheduling.dailySlots(dst, new Date("2026-11-01T12:00:00Z"));
  assert.equal(fall.slots.length, 2); assert.equal(fall.slots[0].at, "2026-11-01T05:30:00.000Z");
});

test("legacy shared plans split without enabling paused work; conflicts keep a recoverable backup", async t => {
  const { dir, favorites, runner, one, two } = await setup(t);
  const legacy = { ...favorites.state, schema: 1, enabled: false, plans: [
    { ...config, id: randomUUID(), revision: 1, favoriteIds: [one.id, two.id], kinds: ["candy", "fingerprint"], enabled: true, name: "旧共享" },
    { ...config, id: randomUUID(), revision: 1, favoriteIds: [one.id], kinds: ["candy"], enabled: true, name: "重叠" },
  ] };
  await writeFile(join(dir, ".favorites", "state.json"), JSON.stringify(legacy));
  const migrated = new Favorites({ dir, runner }); await migrated.init();
  assert.equal(migrated.state.schema, 3); assert.equal(migrated.state.plans.length, 2);
  assert.ok(migrated.state.plans.every(p => p.favoriteIds.length === 1 && p.kinds[0] === "candy" && !p.enabled));
  assert.match(migrated.state.plans.find(p => p.favoriteIds[0] === one.id).migrationReason, /重叠/);
  assert.deepEqual(JSON.parse(await readFile(join(dir, ".favorites", "state-v1-backup.json"), "utf8")), legacy);
  const again = new Favorites({ dir, runner }); await again.init(); assert.deepEqual(again.state.plans, migrated.state.plans);
});

test("legacy split migration remaps claimed slots and watermarks before either schema is persisted", async t => {
  const { dir, favorites, runner, one, two } = await setup(t);
  const legacyPlanId = randomUUID(), newestAt = "2026-12-24T12:01:00.000Z";
  const legacy = { ...favorites.state, schema: 1, plans: [{ ...config, id: legacyPlanId, revision: 4,
    favoriteIds: [one.id, two.id], kinds: ["candy", "pelican"], enabled: true }], claims: [
      { key: legacyPlanId + ":4:2026-12-24:09:00", at: "2026-12-24T09:01:00.000Z", state: "started" },
      { key: legacyPlanId + ":4:2026-12-24:12:00", at: "2026-12-24T12:01:00.000Z", state: "error", reason: "already attempted" },
    ] };
  delete legacy.claimWatermarks;
  await writeFile(join(dir, ".favorites", "state.json"), JSON.stringify(legacy));
  const migrated = new Favorites({ dir, runner }); await migrated.init();
  assert.equal(migrated.state.plans.length, 4);
  const versions = new Set(migrated.state.plans.map(plan => plan.id + ":1"));
  assert.equal(migrated.state.claimWatermarks.length, 4);
  assert.ok(migrated.state.claimWatermarks.every(watermark => versions.has(watermark.planId + ":" + watermark.revision)));
  assert.ok(migrated.state.claimWatermarks.every(watermark => watermark.at === newestAt));
  assert.equal(migrated.state.claims.length, 8);
  assert.ok(migrated.state.claims.some(claim => claim.key.endsWith(":2026-12-24:09:00") && claim.state === "started"));
  assert.ok(migrated.state.claims.some(claim => claim.key.endsWith(":2026-12-24:12:00") && claim.reason === "already attempted"));
  const persisted = JSON.parse(await readFile(migrated.path, "utf8"));
  assert.equal(persisted.schema, 3);
  assert.doesNotThrow(() => { migrated.file.validate(persisted); });
});

test("interruption between legacy schema migrations leaves a valid retryable schema 2 state", async t => {
  const { dir, favorites, runner, one, two } = await setup(t);
  const planId = randomUUID(), legacy = { ...favorites.state, schema: 1, plans: [{ ...config, id: planId, revision: 2,
    favoriteIds: [one.id, two.id], kinds: ["candy", "pelican"], enabled: true }], claims: [
      { key: planId + ":2:2026-12-24:09:00", at: "2026-12-24T09:00:30.000Z", state: "started" },
    ] };
  delete legacy.claimWatermarks;
  await writeFile(favorites.path, JSON.stringify(legacy));
  const interrupted = new Favorites({ dir, runner }), replace = interrupted.file.replace.bind(interrupted.file);
  interrupted.file.replace = async (path, value, verifyCurrent) => {
    if (path === interrupted.path && value.schema === 3) throw Object.assign(new Error("synthetic v2-to-v3 interruption"), { code: "EIO" });
    return replace(path, value, verifyCurrent);
  };
  await assert.rejects(interrupted.init());
  await interrupted.close();
  const intermediate = JSON.parse(await readFile(favorites.path, "utf8"));
  assert.equal(intermediate.schema, 2);
  assert.doesNotThrow(() => { favorites.file.validate(intermediate); });
  const retry = new Favorites({ dir, runner }); await retry.init();
  t.after(() => retry.close());
  assert.equal(retry.state.schema, 3);
  assert.equal(retry.state.claims.length, 4);
  assert.equal(retry.state.claimWatermarks.length, 4);
});

test("schema 2 migration reuses its backup across consecutive failed state writes without replacing other files", async context => {
  const dir = await temporary(context), runner = { store: { dir } }, retry = new Favorites({ dir, runner });
  context.after(() => retry.close());
  const legacy = { schema: 2, enabled: true, concurrency: 3, favorites: [{ id: randomUUID(), modelId: "fixture/one" }], plans: [], claims: [] };
  const original = JSON.stringify(legacy), preserved = new Map([
    [`state-v2-backup-${randomUUID()}.json`, JSON.stringify({ ...legacy, enabled: false })],
    [`state-v2-backup-${randomUUID()}.json`, "{broken"],
    ["state-v2-backup-unknown.json", original],
  ]);
  await mkdir(retry.dir);
  await writeFile(retry.path, original);
  for (const [name, text] of preserved) await writeFile(join(retry.dir, name), text);
  const backupNames = async () => (await readdir(retry.dir)).filter(name => name.startsWith("state-v2-backup-") && !preserved.has(name));
  let firstBackup;
  for (let attempt = 0; attempt < 2; attempt++) {
    const interrupted = new Favorites({ dir, runner }), replace = interrupted.file.replace.bind(interrupted.file);
    interrupted.file.replace = async (path, value, verifyCurrent) => {
      if (path === interrupted.path && value.schema === 3) throw Object.assign(new Error("synthetic v3 write failure"), { code: "EIO" });
      return replace(path, value, verifyCurrent);
    };
    await assert.rejects(interrupted.init({ owned: true }), /synthetic v3 write failure/);
    await interrupted.close();
    assert.equal(await readFile(retry.path, "utf8"), original);
    firstBackup ??= (await backupNames())[0];
    assert.ok(firstBackup);
    assert.deepEqual(JSON.parse(await readFile(join(retry.dir, firstBackup), "utf8")), legacy);
  }
  await retry.init({ owned: true });
  assert.equal(retry.state.schema, 3);
  assert.equal(retry.state.favorites[0].id, legacy.favorites[0].id);
  for (const [name, text] of preserved) assert.equal(await readFile(join(retry.dir, name), "utf8"), text);
  const backups = await backupNames();
  assert.equal(backups.length, 1);
  assert.equal(backups[0], firstBackup);
});

test("owned favorites migration removes only expired exact state scratch files after validating state", async t => {
  const { dir, favorites, runner, one } = await setup(t), legacy = { ...favorites.state, schema: 1 };
  await writeFile(favorites.path, JSON.stringify(legacy));
  const favoritesDir = join(dir, ".favorites"), oldStateTemp = join(favoritesDir, "state." + randomUUID() + ".tmp");
  const oldMigrationTemp = join(favoritesDir, "state.json." + randomUUID() + ".tmp");
  const recentStateTemp = join(favoritesDir, "state." + randomUUID() + ".tmp");
  const unknown = join(favoritesDir, "state.unknown.tmp"), directory = join(favoritesDir, "state." + randomUUID() + ".tmp");
  await writeFile(oldStateTemp, "interrupted private-state write");
  await writeFile(oldMigrationTemp, "interrupted legacy migration");
  await writeFile(recentStateTemp, "active state write");
  await writeFile(unknown, "unrecognized scratch");
  await mkdir(directory);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await utimes(oldStateTemp, old, old); await utimes(oldMigrationTemp, old, old);

  const migrated = new Favorites({ dir, runner }); await migrated.init({ owned: true });
  t.after(() => migrated.close());
  assert.equal(migrated.state.schema, 3);
  assert.ok(migrated.state.favorites.some(favorite => favorite.id === one.id));
  await assert.rejects(readFile(oldStateTemp), error => error.code === "ENOENT");
  await assert.rejects(readFile(oldMigrationTemp), error => error.code === "ENOENT");
  assert.equal(await readFile(recentStateTemp, "utf8"), "active state write");
  assert.equal(await readFile(unknown, "utf8"), "unrecognized scratch");
  assert.equal((await lstat(directory)).isDirectory(), true);
});

test("unowned or invalid favorites startup preserves expired scratch files", async t => {
  const { dir, runner } = await setup(t), favoritesDir = join(dir, ".favorites");
  const stale = join(favoritesDir, "state." + randomUUID() + ".tmp"), invalid = join(favoritesDir, "state.json");
  await writeFile(stale, "preserve until state ownership and validity are established");
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000); await utimes(stale, old, old);
  const unowned = new Favorites({ dir, runner }); await unowned.init();
  assert.equal(await readFile(stale, "utf8"), "preserve until state ownership and validity are established");
  await unowned.close();

  await writeFile(invalid, "not valid json");
  const owned = new Favorites({ dir, runner });
  await assert.rejects(owned.init({ owned: true }));
  assert.equal(await readFile(stale, "utf8"), "preserve until state ownership and validity are established");
  await owned.close();
});

test("interrupted favorites migrations reuse an identical backup instead of accumulating copies", async t => {
  const { dir, favorites, runner } = await setup(t), legacy = { ...favorites.state, schema: 1 };
  await writeFile(favorites.path, JSON.stringify(legacy));
  const interrupted = new Favorites({ dir, runner }), replace = interrupted.file.replace.bind(interrupted.file);
  interrupted.file.replace = async (path, value, verifyCurrent) => {
    if (path === interrupted.path) throw Object.assign(new Error("synthetic interruption"), { code: "EIO" });
    return replace(path, value, verifyCurrent);
  };
  await assert.rejects(interrupted.init({ owned: true }));
  await interrupted.close();
  assert.deepEqual(JSON.parse(await readFile(favorites.path, "utf8")), legacy);
  const retry = new Favorites({ dir, runner }); await retry.init({ owned: true });
  t.after(() => retry.close());
  assert.equal(retry.state.schema, 3);
  assert.equal((await readdir(join(dir, ".favorites"))).filter(name => /^state-v1-backup(?:-[0-9a-f-]{36})?\.json$/i.test(name)).length, 1);
});

for (const kind of ["candy", "pelican"]) for (const concurrency of [1, 2]) test(`${kind} time slots create independent results with automatic concurrency ${concurrency}`, async t => {
  const releases = []; const { favorites, runner, upstream, one } = await setup(t, ({ complete }) => releases.push(complete));
  const zone = "UTC", start = futureMinute();
  const next = new Date(start.getTime() + 60000), clock = date => date.toISOString().slice(11, 16);
  const plan = await favorites.savePlan({ ...config, timeZone: zone, favoriteIds: [one.id], kinds: [kind], times: [clock(start), clock(next)], enabled: true });
  await favorites.settings({ enabled: true, concurrency });
  const scheduler = new scheduling.Scheduler(favorites, () => new Date(start.getTime() - 60000)); t.after(() => scheduler.close());
  await scheduler.tick(start); await waitFor(() => releases.length === 1);
  await favorites.save({ id: one.id, modelId: one.modelId, maxTokens: 0 });
  await scheduler.tick(next);
  assert.equal(runner.list().length, 2, "A new time slot must not reuse an earlier in-flight result");
  const occurrence = scheduling.occurrence(plan, next), claim = favorites.state.claims.find(c => c.key === occurrence.key);
  assert.equal(claim.state, "started"); assert.ok(claim.runId);
  assert.equal(runner.get(claim.runId).maxTokens, 0);
  await waitFor(() => releases.length === concurrency);
  assert.equal(runner.get(claim.runId).status, concurrency === 1 ? "queued" : "running");
  await scheduler.tick(next); assert.equal(runner.list().length, 2);
  const reply = kind === "candy" ? "最终答案：21" : FIXTURE_HTML;
  releases[0](reply); await waitFor(() => releases.length === 2); releases[1](reply);
  await waitFor(() => runner.list().every(run => run.status === "completed"));
  assert.equal(upstream.seen.peak, concurrency); assert.equal(upstream.seen.requests.length, 2);
  assert.equal(new Set(runner.list().flatMap(run => run.plans.map(ref => ref.triggerKey))).size, 2);
  const repeated = await favorites.run({ ids: [one.id], kinds: [kind] }, { source: "automatic", plans: [{ id: plan.id, revision: plan.revision, triggerKey: occurrence.key }], expiresAt: occurrence.expiresAt });
  assert.equal(repeated.runs.length, 0); assert.equal(repeated.linked[0].id, claim.runId, "The same scheduled slot stays idempotent even after completion");
  assert.equal(upstream.seen.requests.length, 2);
});

test('favorite grouping uses the refreshed execution route, including a change inside the catalog cache window', async context => {
  const { favorites, runner, upstream, one } = await setup(context, ({ complete }) => complete(FIXTURE_HTML));
  const favorite = await favorites.save({ id: one.id, modelId: one.modelId });
  const models = runner.gateway.models.bind(runner.gateway);
  let available = false;
  runner.gateway.models = async () => { available = true; return models(); };
  runner.gateway.directTransport = {
    capabilities: () => available ? { verified: true, apis: ['chat_completions'] } : null,
    send: ({ body, signal }) => fetch(upstream.url + '/v1/chat/completions', { method: 'POST', body: JSON.stringify(body), signal }),
  };
  const result = await favorites.run({ ids: [one.id], kinds: ['pelican'] });
  assert.deepEqual(result.errors, []);
  await waitFor(() => runner.get(result.runs[0].id).status === 'completed');
  const record = runner.get(result.runs[0].id);
  assert.equal(record.clientSelection.route, 'direct');
  assert.equal(record.compareKey, comparisonKey(favorite, 'pelican', runner.catalog[0]));
  assert.equal(upstream.seen.requests.length, 1);
});

test('an edited client policy keeps the claimed minute after restart and rejects unavailable clients at the next slot', async context => {
  const { favorites, runner, dir, one, two, upstream } = await setup(context, ({ complete }) => complete(FIXTURE_HTML));
  let directAvailable = false;
  runner.gateway.directTransport = {
    capabilities: () => directAvailable ? { verified: true, gateway: false, apis: ['chat_completions', 'responses'], clients: ['codex'], binding: 'a'.repeat(64) } : null,
    send: () => { throw new Error('This scheduled regression must not send through the direct fixture'); },
  };
  const start = futureMinute(), next = new Date(start.getTime() + 60000);
  const schedule = { ...config, timeZone: 'UTC', kinds: ['pelican'], enabled: true, times: [start, next].map(date => date.toISOString().slice(11, 16)) };
  const plan = await favorites.savePlan({ ...schedule, favoriteIds: [one.id] });
  await favorites.settings({ enabled: true });
  const before = () => new Date(start.getTime() - 60000);
  const scheduler = new scheduling.Scheduler(favorites, before);
  await scheduler.tick(start);
  await waitFor(() => runner.list()[0]?.status === 'completed');
  const original = runner.list()[0];
  directAvailable = true;
  await updatePlan(favorites, plan, { parameters: { clientMode: 'match' } });
  await createPlan(favorites, { ...schedule, times: [schedule.times[1]], favoriteIds: [two.id], parameters: { clientMode: 'codex' } });
  directAvailable = false;
  await scheduler.close(); await favorites.close(); await runner.close();
  const store = new RunStore(dir); await store.init();
  const restarted = new Runner({ store, gateway: runner.gateway });
  const restored = new Favorites({ dir, runner: restarted }); await restored.init();
  const resumed = new scheduling.Scheduler(restored, before);
  context.after(async () => { await resumed.close(); await restored.close(); await restarted.close(); });
  await resumed.tick(start);
  assert.equal(restarted.list().length, 1);
  assert.equal(restarted.get(original.id).clientSelection.effective, 'standard');
  assert.equal(restarted.get(original.id).clientSelection.route, 'gateway');
  await resumed.tick(next);
  const rejected = restored.state.claims.filter(claim => claim.state === 'error');
  assert.equal(restarted.list().length, 1);
  assert.equal(rejected.length, 2);
  assert.ok(rejected.some(claim => /没有可用的客户端模拟/.test(claim.reason)));
  assert.ok(rejected.some(claim => /Codex/.test(claim.reason)));
  assert.equal(upstream.seen.requests.length, 1);
});

test('scheduled manual Messages keeps zero and its default cap across standard and simulated clients', async context => {
  for (const kind of ['candy', 'pelican']) for (const clientMode of ['standard', 'match', 'claude']) {
    await context.test(`${kind}/${clientMode}`, async child => {
      const { favorites, runner, upstream, one } = await setup(child);
      const direct = await fingerprintGateway(child, { handler: ({ complete }) => complete(kind === 'candy' ? '最终答案：21' : FIXTURE_HTML) });
      const clients = [];
      runner.gateway.directTransport = {
        capabilities: () => ({ verified: true, apis: ['messages'], clients: ['claude'] }),
        send: ({ body, client, signal }) => {
          clients.push(client);
          return fetch(direct.url + '/v1/messages', { method: 'POST', body: JSON.stringify(body), signal });
        },
      };
      const start = futureMinute();
      await createPlan(favorites, { ...config, timeZone: 'UTC', favoriteIds: [one.id], kinds: [kind], enabled: true, times: [start.toISOString().slice(11, 16)],
        parameters: { api: 'messages', clientMode, maxTokens: 0 } });
      await favorites.settings({ enabled: true });
      const scheduler = new scheduling.Scheduler(favorites, () => new Date(start.getTime() - 60000));
      child.after(() => scheduler.close());
      await scheduler.tick(start);
      await waitFor(() => runner.list()[0]?.status === 'completed');
      const record = runner.list()[0];
      assert.equal(record.api, 'messages');
      assert.equal(record.maxTokens, 0);
      assert.equal(record.apiSelection.defaultMaxTokens, 64000);
      assert.equal(record.clientSelection.route, 'direct');
      assert.deepEqual(clients, [clientMode === 'standard' ? 'standard' : 'claude']);
      assert.equal(direct.seen.requests.length, 1);
      assert.equal(direct.seen.requests[0].payload.max_tokens, 64000);
      assert.equal(upstream.seen.requests.length, 0);
    });
  }
});

test("pausing preserves slot identity and a schedule edit starts a new revision", async t => {
  const { favorites, one } = await setup(t);
  const first = await favorites.savePlan({ ...config, favoriteIds: [one.id], kinds: ["candy"], enabled: true });
  const paused = await updatePlan(favorites, first, { enabled: false }); assert.equal(paused.revision, first.revision);
  const edited = await updatePlan(favorites, paused, { times: ["10:00"] }); assert.equal(edited.revision, first.revision + 1);
});

test("migration splits enabled legacy combinations into independent candy and animation plans", async t => {
  const { dir, favorites, runner, one, two } = await setup(t);
  const legacy = { ...favorites.state, schema: 1, enabled: true, plans: [{ ...config, id: randomUUID(), revision: 1, favoriteIds: [one.id, two.id],
    kinds: ["candy", "pelican", "fingerprint"], enabled: true, name: "共享", intervalMinutes: 60, start: "09:00", end: "18:00", allDay: false }] };
  legacy.favorites[0].maxTokens = 32000; legacy.favorites[1].maxTokens = 0;
  await writeFile(join(dir, ".favorites", "state.json"), JSON.stringify(legacy));
  const migrated = new Favorites({ dir, runner }); await migrated.init();
  assert.equal(migrated.state.plans.length, 4); assert.ok(migrated.state.plans.every(p => p.enabled));
  assert.deepEqual(migrated.state.favorites.map(f => f.maxTokens), [32000, 0]);
  assert.equal(new Set(migrated.state.plans.map(p => `${p.favoriteIds[0]}:${p.kinds[0]}`)).size, 4);
});
