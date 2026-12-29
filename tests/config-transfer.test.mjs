import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { enhancementSetup } from './enhancement-helpers.mjs';
import { occurrence, Scheduler } from '../lib/scheduler.mjs';
import { Favorites } from '../lib/favorites.mjs';
import { DEFAULT_QUEUE, accountScope } from '../lib/queue-policy.mjs';
import { randomUUID } from 'node:crypto';
import { waitFor, writeFavoriteBaseline, writeManagementBaseline, writePlanBaseline } from './helpers.mjs';
import { setTimeout as delay } from 'node:timers/promises';
const transfer = await import('../lib/config-transfer.mjs').catch(() => ({}));
async function setup(t) { const environment = await enhancementSetup(t);assert.equal(typeof transfer.ConfigTransfer,'function','Missing safe configuration transfer');const config=new transfer.ConfigTransfer({...environment});return {...environment,config}; }
const savePlanUpdate = (favorites, plan, patch) => favorites.savePlan({ ...plan, ...patch, expectedPlan: writePlanBaseline(plan),
  ...(patch.parameters ? { expectedFavorite: writeFavoriteBaseline(favorites.state.favorites.find(item => item.id === plan.favoriteIds[0])) } : {}) });
function directAvailability(runner) {
  let available = true;
  runner.gateway.directTransport = {
    capabilities: () => available ? { verified: true, gateway: false, apis: ['chat_completions', 'responses'], clients: ['codex'], binding: 'a'.repeat(64) } : null,
    send: () => { throw new Error('This configuration-transfer regression must not send through the direct fixture'); },
  };
  return value => { available = value; };
}

test('a non-string plan reference cannot reuse another plan choice during import', async context => {
  const { favorites, config } = await setup(context);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  for (const kind of ['candy', 'pelican']) await favorites.savePlan({ favoriteIds: [favorite.id], kinds: [kind], enabled: true });
  const before = structuredClone(favorites.state), document = config.export();
  const [first, second] = document.payload.plans;
  const choices = { plans: { [first.sourceRef]: 'overwrite', [second.sourceRef]: 'skip' } };
  const preview = await config.preview({ document, choices });
  assert.deepEqual(preview.pausedPlans, [{ sourceRef: first.favoriteRef, kind: first.kind }]);
  second.sourceRef = [first.sourceRef];
  document.digest = transfer.configDigest(document.payload);
  await assert.rejects(config.preview({ document, choices }), error => error.status === 400);
  assert.equal(config.tokens.size, 1);
  assert.deepEqual(favorites.state, before);
});

test('invalid plan fields report a configuration error before coercion', async context => {
  const { favorites, config } = await setup(context);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], enabled: true });
  for (const field of ['kind', 'favoriteRef']) {
    const document = config.export();
    document.payload.plans[0][field] = { toString: null };
    document.digest = transfer.configDigest(document.payload);
    await assert.rejects(config.preview({ document }), error => error.status === 400);
  }
  assert.equal(config.tokens.size, 0);
});

test('duplicate imported targets conflict only after an earlier target has been resolved', async context => {
  const { favorites, config } = await setup(context);
  await favorites.save({ modelId: 'fixture/one' });
  const document = config.export(), first = document.payload.favorites[0];
  document.payload.favorites.push({ ...first, sourceRef: 'target-2' });
  document.digest = transfer.configDigest(document.payload);
  for (const action of ['keep', 'overwrite', 'skip']) {
    const preview = await config.preview({ document, choices: { targets: { [first.sourceRef]: action } } });
    assert.deepEqual(preview.unresolved.map(item => item.code), action === 'skip' ? [] : ['duplicate_target']);
    assert.equal(Boolean(preview.token), action === 'skip');
  }
});

test('merge is only a preset operation and cannot silently replace other local settings', async context => {
  const { config, settings } = await setup(context);
  await settings.save({ expectedRevision: 0, patch: { queue: { ...DEFAULT_QUEUE, providerConcurrency: 2 } } });
  const document = config.export();
  const before = settings.snapshot();
  for (const key of ['retention', 'queue']) {
    assert.ok(document.payload.settings[key]);
    await assert.rejects(config.preview({ document, choices: { settings: { [key]: 'merge' } } }), error => error.status === 400);
  }
  assert.deepEqual(settings.snapshot(), before);
  assert.equal(config.tokens.size, 0);
});

test('matching presets retain a local client on merge and restore each exported policy on overwrite', async context => {
  const { settings, config, seen } = await setup(context);
  const preset = { name: '旧方案', kind: 'pelican', parameters: { maxTokens: 1024 } };
  const { preset: saved } = await settings.save({ expectedRevision: settings.snapshot().revision, patch: { presetUpsert: preset } });
  const legacy = config.export();
  const patch = { presetUpsert: { ...preset, id: saved.id, parameters: { ...preset.parameters, clientMode: 'standard' } } };
  await settings.save({ expectedRevision: settings.snapshot().revision, patch });
  const updated = config.export();
  const policy = () => settings.snapshot().presets[0].parameters.clientMode;
  assert.equal(policy(), 'standard');
  for (const [document, presets, expected] of [[legacy, 'keep', 'standard'], [legacy, 'merge', 'standard'], [legacy, 'overwrite', undefined], [updated, 'overwrite', 'standard']]) {
    const preview = await config.preview({ document, choices: { settings: { presets } } });
    assert.deepEqual(preview.clearedPolicies, expected ? [] : [{ preset: preset.name, kind: preset.kind }]);
    await config.apply({ token: preview.token, confirm: true });
    assert.equal(settings.snapshot().presets[0].id, saved.id);
    assert.equal(policy(), expected);
  }
  assert.equal(seen.length, 0);
});

