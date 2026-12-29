import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfigTransfer, configDigest } from '../lib/config-transfer.mjs';
import { Favorites } from '../lib/favorites.mjs';
import { Runner } from '../lib/runner.mjs';
import { occurrence, Scheduler } from '../lib/scheduler.mjs';
import { Settings } from '../lib/settings.mjs';
import { RunStore } from '../lib/store.mjs';
import { enhancementSetup } from './enhancement-helpers.mjs';
import { temporary, waitFor, writePlanBaseline } from './helpers.mjs';

const hourAt = hour => new Date(Date.parse('2030-03-04T00:00:00Z') + hour * 3600000);
const times = Array.from({ length: 24 }, (_, hour) => hourAt(hour).toISOString().slice(11, 16));

async function fixture(context, count) {
  const dir = await temporary(context), store = new RunStore(dir), settings = new Settings(dir);
  await store.init(); await settings.init();
  const models = Array.from({ length: count }, (_, index) => ({ id: 'fixture/model-' + index,
    name: 'Model ' + index, provider: 'fixture', providerName: 'Fixture', efforts: [] }));
  const runner = new Runner({ store, settings, gateway: { models: async () => models } });
  context.after(async () => { await runner.close(); await settings.close(); });
  const open = async () => {
    const favorites = new Favorites({ dir, runner }); await favorites.init();
    context.after(() => favorites.close());
    return favorites;
  };
  const favorites = await open();
  await favorites.transact(state => {
    for (const [index, model] of models.entries()) {
      const favorite = favorites.applyFavorite(state, {}, model);
      for (const kind of ['candy', 'pelican']) state.plans.push({ id: randomUUID(), revision: 1,
        name: kind + ' ' + index, favoriteIds: [favorite.id], kinds: [kind], mode: 'times', times,
        intervalMinutes: 60, start: '09:00', end: '18:00', allDay: false, days: [0, 1, 2, 3, 4, 5, 6], timeZone: 'UTC', enabled: true });
    }
  });
  return { favorites, settings, runner, open };
}

function due(favorites, at) {
  const cache = new Map();
  return favorites.state.plans.map(plan => occurrence(plan, at, cache)).filter(Boolean);
}

for (const change of ['edit', 'import']) test(`schedule ${change} after cleanup and clock rollback sends only the next slot`, async context => {
  const { dir, runner, settings, favorites, seen } = await enhancementSetup(context);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  const plan = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['pelican'], enabled: true,
    timeZone: 'UTC', days: [0, 1, 2, 3, 4, 5, 6], times: ['23:59'] });
  const next = new Date((Math.floor(Date.now() / 86400000) + 2) * 86400000);
  const at = new Date(next.getTime() - 60000), before = () => new Date(at.getTime() - 60000);
  const initial = new Scheduler(favorites, before);
  await initial.tick(at); await initial.close();
  await waitFor(() => runner.list()[0]?.status === 'completed' && !runner.busy(runner.list()[0].id));
  assert.equal(seen.length, 1);
  assert.equal((await runner.cleanup({ mode: 'all' })).removed.length, 1);
  await favorites.close();

  const restored = new Favorites({ dir, runner }); await restored.init();
  context.after(() => restored.close());
  const newTimes = ['00:00', '23:59'];
  if (change === 'import') {
    const config = new ConfigTransfer({ favorites: restored, runner, settings });
    context.after(() => config.close());
    const document = config.export(), [entry] = document.payload.plans;
    entry.times = newTimes; document.digest = configDigest(document.payload);
    const preview = await config.preview({ document, choices: { plans: { [entry.sourceRef]: 'overwrite' } } });
    await config.apply({ token: preview.token, confirm: true });
    const [paused] = restored.state.plans;
    assert.equal(paused.enabled, false);
    await restored.savePlan({ id: plan.id, expectedPlan: writePlanBaseline(paused), enabled: true });
  } else await restored.savePlan({ id: plan.id, expectedPlan: writePlanBaseline(plan), times: newTimes });
  assert.equal(restored.state.plans[0].revision, plan.revision + 1);
  assert.deepEqual(restored.state.claims, []);
  assert.ok(occurrence(restored.state.plans[0], at));
  const resumed = new Scheduler(restored, before);
  context.after(() => resumed.close());
  await resumed.tick(at);
  await waitFor(() => runner.list().every(run => !runner.busy(run.id) && run.status === 'completed'));
  assert.equal(seen.length, 1, 'the prior minute must not dispatch a second physical request');
  assert.deepEqual(runner.list(), []);
  await resumed.tick(next);
  await waitFor(() => runner.list()[0]?.status === 'completed');
  assert.equal(seen.length, 2);
  assert.equal(runner.list()[0].scheduledAt, next.toISOString());
});

