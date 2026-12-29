import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { configDigest } from '../lib/config-transfer.mjs';
import { accountScope, DEFAULT_QUEUE } from '../lib/queue-policy.mjs';
import { parameterDefaults } from '../lib/test-parameters.mjs';
import { planRequests } from '../lib/request-plan.mjs';
import { checkRequestBody } from '../lib/request-limits.mjs';
import { RunStore } from '../lib/store.mjs';
import { Runner } from '../lib/runner.mjs';
import { fakeGateway, startTestServer, temporary, writeFavoriteBaseline, writeManagementBaseline } from './helpers.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value));
const kib = 1024;

async function fixture(context, records = []) {
  let service;
  context.after(() => service?.close());
  const dataDir = await temporary(context), gateway = await fakeGateway(context);
  const originalInit = RunStore.prototype.init;
  try {
    if (records.length) RunStore.prototype.init = async function (...options) {
      const result = await originalInit.apply(this, options);
      if (this.dir === dataDir) for (const record of records) this.records.set(record.id, record);
      return result;
    };
    service = await startTestServer({ port: 0, dataDir, gatewayUrl: gateway.url });
    await service.ready;
  } finally { RunStore.prototype.init = originalInit; }
  const page = await (await fetch(service.url)).text();
  const headers = { 'content-type': 'application/json', 'x-pelican-token': page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1] };
  const send = (path, body) => fetch(service.url + 'api/' + path, { headers, ...(body === undefined ? {} : { method: 'POST', body }) });
  const call = async (path, input, expected = 200) => {
    const response = await send(path, JSON.stringify(input)), data = await response.json();
    assert.equal(response.status, expected, `${path}: ${response.status} ${data.error ?? ''}`);
    return data;
  };
  return { send, call, seen: gateway.seen, dataDir };
}

test('a 65,520-byte preset remains editable and removable after its ID is assigned', async context => {
  const { call, seen } = await fixture(context), endpoint = 'settings/save?parameterVersion=2';
  const effortByModel = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`fixture/${String(index).padStart(3, '0')}${'x'.repeat(97)}`, 'high']));
  const presetUpsert = { name: 'A', kind: 'pelican', parameters: { ...parameterDefaults('pelican'), effortByModel } };
  const create = { expectedRevision: (await call('settings')).settings.revision, patch: { presetUpsert } };
  presetUpsert.parameters.prompt = 'P'.repeat(65520 - bytes(create));
  const stored = await call(endpoint, create), id = stored.preset.id;
  const update = { expectedRevision: stored.revision, patch: { presetUpsert: { ...presetUpsert, id, name: 'B' } } };
  assert.equal(bytes(update), 65564);
  const renamed = await call(endpoint, update);
  assert.equal(renamed.preset.name, 'B');
  assert.deepEqual(renamed.preset.parameters, presetUpsert.parameters);
  await call(endpoint, { expectedRevision: renamed.revision, patch: { presetDelete: { id } } });
  assert.deepEqual((await call('settings')).settings.presets, []);
  assert.equal(seen.requests.length, 0);
});

test('removing one long account rule after importing 500 saves the other 499 unchanged', async context => {
  const { call, seen } = await fixture(context), document = await call('config/export', { shareMode: false });
  const queue = structuredClone(DEFAULT_QUEUE);
  for (let index = 0; index < 500; index++) {
    const account = `acct-${String(index).padStart(4, '0')}${'a'.repeat(88)}`;
    queue.accounts[accountScope('fixture', account)] = { concurrency: 3, intervalMs: 0 };
  }
  document.payload.settings.queue = queue;
  document.digest = configDigest(document.payload);
  const { token } = await call('config/import/preview', { document, choices: { settings: { queue: 'overwrite' } } });
  await call('config/import/apply', { token, confirm: true });
  const { settings } = await call('settings');
  assert.deepEqual(settings.queue, queue);
  delete queue.accounts[Object.keys(queue.accounts)[0]];
  const edit = { expectedRevision: settings.revision, patch: { queue } };
  assert.ok(bytes(edit) > 64 * kib);
  await call('settings/save', edit);
  assert.deepEqual((await call('settings')).settings.queue, queue);
  assert.equal(seen.requests.length, 0);
});