test('a client edit after reload cannot retry a claimed minute that has no result', async context => {
  const { favorites, runner, dir, seen } = await setup(context), setDirect = directAvailability(runner);
  const favorite = await favorites.save({ modelId: 'fixture/one', clientModes: { pelican: 'codex' } });
  const due = new Date((Math.floor(Date.now() / 60000) + 1) * 60000), next = new Date(due.getTime() + 60000);
  const before = () => new Date(due.getTime() - 60000);
  const plan = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['pelican'], enabled: true, timeZone: 'UTC',
    days: [0, 1, 2, 3, 4, 5, 6], times: [due, next].map(date => date.toISOString().slice(11, 16)) });
  setDirect(false);
  const scheduler = new Scheduler(favorites, before);
  await scheduler.tick(due);
  await scheduler.close();
  assert.equal(favorites.state.claims[0].state, 'error');
  assert.equal(runner.list().length, 0);
  await favorites.close();
  const restored = new Favorites({ dir, runner });
  await restored.init();
  const resumed = new Scheduler(restored, before);
  context.after(async () => { await resumed.close(); await restored.close(); });
  const edited = await savePlanUpdate(restored, plan, { parameters: { clientMode: 'standard' } });
  await resumed.tick(due);
  assert.deepEqual(restored.state.claims, favorites.state.claims);
  assert.equal(edited.revision, plan.revision);
  assert.equal(runner.list().length, 0);
  assert.equal(seen.length, 0);
  await resumed.tick(next);
  await waitFor(() => runner.list()[0]?.status === 'completed');
  assert.equal(runner.list()[0].scheduledAt, next.toISOString());
  assert.equal(seen.length, 1);
});

test('import and resume retain a failed slot when only the client policy changes', async context => {
  const { favorites, config, runner, seen } = await setup(context), setDirect = directAvailability(runner);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  const due = new Date(Math.floor(Date.now() / 60000) * 60000);
  const clock = context.mock.method(Date, 'now', () => due.getTime() - 60000);
  const plan = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['pelican'], enabled: true,
    days: [due.getUTCDay()], timeZone: 'UTC', times: [due.toISOString().slice(11, 16)] });
  clock.mock.restore();
  const document = config.export();
  await savePlanUpdate(favorites, plan, { parameters: { clientMode: 'codex' } });
  setDirect(false);
  const scheduler = new Scheduler(favorites, () => new Date(due.getTime() - 60000));
  await scheduler.tick(due);
  await scheduler.close();
  const slot = () => favorites.snapshot(due).plans[0].today.slots[0];
  const failed = slot();
  assert.equal(failed.state, 'error');
  assert.match(failed.reason, /Codex/);
  const preview = await config.preview({ document, choices: { targets: { 'target-1': 'overwrite' } } });
  await config.apply({ token: preview.token, confirm: true });
  assert.equal(favorites.state.plans[0].enabled, false);
  assert.deepEqual(slot(), failed);
  const resumed = await savePlanUpdate(favorites, favorites.state.plans.find(item => item.id === plan.id), { enabled: true });
  assert.deepEqual(slot(), failed);
  assert.equal(occurrence(resumed, due), null);
  assert.equal(seen.length, 0);
});

test('import distinguishes calendar edits from a label change or reordered weekdays', async context => {
  const { favorites, config, seen } = await setup(context);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  const original = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], enabled: true,
    mode: 'interval', intervalMinutes: 60, start: '23:00', end: '02:00', days: [1, 3] });
  const document = config.export();
  const [plan] = document.payload.plans;
  plan.days.reverse();
  plan.name = '跨午夜';
  for (const [end, revision] of [['02:00', original.revision], ['03:00', original.revision + 1]]) {
    plan.end = end;
    document.digest = transfer.configDigest(document.payload);
    const preview = await config.preview({ document, choices: { plans: { [plan.sourceRef]: 'overwrite' } } });
    await config.apply({ token: preview.token, confirm: true });
    const [stored] = favorites.state.plans;
    assert.equal(stored.id, original.id);
    assert.equal(stored.enabled, false);
    assert.equal(stored.revision, revision);
    assert.equal(stored.end, end);
  }
  assert.equal(seen.length, 0);
});

test('overwriting a schedule carries its watermark to the new revision', async context => {
  const { favorites, config } = await setup(context);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  const at = new Date((Math.floor(Date.now() / 60000) + 1) * 60000), time = at.toISOString().slice(11, 16);
  const plan = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], enabled: true, days: [at.getUTCDay()], timeZone: 'UTC', times: [time] });
  const key = `${plan.id}:${plan.revision}:${at.toISOString().slice(0, 10)}:${time}`;
  assert.equal((await favorites.claim([{ key, at: at.toISOString(), plan }], at.toISOString())).length, 1);
  assert.equal(favorites.state.claimWatermarks.length, 1);
  const document = config.export();
  document.payload.plans[0].times = [time === '23:59' ? '00:00' : '23:59'];
  document.digest = transfer.configDigest(document.payload);
  const preview = await config.preview({ document, choices: { plans: { [document.payload.plans[0].sourceRef]: 'overwrite' } } });
  await config.apply({ token: preview.token, confirm: true });
  assert.equal(favorites.state.plans[0].revision, plan.revision + 1);
  assert.deepEqual(favorites.state.claimWatermarks, [{ planId: plan.id, revision: plan.revision + 1, at: at.toISOString() }]);
});

test('overwriting one kind of favorite parameters only pauses schedules that use them', async t => {
  const { favorites, config, seen } = await setup(t);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  for (const kind of ['candy', 'pelican']) await favorites.savePlan({ favoriteIds: [favorite.id], kinds: [kind], enabled: true });
  for (const [change, paused] of [
    [f => { f.fingerprint.strict = true; }, []],
    [f => { f.parameters.generationApis.candy = 'responses'; }, ['candy']],
    [f => { f.parameters.timeoutMs = 5000; }, ['candy', 'pelican']],
    [f => { f.parameters.prompt = 'another animation'; }, ['pelican']],
  ]) {
    const document = config.export();
    change(document.payload.favorites[0]);
    document.digest = transfer.configDigest(document.payload);
    const preview = await config.preview({ document, choices: { targets: { 'target-1': 'overwrite' } } });
    assert.deepEqual(preview.pausedPlans.map(p => p.kind), paused);
    if (paused[0] === 'pelican') await config.apply({ token: preview.token, confirm: true });
  }
  assert.deepEqual(favorites.state.plans.filter(p => p.enabled).map(p => p.kinds[0]), ['candy']);
  assert.equal(seen.length, 0);
});

