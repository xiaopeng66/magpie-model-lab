import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway, buildGenerationRequest } from '../lib/gateway.mjs';
import { Runner } from '../lib/runner.mjs';
import { RunStore } from '../lib/store.mjs';
import { sampleFingerprint } from '../lib/fingerprint-sample.mjs';
import { requestDiagnosticReport } from '../lib/diagnostics.mjs';
import { isModelEvent } from '../lib/progress.mjs';
import { fingerprintGateway, numberReply } from './fingerprint-helpers.mjs';
import { temporary, waitFor, FIXTURE_HTML } from './helpers.mjs';

const incomplete = reason => ({ type: 'response.incomplete', response: {
  id: 'fixture-incomplete', status: 'incomplete', incomplete_details: { reason },
  output: [{ type: 'message', content: [{ type: 'output_text', text: FIXTURE_HTML }] }],
  usage: { input_tokens: 10, output_tokens: 32 },
} });

async function terminalGateway(t, reason) {
  return fingerprintGateway(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-incomplete' });
    chunk(incomplete(reason));
    res.end();
  } });
}

test('a sole Responses output-limit event retains model evidence in the saved truncated generation', async t => {
  const upstream = await terminalGateway(t, 'max_output_tokens'), store = new RunStore(await temporary(t));
  await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) });
  t.after(() => runner.close());
  const [submitted] = await runner.submit({ kind: 'pelican', api: 'responses', prompt: 'animate',
    maxTokens: 32, models: [{ id: 'fixture/responses' }] });
  await waitFor(() => runner.get(submitted.id).status === 'truncated' && !runner.busy(submitted.id));
  const saved = await store.get(submitted.id), report = requestDiagnosticReport(saved);
  assert.equal(upstream.seen.requests.length, 1);
  assert.equal(saved.content, FIXTURE_HTML);
  assert.equal(saved.finishReason, 'length');
  assert.equal(report.status, 'truncated');
  assert.equal(report.request.httpStatus, 200);
  assert.equal(report.request.bodyReceived, true);
  assert.equal(report.request.modelEventReceived, true);
  assert.equal(report.request.requestId, 'fixture-incomplete');
});

test('a sole filtered Responses terminal event retains evidence while generation still rejects it', async t => {
  const upstream = await terminalGateway(t, 'content_filter'), gateway = new Gateway({ url: upstream.url });
  let latest, emittedContent = '';
  const request = buildGenerationRequest(upstream.url + '/v1', { id: 'fixture/responses', efforts: [] },
    { prompt: 'animate', maxTokens: 32, api: 'responses' });
  await assert.rejects(gateway.generate(request, {
    onDiagnostic: value => { latest = value; }, onChunk: value => { emittedContent += value.content || ''; },
  }), /未正常结束/);
  assert.equal(upstream.seen.requests.length, 1);
  assert.equal(emittedContent, '');
  assert.notEqual(latest.stage, 'completed');
  assert.equal(latest.bodyReceived, true);
  assert.equal(latest.modelEventReceived, true);
});

test('a sole incomplete Responses fingerprint event retains evidence without becoming scoreable', async t => {
  const upstream = await terminalGateway(t, 'max_output_tokens');
  const sample = await sampleFingerprint(new Gateway({ url: upstream.url }),
    { model: 'fixture/responses', api: 'responses', maxTokens: 32, strict: true },
    { prompt: 'numbers', expected_count: 100 });
  const report = requestDiagnosticReport({ kind: 'fingerprint', status: 'error', api: 'responses', samples: [sample] });
  assert.equal(upstream.seen.requests.length, 1);
  assert.equal(sample.state, 'failed');
  assert.match(sample.error, /未完整结束/);
  assert.equal(sample.count, 0);
  assert.equal(report.samples[0].httpStatus, 200);
  assert.equal(report.samples[0].bodyReceived, true);
  assert.equal(report.samples[0].modelEventReceived, true);
  assert.notEqual(report.samples[0].stage, 'completed');
  assert.ok(!JSON.stringify(report).includes(FIXTURE_HTML));
});

test('incomplete-event recognition excludes malformed responses and explicit error frames', () => {
  for (const response of [null, [], 'incomplete', {}, { status: 'failed' }]) {
    assert.equal(isModelEvent({ type: 'response.incomplete', response }, 'responses'), false);
  }
  assert.equal(isModelEvent({ ...incomplete('max_output_tokens'), error: { message: 'failed' } }, 'responses'), false);
  assert.equal(isModelEvent({ type: 'unknown', response: incomplete('max_output_tokens').response }, 'responses'), false);
});

for (const [label, eventName, type, response] of [
  ['contradictory completion', '', 'response.incomplete', { status: 'completed' }],
  ['nested error', '', 'response.completed', { status: 'completed', error: { message: 'Fixture failure' } }],
  ['conflicting event name', 'response.cancelled', 'response.completed', { status: 'completed' }],
  ['filtered output', '', 'response.completed', { status: 'completed', incomplete_details: { reason: 'content_filter' } }],
]) test(`Responses ${label} prevents scoring while retaining usage in both consumers`, async context => {
  const usage = { input_tokens: 10, output_tokens: 32, total_tokens: 42 };
  const upstream = await fingerprintGateway(context, { handler: ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk({ type: 'response.output_text.delta', delta: numberReply(320) + ', ' });
    if (eventName) res.write(`event: ${eventName}\n`);
    chunk({ type, response: { ...response, usage } });
    res.end('data: [DONE]\n\n');
  } });
  const gateway = new Gateway({ url: upstream.url });
  const sample = await sampleFingerprint(gateway, { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: false },
    { prompt: 'numbers', expected_count: 300 });
  assert.equal(sample.state, 'failed');
  assert.equal(sample.count, 300);
  assert.deepEqual(sample.usage, usage);
  const request = buildGenerationRequest(upstream.url + '/v1', { id: 'fixture/responses', efforts: [] },
    { prompt: 'numbers', maxTokens: 4096, api: 'responses' });
  let reported;
  await assert.rejects(gateway.generate(request, { onChunk: chunk => { if (chunk.usage) reported = chunk.usage; } }), /Responses/);
  assert.deepEqual(reported, usage);
});

test('a consistent Responses output limit keeps a sufficient non-strict prefix', async context => {
  const upstream = await fingerprintGateway(context, { handler: ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk({ type: 'response.output_text.delta', delta: numberReply(320) + ', ' });
    chunk(incomplete('max_output_tokens'));
    res.end();
  } });
  const sample = await sampleFingerprint(new Gateway({ url: upstream.url }),
    { model: 'fixture/responses', api: 'responses', maxTokens: 4096, strict: false }, { prompt: 'numbers', expected_count: 300 });
  assert.equal(sample.state, 'truncated');
  assert.equal(sample.count, 300);
  assert.equal(sample.usage.total_tokens, 42);
});
