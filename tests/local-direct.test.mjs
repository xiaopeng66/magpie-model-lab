import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary, startTestServer, waitFor, FIXTURE_HTML, writeFavoriteBaseline, writePlanBaseline, writeManagementBaseline } from './helpers.mjs';
import { fingerprintGateway, referenceFixture, numberReply } from './fingerprint-helpers.mjs';
import { planRequests, clientText } from '../lib/request-plan.mjs';
import * as keyAccounts from '../lib/key-accounts.mjs';
import { Gateway } from '../lib/gateway.mjs';
import { Runner } from '../lib/runner.mjs';
import { RunStore } from '../lib/store.mjs';
import { Favorites } from '../lib/favorites.mjs';
import { Scheduler } from '../lib/scheduler.mjs';
import { normalizeTarget } from '../lib/targets.mjs';

const key = 'synthetic-local-direct-credential';
const accountId = 'key:' + createHash('sha256').update(key).digest('hex');
const providerApis = ['chat_completions', 'responses', 'messages'];
async function fixture(context, { handler, gatewayHandler, initialProvider = {}, modelIDs } = {}) {
  const root = await temporary(context), configDir = join(root, 'config');
  await mkdir(configDir);
  const gateway = await fingerprintGateway(context, { bank: referenceFixture('local-direct', true), accounts: [], handler: gatewayHandler });
  const upstream = await fingerprintGateway(context, { handler: handler || (({ payload, complete }) => {
    const prompt = JSON.stringify(payload);
    complete(prompt.includes('HTML') ? FIXTURE_HTML : prompt.includes('糖') ? '最终答案：21' : numberReply());
  }) });
  const provider = { id: 'fixture', key, models: ['chat', 'responses', 'messages'], chat: upstream.url + '/v1', responses: upstream.url + '/v1', anthropic: upstream.url, ...initialProvider };
  const save = () => writeFile(join(configDir, 'providers.json'), JSON.stringify({ providers: [provider] }));
  await writeFile(join(configDir, 'gateway.json'), JSON.stringify({ addr: new URL(gateway.url).host }));
  await save();
  if (modelIDs) await writeFile(join(configDir, 'settings.json'), JSON.stringify({ modelIDs }));
  assert.equal(typeof keyAccounts.LocalDirectTransport, 'function', 'Host local direct transport must be implemented');
  const transport = new keyAccounts.LocalDirectTransport({ url: gateway.url, configDir });
  const service = await startTestServer({ port: 0, dataDir: join(root, 'runs'), gatewayUrl: gateway.url, gatewayConfigDir: configDir,
    directTransport: transport, bankSource: gateway.url + '/data/' });
  context.after(() => service.close());
  const html = await (await fetch(service.url)).text();
  const headers = { 'content-type': 'application/json', 'x-pelican-token': html.match(/name="pelican-token" content="([a-f0-9]+)"/)[1] };
  const request = async (path, body) => {
    const response = await fetch(service.url + 'api/' + path, { headers, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
    return { status: response.status, ...await response.json() };
  };
  const models = (await request('bootstrap')).models;
  const planned = async input => {
    const catalog = (await request('models')).models;
    const plan = planRequests(input, catalog, (model, target) => transport.capabilities(model.id, target.account));
    return { ...input, operationId: randomUUID(), planDigest: plan.planDigest };
  };
  const settled = count => waitFor(async () => {
    const { runs } = await request('runs');
    return runs.length === count && runs.every(run => !['running', 'queued'].includes(run.status)) && runs;
  }, 30000);
  return { configDir, provider, save, gateway, upstream, transport, request, models, planned, settled, service };
}

for (const [model, api] of [['chat', 'chat_completions'], ['responses', 'responses'], ['messages', 'messages']]) {
  test(`local ${api} sends animation, candy and fingerprint directly with private credentials`, async context => {
    const env = await fixture(context);
    for (const [index, kind] of ['pelican', 'candy', 'fingerprint'].entries()) {
      const input = { kind, targets: [{ modelId: 'fixture/' + model }], api, clientMode: 'standard', compareStandard: false,
        prompt: '生成 HTML', maxTokens: 1024, concurrency: 1 };
      const body = await env.planned(input), created = await env.request('runs/planned', body);
      assert.equal(created.status, 201, created.error);
      const runs = await env.settled(index + 1), run = runs.find(run => run.id === created.runs[0].id);
      assert.equal(run.status, 'completed', run.error);
      assert.equal(run.clientSelection.route, 'direct');
      assert.equal(run.clientSelection.effective, 'standard');
      assert.equal((await env.request('runs/planned', body)).runs[0].id, run.id);
    }
    assert.equal(env.upstream.seen.requests.length, 5);
    assert.equal(env.gateway.seen.requests.length, 0);
    for (const item of env.upstream.seen.requests) {
      assert.equal(item.payload.model, model);
      assert.equal(item.headers[api === 'messages' ? 'x-api-key' : 'authorization'], api === 'messages' ? key : 'Bearer ' + key);
      assert.ok(!Object.keys(item.headers).some(name => name.startsWith('x-magpie-')));
    }
    const usage = await env.request('usage');
    assert.equal(usage.knownRequests, 5);
    const publicData = JSON.stringify([await env.request('runs'), await env.request('accounts?provider=fixture&model=fixture%2F' + model), usage]);
    assert.ok(!publicData.includes(key));
    assert.ok(!publicData.includes(env.upstream.url));
    assert.ok(!JSON.stringify(await env.request('runs')).includes('"binding"'));
  });
}

for (const api of [...providerApis, 'gemini']) for (const pinned of [false, true]) {
  test(`${api} sends the configured model alias with ${pinned ? 'a pinned' : 'an automatic'} Key`, async context => {
    const ownModel = 'vendor/nested-alias', spareKey = 'synthetic-model-alias-spare-key';
    const spareId = 'key:' + createHash('sha256').update(spareKey).digest('hex');
    const env = await fixture(context, {
      modelIDs: { 'fixture/responses': ownModel },
      initialProvider: { keys: [{ key: spareKey }], accountModels: { [accountId.slice(4, 14)]: [ownModel], [spareId.slice(4, 14)]: [ownModel] } },
      handler: ({ req, res, payload, complete }) => {
        const prompt = JSON.stringify(payload);
        const reply = prompt.includes('HTML') ? FIXTURE_HTML : prompt.includes('糖') ? '最终答案：21' : numberReply();
        if (!req.url.startsWith('/v1beta/')) return complete(reply);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ candidates: [{ index: 0, content: { parts: [{ text: reply }] }, finishReason: 'STOP' }] }));
      },
    });
    env.provider.gemini = env.upstream.url + '/v1beta'; await env.save();
    const account = pinned ? { mode: 'pinned', id: spareId } : { mode: 'auto' };
    for (const [index, kind] of ['pelican', 'candy', 'fingerprint'].entries()) {
      const clientMode = ['responses', 'messages'].includes(api) ? 'match' : 'standard';
      const input = { kind, prompt: 'HTML', targets: [{ modelId: 'fixture/responses', account }], api, clientMode, compareStandard: false };
      const created = await env.request('runs/planned', await env.planned(input));
      assert.equal(created.status, 201, created.error);
      const run = (await env.settled(index + 1)).find(item => item.id === created.runs[0].id);
      assert.equal(run.status, 'completed', run.error);
      assert.equal(run.model, 'fixture/responses');
      assert.equal(run.clientSelection.route, 'direct');
    }
    assert.equal(env.upstream.seen.requests.length, 5);
    assert.equal(env.gateway.seen.requests.length, 0);
    for (const sent of env.upstream.seen.requests) {
      if (api === 'gemini') {
        assert.equal(sent.url, `/v1beta/models/${ownModel}:streamGenerateContent?alt=sse`);
        assert.equal(sent.payload.model, undefined);
      } else assert.equal(sent.payload.model, ownModel);
      const expectedKey = pinned ? spareKey : key;
      const authHeader = api === 'gemini' ? 'x-goog-api-key' : api === 'messages' ? 'x-api-key' : 'authorization';
      assert.equal(sent.headers[authHeader], authHeader === 'authorization' ? 'Bearer ' + expectedKey : expectedKey);
    }
  });
}

