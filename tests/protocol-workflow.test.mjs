import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { conditionProfile, recentTrend, conditionAlerts } from '../lib/comparison.mjs';
import { experimentStats } from '../lib/experiments.mjs';
import { Favorites, comparisonKey, restoreFavoritesState } from '../lib/favorites.mjs';
import { Gateway } from '../lib/gateway.mjs';
import { Runner } from '../lib/runner.mjs';
import { RunStore } from '../lib/store.mjs';
import { ConfigTransfer, configDigest } from '../lib/config-transfer.mjs';
import { enhancementSetup } from './enhancement-helpers.mjs';
import { fingerprintGateway } from './fingerprint-helpers.mjs';
import { temporary, waitFor, FIXTURE_HTML, writeFavoriteBaseline } from './helpers.mjs';
import * as protocol from '../lib/api-protocol.mjs';
import * as diagnostics from '../lib/diagnostics.mjs';
import { Scheduler, occurrence } from '../lib/scheduler.mjs';
import { sampleFingerprint } from '../lib/fingerprint-sample.mjs';

const base = { id: 'chat', model: 'fixture/one', kind: 'pelican', prompt: 'animate', effort: '', maxTokens: 128, timeoutMs: 10000,
  concurrency: 1, status: 'completed', elapsedMs: 100, createdAt: '2026-12-04T01:00:00Z', startedAt: '2026-12-04T01:00:00Z', experimentId: 'experiment' };

test('generation trends, alerts and experiments separate actual APIs while auto and explicit identical APIs group', () => {
  for (const kind of ['pelican', 'candy']) {
    const chat = { ...base, kind, api: 'chat_completions', requestedApi: 'auto', candy: { version: 'shape-choice-v1', expected: 21, verdict: 'match' } };
    const same = { ...chat, id: 'explicit', requestedApi: 'chat_completions' };
    const others = ['responses', 'messages'].map(api => ({ ...chat, id: api, api }));
    assert.deepEqual(recentTrend(chat, [chat, same, ...others]).points.map(point => point.id).sort(), ['chat', 'explicit']);
    assert.equal(experimentStats(chat, [chat, same, ...others]).submitted, 2);
    const failures = ['responses', 'messages'].map((api, index) => ({ ...chat, id: `failure-${index}`, api, status: 'error', upstreamStatus: 403 }));
    assert.equal(conditionAlerts({ ...chat, status: 'error', upstreamStatus: 403 }, [{ ...chat, status: 'error', upstreamStatus: 403 }, ...failures]).consecutive, null);
  }
});

test('old generation snapshots infer legacy Chat but preserve a recorded actual API without mutating history', () => {
  for (const version of [1, 2]) {
    const conditions = { ...conditionProfile(base), version }; delete conditions.api;
    const legacy = { ...base, conditions }, saved = JSON.stringify(legacy);
    assert.equal(conditionProfile(legacy).api, 'chat_completions');
    assert.equal(conditionProfile({ ...legacy, api: 'responses' }).api, 'responses');
    assert.equal(recentTrend(legacy, [legacy, { ...legacy, id: 'different', api: 'responses' }]).attempts, 1);
    assert.equal(JSON.stringify(legacy), saved);
  }
  assert.equal(conditionProfile({ ...base, kind: 'fingerprint', api: undefined }).api, null);
});

test('experiments group old condition snapshots and current records by values regardless of object key order', () => {
  const current = { ...base, api: 'responses' }, profile = conditionProfile(current);
  const historical = { ...current, id: 'historical', conditions: Object.fromEntries(Object.entries({ ...profile, version: 2 }).reverse()) };
  assert.equal(experimentStats(current, [current, historical]).submitted, 2);
});