test('client policy is optional, scoped per plan, and only full overwrite removes an omitted policy', async context => {
  const { favorites, config, runner, seen } = await setup(context), setDirect = directAvailability(runner);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  const plan = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['pelican'], enabled: true });
  const candy = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], enabled: true });
  const legacy = config.export();
  const edited = await savePlanUpdate(favorites, plan, { parameters: { clientMode: 'codex' } });
  setDirect(false);
  assert.equal(edited.revision, plan.revision);
  await favorites.save({ id: favorite.id, modelId: favorite.modelId, effort: '' });
  const updated = config.export();
  assert.deepEqual(updated.payload.favorites[0].parameters.clientModes, { pelican: 'codex' });
  const result = await favorites.run({ ids: [favorite.id], kinds: ['pelican'] });
  assert.match(result.errors[0].error, /Codex/);
  for (const action of ['keep', 'skip']) {
    const kept = await config.preview({ document: legacy, choices: { targets: { 'target-1': action } } });
    assert.deepEqual(kept.pausedPlanIds, []);
    assert.deepEqual(kept.clearedPolicies, []);
    await config.apply({ token: kept.token, confirm: true });
    assert.deepEqual(favorites.state.favorites[0].clientModes, { pelican: 'codex' });
  }
  const preview = await config.preview({ document: legacy, choices: { targets: { 'target-1': 'overwrite' } } });
  assert.deepEqual(preview.pausedPlanIds, [plan.id]);
  assert.deepEqual(preview.pausedPlans, [{ sourceRef: 'target-1', kind: 'pelican' }]);
  await config.apply({ token: preview.token, confirm: true });
  assert.equal(favorites.state.favorites[0].clientModes, undefined);
  assert.equal(favorites.state.plans.find(item => item.id === candy.id).enabled, true);
  updated.payload.favorites[0].parameters.clientModes.pelican = 'unknown';
  updated.digest = transfer.configDigest(updated.payload);
  await assert.rejects(config.preview({ document: updated }), /客户端/);
  assert.equal(seen.length, 0);
});

for (const [name, reject] of [
  ['plan validation', ({ favorites, favorite }) => favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['fingerprint'] })],
  ['settings conflict', ({ settings }) => settings.save({ expectedRevision: settings.snapshot().revision + 1, patch: { progressNotice: { enabled: false } } })],
  ['note validation', ({ annotations }) => annotations.save({ runId: randomUUID(), expectedRunRevision: 0, note: '字'.repeat(2001) })],
  ['empty submission', ({ runner }) => runner.submit({ kind: 'candy', targets: [] })],
]) test(`configuration import recovers after a handled ${name} rejection`, async t => {
  const env = await setup(t), favorite = await env.favorites.save({ modelId: 'fixture/one' });
  await assert.rejects(reject({ ...env, favorite }), error => [400, 409].includes(error.status));
  const preview = await env.config.preview({ document: env.config.export() });
  assert.ok(preview.token);
  assert.equal((await env.config.apply({ token: preview.token, confirm: true })).applied, true);
  assert.equal(env.seen.length, 0);
});

for (const name of ['favorites', 'annotations']) test(`unhealthy ${name} blocks all configuration transfer operations without a rejected queue tail`, async t => {
  const env = await setup(t), document = env.config.export(), preview = await env.config.preview({ document });
  env[name].file.pause('unreadable private state');
  assert.throws(() => env.config.export(), error => error.status === 503);
  await assert.rejects(env.config.preview({ document }), error => error.status === 503);
  await assert.rejects(env.config.apply({ token: preview.token, confirm: true }), error => error.status === 503);
  assert.equal(env.seen.length, 0);
});

test('configuration preview returns a validation error for a target without an account', async t => {
  const { favorites, config } = await setup(t); await favorites.save({ modelId: 'fixture/one' });
  const document = config.export(); delete document.payload.favorites[0].account; document.digest = transfer.configDigest(document.payload);
  await assert.rejects(config.preview({ document }), error => error.status === 400);
});

test('configuration export is a whitelist and share sourceRefs preserve distinct accounts and plan links', async t => {
  const { favorites,config }=await setup(t);
  const a=await favorites.save({modelId:'fixture/one',account:{mode:'pinned',id:'a'}}),b=await favorites.save({modelId:'fixture/one',account:{mode:'pinned',id:'b'}});
  for(const f of [a,b])await favorites.savePlan({favoriteIds:[f.id],kinds:['candy'],enabled:true});
  const backup=config.export({shareMode:true}),text=JSON.stringify(backup);
  assert.equal(backup.schema,'model-lab-config-v1');
  assert.ok(!text.includes('"claims"')&&!text.includes('"targetKey"')&&!text.includes('"resumeAfter"'));
  assert.ok(!text.includes(a.id)&&!text.includes('"id":"a"')&&!text.includes('"id":"b"'));
  assert.equal(new Set(backup.payload.favorites.map(f=>f.sourceRef)).size,2);
  assert.equal(new Set(backup.payload.plans.map(p=>p.favoriteRef)).size,2);
  const preview=await config.preview({document:backup});assert.equal(preview.token,null);assert.equal(preview.unresolved.length,2);
});