test('large model edits and schedule parameters include their optimistic baselines without splitting', async context => {
  const { call, seen } = await fixture(context);
  for (const modelId of ['fixture/one', 'fixture/two']) await call('favorites/save', { modelId });
  const state = await call('favorites'), ids = state.favorites.map(item => item.id);
  const edits = state.favorites.map(({ id, modelId }) => ({ id, modelId, prompt: '字'.repeat(12000) }));
  const request = { edits, removeIds: [], concurrency: 3, expected: writeManagementBaseline(state, ids) };
  assert.ok(bytes(request) > 64 * kib);
  assert.deepEqual((await call('favorites/manage', request)).edited, ids);
  const current = await call('favorites');
  assert.ok(current.favorites.every(item => item.prompt === edits[0].prompt));
  const plan = { favoriteIds: [ids[0]], kinds: ['pelican'], enabled: false, name: 'large', mode: 'times', times: ['03:30'], days: [1], timeZone: 'UTC',
    parameters: { prompt: '新'.repeat(12000) }, expectedFavorite: writeFavoriteBaseline(current.favorites[0]) };
  assert.ok(bytes(plan) > 64 * kib);
  await call('schedules/save', plan);
  await call('favorites/manage', request, 409);
  const saved = await call('favorites');
  assert.equal(saved.favorites[0].prompt, plan.parameters.prompt);
  await call('favorites/manage', { edits: [], removeIds: ids, expected: writeManagementBaseline(saved, ids) });
  assert.deepEqual((await call('favorites')).favorites, []);
  assert.equal(seen.requests.length, 0);
});

test('all 1,680 valid preview selections reach one retest submission including the operation ID', { timeout: 30000 }, async context => {
  const model = { id: 'fixture/one', name: 'One', provider: 'fixture', providerName: 'Fixture', efforts: [] };
  const store = new RunStore(await temporary(context));
  await store.init();
  const generator = new Runner({ gateway: { models: async () => [model] }, store });
  context.after(() => generator.close());
  const request = { kind: 'pelican', prompt: 'Draw a bird', repeat: { count: 1680 }, targets: [{ modelId: model.id }], clientMode: 'standard', compareStandard: false };
  const records = [];
  generator.persistPrepared = async entries => {
    for (const { run } of entries) records.push({ ...run, status: 'completed', finishedAt: run.createdAt });
    return records;
  };
  await generator.submitPlanned({ ...request, planDigest: planRequests(request, [model]).planDigest, operationId: randomUUID() });
  await verifyRetestSelection(await fixture(context, records), records.map(item => item.id), 65532, 65585);
});

test('the compact UUID selection fits 6,719 retests and rejects the next one before preview or dispatch', { timeout: 30000 }, async context => {
  const batchId = randomUUID(), createdAt = new Date().toISOString();
  const records = Array.from({ length: 6720 }, () => ({ id: randomUUID(), batchId, createdAt, finishedAt: createdAt, kind: 'pelican',
    model: 'fixture/one', provider: 'fixture', prompt: 'Draw a bird', maxTokens: 128, concurrency: 1, status: 'completed' }));
  const service = await fixture(context, records), runIds = records.map(record => record.id);
  for (const [path, input, size] of [['retests/preview', { runIds }, 262092], ['retests', { runIds, operationId: randomUUID() }, 262145]]) {
    assert.equal(bytes(input), size);
    assert.throws(() => checkRequestBody('api/' + path, JSON.stringify(input)), { status: 413 });
    await service.call(path, input, 413);
  }
  await verifyRetestSelection(service, runIds.slice(0, 6719), 262053, 262106);
});

async function verifyRetestSelection({ call, seen, dataDir }, runIds, previewBytes, submissionBytes) {
  const submission = { runIds, operationId: randomUUID() };
  assert.equal(bytes({ runIds }), previewBytes);
  assert.equal(bytes(submission), submissionBytes);
  checkRequestBody('api/retests/preview', JSON.stringify({ runIds }));
  checkRequestBody('api/retests', JSON.stringify(submission));
  const preview = await call('retests/preview', { runIds });
  assert.equal(preview.items.filter(item => item.available).length, runIds.length);
  const originalPersist = Runner.prototype.persistPrepared, batches = [];
  try {
    Runner.prototype.persistPrepared = async function (entries) {
      assert.equal(this.store.dir, dataDir);
      batches.push(entries.map(({ run }) => run.retest.sourceRunId));
      return entries.map(entry => entry.run);
    };
    const created = await call('retests', submission, 201);
    assert.equal(created.runs.length, runIds.length);
    assert.deepEqual(batches, [runIds]);
    assert.equal(seen.requests.length, 0);
  } finally { Runner.prototype.persistPrepared = originalPersist; }
}

test('UTF-8 transport limits reject only above the boundary and leave settings unchanged', async context => {
  const { call, send, seen } = await fixture(context), before = await call('settings');
  const limits = { 'config/export': 64 * kib, 'settings/save': 1024 * kib, 'favorites/manage': 2048 * kib,
    'favorites/save': 128 * kib, 'schedules/save': 256 * kib, 'retests/preview': 256 * kib - 53, retests: 256 * kib };
  for (const [path, limit] of Object.entries(limits)) {
    for (const delta of [-1, 0, 1]) {
      const input = { unknown: '舟' };
      input.unknown += 'a'.repeat(limit + delta - bytes(input));
      const response = await send(path, JSON.stringify(input));
      const result = await response.json();
      assert.equal(response.status === 413, delta > 0, `${path} at ${limit + delta} bytes: ${result.error}`);
      assert.ok([400, 409, 413].includes(response.status), `${path}: ${response.status}`);
    }
  }
  assert.deepEqual(await call('settings'), before);
  assert.equal(seen.requests.length, 0);
});