test('all modes explain metadata choice, missing metadata and uncapped Messages through one selector', () => {
  assert.equal(typeof protocol.resolveApi, 'function');
  assert.deepEqual(protocol.resolveApi('auto', { nativeEndpoints: ['messages', '/v1/responses'] }, 128), {
    requestedApi: 'auto', selectedApi: 'responses', api: 'responses', source: 'metadata', reason: 'metadata-responses', converted: false,
  });
  for (const marker of ['chat_completions', 'chat/completions', 'chat-completions']) {
    assert.equal(protocol.resolveApi('auto', { nativeEndpoints: ['messages', marker] }, 128).api, 'chat_completions');
  }
  assert.equal(protocol.resolveApi('auto', {}, 128).reason, 'default-chat');
  const defaults = protocol.resolveApi('messages', { nativeEndpoints: ['responses'] }, 0);
  assert.equal(defaults.source, 'manual');
  assert.equal(defaults.selectedApi, 'messages');
  assert.equal(defaults.api, 'messages');
  assert.equal(defaults.converted, false);
  assert.equal(defaults.defaultMaxTokens, 64000);
  assert.match(protocol.apiSelectionText(defaults), /64000/);
  assert.equal(diagnostics.requestDiagnosticReport({ ...base, api: 'messages', apiSelection: defaults }).selection.defaultMaxTokens, 64000);
  const historical = { source: 'manual', selectedApi: 'messages', api: 'chat_completions', converted: true };
  assert.match(protocol.apiSelectionText(historical), /历史.*Chat/);
  assert.equal(protocol.resolveApi('messages', {}, 1).api, 'messages');
  assert.equal(protocol.resolveApi('auto', { nativeEndpoints: 'messages' }, 1).api, 'chat_completions');
});

async function favoriteEnvironment(t) {
  const dir = await temporary(t), upstream = await fingerprintGateway(t, { handler: ({ payload, complete }) => {
    const prompt = payload.messages?.[0]?.content || payload.input?.[0]?.content || '';
    complete(prompt.includes('不放回') ? '最终答案：21' : FIXTURE_HTML);
  } });
  const store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) });
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  t.after(async () => { await favorites.close(); await runner.close(); });
  return { dir, upstream, runner, favorites };
}

test('favorite interfaces survive reload and each plan updates only its own test before real HTTP dispatch', async t => {
  const { dir, upstream, runner, favorites } = await favoriteEnvironment(t);
  const favorite = await favorites.save({ modelId: 'fixture/chat', generationApis: { pelican: 'responses', candy: 'messages' }, maxTokens: 128 });
  assert.deepEqual(favorite.generationApis, { pelican: 'responses', candy: 'messages' });
  await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], parameters: { api: 'responses' }, expectedFavorite: writeFavoriteBaseline(favorite) });
  const restored = restoreFavoritesState(JSON.parse(await readFile(join(dir, '.favorites/state.json'), 'utf8')));
  assert.deepEqual(restored.favorites[0].generationApis, { pelican: 'responses', candy: 'responses' });
  await favorites.save({ id: favorite.id, modelId: favorite.modelId, generationApis: { candy: 'messages' } });
  const result = await favorites.run({ ids: [favorite.id], kinds: ['pelican', 'candy'] });
  assert.equal(result.errors.length, 0);
  await waitFor(() => result.runs.every(run => runner.get(run.id).status === 'completed'));
  assert.deepEqual(upstream.seen.requests.map(request => request.path).sort(), ['/v1/messages', '/v1/responses']);
  assert.ok(result.runs.every(run => runner.get(run.id).apiSelection?.source === 'manual'));
});

test('invalid favorite interface edits roll back atomically and old states default both modes to auto', async t => {
  const { favorites } = await favoriteEnvironment(t), favorite = await favorites.save({ modelId: 'fixture/chat' });
  assert.deepEqual(favorite.generationApis, { pelican: 'auto', candy: 'auto' });
  const before = structuredClone(favorites.state);
  for (const generationApis of [{ candy: 'invalid' }, { unrelated: 'responses' }, null]) {
    await assert.rejects(favorites.save({ id: favorite.id, modelId: favorite.modelId, generationApis }), error => error.status === 400);
    assert.deepEqual(favorites.state, before);
  }
  await assert.rejects(favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], parameters: { api: 'invalid', maxTokens: 7 }, expectedFavorite: writeFavoriteBaseline(favorite) }), error => error.status === 400);
  assert.deepEqual(favorites.state, before);
  const old = structuredClone(before); delete old.favorites[0].generationApis;
  assert.deepEqual(restoreFavoritesState(old).favorites[0].generationApis, { pelican: 'auto', candy: 'auto' });
});