test('import keeps untouched local plans, pauses affected/new plans, keeps claims and binds token choices', async t => {
  const {favorites,settings,config}=await setup(t);
  const a=await favorites.save({modelId:'fixture/one'}),b=await favorites.save({modelId:'fixture/two'});
  const pa=await favorites.savePlan({favoriteIds:[a.id],kinds:['candy'],enabled:true}),pb=await favorites.savePlan({favoriteIds:[b.id],kinds:['candy'],enabled:true});
  await favorites.transact(state=>{state.claims.push({key:'local-claim',at:new Date().toISOString(),state:'started'});});
  const doc=config.export();doc.payload.favorites[0].parameters.maxTokens=1234;doc.digest=transfer.configDigest(doc.payload);
  const choices={targets:{'target-1':'overwrite'}};
  const preview=await config.preview({document:doc,choices});assert.ok(preview.token);assert.deepEqual(preview.pausedPlanIds,[pa.id]);
  await assert.rejects(config.apply({token:preview.token,choices:{targets:{'target-1':'keep'}}}),/选择|字段|预览/);
  await config.apply({token:preview.token,confirm:true});
  assert.equal(favorites.state.favorites.find(f=>f.id===a.id).maxTokens,1234);
  assert.equal(favorites.state.plans.find(p=>p.id===pa.id).enabled,false);
  assert.equal(favorites.state.plans.find(p=>p.id===pb.id).enabled,true);
  assert.equal(favorites.state.claims[0].key,'local-claim');
  assert.ok(favorites.state.plans.find(p=>p.id===pa.id).resumeAfter);
  const resumed=await savePlanUpdate(favorites, favorites.state.plans.find(p=>p.id===pa.id), { enabled: true });
  assert.equal(occurrence({...resumed,mode:'times',times:[new Intl.DateTimeFormat('en-GB',{timeZone:resumed.timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date())],days:[0,1,2,3,4,5,6]},new Date()),null);
  await assert.rejects(config.apply({token:preview.token,confirm:true}),/预览|token/);
});

for (const conflict of [false, true]) test(`a ${conflict ? 'conflicting' : 'successful'} import does not skip an unrelated plan before the first tick of the minute`, async context => {
  const { config, settings, favorites } = await setup(context);
  let now = Date.parse('2026-12-28T09:59:59Z');
  context.mock.method(Date, 'now', () => now);
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  const plan = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], enabled: true, days: [1], times: ['10:00'], timeZone: 'UTC' });
  config.now = () => now;
  config.scheduler = new Scheduler(favorites, () => new Date(now));
  const claimed = [];
  context.mock.method(favorites, 'claim', async due => { claimed.push(...due.map(item => item.plan.id)); return []; });
  const document = config.export();
  document.payload.settings.progressNotice.enabled = false;
  document.digest = transfer.configDigest(document.payload);
  const preview = await config.preview({ document, choices: { settings: { progressNotice: 'overwrite' } } });
  assert.deepEqual(preview.pausedPlanIds, []);
  if (conflict) await settings.save({ expectedRevision: settings.snapshot().revision, patch: { progressNotice: { enabled: false } } });
  now += 2000;
  const applying = config.apply({ token: preview.token, confirm: true });
  if (conflict) await assert.rejects(applying, error => error.status === 409);
  else assert.equal((await applying).applied, true);
  await config.scheduler.tick();
  await config.scheduler.tick();
  assert.deepEqual(claimed, [plan.id]);
});

test('settings-only and all-skipped imports work offline without weakening target validation', async context => {
  const { config, settings, runner, favorites } = await setup(context);
  const document = config.export();
  document.payload.settings.progressNotice.enabled = false;
  document.digest = transfer.configDigest(document.payload);
  await favorites.save({ modelId: 'fixture/one' });
  const withTarget = config.export();
  const lookup = context.mock.method(runner, 'models', async () => { throw new Error('offline catalog'); });
  const preview = await config.preview({ document, choices: { settings: { progressNotice: 'overwrite' } } });
  await config.apply({ token: preview.token, confirm: true });
  assert.equal(settings.snapshot().progressNotice.enabled, false);
  assert.ok((await config.preview({ document: withTarget, choices: { targets: { 'target-1': 'skip' } } })).token);
  assert.equal(lookup.mock.callCount(), 0);
  await assert.rejects(config.preview({ document: withTarget }), /offline catalog/);
});

test('stale local revisions and queued requests make configuration apply return conflict', async t => {
  const {runner,config,settings}=await setup(t),doc=config.export();
  const preview=await config.preview({document:doc});
  await settings.save({expectedRevision:settings.snapshot().revision,patch:{progressNotice:{enabled:false}}});
  await assert.rejects(config.apply({token:preview.token,confirm:true}),error=>error.status===409);
  const next=await config.preview({document:config.export()});runner.schedulingPaused++;
  await runner.submit({kind:'candy',targets:[{modelId:'fixture/one'}]});
  await assert.rejects(config.apply({token:next.token,confirm:true}),error=>error.status===409);
  runner.schedulingPaused--;await runner.cancel(runner.list()[0].id);
});

test('import refuses a disk edit made after preview and preserves both original files', async t => {
  const { config, dir } = await setup(t), preview = await config.preview({ document: config.export() });
  const settingsPath = join(dir, '.settings/state.json'), favoritesPath = join(dir, '.favorites/state.json');
  const original = await readFile(favoritesPath), external = JSON.parse(await readFile(settingsPath)); external.revision++;
  const bytes = JSON.stringify(external); await writeFile(settingsPath, bytes);
  await assert.rejects(config.apply({ token: preview.token, confirm: true }), error => error.status === 409);
  assert.equal(await readFile(settingsPath, 'utf8'), bytes); assert.deepEqual(await readFile(favoritesPath), original);
});

test('paused configuration storage blocks export, preview and previously approved candidates', async t => {
  const { settings, config } = await setup(t), document = config.export(), preview = await config.preview({ document });
  settings.file.pause('test recovery');
  assert.throws(() => config.export(), error => error.status === 503);
  await assert.rejects(config.preview({ document }), error => error.status === 503);
  await assert.rejects(config.apply({ token: preview.token, confirm: true }), error => error.status === 503);
});

test('configuration maintenance drains an already accepted favorite dispatch before the idle check', async t => {
  const { runner, favorites, settings, config, dir, seen } = await setup(t), favorite = await favorites.save({ modelId: 'fixture/one' });
  const preview = await config.preview({ document: config.export() }), old = await readFile(join(dir, '.settings/state.json'), 'utf8');
  let release; const gate = new Promise(resolve => { release = resolve; });
  runner.schedulingPaused++;
  const heldMutation = runner.mutate(() => gate), dispatched = favorites.run({ ids: [favorite.id], kinds: ['candy'] });
  await waitFor(() => runner.submissions !== heldMutation);
  let finished = false; const applied = config.apply({ token: preview.token, confirm: true }).then(() => { finished = true; return null; }, error => { finished = true; return error; });
  await waitFor(() => config.maintaining); assert.equal(finished, false);
  release(); const result = await dispatched, error = await applied;
  assert.equal(result.runs.length, 1); assert.equal(error?.status, 409);
  assert.equal(await readFile(join(dir, '.settings/state.json'), 'utf8'), old); assert.equal(settings.snapshot().revision, preview.settingsRevision);
  assert.equal(config.maintaining, false); assert.equal(runner.maintenance, false); assert.equal(seen.length, 0);
  await runner.cancel(result.runs[0].id); runner.schedulingPaused--;
});