test('direct model aliases use the host lexical choice and one mapping step', async context => {
  const env = await fixture(context, { modelIDs: {
    'fixture/z-shadow': 'vendor/nested', 'fixture/responses': ' vendor/nested ', 'fixture/chat': 'responses',
  } });
  for (const [index, model] of ['responses', 'chat'].entries()) {
    const input = { prompt: 'HTML', targets: [{ modelId: 'fixture/' + model }], api: 'chat_completions', clientMode: 'standard', compareStandard: false };
    assert.equal((await env.request('runs/planned', await env.planned(input))).status, 201);
    await env.settled(index + 1);
  }
  assert.deepEqual(env.upstream.seen.requests.map(item => item.payload.model), ['vendor/nested', 'responses']);
});

test('Messages direct URLs retain custom prefixes, full endpoints and query parameters', async context => {
  const env = await fixture(context, { handler: ({ res, payload }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: payload.model, content: [{ type: 'text', text: FIXTURE_HTML }], stop_reason: 'end_turn' }));
  } });
  const cases = [
    ['', '/v1/messages'], ['/v1/', '/v1/messages'], ['/v1/messages', '/v1/messages'],
    ['/api/anthropic', '/api/anthropic/v1/messages'], ['/api/anthropic/', '/api/anthropic/v1/messages'],
    ['/api/anthropic/v1', '/api/anthropic/v1/messages'], ['/api/anthropic/v1/messages', '/api/anthropic/v1/messages'],
    ['/api/anthropic/messages', '/api/anthropic/messages'],
    ['/api/anthropic?tenant=one', '/api/anthropic/v1/messages?tenant=one'],
  ];
  for (const [index, [suffix, expected]] of cases.entries()) {
    env.provider.anthropic = env.upstream.url + suffix; await env.save();
    const input = { prompt: 'HTML', targets: [{ modelId: 'fixture/messages' }], api: 'messages', clientMode: 'claude', compareStandard: false };
    const created = await env.request('runs/planned', await env.planned(input));
    assert.equal(created.status, 201, created.error);
    const run = (await env.settled(index + 1)).find(item => item.id === created.runs[0].id);
    assert.equal(run.status, 'completed', run.error);
    const sentUrl = new URL(env.upstream.seen.requests[index].url, env.upstream.url);
    const expectedUrl = new URL(expected, env.upstream.url);
    assert.equal(sentUrl.pathname, expectedUrl.pathname);
    assert.equal(sentUrl.searchParams.get('tenant'), expectedUrl.searchParams.get('tenant'));
    assert.equal(sentUrl.searchParams.get('beta'), 'true');
  }
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('auto uses the configured Responses endpoint even when the model catalog advertises Chat', async context => {
  const env = await fixture(context, { initialProvider: { chat: '', anthropic: '', insecureTLS: true },
    handler: ({ complete }) => complete(FIXTURE_HTML) });
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/chat' }], api: 'auto', compareStandard: false, maxTokens: 0 };
  for (const [index, clientMode] of ['standard', 'match', 'codex'].entries()) {
    const body = await env.planned({ ...input, clientMode });
    const created = await env.request('runs/planned', body);
    assert.equal(created.status, 201, created.error);
    const run = (await env.settled(index + 1)).find(row => row.id === created.runs[0].id);
    assert.equal(run.status, 'completed', run.error);
    assert.equal(run.requestedApi, 'auto');
    assert.equal(run.api, 'responses');
    assert.equal(run.clientSelection.route, 'direct');
    assert.equal(run.clientSelection.effective, index ? 'codex' : 'standard');
    const received = env.upstream.seen.requests[index];
    assert.equal(received.path, '/v1/responses');
    assert.equal(received.payload.model, 'chat');
    assert.ok(received.payload.input);
    assert.equal(received.payload.max_output_tokens, undefined);
    assert.equal(received.headers.originator, index ? 'Codex Desktop' : undefined);
  }
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('multiple keys use the first enabled key directly and allow an explicitly selected key', async context => {
  const env = await fixture(context);
  env.provider.keys = [{ key: 'synthetic-second-credential' }]; await env.save();
  const models = (await env.request('models')).models;
  assert.deepEqual(models.find(model => model.id === 'fixture/responses').routes.apis, providerApis);
  const automatic = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], api: 'responses', clientMode: 'match', compareStandard: false };
  assert.equal((await env.request('runs/planned', await env.planned(automatic))).status, 201);
  await env.settled(1);
  assert.equal(env.upstream.seen.requests[0].headers.authorization, 'Bearer ' + key);
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses', account: { mode: 'pinned', id: accountId } }],
    clientMode: 'match', compareStandard: false, maxTokens: 1024 };
  assert.equal((await env.request('runs/planned', await env.planned(input))).status, 201);
  const [, run] = await env.settled(2);
  assert.equal(run.clientSelection.route, 'direct');
  assert.equal(run.clientSelection.effective, 'codex');
  assert.equal(env.gateway.seen.requests.length, 0);
});

for (const picks of [undefined, []]) test(`a catalog model without explicit picks (${picks ? 'empty' : 'omitted'}) remains directly usable with delisting metadata`, async context => {
  const env = await fixture(context);
  if (picks) env.provider.models = picks;
  else delete env.provider.models;
  env.provider.delisted = ['retired-model'];
  env.provider.delistedAt = '2026-12-16T00:00:00Z';
  await env.save();
  const models = (await env.request('models')).models;
  assert.deepEqual(models.find(model => model.id === 'fixture/responses').routes.apis, providerApis);
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], clientMode: 'standard', compareStandard: false };
  assert.equal((await env.request('runs/planned', await env.planned(input))).status, 201);
  const [run] = await env.settled(1);
  assert.equal(run.status, 'completed', run.error);
  assert.equal(run.clientSelection.route, 'direct');
  assert.equal(env.upstream.seen.requests[0].payload.model, 'responses');
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('multiple keys and custom headers remain direct without exposing configuration', async context => {
  const env = await fixture(context);
  env.provider.keys = [{ key: 'synthetic-second-key' }]; await env.save();
  let models = (await env.request('models')).models;
  assert.deepEqual(models.find(model => model.id === 'fixture/responses').routes.apis, providerApis);
  env.provider.keys = [];
  env.provider.headers = { 'x-private': 'private-header-value' }; await env.save();
  models = (await env.request('models')).models;
  assert.deepEqual(models.find(model => model.id === 'fixture/responses').routes.apis, providerApis);
  assert.doesNotMatch(JSON.stringify(models), /private-header-value|synthetic-second-key|synthetic-local-direct-credential/);
});

