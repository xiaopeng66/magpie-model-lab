import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Gateway, buildGenerationRequest } from '../lib/gateway.mjs';
import { LocalDirectTransport } from '../lib/key-accounts.mjs';
import { buildFingerprintRequest, sampleFingerprint } from '../lib/fingerprint-sample.mjs';
import { isModelEvent } from '../lib/progress.mjs';
import { planRequests } from '../lib/request-plan.mjs';
import { usageBreakdown } from '../lib/usage.mjs';
import { fingerprintGateway, numberReply, referenceFixture } from './fingerprint-helpers.mjs';
import { FIXTURE_HTML, startTestServer, temporary, waitFor } from './helpers.mjs';

const key = 'synthetic-gemini-credential';
const model = { id: 'fixture/team/gemini-demo', provider: 'fixture', efforts: ['high'] };
const challenge = { prompt: 'Numbers', expected_count: 300 };
const config = { api: 'gemini', model: model.id, maxTokens: 0, strict: true };
const usageMetadata = { promptTokenCount: 21, cachedContentTokenCount: 10, candidatesTokenCount: 40, thoughtsTokenCount: 8, totalTokenCount: 69 };
const answer = (parts, finishReason) => ({ candidates: [{ index: 1, content: { parts: [{ text: 'discarded 999' }] } },
  { index: 0, content: { role: 'model', parts }, finishReason }], responseId: 'response-id', modelVersion: 'gemini-demo' });
const reply = json => ({ res, payload, chunk }) => {
  const text = payload.contents[0].parts[0].text === 'HTML' ? FIXTURE_HTML : numberReply(300);
  const thought = { text: 'think 123', thought: true };
  if (json) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...answer([thought, { text }], 'STOP'), usageMetadata }));
  } else {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk(answer([thought]));
    chunk(answer([{ text: text.slice(0, 12) }]));
    chunk({ ...answer([{ text: text.slice(12) }], 'STOP'), usageMetadata });
    res.end();
  }
};

test('Gemini thinking levels, budgets, service tiers and positive token limits stay in the native body', () => {
  const standard = buildFingerprintRequest(config, challenge);
  assert.deepEqual(standard.body, { contents: [{ role: 'user', parts: [{ text: 'Numbers' }] }] });
  for (const [effort, thinkingConfig] of [['none', { thinkingBudget: 0 }], ['2048', { thinkingBudget: 2048 }], ['high', { thinkingLevel: 'HIGH' }]]) {
    const built = buildFingerprintRequest({ ...config, effort, serviceTier: 'fast', maxTokens: 4096 }, challenge);
    assert.deepEqual(built.body.generationConfig, { maxOutputTokens: 4096, thinkingConfig });
    assert.equal(built.body.serviceTier, 'priority');
    assert.equal(built.body.service_tier, undefined);
  }
  assert.equal(buildFingerprintRequest({ ...config, serviceTier: 'flex' }, challenge).body.serviceTier, 'flex');
  assert.throws(() => buildFingerprintRequest({ ...config, serviceTier: 'ultrafast' }, challenge), /Gemini/);
  assert.throws(() => buildFingerprintRequest({ ...config, model: 'fixture/../other' }, challenge), /Gemini/);
});