test('editing an interface never duplicates an existing automatic slot and the next slot uses the new interface', async t => {
  const { favorites, upstream, runner } = await favoriteEnvironment(t), favorite = await favorites.save({ modelId: 'fixture/chat', maxTokens: 128 });
  const start = new Date((Math.floor(Date.now() / 60000) + 2) * 60000), next = new Date(start.getTime() + 60000), clock = value => value.toISOString().slice(11, 16);
  const plan = await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ['candy'], mode: 'times', times: [clock(start), clock(next)], days: [0,1,2,3,4,5,6], timeZone: 'UTC', enabled: true });
  const scheduler = new Scheduler(favorites, () => new Date(start.getTime() - 60000)); t.after(() => scheduler.close());
  await scheduler.tick(start); await waitFor(() => runner.list().length === 1 && runner.list()[0].status === 'completed');
  await favorites.save({ id: favorite.id, modelId: favorite.modelId, generationApis: { candy: 'responses' } });
  const slot = occurrence(plan, start);
  const duplicate = await favorites.run({ ids: [favorite.id], kinds: ['candy'] }, { source: 'automatic', scheduledAt: slot.at, expiresAt: slot.expiresAt, plans: [{ id: plan.id, revision: plan.revision, triggerKey: slot.key }] });
  assert.equal(duplicate.runs.length, 0); assert.equal(duplicate.linked.length, 1); assert.equal(duplicate.linked[0].api, 'chat_completions');
  await scheduler.tick(next); await waitFor(() => runner.list().length === 2 && runner.list().every(run => run.status === 'completed'));
  assert.deepEqual(upstream.seen.requests.map(request => request.path), ['/v1/chat/completions', '/v1/responses']);
});

test('favorite comparison uses actual selection so auto metadata and explicit equivalent API reuse correctly', () => {
  const favorite = { modelId: 'fixture/one', effort: '', maxTokens: 128, prompt: 'animate' }, model = { nativeEndpoints: ['responses'] };
  assert.equal(comparisonKey({ ...favorite, generationApis: { pelican: 'auto' } }, 'pelican', model), comparisonKey({ ...favorite, generationApis: { pelican: 'responses' } }, 'pelican', model));
  assert.notEqual(comparisonKey({ ...favorite, generationApis: { pelican: 'chat_completions' } }, 'pelican', model), comparisonKey({ ...favorite, generationApis: { pelican: 'responses' } }, 'pelican', model));
});

test('configuration export and import preserve per-mode interfaces and reject invalid maps', async t => {
  const env = await enhancementSetup(t), config = new ConfigTransfer(env);
  const favorite = await env.favorites.save({ modelId: 'fixture/one', generationApis: { candy: 'messages', pelican: 'responses' } });
  const document = config.export({ shareMode: true });
  assert.deepEqual(document.payload.favorites[0].parameters.generationApis, { candy: 'messages', pelican: 'responses' });
  await env.favorites.save({ id: favorite.id, modelId: favorite.modelId, generationApis: { candy: 'chat_completions', pelican: 'auto' } });
  const preview = await config.preview({ document, choices: { targets: { 'target-1': 'overwrite' } } });
  await config.apply({ token: preview.token, confirm: true });
  assert.deepEqual(env.favorites.state.favorites[0].generationApis, { candy: 'messages', pelican: 'responses' });
  document.payload.favorites[0].parameters.generationApis.candy = 'unsupported'; document.digest = configDigest(document.payload);
  assert.throws(() => config.validate(document), error => error.status === 400);
});

test('request diagnostics distinguish HTTP errors, invalid JSON, heartbeat bytes and valid model events', async t => {
  const upstream = await fingerprintGateway(t, { handler: ({ res, payload, complete, chunk }) => {
    const scenario = payload.messages[0].content;
    if (scenario === 'http') { res.writeHead(403, { 'content-type': 'application/json', 'x-request-id': 'fixture-denied' }); res.end('{"error":{"message":"permission denied"}}'); }
    else if (scenario === 'json') { res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'fixture-json' }); res.end('invalid json'); }
    else if (scenario === 'heartbeat') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(': keepalive\n\n'); }
    else if (scenario === 'dropped') { res.writeHead(200, { 'content-type': 'text/event-stream' }); chunk({ choices: [{ index: 0, delta: { content: 'partial' } }] }); res.end(); }
    else complete(FIXTURE_HTML);
  } });
  const gateway = new Gateway({ url: upstream.url });
  for (const [scenario, status, bytes, event] of [['http', 403, true, false], ['json', 200, true, false], ['heartbeat', 200, true, false], ['dropped', 200, true, true], ['complete', 200, true, true]]) {
    let latest;
    const pending = gateway.generate({ model: 'fixture/chat', messages: [{ role: 'user', content: scenario }], stream: true }, { onDiagnostic: value => { latest = value; } });
    if (scenario === 'complete') await pending; else await assert.rejects(pending);
    assert.ok(latest, `${scenario} should preserve diagnostic evidence`);
    assert.equal(latest.httpStatus, status, scenario); assert.equal(latest.bodyReceived, bytes, scenario); assert.equal(latest.modelEventReceived, event, scenario);
    if (scenario === 'http') assert.equal(latest.requestId, 'fixture-denied');
    if (scenario === 'json') assert.equal(latest.requestId, 'fixture-json');
    if (scenario === 'complete') assert.equal(latest.stage, 'completed');
  }
});