test('a provider with a custom user agent stays direct with insecureTLS and sends Codex features', async context => {
  const env = await fixture(context);
  env.provider.headers = { 'User-Agent': 'Synthetic vendor agent' };
  env.provider.accountModels = { [accountId.slice(4, 14)]: ['responses'] };
  env.provider.insecureTLS = true; await env.save();
  const target = (await env.request('models')).models.find(model => model.id === 'fixture/responses');
  assert.ok(target.routes.apis.includes('responses'));
  assert.ok(env.transport.capabilities(target.id, { mode: 'auto' }));
  const input = { prompt: 'HTML', targets: [{ modelId: target.id }], api: 'responses', clientMode: 'codex', compareStandard: false };
  assert.equal((await env.request('runs/planned', await env.planned(input))).status, 201);
  assert.equal((await env.settled(1))[0].status, 'completed');
  assert.equal(env.upstream.seen.requests[0].headers.originator, 'Codex Desktop');
  assert.equal(env.gateway.seen.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(target), /Synthetic vendor agent|Bearer|synthetic-local-direct-credential/);
});

test('safe provider headers are preserved on direct routes and changes invalidate a preview', async context => {
  const env = await fixture(context);
  env.provider.headers = { 'User-Agent': 'Synthetic provider agent', 'x-tenant': 'synthetic-tenant', 'x-api-token': 'synthetic-sensitive-header-value' };
  await env.save();
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], api: 'responses', clientMode: 'standard', compareStandard: false };
  const preview = await env.planned(input);
  let response = await env.request('runs/planned', { ...preview, operationId: randomUUID() });
  assert.equal(response.status, 201, response.error);
  await env.settled(1);
  const sent = env.upstream.seen.requests[0];
  assert.equal(sent.headers['user-agent'], 'Synthetic provider agent');
  assert.equal(sent.headers['x-tenant'], 'synthetic-tenant');
  assert.equal(sent.headers['x-api-token'], 'synthetic-sensitive-header-value');
  assert.doesNotMatch(JSON.stringify(await env.request('models')), /Synthetic provider agent|synthetic-tenant|synthetic-sensitive-header-value/);

  const stale = await env.planned({ ...input, repeat: { count: 1 } });
  env.provider.headers['x-tenant'] = 'changed-tenant';
  await env.save();
  response = await env.request('runs/planned', { ...stale, operationId: randomUUID() });
  assert.equal(response.status, 409);
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('sensitive custom header values are redacted from saved upstream errors', async context => {
  const secret = 'synthetic-sensitive-header-value';
  const env = await fixture(context, { handler: ({ res }) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
    res.end(JSON.stringify({ error: { message: `Rejected header ${secret}` } }));
  } });
  env.provider.headers = { 'x-api-token': secret }; await env.save();
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], clientMode: 'standard', compareStandard: false };
  assert.equal((await env.request('runs/planned', await env.planned(input))).status, 201);
  const [run] = await env.settled(1);
  assert.equal(run.upstreamStatus, 429);
  assert.match(run.error, /已隐藏凭据/);
  assert.doesNotMatch(JSON.stringify([run, await env.request('runs'), await env.request('models')]), new RegExp(secret));
  assert.equal(env.upstream.seen.requests[0].headers['x-api-token'], secret);
});

test('custom authentication headers override default authentication on direct requests', async context => {
  const env = await fixture(context);
  env.provider.headers = { authorization: 'Bearer synthetic-auth-header', 'x-api-key': 'synthetic-api-key-header' };
  await env.save();
  assert.equal((await env.request('runs', { prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }] })).status, 201);
  const [run] = await env.settled(1);
  assert.equal(run.status, 'completed', run.error);
  assert.equal(env.upstream.seen.requests[0].headers.authorization, 'Bearer synthetic-auth-header');
  assert.equal(env.upstream.seen.requests[0].headers['x-api-key'], 'synthetic-api-key-header');
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('malformed HTTP headers fail before sending without changing direct classification', async context => {
  const env = await fixture(context);
  for (const headers of [{ 'x-tenant': 'tenant\r\nInjected: yes' }, { 'bad header name': 'value' }]) {
    env.provider.headers = headers; await env.save();
    const target = (await env.request('models')).models.find(model => model.id === 'fixture/responses');
    assert.deepEqual(target.routes.apis, providerApis);
    const capability = env.transport.capabilities(target.id, { mode: 'auto' });
    await assert.rejects(env.transport.send({ modelId: target.id, account: { mode: 'auto' }, api: 'responses', client: 'standard', body: {}, binding: capability.binding }), /请求头配置无效/);
  }
  assert.equal(env.upstream.seen.requests.length, 0);
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('additional custom header count and non-string values do not impose direct eligibility limits', async context => {
  const env = await fixture(context), tooMany = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`x-header-${index}`, 'value']));
  for (const headers of [
    { 'x-tenant': 12 },
    tooMany,
  ]) {
    env.provider.headers = headers; await env.save();
    const catalog = await env.request('models');
    const target = catalog.models.find(model => model.id === 'fixture/responses');
    assert.deepEqual(target.routes.apis, providerApis);
    assert.ok(env.transport.capabilities(target.id, { mode: 'auto' }));
    assert.doesNotMatch(JSON.stringify(catalog), /synthetic-auth-header|synthetic-api-key-header/);
  }
});

for (const change of ['endpoint', 'model alias']) test(`a ${change} change after preview rejects submission and original-condition retesting`, async context => {
  const env = await fixture(context);
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], clientMode: 'standard', compareStandard: false };
  const body = await env.planned(input);
  const created = await env.request('runs/planned', body); assert.equal(created.status, 201);
  const [run] = await env.settled(1);
  if (change === 'endpoint') { env.provider.responses += '/changed'; await env.save(); }
  else await writeFile(join(env.configDir, 'settings.json'), JSON.stringify({ modelIDs: { 'fixture/responses': 'changed-model' } }));
  assert.equal((await env.request('runs/planned', { ...body, operationId: randomUUID() })).status, 409);
  assert.equal((await env.request('retests', { operationId: randomUUID(), runIds: [run.id] })).status, 409);
  assert.equal(env.upstream.seen.requests.length, 1);
});

for (const change of ['endpoint', 'model alias']) test(`queued ${change} changes stop before fetch and release usage reservations`, async context => {
  let completeFirst;
  const env = await fixture(context, { handler: ({ complete, seen }) => seen.requests.length === 1 ? new Promise(resolve => {
    completeFirst = () => { complete(FIXTURE_HTML); resolve(); };
  }) : complete(FIXTURE_HTML) });
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], clientMode: 'standard', compareStandard: false,
    repeat: { count: 2 }, concurrency: 1 };
  assert.equal((await env.request('runs/planned', await env.planned(input))).status, 201);
  await waitFor(() => completeFirst);
  if (change === 'endpoint') { env.provider.responses += '/changed'; await env.save(); }
  else await writeFile(join(env.configDir, 'settings.json'), JSON.stringify({ modelIDs: { 'fixture/responses': 'changed-model' } }));
  completeFirst();
  const runs = await env.settled(2), stopped = runs.find(run => run.status === 'error');
  assert.match(stopped.error, /变化|未发送/);
  assert.match(clientText(stopped), /未发出/);
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal((await env.request('usage')).knownRequests, 1);
});