test('100 targets keep all 4800 hourly slots through restart, editing, import and clock rollback', { timeout: 120000 }, async context => {
  const { favorites, settings, runner, open } = await fixture(context, 100);
  const expected = new Map(), limit = 1024 * 1024;
  assert.equal(favorites.file.maxBytes, limit);
  assert.equal(favorites.state.favorites.length, 100);
  assert.equal(favorites.state.plans.length, 200);
  for (let hour = 0; hour < 24; hour++) {
    const at = hourAt(hour), stamp = at.toISOString();
    const claimed = await favorites.claim(due(favorites, at), stamp);
    assert.equal(claimed.length, 200, `slot ${hour}`);
    await favorites.transact(state => {
      for (const entry of state.claims) if (!entry.state) {
        const runId = randomUUID(); expected.set(entry.key, runId);
        Object.assign(entry, { state: 'started', runId });
      }
      for (const favorite of state.favorites) favorite.lastRunAt = stamp;
    }, at);
  }
  const diskBytes = (await stat(favorites.path)).size;
  context.diagnostic(`24 hourly batches: ${expected.size} slots, ${diskBytes} bytes`);
  assert.equal(expected.size, 4800);
  assert.ok(diskBytes <= limit);
  assert.ok((await stat(join(favorites.dir, 'state.previous.json'))).size <= limit);
  await favorites.close();
  const restored = await open(), last = hourAt(23), lastDue = due(restored, last);
  assert.equal(restored.state.claimWatermarks.length, 200);
  const slots = restored.snapshot(last).plans.flatMap(plan => plan.today.slots);
  assert.equal(slots.length, 4800);
  assert.ok(slots.every(slot => slot.state === 'started' && slot.runId === expected.get(slot.key)));
  await restored.savePlan({ id: lastDue[1].plan.id, name: 'Renamed', expectedPlan: writePlanBaseline(lastDue[1].plan) });
  assert.deepEqual(await restored.claim(lastDue, last.toISOString()), []);
  const config = new ConfigTransfer({ favorites: restored, settings, runner, now: () => last.getTime() });
  context.after(() => config.close());
  const document = config.export(), changed = document.payload.plans[0];
  changed.times.shift(); document.digest = configDigest(document.payload);
  const preview = await config.preview({ document, choices: { plans: { [changed.sourceRef]: 'overwrite' } } });
  await config.apply({ token: preview.token, confirm: true });
  assert.deepEqual(preview.pausedPlanIds, [lastDue[0].plan.id]);
  assert.ok((await stat(restored.path)).size <= limit);
  assert.ok((await stat(join(restored.dir, 'state.previous.json'))).size <= limit);
  assert.deepEqual(JSON.parse(await readFile(restored.path, 'utf8')), restored.state);
  await restored.close();
  const imported = await open();
  assert.equal(imported.state.claims.length, 199 * 24);
  assert.equal(imported.state.claimWatermarks.length, 200);
  assert.deepEqual(imported.state.claimWatermarks.find(item => item.planId === lastDue[0].plan.id),
    { planId: lastDue[0].plan.id, revision: lastDue[0].plan.revision + 1, at: last.toISOString() });
  assert.deepEqual(await imported.claim(lastDue, last.toISOString()), []);
  for (const hour of [24, 25, 24 * 10]) {
    const at = hourAt(hour), batch = due(imported, at);
    assert.equal((await imported.claim(batch, at.toISOString())).length, 199);
    assert.deepEqual(await imported.claim(batch, at.toISOString()), []);
  }
  assert.equal(imported.state.claims.length, 199);
  assert.ok((await stat(imported.path)).size <= limit);
  assert.ok((await stat(join(imported.dir, 'state.previous.json'))).size <= limit);
  await imported.close();
  const recovered = await open();
  assert.deepEqual(await recovered.claim(lastDue, last.toISOString()), []);
});

test('legacy claims from before a schedule edit still block replay on upgrade', async context => {
  const { favorites, open } = await fixture(context, 1), at = hourAt(1), next = hourAt(2);
  assert.equal((await favorites.claim(due(favorites, at), at.toISOString())).length, 2);
  await favorites.close();
  const legacy = structuredClone(favorites.state);
  delete legacy.claimWatermarks;
  legacy.plans[0].revision++;
  legacy.plans[0].times.shift();
  await writeFile(favorites.path, JSON.stringify(legacy, null, 2));
  const restored = await open();
  assert.deepEqual(await restored.claim(due(restored, at), at.toISOString()), []);
  assert.equal((await restored.claim(due(restored, next), next.toISOString())).length, 2);
});

test('legacy favorites fail closed on capacity and write failures before dispatch, then retry exactly once', async context => {
  const { favorites, open } = await fixture(context, 1);
  await favorites.close();
  const legacy = JSON.stringify(favorites.state, null, 2);
  await writeFile(favorites.path, legacy);
  const restored = await open(), at = hourAt(0), sent = [], before = () => new Date(at.getTime() - 60000);
  assert.equal(await readFile(restored.path, 'utf8'), legacy);
  const dispatch = async target => {
    const stored = JSON.parse(await readFile(restored.path, 'utf8'));
    sent.push({ key: target.plans[0].triggerKey, persisted: stored.claims.length });
    return { runs: [{ id: randomUUID() }], errors: [] };
  };
  restored.run = dispatch;
  const scheduler = new Scheduler(restored, before);
  context.after(() => scheduler.close());
  const maxBytes = restored.file.maxBytes, replace = restored.file.replace;
  restored.file.maxBytes = Buffer.byteLength(JSON.stringify(restored.state)) + 1;
  await assert.rejects(scheduler.tick(at), { status: 413 });
  restored.file.maxBytes = maxBytes;
  restored.file.replace = async () => { throw new Error('fixture failed write'); };
  await assert.rejects(scheduler.tick(at), /fixture failed write/);
  assert.deepEqual(sent, []);
  assert.equal(await readFile(restored.path, 'utf8'), legacy);
  assert.deepEqual(restored.state.claimWatermarks, []);
  restored.file.replace = replace;
  await scheduler.tick(at); await scheduler.close(); await restored.close();
  const reloaded = await open(); reloaded.run = dispatch;
  const next = new Scheduler(reloaded, before);
  context.after(() => next.close());
  await next.tick(at);
  assert.deepEqual(sent, due(reloaded, at).map(item => ({ key: item.key, persisted: 2 })));
});
