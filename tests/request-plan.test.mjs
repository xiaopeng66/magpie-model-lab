import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary, startTestServer, waitFor } from './helpers.mjs';
import { fingerprintGateway, referenceFixture } from './fingerprint-helpers.mjs';
import { conditionProfile } from '../lib/comparison.mjs';
import { planRequests } from '../lib/request-plan.mjs';
import { RunStore } from '../lib/store.mjs';
import { Runner } from '../lib/runner.mjs';

const targets = ['responses', 'chat'].map(name => ({ modelId: 'fixture/' + name }));
const options = { kind: 'fingerprint', targets, clientMode: 'match', compareStandard: true, repeat: { count: 2 }, maxTokens: 1024, concurrency: 2 };
async function fixture(context, catalog = {}) {
  const upstream = await fingerprintGateway(context, { bank: referenceFixture('plan', true), ...catalog });
  const direct = await fingerprintGateway(context), calls = [], root = await temporary(context);
  const directTransport = {
    capabilities(modelId) {
      return modelId.endsWith('/responses') ? { verified: true, apis: ['responses'], clients: ['codex'] } : null;
    },
    send({ modelId, account, api, client, body, signal }) {
      calls.push({ modelId, account, api, client });
      return fetch(direct.url + '/v1/' + api, { method: 'POST', body: JSON.stringify(body), signal });
    },
  };
  let service, headers;
  const request = async (path, body) => {
    const response = await fetch(service.url + 'api/' + path, { headers, ...(body === undefined ? {} : { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    return { status: response.status, ...await response.json() };
  };
  async function restart() {
    await service?.close();
    service = await startTestServer({ port: 0, dataDir: join(root, 'runs'), gatewayUrl: upstream.url, gatewayConfigDir: join(root, 'config'), bankSource: upstream.url + '/data/', directTransport });
    await service.ready;
    const html = await (await fetch(service.url)).text();
    headers = { 'x-pelican-token': html.match(/name="pelican-token" content="([a-f0-9]+)"/)[1], 'content-type': 'application/json' };
    const boot = await request('bootstrap');
    assert.equal(boot.requestPlanVersion, 1);
    return boot.models;
  }
  context.after(() => service?.close());
  const models = await restart();
  const { planRequests } = await import('../lib/request-plan.mjs');
  const planned = input => ({ ...input, planDigest: planRequests(input, models).planDigest, operationId: randomUUID() });
  const settled = count => waitFor(async () => {
    const { runs } = await request('runs');
    return runs.length === count && runs.every(run => !['queued', 'running'].includes(run.status)) && runs;
  }, 30000);
  return { request, planned, settled, restart, models, upstream, direct, calls, directTransport, planRequests, dir: join(root, 'runs') };
}

test('legacy repeat groups isolate missing models and inconsistent targets without dropping known rounds', async () => {
  const { repeatedResultGroups } = await import('../ui/experiments.mjs');
  const entry = { kind: 'candy', id: 'known', model: 'fixture/one', experiment: { repeatCount: 2 } };
  const legacy = { ...entry, id: 'legacy', model: undefined };
  const groups = repeatedResultGroups([entry, legacy, { ...entry, id: 'next' }, { ...legacy, id: 'other' }, { ...entry, id: 'different', targetKey: 'inconsistent' }]);
  assert.deepEqual(groups.map(group => group.runs.map(run => run.id)), [['known', 'next'], ['legacy'], ['other'], ['different']]);
  assert.equal(repeatedResultGroups([{ ...legacy, experiment: undefined }]), null);
});

test('result groups, copyable diagnostics and pair labels use verified effective conditions', async () => {
  const { repeatedResultGroups } = await import('../ui/experiments.mjs');
  const { requestDiagnosticReport } = await import('../lib/diagnostics.mjs');
  const { clientText, pairEvidence } = await import('../lib/request-plan.mjs');
  const record = { id: 'one', model: 'fixture/one', kind: 'fingerprint', api: 'responses', experiment: { repeatCount: 2 },
    clientSelection: { mode: 'match', route: 'direct', effective: 'codex', role: 'primary', pairId: 'hidden' },
    physicalRequests: [{ state: 'started' }], routing: { reportedAccountId: 'account-one', samplesConsistent: true } };
  const manual = { ...record, id: 'two', clientSelection: { ...record.clientSelection, mode: 'codex' } };
  const control = { ...record, id: 'four', clientSelection: { ...record.clientSelection, role: 'control', effective: 'standard' } };
  const legacy = { ...record, id: 'five', clientSelection: undefined };
  const invalid = { ...record, id: 'six', clientSelection: { mode: 'standard', route: 'direct', effective: 'codex' } };
  assert.deepEqual(repeatedResultGroups([record, manual, control, legacy, invalid]).map(group => group.runs.length), [2, 1, 1, 1]);
  assert.match(clientText(invalid), /待核对/);
  assert.match(clientText({ ...manual, physicalRequests: [], status: 'cancelled' }), /未发出/);
  assert.equal(pairEvidence(record, control), '双方账号一致');
  assert.match(pairEvidence(record, { ...control, routing: undefined }), /账号未核实/);
  assert.match(pairEvidence(record, { ...control, routing: { ...control.routing, reportedAccountId: 'account-two' } }), /账号不一致/);
  const report = requestDiagnosticReport(record);
  assert.equal(report.route, 'direct'); assert.equal(report.client, 'codex');
  assert.doesNotMatch(JSON.stringify(report), /hidden|account-one/);
});

test('mixed clients share three challenges per round and retest only the selected entries', { timeout: 30000 }, async context => {
  const { request, planned, settled, calls, upstream, models, planRequests, direct } = await fixture(context);
  const plain = planRequests({ ...options, compareStandard: false }, models);
  assert.deepEqual([plain.plannedRunCount, plain.plannedRequests], [4, 12]);
  const plan = planRequests(options, models);
  assert.deepEqual([plan.plannedRunCount, plan.plannedRequests], [6, 18]);
  assert.equal(planRequests({ ...options, targets: targets.toReversed() }, models.toReversed()).planDigest, plan.planDigest);
  const result = await request('runs/planned', planned(options));
  assert.equal(result.status, 201, result.error);
  const runs = await settled(6);
  assert.ok(runs.every(run => run.status === 'completed' && run.experiment.targetCount === 2 && run.experiment.plannedRequests === 18));
  assert.equal(calls.filter(call => call.client === 'codex').length, 6);
  assert.equal(calls.filter(call => call.client === 'standard').length, 6);
  assert.equal(upstream.seen.requests.length, 6);
  assert.equal(direct.seen.requests.length, 12);
  const pairs = runs.filter(run => run.clientSelection.pairId);
  assert.equal(new Set(pairs.map(run => run.clientSelection.pairId)).size, 2);
  const pair = pairs.filter(run => run.clientSelection.pairId === pairs[0].clientSelection.pairId);
  assert.equal(pair.length, 2);
  assert.notEqual(conditionProfile(pair[0]).client, conditionProfile(pair[1]).client);
  const details = await Promise.all(runs.map(run => request('runs/' + run.id)));
  assert.ok(details[0].challenges.length === 3);
  for (const item of details) assert.deepEqual(item.challenges, details[0].challenges);
  let total = 6;
  for (const selection of [[pair[0]], pair, runs]) {
    const retry = await request('retests', { operationId: randomUUID(), runIds: selection.map(run => run.id) });
    assert.equal(retry.runs.length, selection.length);
    assert.deepEqual(retry.runs.map(run => run.clientSelection.effective), selection.map(run => run.clientSelection.effective));
    if (selection.length === 1) assert.equal(retry.runs[0].clientSelection.pairId, undefined);
    else assert.notEqual(retry.runs[0].clientSelection.pairId, pair[0].clientSelection.pairId);
    await settled(total += selection.length);
  }
  assert.equal(calls.length + upstream.seen.requests.length, 45);
  assert.equal((await request('usage')).knownRequests, 45);
});

test('a fixed Claude Code comparison uses Messages for both sides and never silently changes protocols', async context => {
  const { request, restart, settled, calls, directTransport, upstream, planRequests, direct } = await fixture(context);
  directTransport.capabilities = () => ({ verified: true, apis: ['messages'], clients: ['claude'], gateway: false });
  const models = await restart();
  const input = { ...options, targets: [{ modelId: 'fixture/messages' }], clientMode: 'claude', repeat: { count: 1 } };
  const combined = { ...models.find(model => model.id === 'fixture/messages'), nativeEndpoints: ['/v1/messages', '/v1/chat/completions', '/v1/responses'] };
  const auto = planRequests(input, [combined]);
  assert.equal(auto.items[0].apiSelection.api, 'messages');
  assert.equal(auto.items[0].clientSelection.effective, 'claude');
  assert.equal(auto.error, '');
  for (const change of [{ api: 'responses' }]) {
    const conflict = { ...input, ...change };
    const plan = planRequests(conflict, models);
    assert.ok(plan.error);
    const result = await request('runs/planned', { ...conflict, planDigest: plan.planDigest, operationId: randomUUID() });
    assert.ok(result.status >= 400 && result.status < 500);
  }
  assert.equal((await request('runs')).runs.length, 0);
  assert.equal(calls.length + upstream.seen.requests.length, 0);
  const { planDigest } = planRequests(input, models);
  const result = await request('runs/planned', { ...input, planDigest, operationId: randomUUID() });
  assert.equal(result.status, 201, result.error);
  const pair = await settled(2);
  assert.ok(pair.every(run => run.status === 'completed' && run.api === 'messages'));
  assert.deepEqual(calls.map(call => call.client).sort(), ['claude', 'claude', 'claude', 'standard', 'standard', 'standard']);
  assert.ok(direct.seen.requests.every(item => item.path === '/v1/messages' && item.payload.max_tokens === input.maxTokens));
  assert.equal((await request('usage')).knownRequests, 6);
  directTransport.capabilities = () => null;
  const retry = await request('retests', { operationId: randomUUID(), runIds: pair.map(run => run.id) });
  assert.equal(retry.status, 409);
  assert.equal((await request('runs')).runs.length, 2);
  assert.equal(calls.length, 6);
  assert.equal(upstream.seen.requests.length, 0);
});

test('manual Messages without native metadata supports a zero-limit Claude pair and retest', async context => {
  const { request, restart, settled, calls, directTransport, upstream, planRequests, direct } = await fixture(context);
  directTransport.capabilities = () => ({ verified: true, apis: ['messages'], clients: ['claude'], gateway: false });
  const models = await restart();
  const input = { ...options, targets: [{ modelId: 'fixture/chat' }], api: 'messages', maxTokens: 0, clientMode: 'claude', repeat: { count: 1 } };
  const plan = planRequests(input, models);
  assert.equal(plan.error, '');
  assert.equal(plan.items[0].apiSelection.defaultMaxTokens, 64000);
  const result = await request('runs/planned', { ...input, planDigest: plan.planDigest, operationId: randomUUID() });
  assert.equal(result.status, 201, result.error);
  const pair = await settled(2);
  assert.ok(pair.every(run => run.status === 'completed' && run.api === 'messages' && run.maxTokens === 0));
  assert.deepEqual(calls.map(call => call.client).sort(), ['claude', 'claude', 'claude', 'standard', 'standard', 'standard']);
  const retry = await request('retests', { operationId: randomUUID(), runIds: pair.map(run => run.id) });
  assert.equal(retry.status, 201, retry.error);
  const all = await settled(4);
  assert.ok(all.every(run => run.api === 'messages' && run.apiSelection.defaultMaxTokens === 64000));
  assert.equal(direct.seen.requests.length, 12);
  assert.ok(direct.seen.requests.every(item => item.path === '/v1/messages' && item.payload.max_tokens === 64000));
  assert.equal(upstream.seen.requests.length, 0);
  assert.equal((await request('usage')).knownRequests, 12);
});

test('two pinned accounts on one model cannot exchange routes during the catalog cache window', async context => {
  const accounts = ['first', 'second'].map(user => ({ provider: 'fixture', user, alias: user, kind: 'subscription', on: true }));
  const { request, models, calls, upstream, directTransport, planRequests, settled } = await fixture(context, { accounts });
  let directId = 'first';
  directTransport.capabilities = (model, account) => account.id === directId ? { verified: true, apis: ['responses'], clients: ['codex'] } : null;
  const catalog = await request('accounts?provider=fixture&model=fixture%2Fresponses');
  const pinned = accounts.map(({ user }) => ({ modelId: 'fixture/responses', account: { mode: 'pinned', id: user } }));
  const input = { kind: 'pelican', prompt: '核对', targets: pinned, clientMode: 'match', compareStandard: false };
  const plan = planRequests(input, models, (model, target) => catalog.accounts.find(item => item.id === target.account.id)?.routes);
  assert.deepEqual(plan.items.map(item => item.clientSelection.route), ['direct', 'gateway']);
  const body = { ...input, operationId: randomUUID(), planDigest: plan.planDigest };
  directId = 'second';
  assert.equal((await request('runs/planned', body)).status, 409);
  assert.equal((await request('runs')).runs.length, 0);
  assert.equal(calls.length + upstream.seen.requests.length, 0);
  directId = 'first';
  accounts[0].alias = '改名'; accounts.reverse();
  const accepted = await request('runs/planned', body);
  assert.equal(accepted.status, 201, accepted.error);
  await settled(2);
  assert.deepEqual(calls.map(call => call.account.id), ['first']);
  assert.deepEqual(upstream.seen.requests.map(request => request.headers['x-magpie-account']), ['second']);
});

test('a failed catalog refresh never uses a cached route to start a planned batch', async context => {
  const { request, planned, calls, upstream } = await fixture(context);
  const input = planned(options);
  const [respond] = upstream.server.listeners('request');
  upstream.server.removeListener('request', respond);
  upstream.server.on('request', (incoming, outgoing) => {
    if (incoming.url === '/v1/models') return outgoing.writeHead(503).end();
    return respond(incoming, outgoing);
  });
  const rejected = await request('runs/planned', input);
  assert.equal(rejected.status, 502);
  assert.match(rejected.error, /模型目录/);
  assert.equal((await request('runs')).runs.length, 0);
  assert.equal((await request('usage')).knownRequests, 0);
  assert.equal(calls.length + upstream.seen.requests.length, 0);
});

test('losing direct capability after the first sample releases the remaining reservations without switching routes', async context => {
  const { request, planned, settled, calls, directTransport, upstream } = await fixture(context);
  const original = directTransport.send;
  directTransport.send = input => {
    directTransport.capabilities = () => null;
    return original(input);
  };
  const input = planned({ ...options, targets: targets.slice(0, 1), repeat: { count: 1 }, concurrency: 1 });
  assert.equal((await request('runs/planned', input)).status, 201);
  const runs = await settled(2);
  assert.deepEqual(calls.map(call => call.client), ['codex']);
  assert.equal(upstream.seen.requests.length, 0);
  assert.equal((await request('usage')).knownRequests, 1);
  const details = await Promise.all(runs.map(run => request('runs/' + run.id)));
  assert.equal(details.flatMap(run => run.samples).filter(sample => /直连能力已变化/.test(sample.error)).length, 5);
});

test('unpaired repeats and single-round controls match the ledger and cleaned operations stay read-only', async context => {
  const { request, planned, calls, upstream, settled } = await fixture(context);
  const plain = await request('runs/planned', planned({ ...options, compareStandard: false }));
  assert.equal(plain.runs.length, 4);
  await settled(4);
  assert.equal(calls.length + upstream.seen.requests.length, 12);
  const input = planned({ ...options, repeat: undefined });
  const single = await request('runs/planned', input);
  assert.equal(single.runs.length, 3);
  assert.ok(single.runs.every(run => run.experiment.preparedBytes > 0 && run.experiment.plannedRequests === 9));
  await settled(7);
  assert.equal((await request('usage')).knownRequests, 21);
  const runId = single.runs[0].id;
  const lookup = () => request('runs/planned/status', { operationId: input.operationId });
  assert.equal((await request('runs/annotations', { runId, protected: true, expectedRunRevision: 0 })).status, 200);
  assert.equal((await request('runs/cleanup', { mode: 'all' })).removed.length, 6);
  assert.equal((await lookup()).status, 409);
  assert.equal((await request('runs/planned', input)).status, 409);
  assert.equal((await request('runs/annotations', { runId, protected: false, expectedRunRevision: 1 })).status, 200);
  assert.deepEqual((await request('runs/cleanup', { mode: 'all' })).removed, [runId]);
  assert.equal((await lookup()).status, 404);
  assert.equal(calls.length + upstream.seen.requests.length, 21);
  assert.equal((await request('usage')).knownRequests, 21);
});

test('cancelling the waiting control leaves exactly three primary samples at concurrency one', async context => {
  const { request, planned, settled, calls, directTransport } = await fixture(context);
  const original = directTransport.send;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  directTransport.send = async input => { await gate; return original(input); };
  const input = planned({ ...options, repeat: { count: 1 }, targets: targets.slice(0, 1), concurrency: 1 });
  const pair = await request('runs/planned', input);
  try {
    const control = pair.runs.find(run => run.clientSelection.role === 'control');
    assert.equal((await request(`runs/${control.id}/cancel`, {})).status, 'cancelled');
  } finally { release(); }
  const results = await settled(2);
  assert.deepEqual(results.map(run => run.status).sort(), ['cancelled', 'completed']);
  assert.deepEqual(calls.map(call => call.client), ['codex', 'codex', 'codex']);
  assert.equal((await request('usage')).knownRequests, 3);
});

for (const scenario of ['case', 'cleanup', 'damaged']) test(`planned replay cannot dispatch twice after ${scenario}`, async context => {
  const { request, planned, settled, restart, calls, upstream, dir } = await fixture(context);
  const input = planned({ kind: 'pelican', targets: targets.slice(0, 1), clientMode: 'standard', compareStandard: false, prompt: 'test' });
  const first = await request('runs/planned', input);
  assert.equal(first.status, 201);
  const [run] = await settled(1);
  if (scenario === 'cleanup') {
    assert.deepEqual((await request('runs/cleanup', { mode: 'all' })).removed, [run.id]);
  } else if (scenario === 'damaged') {
    const path = join(dir, run.id, 'run.json');
    const record = JSON.parse(await readFile(path));
    await writeFile(path, JSON.stringify({ ...record, status: 'unreadable' }));
  }
  await restart();
  const upper = { ...input, operationId: input.operationId.toUpperCase() };
  const retries = await Promise.all([input, upper, input].map(body => request('runs/planned', body)));
  if (scenario === 'case') assert.deepEqual(retries.map(result => result.runs?.[0].id), [run.id, run.id, run.id]);
  else assert.deepEqual(retries.map(result => result.status), [409, 409, 409]);
  assert.equal((await request('runs/planned', { ...upper, prompt: 'changed' })).status, 409);
  const fresh = await request('runs/planned', { ...input, operationId: randomUUID() });
  assert.equal(fresh.status, 201);
  await settled(scenario === 'case' ? 2 : 1);
  assert.equal(calls.length + upstream.seen.requests.length, 2);
  assert.equal((await request('usage')).knownRequests, 2);
});

test('planned reservation at capacity sends nothing and a failed batch cannot be replayed after restart', async context => {
  const dir = await temporary(context), store = new RunStore(dir);
  await store.init();
  const model = { id: 'fixture/one', name: 'One', provider: 'fixture', providerName: 'Fixture', efforts: [] };
  let sent = 0;
  const gateway = { models: async () => [model], generate: async () => { sent++; } };
  const runner = new Runner({ store, gateway });
  const body = { kind: 'pelican', prompt: 'Draw a bird', targets: [{ modelId: model.id }], clientMode: 'standard', compareStandard: false };
  const input = { ...body, planDigest: planRequests(body, [model]).planDigest, operationId: randomUUID() };
  const file = await store.ensurePlannedOperations(), limit = file.maxBytes;
  file.maxBytes = 60;
  await assert.rejects(runner.submitPlanned(input), error => error.status === 413);
  assert.deepEqual(file.data.operations, {});
  file.maxBytes = limit;
  store.save = async () => { throw Error('failed preparation'); };
  await assert.rejects(runner.submitPlanned(input), /failed preparation/);
  assert.deepEqual(file.data.operations, { [input.operationId]: true });
  assert.deepEqual(runner.list(), []);
  await runner.close();
  const reopened = new RunStore(dir);
  await reopened.init();
  const restored = new Runner({ store: reopened, gateway });
  try {
    await assert.rejects(restored.submitPlanned(input), error => error.status === 409);
    assert.equal(sent, 0);
  } finally { await restored.close(); }
});

for (const mode of ['cleanup', 'moved', 'invalid']) test(`legacy manual operation survives ${mode} without a pre-existing receipt`, async context => {
  const dir = await temporary(context), initial = new RunStore(dir);
  await initial.init();
  const operationId = randomUUID().toUpperCase(), id = randomUUID(), token = randomUUID();
  const record = { id, batchId: id, createdAt: new Date().toISOString(), status: 'completed', model: 'fixture/one',
    manualOperation: { operationId, count: 1, index: 0, inputDigest: 'a'.repeat(64) } };
  await initial.save(record);
  if (mode === 'moved') {
    initial.purgeDeletion = async () => { throw Error('pause after move'); };
    await assert.rejects(initial.remove(id, token), /pause after move/);
  } else if (mode === 'invalid') {
    await writeFile(join(dir, id, 'run.json'), JSON.stringify({ ...record, status: 'broken', content: 'x'.repeat(300000) }));
  }
  const store = new RunStore(dir);
  await store.init();
  const runner = new Runner({ store, gateway: {} });
  const input = { operationId: operationId.toLowerCase(), planDigest: 'b'.repeat(64), clientMode: 'standard', compareStandard: false };
  if (mode === 'moved') {
    await assert.rejects(runner.submitPlanned(input), error => error.status === 503);
    assert.equal(await store.reconcileDeletion(id, token), 'deleted');
  } else if (mode === 'cleanup') {
    assert.equal((await runner.plannedStatus({ operationId: input.operationId })).runs[0].id, id);
    const file = await store.ensurePlannedOperations(), limit = file.maxBytes;
    file.maxBytes = 60;
    const failed = await runner.cleanup({ mode: 'all' });
    assert.deepEqual(failed.removed, []);
    assert.equal(failed.errors[0].id, id);
    assert.equal((await store.get(id)).id, id);
    file.maxBytes = limit;
    assert.deepEqual((await runner.cleanup({ mode: 'all' })).removed, [id]);
  }
  await runner.close();
  const reopened = new RunStore(dir);
  await reopened.init();
  const restored = new Runner({ store: reopened, gateway: {} });
  try {
    await assert.rejects(restored.submitPlanned(input), error => error.status === 409);
    assert.deepEqual(restored.list(), []);
  } finally { await restored.close(); }
});

test('manual operations survive response loss and restart without leaking internal metadata', async context => {
  const { request, planned, settled, restart, calls, upstream, directTransport } = await fixture(context);
  const input = planned({ ...options, targets: targets.slice(0, 1), kind: 'pelican', repeat: { count: 1 }, compareStandard: false, prompt: 'test' });
  const status = () => request('runs/planned/status', { operationId: input.operationId });
  assert.equal((await status()).status, 404);
  assert.equal((await request('runs', input)).status, 400);
  const [first, second] = await Promise.all([request('runs/planned', input), request('runs/planned', input)]);
  assert.equal(first.status, 201, first.error); assert.equal(second.runs[0].id, first.runs[0].id);
  const [run] = await settled(1);
  assert.equal(calls.length, 1); assert.equal(upstream.seen.requests.length, 0);
  directTransport.capabilities = () => null;
  await restart();
  for (const result of [await status(), await request('runs/planned', input)]) assert.equal(result.runs[0].id, run.id);
  assert.equal((await request('runs/planned', { ...input, prompt: 'changed' })).status, 409);
  for (const result of [first, run, await request('runs/' + run.id), await request('batches/' + run.batchId + '/export')]) {
    assert.doesNotMatch(JSON.stringify(result), /operationId|inputDigest|planDigest|manualOperation/);
  }
  assert.equal(calls.length, 1); assert.equal(upstream.seen.requests.length, 0);
});

test('stale routes, invalid options and incompatible fixed clients stop before any send', async context => {
  const { request, planned, calls, upstream, directTransport, planRequests, models } = await fixture(context);
  const input = planned(options);
  const claude = planRequests({ ...options, clientMode: 'claude', api: 'messages', maxTokens: 0 }, models);
  assert.match(claude.error, /网关/);
  assert.equal(claude.items[0].apiSelection.api, 'messages');
  assert.equal(claude.items[0].apiSelection.defaultMaxTokens, 64000);
  for (const change of [{ clientMode: 'unknown' }, { compareStandard: 1 }, { operationId: '' }, { planDigest: 42 }]) assert.equal((await request('runs/planned', { ...input, ...change })).status, 400);
  directTransport.capabilities = () => null;
  assert.equal((await request('runs/planned', input)).status, 409);
  assert.equal((await request('runs')).runs.length, 0);
  assert.equal(calls.length + upstream.seen.requests.length, 0);
});

test('absent send evidence and unknown clients cannot establish execution or matching conditions', async () => {
  const { clientText } = await import('../lib/request-plan.mjs');
  const { experimentStats } = await import('../lib/experiments.mjs');
  const { summary } = await import('../lib/result.mjs');
  const record = { id: 'one', model: 'fixture/one', api: 'responses', kind: 'pelican', status: 'completed',
    clientSelection: { mode: 'match', effective: 'codex', route: 'direct', extra: 'private-info' } };
  assert.match(clientText(record), /待核对/);
  assert.doesNotMatch(JSON.stringify(summary(record)), /private-info/);
  const unknown = { ...record, clientSelection: { route: 'unknown' } };
  assert.deepEqual(experimentStats(unknown, [unknown, { ...unknown, id: 'two' }]).runIds, ['one']);
});

test('a recovered reservation cannot prove that a request was never sent', async () => {
  const { requestSent, clientText } = await import('../lib/request-plan.mjs');
  const { requestDiagnosticReport } = await import('../lib/diagnostics.mjs');
  const record = { kind: 'pelican', api: 'responses', status: 'interrupted',
    clientSelection: { mode: 'standard', effective: 'standard', route: 'direct' }, physicalRequests: [{ state: 'reserved' }] };
  assert.equal(requestSent(record), null);
  assert.equal(requestSent({ ...record, status: 'queued' }), null);
  assert.equal(requestSent({ ...record, status: 'running' }), null);
  assert.match(clientText(record), /发送待核对/);
  assert.equal(requestDiagnosticReport(record).sent, null);
  assert.equal(requestSent({ ...record, physicalRequests: [{ state: 'released' }] }), false);
  assert.equal(requestSent({ ...record, physicalRequests: [] }), false);
  assert.equal(requestSent({ ...record, physicalRequests: [{ state: 'reserved' }, { state: 'started' }] }), true);
});

test('operation lookup rejects duplicate or out-of-range indexes even with the expected count', async () => {
  const { Runner } = await import('../lib/runner.mjs');
  const operationId = randomUUID(), batchId = randomUUID();
  for (const indexes of [[0, 0], [1, 2], [0, '1']]) {
    const runs = indexes.map(index => ({ batchId, manualOperation: { operationId, count: 2, index, inputDigest: 'a'.repeat(64) } }));
    assert.throws(() => Runner.prototype.priorOperation.call({ runs, publicRun: run => run }, operationId), { status: 409 });
  }
});

test('the UTF-8 base, envelope and expanded byte limits are inclusive and fail atomically', async context => {
  const { request, planned, settled, calls, upstream } = await fixture(context);
  const base = { kind: 'pelican', prompt: '中文题面', targets: targets.slice(0, 1), padding: '' };
  base.padding = 'a'.repeat(65536 - Buffer.byteLength(JSON.stringify(base)));
  const input = planned({ ...base, clientMode: 'standard', compareStandard: false });
  const raw = JSON.stringify(input);
  const exact = raw + ' '.repeat(65792 - Buffer.byteLength(raw));
  for (const overflow of [exact + ' ', { ...input, padding: base.padding + 'a' }]) {
    assert.equal((await request('runs/planned', overflow)).status, 413);
  }
  assert.equal((await request('runs')).runs.length, 0);
  assert.equal(calls.length + upstream.seen.requests.length, 0);
  assert.equal((await request('runs/planned', exact)).status, 201);
  await settled(1);
  assert.equal(calls.length, 1);
  const { checkPreparation } = await import('../lib/runner.mjs');
  checkPreparation(8388608);
  assert.throws(() => checkPreparation(8388609), { status: 413 });
});

test('automatic protocol resolves per account and client, but a manual selection is never rewritten', () => {
  const model = { id: 'fixture/model', nativeEndpoints: ['chat_completions'] };
  const targets = [{ modelId: model.id }, { modelId: model.id, account: { mode: 'pinned', id: 'pinned' } }];
  const routes = (_, target) => target.account.mode === 'auto'
    ? { gateway: true, apis: ['chat_completions', 'responses', 'messages'], clients: ['codex', 'claude'] }
    : { gateway: true, apis: ['gemini'], clients: ['antigravity'] };
  const plan = (clientMode, api = 'auto', selected = targets) => planRequests({ targets: selected, api, clientMode, maxTokens: 0, compareStandard: false }, [model], routes);
  const rows = plan => plan.items.map(item => [item.apiSelection.api, item.clientSelection.route, item.clientSelection.effective]);
  assert.deepEqual(rows(plan('standard')), [['chat_completions', 'direct', 'standard'], ['gemini', 'direct', 'standard']]);
  assert.deepEqual(rows(plan('match')), [['responses', 'direct', 'codex'], ['gemini', 'direct', 'antigravity']]);
  const claude = plan('claude', 'auto', [targets[0]]);
  assert.equal(claude.error, '');
  assert.deepEqual(rows(claude), [['messages', 'direct', 'claude']]);
  assert.equal(claude.items[0].apiSelection.defaultMaxTokens, 64000);
  assert.deepEqual(rows(plan('antigravity', 'auto', [targets[1]])), [['gemini', 'direct', 'antigravity']]);
  assert.deepEqual(rows(plan('match', 'responses')), [['responses', 'direct', 'codex'], ['responses', 'gateway', 'standard']]);
  assert.match(plan('claude', 'responses').error, /Messages/);
  assert.match(plan('antigravity', 'gemini').error, /网关/);
});

test('interface matching is rejected when every selected target would only send standard API', () => {
  const gateways = [
    { id: 'fixture/responses', nativeEndpoints: ['responses'], routes: { gateway: true } },
    { id: 'fixture/messages', nativeEndpoints: ['messages'], routes: { gateway: true } },
  ];
  const plan = planRequests({ kind: 'pelican', targets: gateways.map(model => ({ modelId: model.id })), api: 'auto', maxTokens: 1024,
    clientMode: 'match', compareStandard: false }, gateways);
  assert.equal(plan.eligible, 0);
  assert.match(plan.error, /没有.*客户端模拟|仅会发送标准 API/);
  assert.deepEqual(plan.items.map(item => [item.apiSelection.api, item.clientSelection.route, item.clientSelection.effective]), [
    ['responses', 'gateway', 'standard'], ['messages', 'gateway', 'standard'],
  ]);

  const standard = planRequests({ kind: 'pelican', targets: gateways.map(model => ({ modelId: model.id })), api: 'auto', maxTokens: 1024,
    clientMode: 'standard', compareStandard: false }, gateways);
  assert.equal(standard.error, '');
  assert.deepEqual(standard.groups.map(group => [group.route, group.api, group.client]), [
    ['gateway', 'responses', 'standard'], ['gateway', 'messages', 'standard'],
  ]);
});

test('interface matching simulates direct Responses and Messages targets', () => {
  const catalog = [
    { id: 'fixture/responses', nativeEndpoints: ['responses'], routes: { gateway: true, apis: ['responses'], clients: ['codex'] } },
    { id: 'fixture/messages', nativeEndpoints: ['messages'], routes: { gateway: true, apis: ['messages'], clients: ['claude'] } },
    { id: 'fixture/chat', nativeEndpoints: ['chat_completions'], routes: { gateway: true, apis: ['chat_completions'], clients: [] } },
    { id: 'fixture/relay', nativeEndpoints: ['responses'], routes: { gateway: true } },
  ];
  const plan = planRequests({ kind: 'pelican', targets: catalog.map(model => ({ modelId: model.id })), api: 'auto', maxTokens: 1024,
    clientMode: 'match', compareStandard: false }, catalog);
  assert.equal(plan.error, '');
  assert.equal(plan.items.filter(item => item.clientSelection.effective !== 'standard').length, 2);
  assert.deepEqual(plan.items.map(item => [item.apiSelection.api, item.clientSelection.route, item.clientSelection.effective]), [
    ['responses', 'direct', 'codex'], ['messages', 'direct', 'claude'], ['chat_completions', 'direct', 'standard'], ['responses', 'gateway', 'standard'],
  ]);

  const zeroLimit = planRequests({ kind: 'pelican', targets: [{ modelId: 'fixture/messages' }], api: 'messages', maxTokens: 0,
    clientMode: 'match', compareStandard: false }, catalog);
  assert.equal(zeroLimit.error, '');
  assert.equal(zeroLimit.items[0].apiSelection.api, 'messages');
  assert.equal(zeroLimit.items[0].apiSelection.defaultMaxTokens, 64000);
  assert.equal(zeroLimit.items[0].clientSelection.effective, 'claude');
});

test('manual client matching uses the selected interface without a native metadata gate', () => {
  const model = { id: 'fixture/manual', nativeEndpoints: [], routes: { gateway: true, apis: ['responses', 'messages'], clients: ['codex', 'claude'] } };
  for (const [api, client] of [['responses', 'codex'], ['messages', 'claude']]) {
    for (const clientMode of ['match', client]) {
      const plan = planRequests({ kind: 'pelican', targets: [{ modelId: model.id }], api, maxTokens: 0, clientMode, compareStandard: false }, [model]);
      assert.equal(plan.error, '');
      assert.equal(plan.items[0].apiSelection.api, api);
      assert.equal(plan.items[0].clientSelection.effective, client);
    }
  }
});