test('provider configuration and model aliases do not add direct eligibility restrictions', async context => {
  const env = await fixture(context);
  for (const changed of [{ headers: { authorization: 'synthetic-private-header' } }, { proxy: 'http://127.0.0.1:1' }, { insecureTLS: true }, { extraBody: { limit: 1 } }, { keyPlan: 'special' }, { preset: 'azure' }]) {
    Object.assign(env.provider, changed); await env.save();
    const catalog = await env.request('models');
    assert.ok(env.transport.capabilities('fixture/responses', { mode: 'auto' }));
    assert.deepEqual(catalog.models.find(model => model.id === 'fixture/responses').routes.apis, providerApis);
    assert.doesNotMatch(JSON.stringify(catalog), /synthetic-private-header/);
    for (const name of Object.keys(changed)) delete env.provider[name];
  }
  await env.save();
  await writeFile(join(env.configDir, 'settings.json'), JSON.stringify({ modelIDs: { 'fixture/responses': 'vendor-alias' } }));
  await env.request('models');
  assert.ok(env.transport.capabilities('fixture/responses', { mode: 'auto' }));
  await writeFile(join(env.configDir, 'gateway.json'), JSON.stringify({ addr: '127.0.0.1:1' }));
  await env.request('models');
  assert.equal(env.transport.capabilities('fixture/chat', { mode: 'auto' }), null);
});

for (const change of ['key', 'model restriction']) test(`queued ${change} changes cannot use a previously allowed direct binding`, async context => {
  let completeFirst;
  const env = await fixture(context, { handler: ({ complete, seen }) => seen.requests.length === 1 ? new Promise(resolve => {
    completeFirst = () => { complete(FIXTURE_HTML); resolve(); };
  }) : complete(FIXTURE_HTML) });
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], clientMode: 'standard', compareStandard: false,
    repeat: { count: 2 }, concurrency: 1 };
  assert.equal((await env.request('runs/planned', await env.planned(input))).status, 201);
  await waitFor(() => completeFirst);
  if (change === 'key') env.provider.key = 'synthetic-replaced-credential';
  else env.provider.accountModels = { [accountId.slice(4, 14)]: ['chat'] };
  await env.save(); completeFirst();
  const runs = await env.settled(2);
  assert.equal(runs.filter(run => run.status === 'completed').length, 1);
  assert.equal(runs.filter(run => run.status === 'error').length, 1);
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal(env.gateway.seen.requests.length, 0);
  assert.equal((await env.request('usage')).knownRequests, 1);
});