test('closing drains an accepted import that is waiting for an earlier favorite write', async t => {
  const { favorites, settings, config } = await setup(t), document = config.export();
  document.payload.settings.progressNotice.enabled = false; document.digest = transfer.configDigest(document.payload);
  const preview = await config.preview({ document, choices: { settings: { progressNotice: 'overwrite' } } });
  let release; const gate = new Promise(resolve => { release = resolve; });
  favorites.dispatches = gate;
  const applying = config.apply({ token: preview.token, confirm: true }).then(value => ({ value }), error => ({ error }));
  await waitFor(() => config.maintaining);
  let closed = false; const closing = config.close().then(() => { closed = true; });
  try {
    await delay(20);
    assert.equal(closed, false, 'Close waits while the accepted import is draining earlier writes');
  } finally { release(); }
  const result = await applying; await closing;
  assert.equal(result.error, undefined, 'Closing must not revoke an import that already acquired the maintenance lock');
  assert.equal(result.value.applied, true);
  assert.equal(settings.snapshot().progressNotice.enabled, false);
});

for (const { name, preparation, save } of [
  { name: 'favorite save', preparation: 'models', save: ({ favorites }) => favorites.save({ modelId: 'fixture/two', maxTokens: 2400 }) },
  { name: 'pinned account validation', preparation: 'assertAccount', save: ({ favorites }) => favorites.save({ modelId: 'fixture/two', account: { mode: 'pinned', id: 'a' }, maxTokens: 2400 }) },
  { name: 'favorite management', preparation: 'models', save: ({ favorites, favorite }) => favorites.manage({ edits: [{ id: favorite.id, modelId: favorite.modelId, maxTokens: 2400 }],
    expected: writeManagementBaseline(favorites.state, [favorite.id]) }) },
  { name: 'plan parameter save', preparation: 'models', save: ({ favorites, plan }) => savePlanUpdate(favorites, plan, { times: ['10:00'], parameters: { maxTokens: 2400 } }) },
]) test(`configuration maintenance waits for accepted ${name} before rejecting a stale preview`, async t => {
  const env = await setup(t), { favorites, runner, gateway, config, dir, seen } = env;
  const favorite = await favorites.save({ modelId: 'fixture/one' });
  const plan = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], enabled: false });
  const preview = await config.preview({ document: config.export() });
  const settingsBefore = await readFile(join(dir, '.settings/state.json'));
  let release, entered = false; const gate = new Promise(resolve => { release = resolve; });
  const original = gateway[preparation]; runner.catalogAt = -Infinity;
  t.mock.method(gateway, preparation, async function (...args) { entered = true; await gate; return original.apply(this, args); });
  const saving = save({ ...env, favorite, plan }).then(value => ({ value }), error => ({ error }));
  try {
    await waitFor(() => entered);
    let completed = false;
    const applying = config.apply({ token: preview.token, confirm: true }).then(value => { completed = true; return { value }; }, error => { completed = true; return { error }; });
    await Promise.race([applying, delay(100)]); const completedWhileSaving = completed;
    release(); const saved = await saving, applied = await applying;
    assert.equal(completedWhileSaving, false, 'Import completed while an accepted configuration save was still preparing');
    assert.equal(saved.error, undefined); assert.equal(applied.error?.status, 409);
    assert.deepEqual(await readFile(join(dir, '.settings/state.json')), settingsBefore);
    assert.deepEqual(JSON.parse(await readFile(favorites.path, 'utf8')), favorites.state);
    assert.ok(favorites.state.favorites.some(item => item.maxTokens === 2400));
    assert.equal(config.maintaining, false); assert.equal(runner.maintenance, false); assert.equal(seen.length, 0);
  } finally { release(); await saving; }
});

test('discarded import previews release only their own retention proofs', async context => {
  const { config, runner } = await setup(context);
  const direct = await runner.previewRetention({ days: 2 });
  const document = config.export(), choices = { settings: { retention: 'overwrite' } };
  document.payload.settings.retention.days = 1;
  document.digest = transfer.configDigest(document.payload);
  const first = await config.preview({ document, choices });
  let latest;
  for (let index = 0; index < 20; index++) latest = await config.preview({ document, choices });
  await assert.rejects(config.apply({ token: first.token, confirm: true, confirmRetention: true }), error => error.status === 409);
  assert.throws(() => runner.retentionPreviews.context(first.retentionImpact.previewToken), error => error.status === 409);
  assert.equal(runner.retentionPreviews.context(latest.retentionImpact.previewToken).days, 1);
  await config.close();
  assert.equal(runner.retentionPreviews.tokens.size, 1);
  assert.equal(runner.retentionPreviews.context(direct.previewToken).days, 2);
});

test('unresolved and concurrently invalidated imports leave no stray retention proofs', async context => {
  const { config, runner, settings, favorites } = await setup(context);
  await favorites.save({ modelId: 'fixture/one' });
  const document = config.export(), choices = { settings: { retention: 'overwrite' } };
  document.payload.settings.retention.days = 1;
  document.digest = transfer.configDigest(document.payload);
  context.mock.method(runner, 'models', async () => []);
  const unresolved = await config.preview({ document, choices });
  assert.equal(unresolved.token, null);
  assert.equal(unresolved.unresolved[0].code, 'model_unavailable');
  assert.equal(runner.retentionPreviews.tokens.size, 0);
  const original = runner.previewRetention.bind(runner);
  context.mock.method(runner, 'previewRetention', async input => {
    const impact = await original(input);
    await settings.save({ expectedRevision: settings.snapshot().revision, patch: { progressNotice: { enabled: false } } });
    return impact;
  });
  choices.targets = { 'target-1': 'skip' };
  await assert.rejects(config.preview({ document, choices }), error => error.status === 409);
  assert.equal(runner.retentionPreviews.tokens.size, 0);
});