for (const json of [false, true]) test(`Gemini gateway preserves provider path, parses ${json ? 'JSON' : 'SSE'} and tracks thought, usage and provenance`, async context => {
  const host = await fingerprintGateway(context, { handler: reply(json), route: () => ({ model: model.id, provider: model.provider }) });
  const gateway = new Gateway({ url: host.url, key: 'sample-gateway', configDir: await temporary(context) });
  const chunks = [], progress = [];
  const built = buildGenerationRequest(host.url + '/v1', model, { api: 'gemini', prompt: 'HTML', effort: 'high', maxTokens: 0 });
  const result = await gateway.generate(built, { onChunk: chunk => chunks.push(chunk) });
  assert.equal(result.finishReason, 'stop');
  assert.equal(chunks.map(chunk => chunk.content).join(''), FIXTURE_HTML);
  assert.equal(chunks.map(chunk => chunk.reasoning).join(''), 'think 123');
  assert.ok(chunks.every(chunk => chunk.modelEvent));
  const sample = await sampleFingerprint(gateway, config, challenge, { onProgress: event => progress.push(event) });
  assert.equal(sample.state, 'complete', sample.error);
  assert.ok(progress.some(event => event.content) && progress.some(event => event.reasoning));
  assert.equal(sample.raw_text, numberReply(300));
  assert.equal(sample.reasoningChars, 9);
  assert.equal(sample.response_id, 'response-id');
  assert.equal(sample.response_model, 'gemini-demo');
  assert.equal(sample.provenance.verified, true);
  for (const usage of [result.usage, sample.usage]) {
    assert.deepEqual(usageBreakdown(usage), { input: 21, output: 48, cacheRead: 10, cacheWrite: null, total: 69 });
    assert.equal(usage.reasoning_tokens, 8);
  }
  assert.equal(host.seen.requests.length, 2);
  for (const request of host.seen.requests) {
    assert.equal(request.url, '/v1beta/models/fixture/team/gemini-demo:streamGenerateContent?alt=sse');
    assert.equal(request.headers['x-goog-api-key'], 'sample-gateway');
    assert.ok(request.headers['x-magpie-session']);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['x-goog-api-client'], undefined);
    assert.equal(request.payload.model, undefined);
    assert.equal(request.payload.generationConfig?.maxOutputTokens, undefined);
  }
});

test('Gemini events ignore metadata and other candidates; blocked and unfinished requests cannot pass', async context => {
  assert.equal(isModelEvent({ modelVersion: 'test', candidates: [{ index: 1, finishReason: 'STOP' }] }, 'gemini'), false);
  assert.equal(isModelEvent({ usageMetadata: { promptTokenCount: 0 } }, 'gemini'), true);
  const host = await fingerprintGateway(context, { handler: ({ res, chunk, seen }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk(answer([{ text: numberReply(310) }]));
    if (seen.requests.length === 1) chunk(answer([], 'SAFETY'));
    if (seen.requests.length === 2) chunk({ promptFeedback: { blockReason: 'BLOCKLIST' } });
    if (seen.requests.length === 3) chunk(answer([], 'MAX_TOKENS'));
    res.end();
  } });
  const gateway = new Gateway({ url: host.url, configDir: await temporary(context) });
  const built = buildGenerationRequest(host.url + '/v1', model, { api: 'gemini', prompt: 'HTML' });
  await assert.rejects(gateway.generate(built), /拒绝/);
  const sample = await sampleFingerprint(gateway, { ...config, strict: false }, challenge);
  assert.equal(sample.state, 'failed');
  assert.match(sample.error, /拒绝/);
  assert.equal((await gateway.generate(built)).finishReason, 'length');
  await assert.rejects(gateway.generate(built), /结束状态/);
});

