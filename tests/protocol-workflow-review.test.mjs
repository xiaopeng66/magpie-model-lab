import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway, buildGenerationRequest } from '../lib/gateway.mjs';
import { sampleFingerprint } from '../lib/fingerprint-sample.mjs';
import { fingerprintGateway } from './fingerprint-helpers.mjs';
import { requestDiagnosticReport } from '../lib/diagnostics.mjs';
import { apiSelectionText } from '../lib/api-protocol.mjs';

test('a rejected fingerprint first event retains evidence of the valid model output that arrived', async t => {
  const upstream = await fingerprintGateway(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk({ choices: [{ index: 0, delta: { content: '1, 2, 3' }, finish_reason: 'content_filter' }] });
    res.end();
  } });
  const sample = await sampleFingerprint(new Gateway({ url: upstream.url }),
    { model: 'fixture/chat', api: 'chat_completions', maxTokens: 128, strict: true },
    { prompt: 'numbers', expected_count: 100 });
  assert.equal(sample.state, 'failed');
  assert.equal(sample.finishReason, 'content_filter');
  assert.equal(sample.raw_text, '1, 2, 3');
  assert.equal(sample.requestDiagnostic.httpStatus, 200);
  assert.equal(sample.requestDiagnostic.bodyReceived, true);
  assert.equal(sample.requestDiagnostic.modelEventReceived, true);
  assert.notEqual(sample.requestDiagnostic.stage, 'completed');
});

test('a non-streaming incomplete Responses reply is a model event even when terminal validation rejects it', async t => {
  const upstream = await fingerprintGateway(t, { handler: ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'incomplete', incomplete_details: { reason: 'content_filter' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }] }));
  } });
  const gateway = new Gateway({ url: upstream.url }); let diagnostic;
  await assert.rejects(gateway.generate(buildGenerationRequest(upstream.url + '/v1',
    { id: 'fixture/responses', efforts: [] }, { prompt: 'synthetic', maxTokens: 128, api: 'responses' }),
    { onDiagnostic: value => { diagnostic = value; } }), /未正常结束/);
  assert.equal(diagnostic.httpStatus, 200);
  assert.equal(diagnostic.bodyReceived, true);
  assert.equal(diagnostic.modelEventReceived, true);
  assert.notEqual(diagnostic.stage, 'completed');
});

test('invalid optional API-selection metadata degrades without preventing historical diagnostics', () => {
  const malformed = JSON.parse('{"source":"metadata","selectedApi":{"toString":null}}');
  const run = { kind: 'pelican', status: 'error', api: 'responses', apiSelection: malformed };
  assert.match(apiSelectionText(malformed), /未保存|不可用|未知/);
  const report = requestDiagnosticReport(run);
  assert.equal(report.actualApi, 'responses');
  assert.equal(report.selection, null);
  assert.equal(report.request.httpStatus, null);
  for (const selectedApi of ['auto', 'constructor', null, [], malformed.selectedApi]) {
    assert.equal(requestDiagnosticReport({ ...run, requestedApi: malformed.selectedApi, apiSelection: { source: 'manual', selectedApi } }).selection, null);
  }
});