test('a calendar rollback cannot extend an import confirmation past five elapsed minutes', async context => {
  const { config, settings } = await setup(context);
  let wall = Date.now(), mono = 0;
  config.now = () => wall;
  config.monoNow = () => mono;
  const document = config.export(), before = settings.snapshot();
  document.payload.settings.progressNotice.enabled = !before.progressNotice.enabled;
  document.digest = transfer.configDigest(document.payload);
  const preview = await config.preview({ document, choices: { settings: { progressNotice: 'overwrite' } } });
  wall -= 86400000; mono += 300000;
  await assert.rejects(config.apply({ token: preview.token, confirm: true }), error => error.status === 409);
  assert.deepEqual(settings.snapshot(), before);
  assert.equal(config.tokens.size, 0);
});

test('expired and stale import confirmations release their retention proofs without dropping retryable ones', async context => {
  const { config, runner, settings } = await setup(context);
  let now = Date.now();
  config.now = () => now;
  const document = config.export(), choices = { settings: { retention: 'overwrite' } };
  document.payload.settings.retention.days = 1;
  document.digest = transfer.configDigest(document.payload);
  for (const cause of ['stale', 'expired']) {
    const preview = await config.preview({ document, choices });
    await assert.rejects(config.apply({ token: preview.token, confirm: true }), /保留|影响/);
    assert.equal(runner.retentionPreviews.context(preview.retentionImpact.previewToken).days, 1);
    if (cause === 'stale') await settings.save({ expectedRevision: settings.snapshot().revision, patch: { progressNotice: { enabled: false } } });
    else now += 300000;
    await assert.rejects(config.apply({ token: preview.token, confirm: true, confirmRetention: true }), error => error.status === 409);
    assert.throws(() => runner.retentionPreviews.context(preview.retentionImpact.previewToken), error => error.status === 409);
  }
});

test('shorter imported retention requires the same fixed impact confirmation', async t => {
  const {config}=await setup(t),doc=config.export();doc.payload.settings.retention={days:1};doc.digest=transfer.configDigest(doc.payload);
  const preview=await config.preview({document:doc,choices:{settings:{retention:'overwrite'}}});assert.ok(preview.retentionImpact);
  await assert.rejects(config.apply({token:preview.token,confirm:true}),/保留|影响/);
  await config.apply({token:preview.token,confirm:true,confirmRetention:true});
});

test('all prepared/replace/committed interruption points recover a complete old or new configuration', async t => {
  for(const point of ['prepared','replaced:settings','replaced:favorites','committed']) {
    const env=await setup(t),doc=env.config.export();doc.payload.settings.progressNotice.enabled=false;doc.digest=transfer.configDigest(doc.payload);
    const preview=await env.config.preview({document:doc,choices:{settings:{progressNotice:'overwrite'}}});
    env.config.io.step=async(stage,action)=>{await action();if(stage===point)throw Object.assign(Error('simulated process death'),{crash:true});};
    await assert.rejects(env.config.apply({token:preview.token,confirm:true}),/simulated/);
    const recovery=await transfer.recoverConfigJournal(env.dir);assert.equal(recovery.recoveryError,'');
    const disk=JSON.parse(await readFile(join(env.dir,'.settings','state.json'),'utf8'));
    assert.equal(disk.progressNotice.enabled,point==='committed'?false:true);
    const state=JSON.parse(await readFile(join(env.dir,'.favorites','state.json'),'utf8'));assert.equal(state.schema,3);
  }
});

test('a retry cannot remove an active or interrupted transaction and cleanup failure does not undo recovery', async context => {
  for (const point of ['replaced:settings', 'committed']) {
    const { config, dir } = await setup(context), document = config.export(), imports = join(dir, '.imports');
    document.payload.settings.progressNotice.enabled = false; document.digest = transfer.configDigest(document.payload);
    const preview = await config.preview({ document, choices: { settings: { progressNotice: 'overwrite' } } });
    config.io.step = async (stage, action) => {
      await action();
      if (stage !== point) return;
      await assert.rejects(config.retryCleanup(), error => error.status === 409);
      throw Object.assign(Error('interruption'), { crash: true });
    };
    await assert.rejects(config.apply({ token: preview.token, confirm: true }), /interruption/);
    const interrupted = await readdir(imports); assert.ok(interrupted.includes('journal.json'));
    await assert.rejects(config.retryCleanup(), error => error.status === 503);
    assert.deepEqual(await readdir(imports), interrupted);
    const recovery = await transfer.recoverConfigJournal(dir, { remove: async () => { throw Error('locked'); } });
    assert.equal(recovery.recoveryError, ''); assert.ok(recovery.cleanupWarning);
    assert.equal(recovery.recovered, point === 'committed' ? 'new' : 'old');
    const saved = await readFile(join(dir, '.settings/state.json'));
    assert.equal(JSON.parse(saved).progressNotice.enabled, point !== 'committed');
    assert.equal((await transfer.recoverConfigJournal(dir)).cleanupWarning, '');
    assert.deepEqual(await readdir(imports), []); assert.deepEqual(await readFile(join(dir, '.settings/state.json')), saved);
  }
});

test('unknown external digest blocks journal recovery instead of overwriting a third configuration', async t => {
  const env=await setup(t),preview=await env.config.preview({document:env.config.export()});
  env.config.io.step=async(stage,action)=>{await action();if(stage==='prepared')throw Object.assign(Error('crash'),{crash:true});};
  await assert.rejects(env.config.apply({token:preview.token,confirm:true}));
  const path=join(env.dir,'.settings','state.json'),outside='{"external":true}';await writeFile(path,outside);
  const result=await transfer.recoverConfigJournal(env.dir);assert.ok(result.recoveryError);assert.equal(await readFile(path,'utf8'),outside);
});

test('share export removes account-specific admission rules, names and stable keys', async t => {
  const {settings,config}=await setup(t),id='private-account-6941',scope=accountScope('fixture',id);
  await settings.save({expectedRevision:0,patch:{queue:{...DEFAULT_QUEUE,accounts:{[scope]:{concurrency:1,intervalMs:5000}}}}});
  const ordinary=config.export(),shared=config.export({shareMode:true});
  assert.ok(JSON.stringify(ordinary).includes(id));
  assert.ok(!JSON.stringify(shared).includes(id));
  assert.deepEqual(shared.payload.settings.queue.accounts,{});
});