test('a submit without client settings uses the target direct route with standard API', async context => {
  const env = await fixture(context);
  assert.equal((await env.request('runs', { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/chat' }] })).status, 201);
  const [run] = await env.settled(1);
  assert.equal(run.clientSelection.route, 'direct');
  assert.equal(run.clientSelection.effective, 'standard');
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal(env.gateway.seen.requests.length, 0);
});

for (const [model, client] of [['responses', 'codex'], ['messages', 'claude']]) {
  test(`${client} is selectable directly and sends its request features for all test kinds`, async context => {
    const env = await fixture(context);
    assert.ok(env.models.find(item => item.id === 'fixture/' + model).routes.clients.includes(client));
    for (const [index, kind] of ['pelican', 'candy', 'fingerprint'].entries()) {
      const input = { kind, targets: [{ modelId: 'fixture/' + model, effort: 'high' }], api: model, clientMode: client, compareStandard: false,
        prompt: '生成 HTML；保留这段原始问题', maxTokens: 1024, concurrency: 1 };
      const created = await env.request('runs/planned', await env.planned(input));
      assert.equal(created.status, 201, created.error);
      const runs = await env.settled(index + 1), run = runs.find(item => item.id === created.runs[0].id);
      assert.equal(run.status, 'completed', run.error);
      assert.equal(run.clientSelection.effective, client);
    }
    assert.equal(env.upstream.seen.requests.length, 5);
    assert.equal(env.gateway.seen.requests.length, 0);
    for (const item of env.upstream.seen.requests) {
      assert.equal(item.payload.model, model);
      assert.equal(item.payload[model === 'responses' ? 'max_output_tokens' : 'max_tokens'], 1024);
      if (client === 'codex') {
        assert.match(item.headers['user-agent'], /^Codex Desktop\//);
        assert.equal(item.headers.originator, 'Codex Desktop');
        assert.match(item.headers['session-id'], /^[a-f0-9-]{36}$/);
        assert.equal(item.headers['thread-id'], item.headers['session-id']);
        assert.equal(item.headers['x-client-request-id'], item.headers['session-id']);
        assert.equal(JSON.parse(item.headers['x-codex-turn-metadata']).sandbox, 'none');
        assert.equal(item.headers.authorization, 'Bearer ' + key);
        assert.equal(item.payload.store, false);
        assert.deepEqual(item.payload.include, ['reasoning.encrypted_content']);
        assert.equal(item.payload.prompt_cache_key, item.headers['session-id']);
        assert.match(item.payload.instructions, /You are Codex/);
        assert.equal(item.payload.reasoning.effort, 'high');
      } else {
        assert.match(item.headers['user-agent'], /^claude-cli\//);
        assert.equal(item.headers['x-app'], 'cli');
        assert.ok(item.headers['anthropic-beta'].split(',').includes('claude-code-20250219'));
        assert.equal(item.headers['x-api-key'], key);
        assert.equal(new URL(item.url, env.upstream.url).searchParams.get('beta'), 'true');
        assert.match(item.payload.system[0].text, /You are Claude Code/);
        const user = JSON.parse(item.payload.metadata.user_id);
        assert.match(user.device_id, /^[a-f0-9]{64}$/);
        assert.equal(user.session_id, item.headers['x-claude-code-session-id']);
        assert.equal(user.account_uuid, '');
      }
    }
    assert.match(JSON.stringify(env.upstream.seen.requests[0].payload), /保留这段原始问题/);
    const records = (await env.request('runs')).runs;
    const fingerprint = await env.request('runs/' + records.find(run => run.kind === 'fingerprint').id);
    for (const [index, sample] of fingerprint.samples.entries()) {
      const headers = env.upstream.seen.requests[index + 2].headers;
      assert.equal(headers[client === 'codex' ? 'session-id' : 'x-claude-code-session-id'], sample.provenance.session);
    }
    assert.ok(!JSON.stringify(records).includes(key));
  });
}

test('standard controls contain no simulated identity while paired requests use the same selected key', async context => {
  const env = await fixture(context);
  const input = { kind: 'fingerprint', targets: [{ modelId: 'fixture/responses', account: { mode: 'pinned', id: accountId } }], api: 'responses',
    clientMode: 'codex', compareStandard: true, maxTokens: 512, concurrency: 1 };
  const created = await env.request('runs/planned', await env.planned(input));
  assert.equal(created.status, 201, created.error);
  const runs = await env.settled(2);
  assert.deepEqual(runs.map(run => run.clientSelection.effective).sort(), ['codex', 'standard']);
  const simulated = env.upstream.seen.requests.filter(item => item.headers.originator);
  const controls = env.upstream.seen.requests.filter(item => !item.headers.originator);
  assert.equal(simulated.length, 3); assert.equal(controls.length, 3);
  for (const item of controls) {
    assert.equal(item.payload.instructions, undefined);
    assert.equal(item.headers['session-id'], undefined);
  }
  assert.ok(env.upstream.seen.requests.every(item => item.headers.authorization === 'Bearer ' + key));
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('listing, appearance and balance metadata never disables an otherwise direct catalog target', async context => {
  const env = await fixture(context);
  Object.assign(env.provider, { models: ['chat'], pickedFrom: ['chat'], family: 'fixture', gave: [{ id: 'old', at: '2026-01-01' }], keysUrl: 'https://example.invalid/keys',
    modelsURL: 'https://example.invalid/models', listOff: true, bestInFamily: true, refreshEvery: '6h', autoInclude: ['*'], unlisted: true,
    hiddenDrawers: ['image'], hiddenVideomakers: ['video'], balanceURL: 'https://example.invalid/balance', balancePath: 'credits', balanceMethod: 'POST', priceRate: 0.5 });
  await env.save();
  await writeFile(join(env.configDir, 'settings.json'), JSON.stringify({ proxy: 'direct', modelSameAs: { 'fixture/responses': 'another-model' } }));
  const models = (await env.request('models')).models;
  assert.deepEqual(models.find(model => model.id === 'fixture/responses').routes.apis, providerApis);
  assert.equal((await env.request('runs', { prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }] })).status, 201);
  const [run] = await env.settled(1);
  assert.equal(run.status, 'completed', run.error);
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal(env.gateway.seen.requests.length, 0);
});

for (const [preset, model, api, client] of [['openai', 'responses', 'responses', 'codex'], ['anthropic', 'messages', 'messages', 'claude']]) {
  test(`the ordinary ${preset} preset keeps native direct requests and built-in simulation`, async context => {
    const env = await fixture(context, { initialProvider: { preset } });
    const catalog = env.models.find(item => item.id === 'fixture/' + model);
    assert.ok(catalog.routes.apis?.includes(api));
    const input = { prompt: 'HTML', targets: [{ modelId: catalog.id }], api, clientMode: client, compareStandard: false, maxTokens: 1024 };
    const created = await env.request('runs/planned', await env.planned(input));
    assert.equal(created.status, 201, created.error);
    assert.equal((await env.settled(1))[0].status, 'completed');
    assert.equal(env.upstream.seen.requests.length, 1);
    assert.equal(env.gateway.seen.requests.length, 0);
  });
}

test('key protocol metadata does not restrict direct interfaces or a selected enabled key', async context => {
  const env = await fixture(context, { initialProvider: { keyProtocol: 'responses', keyWeight: 2, proxy: 'direct' } });
  assert.deepEqual(env.models.find(model => model.id === 'fixture/responses').routes.clients, ['codex', 'claude']);
  assert.deepEqual(env.models.find(model => model.id === 'fixture/messages').routes.apis, providerApis);
  const secondKey = 'synthetic-messages-key';
  const secondId = 'key:' + createHash('sha256').update(secondKey).digest('hex');
  env.provider.keys = [{ key: secondKey, protocol: 'anthropic', weight: 3 }]; await env.save();
  await env.request('models');
  assert.deepEqual(env.transport.capabilities('fixture/responses', { mode: 'pinned', id: accountId }).apis, providerApis);
  assert.deepEqual(env.transport.capabilities('fixture/responses', { mode: 'pinned', id: secondId }).apis, providerApis);
  assert.deepEqual(env.transport.capabilities('fixture/messages', { mode: 'pinned', id: secondId }).clients, ['codex', 'claude']);
  const input = { prompt: 'HTML', targets: [{ modelId: 'fixture/messages', account: { mode: 'pinned', id: secondId } }], clientMode: 'claude', compareStandard: false };
  const created = await env.request('runs/planned', await env.planned(input));
  assert.equal(created.status, 201, created.error);
  assert.equal((await env.settled(1))[0].status, 'completed');
  assert.equal(env.upstream.seen.requests[0].headers['x-api-key'], secondKey);
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('Claude simulation preserves fast beta features, effort and configured sampling limits', async context => {
  const env = await fixture(context);
  const input = { kind: 'fingerprint', targets: [{ modelId: 'fixture/messages', effort: 'high' }], api: 'messages', clientMode: 'claude',
    compareStandard: false, serviceTier: 'fast', maxTokens: 2048, strict: true };
  const created = await env.request('runs/planned', await env.planned(input));
  assert.equal(created.status, 201, created.error);
  const [run] = await env.settled(1);
  assert.equal(run.status, 'completed', run.error);
  for (const item of env.upstream.seen.requests) {
    const betas = item.headers['anthropic-beta'].split(',');
    assert.ok(betas.includes('fast-mode-2026-02-01'));
    assert.ok(betas.includes('claude-code-20250219'));
    assert.equal(new Set(betas).size, betas.length);
    assert.equal(item.payload.max_tokens, 2048);
    assert.equal(item.payload.speed, 'fast');
    assert.equal(item.payload.output_config.effort, 'high');
    assert.equal(item.payload.messages.length, 1);
  }
});

for (const [api, client, body] of [
  ['responses', 'codex', { instructions: 'original system instruction', input: [{ role: 'user', content: 'original question' }], reasoning: { effort: 'high' } }],
  ['messages', 'claude', { system: [{ type: 'text', text: 'original system instruction' }], messages: [{ role: 'user', content: 'original question' }], output_config: { effort: 'high' } }],
]) test(`${client} preserves original system instructions and user messages without modifying the caller body`, async context => {
  const env = await fixture(context), snapshot = structuredClone(body);
  const capability = env.transport.capabilities('fixture/' + api, { mode: 'auto' });
  const response = await env.transport.send({ modelId: 'fixture/' + api, account: { mode: 'auto' }, api, client, body, binding: capability.binding });
  await response.arrayBuffer();
  const sent = env.upstream.seen.requests[0].payload;
  assert.match(JSON.stringify(sent), /original system instruction/);
  assert.deepEqual(sent[api === 'responses' ? 'input' : 'messages'], [{ role: 'user', content: 'original question' }]);
  assert.deepEqual(body, snapshot);
});

for (const host of ['resource.openai.azure.com', 'bedrock-runtime.us-east-1.amazonaws.com', 'bedrock-mantle.us-east-1.api.aws', 'api.cline.bot', 'api.kilo.ai', 'opencode.ai']) {
  test(`the configured endpoint at ${host} is eligible directly without a host blacklist`, async context => {
    const env = await fixture(context);
    env.provider.responses = 'https://' + host + '/v1'; await env.save();
    await env.request('models');
    assert.ok(env.transport.capabilities('fixture/responses', { mode: 'auto' }).apis.includes('responses'));
    assert.equal(env.upstream.seen.requests.length, 0);
    assert.equal(env.gateway.seen.requests.length, 0);
  });
}

for (const settings of [
  { modelWires: { 'fixture/*': 'namespace/*' } },
  { modelHeaders: { 'fixture/responses': { 'x-required': 'private-value' } } },
  { modelSystemPrompts: { 'fixture/responses': 'additional system' } },
  { modelTiers: { 'fixture/responses': 'priority' } },
  { modelReasonless: { 'fixture/responses': true } },
]) test(`model setting ${Object.keys(settings)[0]} does not add a direct eligibility restriction`, async context => {
  const env = await fixture(context);
  await writeFile(join(env.configDir, 'settings.json'), JSON.stringify(settings));
  const models = (await env.request('models')).models;
  const routes = models.find(model => model.id === 'fixture/responses').routes;
  assert.deepEqual(routes.apis, providerApis);
  assert.equal((await env.request('runs', { prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }] })).status, 201);
  const [run] = await env.settled(1);
  assert.equal(run.clientSelection.route, 'direct');
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal(env.gateway.seen.requests.length, 0);
  assert.equal(env.upstream.seen.requests[0].payload.model, 'responses');
});

for (const [authHeader, expectedBearer, expectedKey] of [['', true, true], ['bearer', true, false], ['x-api-key', false, true]]) {
  test(`Messages preserves the host authentication mode ${authHeader || 'both'} with Claude simulation`, async context => {
    const env = await fixture(context, { initialProvider: { authHeader } });
    const input = { prompt: 'HTML', targets: [{ modelId: 'fixture/messages' }], api: 'messages', clientMode: 'claude', compareStandard: false };
    const created = await env.request('runs/planned', await env.planned(input));
    assert.equal(created.status, 201, created.error);
    const [run] = await env.settled(1);
    assert.equal(run.status, 'completed', run.error);
    const sent = env.upstream.seen.requests[0];
    assert.equal(sent.headers.authorization, expectedBearer ? 'Bearer ' + key : undefined);
    assert.equal(sent.headers['x-api-key'], expectedKey ? key : undefined);
    assert.equal(env.gateway.seen.requests.length, 0);
  });
}

test('global and provider proxy metadata do not change direct eligibility', async context => {
  const env = await fixture(context);
  await writeFile(join(env.configDir, 'settings.json'), JSON.stringify({ proxy: 'http://127.0.0.1:1' }));
  let models = (await env.request('models')).models;
  assert.deepEqual(models.find(model => model.id === 'fixture/responses').routes.apis, providerApis);
  env.provider.proxy = 'direct'; await env.save();
  models = (await env.request('models')).models;
  assert.deepEqual(models.find(model => model.id === 'fixture/responses').routes.apis, providerApis);
  assert.equal((await env.request('runs', { prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }] })).status, 201);
  assert.equal((await env.settled(1))[0].status, 'completed');
  assert.equal(env.gateway.seen.requests.length, 0);
  assert.equal(env.upstream.seen.requests.length, 1);
});

for (const kind of ['pelican', 'candy']) test(`a saved ${kind} plan without client settings uses direct routing and consistent comparison keys without replaying its minute`, async context => {
  const env = await fixture(context);
  const { favorite } = await env.request('favorites/save', { modelId: 'fixture/responses' });
  await env.service.close();
  const store = new RunStore(env.service.dataDir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: env.gateway.url, configDir: env.configDir, directTransport: env.transport }) });
  const favorites = new Favorites({ dir: env.service.dataDir, runner }); await favorites.init();
  const now = new Date((Math.floor(Date.now() / 60000) + 2) * 60000);
  const scheduler = new Scheduler(favorites, () => new Date(now.getTime() - 60000));
  context.after(async () => { await scheduler.close(); await favorites.close(); await runner.close(); });
  await favorites.savePlan({ favoriteIds: [favorite.id], kinds: [kind], enabled: true, mode: 'times', timeZone: 'UTC',
    times: [now.toISOString().slice(11, 16)], days: [0, 1, 2, 3, 4, 5, 6] });
  await scheduler.tick(now);
  await waitFor(() => runner.list()[0]?.status === 'completed');
  const [run] = runner.list();
  assert.equal(run.clientSelection.route, 'direct');
  assert.equal(run.clientSelection.effective, 'standard');
  const snapshot = favorites.snapshot(now);
  assert.equal(snapshot.favorites[0].compareKeys[kind], run.compareKey);
  await scheduler.tick(now);
  assert.equal(runner.list().length, 1);
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('container wildcard listening descriptors match only the local gateway client', async context => {
  const env = await fixture(context), port = new URL(env.gateway.url).port;
  for (const host of ['0.0.0.0', '[::]']) {
    await writeFile(join(env.configDir, 'gateway.json'), JSON.stringify({ addr: host + ':' + port }));
    const models = (await env.request('models')).models;
    assert.ok(models.find(model => model.id === 'fixture/responses').routes.apis.includes('responses'));
  }
  const remote = new keyAccounts.LocalDirectTransport({ url: 'https://remote.example', configDir: env.configDir });
  await remote.refresh(env.models);
  assert.equal(remote.capabilities('fixture/responses', { mode: 'auto' }), null);
});

test('upstream errors redact the credential and retain rate-limit accounting without retries', async context => {
  const env = await fixture(context, { handler: ({ res }) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
    res.end(JSON.stringify({ error: { message: 'Rejected ' + key } }));
  } });
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], clientMode: 'standard', compareStandard: false };
  assert.equal((await env.request('runs/planned', await env.planned(input))).status, 201);
  const [run] = await env.settled(1);
  assert.equal(run.failureKind, 'rate'); assert.equal(run.upstreamStatus, 429);
  assert.ok(!JSON.stringify(run).includes(key));
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal(env.gateway.seen.requests.length, 0);
  assert.equal((await env.request('usage')).knownRequests, 1);
});