test('Antigravity sends Gemini generation and three fingerprint samples directly, never to Magpie', async context => {
  const root = await temporary(context);
  const gateway = await fingerprintGateway(context, { models: ['gemini-demo'], bank: referenceFixture('gemini', true) });
  const upstream = await fingerprintGateway(context, { handler: reply(false) });
  await writeFile(join(root, 'gateway.json'), JSON.stringify({ addr: new URL(gateway.url).host }));
  await writeFile(join(root, 'providers.json'), JSON.stringify({ providers: [{ id: 'fixture', key, gemini: upstream.url, insecureTLS: true }] }));
  const transport = new LocalDirectTransport({ url: gateway.url, configDir: root });
  const service = await startTestServer({ port: 0, dataDir: join(root, 'runs'), gatewayUrl: gateway.url, gatewayConfigDir: root,
    directTransport: transport, bankSource: gateway.url + '/data/' });
  context.after(() => service.close());
  const html = await (await fetch(service.url)).text();
  const headers = { 'content-type': 'application/json', 'x-pelican-token': html.match(/name="pelican-token" content="([a-f0-9]+)"/)[1] };
  const request = async (path, body) => {
    const response = await fetch(service.url + 'api/' + path, { headers, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    return { status: response.status, ...await response.json() };
  };
  const { models } = await request('bootstrap');
  assert.deepEqual(models[0].routes.apis, ['gemini']);
  assert.deepEqual(models[0].routes.clients, ['antigravity']);
  for (const kind of ['pelican', 'fingerprint']) {
    const input = { kind, targets: [{ modelId: 'fixture/gemini-demo', effort: 'high' }], api: 'gemini', clientMode: kind === 'pelican' ? 'antigravity' : 'match',
      prompt: 'HTML', maxTokens: 2048, serviceTier: 'fast', compareStandard: false, concurrency: 1 };
    const plan = planRequests(input, models);
    assert.equal(plan.error, '');
    const created = await request('runs/planned', { ...input, operationId: randomUUID(), planDigest: plan.planDigest });
    assert.equal(created.status, 201, created.error);
    const run = await waitFor(async () => {
      const item = (await request('runs')).runs.find(value => value.id === created.runs[0].id);
      return item && !['queued', 'running'].includes(item.status) && item;
    }, 15000);
    assert.equal(run.status, 'completed', run.error);
    assert.equal(run.clientSelection.route, 'direct');
    assert.equal(run.clientSelection.effective, 'antigravity');
    assert.equal(JSON.stringify(run).includes(key), false);
  }
  assert.equal(gateway.seen.requests.length, 0);
  assert.equal(upstream.seen.requests.length, 4);
  for (const [index, { url, headers, payload }] of upstream.seen.requests.entries()) {
    assert.equal(url, '/v1beta/models/gemini-demo:streamGenerateContent?alt=sse');
    assert.equal(headers['x-goog-api-key'], key);
    assert.match(headers['x-goog-api-client'], /^google-genai-sdk\//);
    assert.equal(headers['user-agent'], headers['x-goog-api-client']);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers['x-magpie-session'], undefined);
    assert.match(payload.systemInstruction.parts[0].text, /Antigravity/);
    assert.equal(payload.serviceTier, index === 0 ? undefined : 'priority');
    assert.equal(payload.generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
    assert.equal(payload.generationConfig.maxOutputTokens, 2048);
    assert.equal(payload.model, undefined);
  }
});

test('Gemini direct standard API preserves provider roots and handles full generation URLs without simulation', async context => {
  const root = await temporary(context);
  const gateway = await fingerprintGateway(context);
  const upstream = await fingerprintGateway(context, { handler: reply(true) });
  await writeFile(join(root, 'gateway.json'), JSON.stringify({ addr: new URL(gateway.url).host }));
  const directTransport = new LocalDirectTransport({ url: gateway.url, configDir: root });
  const host = new Gateway({ url: gateway.url, configDir: root, directTransport });
  const built = buildGenerationRequest(gateway.url + '/v1', model, { api: 'gemini', prompt: 'HTML', maxTokens: 0 });
  for (const endpoint of ['/custom', '/custom/models/', '/custom/models/team/gemini-demo:generateContent']) {
    await writeFile(join(root, 'providers.json'), JSON.stringify({ providers: [{ id: 'fixture', key, gemini: upstream.url + endpoint }] }));
    await directTransport.refresh([model]);
    const { binding } = host.routes(model.id);
    await host.generate(built, { clientSelection: { route: 'direct', effective: 'standard', binding } });
    const sent = upstream.seen.requests.at(-1);
    assert.equal(sent.url, '/custom/models/team/gemini-demo:streamGenerateContent?alt=sse');
    assert.equal(sent.headers['x-goog-api-key'], key);
    assert.equal(sent.headers['x-goog-api-client'], undefined);
    assert.equal(sent.payload.systemInstruction, undefined);
    assert.equal(sent.payload.generationConfig, undefined);
  }
  assert.equal(gateway.seen.requests.length, 0);
});