test('invalid nested settings and fingerprint parameters are rejected even when keeping local values', async t => {
  const {favorites,config}=await setup(t);await favorites.save({modelId:'fixture/one'});
  for(const mutate of [doc=>doc.payload.settings.manual.candy.timeoutMs=-1,doc=>doc.payload.settings.retention.days=0,doc=>doc.payload.favorites[0].fingerprint.strict='yes',doc=>doc.payload.favorites[0].parameters.maxTokens=-1]){
    const document=config.export();mutate(document);document.digest=transfer.configDigest(document.payload);
    await assert.rejects(config.preview({document}),error=>error.status===400);
  }
});

test('ordinary IO failure after committed adopts the complete new state and permits later CAS writes', async t => {
  const {settings,config}=await setup(t),document=config.export();document.payload.settings.progressNotice.enabled=false;document.digest=transfer.configDigest(document.payload);
  const preview=await config.preview({document,choices:{settings:{progressNotice:'overwrite'}}});
  config.io.step=async(stage,action)=>{await action();if(stage==='committed')throw Error('late IO failure');};
  const result=await config.apply({token:preview.token,confirm:true});
  assert.equal(result.applied,true);assert.equal(settings.snapshot().progressNotice.enabled,false);
  await settings.save({expectedRevision:settings.snapshot().revision,patch:{progressNotice:{enabled:true}}});
});

test('successful configuration imports do not accumulate completed recovery snapshots', async t => {
  const { config, dir } = await setup(t);
  for (let index = 0; index < 3; index++) {
    const preview = await config.preview({ document: config.export() });
    await config.apply({ token: preview.token, confirm: true });
  }
  assert.deepEqual(await readdir(join(dir, '.imports')), [], 'Completed snapshots and archived journals have no later recovery use');
});

test('journal recovery reclaims only stale exact-name import scratch files', async t => {
  const { dir } = await setup(t), imports = join(dir, '.imports');
  await mkdir(imports);
  const stale = 'journal.json.' + randomUUID() + '.tmp', recent = 'journal.json.' + randomUUID() + '.tmp', oversized = 'journal.json.' + randomUUID() + '.tmp', unknown = 'notes.' + randomUUID() + '.tmp';
  const abandoned = `${randomUUID()}-settings-new.json.${randomUUID()}.tmp`, pending = `${randomUUID()}-favorites-old.json.${randomUUID()}.tmp`;
  for (const name of [stale, recent, unknown, abandoned, pending]) await writeFile(join(imports, name), '{}');
  await writeFile(join(imports, oversized), Buffer.alloc(2 * 1024 * 1024 + 1));
  const expired = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const name of [stale, oversized, abandoned, unknown]) await utimes(join(imports, name), expired, expired);
  await transfer.recoverConfigJournal(dir);
  const remaining = await readdir(imports);
  assert.ok(!remaining.includes(stale));
  assert.ok(!remaining.includes(abandoned));
  assert.ok(remaining.includes(pending));
  assert.ok(remaining.includes(recent));
  assert.ok(remaining.includes(oversized));
  assert.ok(remaining.includes(unknown));
});

test('one locked import snapshot does not block subsequent garbage collection', async context => {
  const { config, dir } = await setup(context);
  let locked;
  config.io.removeImportArtifact = async path => {
    locked ??= path;
    if (path === locked) throw Error('locked');
    await unlink(path);
  };
  for (let index = 0; index < 3; index++) {
    const preview = await config.preview({ document: config.export() });
    const result = await config.apply({ token: preview.token, confirm: true });
    assert.equal(result.applied, true); assert.ok(result.cleanupWarning);
    const remaining = await readdir(join(dir, '.imports'));
    assert.deepEqual(remaining.map(name => join(dir, '.imports', name)), [locked]);
  }
});

test('retry and import leave an unresolved journal and all recovery files untouched', async context => {
  const { config, dir } = await setup(context), imports = join(dir, '.imports');
  const preview = await config.preview({ document: config.export() });
  await mkdir(imports);
  const backup = join(imports, `${randomUUID()}-settings-old.json`), journal = join(imports, 'journal.json');
  await writeFile(backup, 'retained'); await writeFile(journal, 'pending recovery');
  await assert.rejects(config.retryCleanup(), error => error.status === 503);
  await assert.rejects(config.apply({ token: preview.token, confirm: true }), error => error.status === 503);
  assert.equal(await readFile(backup, 'utf8'), 'retained');
  assert.equal(await readFile(journal, 'utf8'), 'pending recovery');
});

test('cleanup retries exclude imports and duplicates until shutdown drains the accepted cleanup', async context => {
  const { config, dir } = await setup(context), imports = join(dir, '.imports');
  const preview = await config.preview({ document: config.export() });
  await mkdir(imports); await writeFile(join(imports, `${randomUUID()}-settings-old.json`), '{}');
  let release, entered = false, closed = false;
  const gate = new Promise(resolve => { release = resolve; });
  config.io.removeImportArtifact = async path => { if (!entered) { entered = true; await gate; } await unlink(path); };
  const retry = config.retryCleanup(); let closing;
  try {
    await waitFor(() => entered);
    await assert.rejects(config.apply({ token: preview.token, confirm: true }), error => error.status === 409);
    await assert.rejects(config.retryCleanup(), error => error.status === 409);
    closing = config.close().then(() => { closed = true; });
    await delay(20); assert.equal(closed, false);
  } finally { release(); await retry; await closing; }
  assert.equal(closed, true); assert.deepEqual(await readdir(imports), []);
  await assert.rejects(config.retryCleanup(), error => error.status === 503);
});