test('a model omitted from a Key list still has a direct route, but a disabled provider does not', async context => {
  const env = await fixture(context);
  env.provider.accountModels = { [accountId.slice(4, 14)]: ['chat'] }; await env.save();
  await env.request('models');
  assert.ok(env.transport.capabilities('fixture/chat', { mode: 'auto' }));
  assert.deepEqual(env.transport.capabilities('fixture/responses', { mode: 'pinned', id: accountId }).apis, providerApis);
  env.provider.off = true; await env.save(); await env.request('models');
  assert.equal(env.transport.capabilities('fixture/chat', { mode: 'auto' }), null);
  env.provider.off = false; await env.save();
  await env.transport.refresh([{ id: 'fixture/chat', provider: 'fixture', nativeEndpoints: ['other-chat_completions-api'] }]);
  assert.deepEqual(env.transport.capabilities('fixture/chat', { mode: 'auto' }).apis, providerApis);
  const { chooseClient } = await import('../lib/request-plan.mjs');
  assert.equal(chooseClient({ nativeEndpoints: ['other-responses-api'] }, { apis: ['responses'], clients: ['codex'] }, { api: 'responses' }, 'match').clientSelection.effective, 'codex');
});

for (const seen of [false, true]) test(`${seen ? 'unchecked' : 'new'} models use direct Responses for automatic and fixed Keys, including fingerprint samples`, async context => {
  const hint = accountId.slice(4, 14), modelId = 'fixture/responses';
  const env = await fixture(context, { initialProvider: {
    chat: undefined, anthropic: undefined, accountModels: { [hint]: ['chat'] },
    ...(seen ? { accountModelsSeen: { [hint]: ['chat', 'responses'] } } : {}),
  } });
  const routes = env.models.find(model => model.id === modelId).routes;
  assert.deepEqual(routes.apis, ['responses']);
  assert.equal(routes.outsideModelList, true);
  const choices = await env.request('accounts?provider=fixture&model=fixture%2Fresponses');
  const choice = choices.accounts.find(item => item.id === accountId);
  assert.notEqual(choice.available, false);
  assert.deepEqual(choice.routes.clients, ['codex']);
  assert.equal(choice.routes.gateway, false);
  const fixed = { mode: 'pinned', id: accountId };
  for (const [i, kind] of ['pelican', 'candy', 'fingerprint'].entries()) {
    const input = { kind, prompt: 'HTML', targets: [{ modelId, account: i ? fixed : { mode: 'auto' } }],
      api: 'auto', clientMode: i ? 'codex' : 'match', compareStandard: false };
    const result = await env.request('runs/planned', await env.planned(input));
    assert.equal(result.status, 201, result.error);
    const run = (await env.settled(i + 1)).find(r => r.id === result.runs[0].id);
    assert.equal(run.status, 'completed', run.error);
    assert.equal(run.clientSelection.route, 'direct');
    assert.equal(run.clientSelection.effective, 'codex');
  }
  const blocked = await env.request('runs', { kind: 'candy', api: 'chat_completions', targets: [{ modelId, account: fixed }] });
  assert.equal(blocked.status, 409, 'a missing direct protocol must not send this fixed Key via the gateway');
  assert.equal(env.upstream.seen.requests.length, 5);
  for (const sent of env.upstream.seen.requests) {
    assert.equal(sent.url, '/v1/responses');
    assert.equal(sent.payload.model, 'responses');
    assert.equal(sent.headers.originator, 'Codex Desktop');
    assert.equal(sent.headers.authorization, 'Bearer ' + key);
  }
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('automatic direct prefers a matching Key, pinning chooses the requested Key, and disabled Keys stay out', async context => {
  const spare = 'synthetic-listed-key', spareId = 'key:' + createHash('sha256').update(spare).digest('hex');
  const env = await fixture(context, { modelIDs: { 'fixture/responses': 'vendor/model' }, initialProvider: {
    keys: [{ key: spare }], accountModels: { [accountId.slice(4, 14)]: ['chat'], [spareId.slice(4, 14)]: ['vendor/model'] },
  } });
  const auto = { mode: 'auto' }, pinned = { mode: 'pinned', id: accountId };
  for (const [index, account] of [auto, pinned, auto].entries()) {
    if (index === 2) { env.provider.keys[0].off = true; await env.save(); }
    const input = { kind: 'candy', targets: [{ modelId: 'fixture/responses', account }], api: 'responses', clientMode: 'standard', compareStandard: false };
    const result = await env.request('runs/planned', await env.planned(input));
    assert.equal(result.status, 201, result.error);
    await env.settled(index + 1);
  }
  assert.deepEqual(env.upstream.seen.requests.map(r => r.headers.authorization), [spare, key, key].map(k => 'Bearer ' + k));
  assert.ok(env.upstream.seen.requests.every(r => r.payload.model === 'vendor/model'));
  assert.equal(env.transport.capabilities('fixture/responses', { mode: 'pinned', id: spareId }), null);
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('an unlisted model rejected by the provider does not retry another Key or the gateway', async context => {
  const spare = 'synthetic-other-unlisted-key';
  const env = await fixture(context, { initialProvider: { keys: [{ key: spare }], accountModels: {
    [accountId.slice(4, 14)]: ['chat'], [createHash('sha256').update(spare).digest('hex').slice(0, 10)]: ['chat'],
  } }, handler: ({ res }) => { res.writeHead(403); res.end('Model unavailable'); } });
  const input = { kind: 'candy', targets: [{ modelId: 'fixture/responses' }], clientMode: 'match', compareStandard: false };
  const result = await env.request('runs/planned', await env.planned(input));
  assert.equal(result.status, 201, result.error);
  const [run] = await env.settled(1);
  assert.equal(run.status, 'error');
  assert.equal(run.upstreamStatus, 403);
  assert.equal(run.clientSelection.route, 'direct');
  assert.deepEqual(env.upstream.seen.requests.map(r => r.headers.authorization), ['Bearer ' + key]);
  assert.equal(env.gateway.seen.requests.length, 0);
  assert.equal((await env.request('usage')).knownRequests, 1);
});

test('direct cancellation stops a stream once without retrying through the gateway', async context => {
  let release;
  const env = await fixture(context, { handler: ({ res, complete }) => new Promise(resolve => {
    release = () => { complete(FIXTURE_HTML); resolve(); };
    res.once('close', resolve);
  }) });
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], clientMode: 'standard', compareStandard: false };
  const created = await env.request('runs/planned', await env.planned(input)); assert.equal(created.status, 201);
  await waitFor(() => release);
  assert.equal((await env.request('runs/' + created.runs[0].id + '/cancel', {})).status, 'cancelled');
  const [run] = await env.settled(1);
  assert.equal(run.status, 'cancelled');
  assert.equal(env.upstream.seen.requests.length, 1);
  assert.equal((await env.request('usage')).knownRequests, 1);
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('saved direct bindings survive a restart and retest on the same transport', async context => {
  const env = await fixture(context);
  const originalApis = { chat_completions: env.upstream.url + '/v1/chat/completions', responses: env.upstream.url + '/v1/responses', messages: env.upstream.url + '/v1/messages' };
  const originalBinding = createHash('sha256').update(JSON.stringify([1, 'fixture/responses', accountId, Object.entries(originalApis).sort(), [], 'both'])).digest('hex');
  assert.equal(env.transport.capabilities('fixture/responses', { mode: 'auto' }).binding, originalBinding);
  const input = { kind: 'pelican', prompt: 'HTML', targets: [{ modelId: 'fixture/responses' }], clientMode: 'standard', compareStandard: false };
  const created = await env.request('runs/planned', await env.planned(input)); assert.equal(created.status, 201);
  const [run] = await env.settled(1);
  await env.service.close();
  const reloaded = await startTestServer({ port: 0, dataDir: env.service.dataDir, gatewayUrl: env.gateway.url, gatewayConfigDir: env.configDir,
    directTransport: env.transport, bankSource: env.gateway.url + '/data/' });
  context.after(() => reloaded.close());
  const html = await (await fetch(reloaded.url)).text();
  const headers = { 'content-type': 'application/json', 'x-pelican-token': html.match(/name="pelican-token" content="([a-f0-9]+)"/)[1] };
  const response = await fetch(reloaded.url + 'api/retests', { method: 'POST', headers, body: JSON.stringify({ runIds: [run.id], operationId: randomUUID() }) });
  assert.equal(response.status, 201, await response.clone().text());
  const retry = await response.json();
  await waitFor(async () => {
    const records = await (await fetch(reloaded.url + 'api/runs', { headers })).json();
    return records.runs.find(item => item.id === retry.runs[0].id)?.status === 'completed';
  });
  assert.equal(env.upstream.seen.requests.length, 2);
  assert.equal(env.gateway.seen.requests.length, 0);
});

for (const legacy of [true, false]) test(`original-condition retesting preserves ${legacy ? 'legacy' : 'explicit'} gateway history after direct support becomes available`, async context => {
  const env = await fixture(context, { gatewayHandler: ({ complete }) => complete(FIXTURE_HTML) });
  await env.service.close();
  const store = new RunStore(env.service.dataDir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: env.gateway.url, configDir: env.configDir, directTransport: env.transport }) });
  context.after(() => runner.close());
  const source = await store.save({ id: randomUUID(), batchId: randomUUID(), model: 'fixture/responses', provider: 'fixture', kind: 'pelican',
    status: 'completed', createdAt: new Date().toISOString(), prompt: 'HTML', effort: '', maxTokens: 1024, concurrency: 1, api: 'responses',
    content: FIXTURE_HTML, ...(legacy ? {} : { clientSelection: { mode: 'standard', effective: 'standard', route: 'gateway' } }) });
  runner.runs.set(source.id, source);
  const result = await runner.retest({ runIds: [source.id], operationId: randomUUID() });
  await waitFor(() => runner.get(result.runs[0].id).status === 'completed');
  assert.equal(env.upstream.seen.requests.length, 0);
  assert.equal(env.gateway.seen.requests.length, 1);
  assert.match(clientText(runner.get(result.runs[0].id)), /网关.*标准 API/);
});

for (const kind of ['candy', 'pelican']) test(`${kind} plan edits and quick enable atomically reject unavailable account protocols`, async context => {
  const modelId = 'fixture/responses', account = { mode: 'pinned', id: accountId };
  const env = await fixture(context, { initialProvider: { responses: '', anthropic: '', accountModels: { [accountId.slice(4, 14)]: ['chat'] } } });
  const first = (await env.request('favorites/save', { modelId, account })).favorite;
  const second = (await env.request('favorites/save', { modelId: 'fixture/chat', account })).favorite;
  const schedule = { kinds: [kind], enabled: true, days: [0, 1, 2, 3, 4, 5, 6], timeZone: 'UTC',
    times: [new Date(Date.now() + 3600000).toISOString().slice(11, 16)], parameters: { api: 'chat_completions' } };
  const plan = (await env.request('schedules/save', { ...schedule, favoriteIds: [first.id], expectedFavorite: writeFavoriteBaseline(first) })).plan;
  assert.ok(plan?.enabled);
  assert.equal((await env.request('schedules/save', { ...schedule, favoriteIds: [second.id], expectedFavorite: writeFavoriteBaseline(second) })).status, 200);
  const before = await env.request('favorites');
  const managed = await env.request('favorites/manage', { expected: writeManagementBaseline(before, [first.id, second.id]), edits: [
    { id: first.id, modelId, generationApis: { [kind]: 'messages' } },
    { id: second.id, modelId: second.modelId, maxTokens: 778 },
  ] });
  assert.equal(managed.status, 409, managed.error);
  assert.match(managed.error, /通道|网关/);
  assert.deepEqual(await env.request('favorites'), before, 'A failed management edit must preserve every favorite and plan');
  const saved = await env.request('favorites/save', { id: first.id, modelId, generationApis: { [kind]: 'messages' } });
  assert.equal(saved.status, 409, saved.error);
  assert.deepEqual(await env.request('favorites'), before);
  const edit = { id: plan.id, parameters: { api: 'messages' }, expectedPlan: writePlanBaseline(plan),
    expectedFavorite: writeFavoriteBaseline(before.favorites.find(item => item.id === first.id)) };
  const edited = await env.request('schedules/save', edit);
  assert.equal(edited.status, 409, edited.error);
  assert.match(edited.error, /通道|网关/);
  assert.deepEqual(await env.request('favorites'), before);
  const paused = await env.request('schedules/save', { ...edit, enabled: false });
  assert.equal(paused.status, 200, paused.error);
  assert.equal(paused.plan.enabled, false, 'A paused plan may retain settings while the user fixes them');
  const enable = { id: plan.id, enabled: true, expectedPlan: writePlanBaseline(paused.plan) };
  const enabled = await env.request('schedules/save', enable);
  assert.equal(enabled.status, 409, enabled.error);
  assert.match(enabled.error, /通道|网关/);
  const after = await env.request('favorites');
  assert.equal(after.plans.find(item => item.id === plan.id).enabled, false);
  assert.equal((await env.request('schedules/save', { ...enable, parameters: { api: 'chat_completions' },
    expectedFavorite: writeFavoriteBaseline(after.favorites.find(item => item.id === first.id)) })).status, 200);
  assert.equal((await env.request('runs')).runs.length, 0);
  assert.equal(env.upstream.seen.requests.length, 0);
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('globally enabling automatic tests rechecks current account routes before changing persisted settings', async context => {
  const modelId = 'fixture/responses', hint = accountId.slice(4, 14), account = { mode: 'pinned', id: accountId };
  const env = await fixture(context, { initialProvider: { responses: '', anthropic: '', accountModels: { [hint]: ['responses'] } } });
  const favorite = (await env.request('favorites/save', { modelId, account })).favorite;
  const saved = await env.request('schedules/save', { favoriteIds: [favorite.id], kinds: ['candy'], enabled: true, expectedFavorite: writeFavoriteBaseline(favorite),
    times: [new Date(Date.now() + 3600000).toISOString().slice(11, 16)], parameters: { api: 'messages' } });
  assert.equal(saved.status, 200, saved.error);
  assert.equal((await env.request('schedules/settings', { enabled: false })).status, 200);
  env.provider.accountModels[hint] = ['chat']; await env.save();
  const before = await env.request('favorites');
  const enabled = await env.request('schedules/settings', { enabled: true, concurrency: 17 });
  assert.equal(enabled.status, 409, enabled.error);
  const after = await env.request('favorites');
  assert.equal(after.enabled, false);
  assert.equal(after.concurrency, before.concurrency);
  assert.equal(after.revision, before.revision);
  assert.equal((await env.request('schedules/save', { id: saved.plan.id, parameters: { api: 'chat_completions' },
    expectedPlan: writePlanBaseline(after.plans[0]), expectedFavorite: writeFavoriteBaseline(after.favorites[0]) })).status, 200);
  assert.equal((await env.request('schedules/settings', { enabled: true })).enabled, true);
  assert.equal((await env.request('runs')).runs.length, 0);
  assert.equal(env.upstream.seen.requests.length, 0);
  assert.equal(env.gateway.seen.requests.length, 0);
});

test('refreshing accounts refreshes protocol routes without refreshing the model catalog', async context => {
  const hint = accountId.slice(4, 14), modelId = 'fixture/responses', account = { mode: 'pinned', id: accountId };
  const env = await fixture(context, { initialProvider: { responses: '', anthropic: '', accountModels: { [hint]: ['responses'] } } });
  assert.equal(env.transport.capabilities(modelId, account).gateway, true);
  env.provider.accountModels[hint] = ['chat']; await env.save();
  const result = await env.request('accounts?provider=fixture&model=fixture%2Fresponses');
  const refreshed = result.accounts.find(item => item.id === accountId);
  assert.equal(result.status, 200, result.error);
  assert.notEqual(refreshed.available, false);
  assert.equal(refreshed.routes.outsideModelList, true);
  assert.equal(refreshed.routes.gateway, false);
  assert.deepEqual(refreshed.routes.apis, ['chat_completions']);
  assert.equal(env.transport.capabilities(modelId, account).gateway, false);
  const plan = planRequests({ kind: 'candy', targets: [{ modelId, account }], api: 'messages', clientMode: 'standard', compareStandard: false }, env.models,
    () => refreshed.routes);
  assert.match(plan.error, /通道|网关/);
  assert.equal(env.upstream.seen.requests.length, 0);
  assert.equal(env.gateway.seen.requests.length, 0);
});

for (const legacy of [true, false]) test(`${legacy ? 'legacy' : 'explicit'} gateway history rejects retesting before creating a run when the fixed Key no longer lists its model`, async context => {
  const modelId = 'fixture/responses', account = { mode: 'pinned', id: accountId };
  const env = await fixture(context, { initialProvider: { responses: '', anthropic: '', accountModels: { [accountId.slice(4, 14)]: ['chat'] } } });
  await env.service.close();
  const store = new RunStore(env.service.dataDir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: env.gateway.url, configDir: env.configDir, directTransport: env.transport }) });
  context.after(() => runner.close());
  const source = await store.save({ id: randomUUID(), batchId: randomUUID(), model: modelId, provider: 'fixture', kind: 'pelican',
    status: 'completed', createdAt: new Date().toISOString(), prompt: 'HTML', effort: '', maxTokens: 1024, concurrency: 1, api: 'responses',
    accountTarget: account, targetKey: normalizeTarget({ modelId, account }).targetKey,
    content: FIXTURE_HTML, ...(legacy ? {} : { clientSelection: { mode: 'standard', effective: 'standard', route: 'gateway' } }) });
  runner.runs.set(source.id, source);
  const preview = await runner.previewRetest({ runIds: [source.id] });
  assert.equal(preview.items[0].available, false);
  assert.match(preview.items[0].reason, /通道|网关/);
  await assert.rejects(runner.retest({ runIds: [source.id], operationId: randomUUID() }), error => error.status === 409);
  assert.equal(runner.list().length, 1, 'A rejected historical route must not add a failed run');
  assert.equal(env.upstream.seen.requests.length, 0);
  assert.equal(env.gateway.seen.requests.length, 0);
});