test('diagnostic report uses a small whitelist and represents old missing evidence as unknown', () => {
  assert.equal(typeof diagnostics.requestDiagnosticReport, 'function');
  const report = diagnostics.requestDiagnosticReport({ ...base, api: 'responses', requestedApi: 'auto', requestId: 'safe-trace',
    requestDiagnostic: { version: 1, stage: 'headers', httpStatus: 403, bodyReceived: false, modelEventReceived: false, headers: { authorization: 'secret' } },
    content: 'private output', prompt: 'private prompt', error: 'private upstream message', account: 'private account' });
  assert.equal(report.actualApi, 'responses'); assert.equal(report.request.requestId, 'safe-trace'); assert.equal(report.request.httpStatus, 403);
  assert.ok(!JSON.stringify(report).includes('private') && !JSON.stringify(report).includes('secret'));
  const legacy = diagnostics.requestDiagnosticReport(base); assert.equal(legacy.request.bodyReceived, null); assert.equal(legacy.request.modelEventReceived, null); assert.equal(legacy.request.httpStatus, null);
  assert.equal(diagnostics.requestDiagnosticReport({ ...base, requestId: 'sk-credential' }).request.requestId, null);
});

test('retests explain their frozen original interface even when current model metadata suggests another API', async t => {
  const { runner, upstream } = await favoriteEnvironment(t);
  const source = await runner.store.save({ ...base, id: randomUUID(), batchId: randomUUID(), model: 'fixture/chat', api: 'responses', requestedApi: 'auto' });
  runner.runs.set(source.id, source);
  const result = await runner.retest({ runIds: [source.id], operationId: randomUUID() });
  await waitFor(() => runner.get(result.runs[0].id).status === 'completed');
  const report = diagnostics.requestDiagnosticReport(runner.get(result.runs[0].id));
  assert.equal(upstream.seen.requests[0].path, '/v1/responses');
  assert.equal(report.actualApi, 'responses'); assert.equal(report.requestedApi, 'auto');
  assert.equal(report.selection?.source, 'retest'); assert.match(report.explanation, /复测.*原记录.*Responses/);
});

test('incomplete fingerprint JSON preserves evidence that a valid model reply arrived before terminal validation failed', async t => {
  const upstream = await fingerprintGateway(t, { handler: ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'fixture-incomplete' });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '1, 2, 3' } }] }));
  } });
  const sample = await sampleFingerprint(new Gateway({ url: upstream.url }), { model: 'fixture/chat', api: 'chat_completions', maxTokens: 128, strict: true }, { prompt: 'numbers', expected_count: 100 });
  assert.equal(sample.state, 'failed'); assert.match(sample.error, /缺少结束状态/);
  assert.equal(sample.requestDiagnostic.httpStatus, 200); assert.equal(sample.requestId, 'fixture-incomplete');
  assert.equal(sample.requestDiagnostic.bodyReceived, true); assert.equal(sample.requestDiagnostic.modelEventReceived, true);
});

for (const action of ['timeout', 'cancel']) test(`generation ${action} persists received headers and model-event evidence to disk`, async t => {
  const dir = await temporary(t), upstream = await fingerprintGateway(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-waiting' });
    chunk({ choices: [{ index: 0, delta: { content: 'partial' } }] });
  } });
  const store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) }); t.after(() => runner.close());
  const [run] = await runner.submit({ kind: 'pelican', models: [{ id: 'fixture/chat' }], prompt: 'animate', timeoutMs: action === 'timeout' ? 500 : 0 });
  await waitFor(() => runner.get(run.id).requestDiagnostic?.modelEventReceived);
  if (action === 'cancel') await runner.cancel(run.id);
  await waitFor(() => !['queued', 'running'].includes(runner.get(run.id).status) && !runner.busy(run.id));
  const saved = await store.get(run.id), report = diagnostics.requestDiagnosticReport(saved);
  assert.equal(report.failure, action === 'timeout' ? 'timeout' : 'cancelled');
  assert.equal(report.request.httpStatus, 200); assert.equal(report.request.requestId, 'fixture-waiting');
  assert.equal(report.request.bodyReceived, true); assert.equal(report.request.modelEventReceived, true);
  assert.equal(saved.content, 'partial'); assert.notEqual(report.request.stage, 'completed');
});