test('import artifact cleanup failure is a safe warning and can be retried without failing the import', async t => {
  const env = await setup(t), document = env.config.export();
  document.payload.settings.progressNotice.enabled = false; document.digest = transfer.configDigest(document.payload);
  const preview = await env.config.preview({ document, choices: { settings: { progressNotice: 'overwrite' } } });
  env.config.io.removeImportArtifact = async () => { throw Error('private path and synthetic-key must not escape'); };
  const applied = await env.config.apply({ token: preview.token, confirm: true });
  assert.equal(applied.applied, true);
  assert.match(applied.cleanupWarning, /^配置事务已恢复，但恢复文件清理未完成；文件已保留，可稍后重试。$/);
  assert.equal(JSON.stringify(applied).includes('synthetic-key'), false);
  assert.equal(env.settings.snapshot().progressNotice.enabled, false);
  assert.ok((await readdir(join(env.dir, '.imports'))).length > 0);
  const retried = await env.config.retryCleanup();
  assert.equal(retried.cleanupWarning, applied.cleanupWarning);
  env.config.io.removeImportArtifact = undefined;
  assert.deepEqual(await env.config.retryCleanup(), { cleanupWarning: '' });
  assert.deepEqual(await readdir(join(env.dir, '.imports')), []);
});

test('runner rejects new mutations while committing configuration maintenance', async t => {
  const {runner,seen}=await setup(t);runner.maintenance=true;
  await assert.rejects(runner.submit({kind:'candy',models:[{id:'fixture/one'}]}),error=>error.status===409);
  assert.equal(seen.length,0);runner.maintenance=false;
});

test('legacy import budgets upgraded manual parameters and stores them before restart', async context => {
  const { settings, config } = await setup(context);
  const document = config.export();
  const manual = document.payload.settings.manual;
  delete manual.pelican.api;
  delete manual.candy.api;
  manual.candy.effortByModel = { retired: '', current: 'high' };
  manual.pelican.prompt = '动画'.repeat(200);
  document.digest = transfer.configDigest(document.payload);
  const input = { document, choices: { settings: { manual: 'overwrite' } } };
  const before = await readFile(settings.file.path);
  const limit = settings.file.maxBytes;
  settings.file.maxBytes = Buffer.byteLength(JSON.stringify({ ...settings.snapshot(), revision: 1, manual }, null, 2));
  await assert.rejects(config.preview(input), error => error.status === 413);
  assert.equal(config.tokens.size, 0);
  assert.deepEqual(await readFile(settings.file.path), before);
  settings.file.maxBytes = limit;
  const preview = await config.preview(input);
  await config.apply({ token: preview.token, confirm: true });
  const persisted = JSON.parse(await readFile(settings.file.path));
  assert.equal(persisted.manual.pelican.api, 'auto');
  assert.equal(persisted.manual.candy.api, 'auto');
  assert.deepEqual(persisted.manual.candy.effortByModel, { current: 'high' });
  assert.equal(persisted.revision, 1);
});

test('501 saved targets can be imported intact while shared rebinding stays bounded', async context => {
  const source = await setup(context), destination = await setup(context);
  const models = Array.from({ length: 501 }, (_, index) => ({ id: 'fixture/model-' + index, provider: 'fixture', name: 'model-' + index, efforts: [] }));
  await source.favorites.transact(state => {
    for (const model of models) source.favorites.applyFavorite(state, { prompt: 'animate', account: { mode: 'pinned', id: 'fixture-id' } }, model);
  });
  context.mock.method(destination.runner, 'models', async () => models);
  context.mock.method(destination.runner.gateway, 'assertAccount', async (_provider, account) => account);
  const document = source.config.export();
  assert.equal(document.payload.favorites.length, 501);
  const preview = await destination.config.preview({ document });
  assert.deepEqual(preview.unresolved, []);
  await destination.config.apply({ token: preview.token, confirm: true });
  assert.deepEqual(destination.config.export().payload.favorites, document.payload.favorites);
  assert.throws(() => source.config.export({ shareMode: true }), error => error.status === 413 && /500/.test(error.message));
  for (const item of document.payload.favorites) item.account = { mode: 'rebind' };
  document.digest = transfer.configDigest(document.payload);
  await assert.rejects(destination.config.preview({ document }), /500/);
});

test('configuration preview refuses a complete candidate larger than the destination settings limit', async t => {
  const { settings, config, dir } = await setup(t), document = config.export(); const before = await readFile(join(dir, '.settings/state.json'));
  document.payload.settings.presets = Array.from({ length: 35 }, (_, i) => ({ id: randomUUID(), kind: 'pelican', name: '导入预设 ' + i, parameters: { ...document.payload.settings.manual.pelican, prompt: '备'.repeat(12000) }, createdAt: '2026-11-22T00:00:00Z', updatedAt: '2026-11-22T00:00:00Z' }));
  document.digest = transfer.configDigest(document.payload);
  assert.ok(Buffer.byteLength(JSON.stringify(document, null, 2)) < 2 * 1024 * 1024);
  await assert.rejects(config.preview({ document, choices: { settings: { presets: 'overwrite' } } }), error => error.status === 413);
  assert.deepEqual(await readFile(join(dir, '.settings/state.json')), before); assert.equal(settings.recoveryError, '');
});

test('ordinary pre-commit and replacement IO failures restore both files and allow a later save', async t => {
  for (const point of ['prepared', 'replaced:settings', 'replaced:favorites']) {
    const { config, settings, favorites, dir } = await setup(t), document = config.export(); document.payload.settings.progressNotice.enabled = false; document.digest = transfer.configDigest(document.payload);
    const oldSettings = await readFile(join(dir, '.settings/state.json')), oldFavorites = await readFile(join(dir, '.favorites/state.json'));
    const preview = await config.preview({ document, choices: { settings: { progressNotice: 'overwrite' } } });
    config.io.step = async (stage, action) => { await action(); if (stage === point) throw Error('ordinary replacement failure'); };
    await assert.rejects(config.apply({ token: preview.token, confirm: true }), /ordinary/);
    assert.deepEqual(await readFile(join(dir, '.settings/state.json')), oldSettings); assert.deepEqual(await readFile(join(dir, '.favorites/state.json')), oldFavorites);
    assert.equal(config.recoveryError, ''); assert.equal(favorites.recoveryError, '');
    await settings.save({ expectedRevision: settings.snapshot().revision, patch: { progressNotice: { enabled: false } } });
  }
});
