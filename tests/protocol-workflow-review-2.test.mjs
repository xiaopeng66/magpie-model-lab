import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Gateway } from '../lib/gateway.mjs';
import { RunStore } from '../lib/store.mjs';
import { failureInfo, requestDiagnosticReport } from '../lib/diagnostics.mjs';
import { sampleFingerprint } from '../lib/fingerprint-sample.mjs';
import { isModelEvent } from '../lib/progress.mjs';
import { temporary } from './helpers.mjs';
import { fingerprintGateway } from './fingerprint-helpers.mjs';

test('malformed optional diagnostic codes do not hide otherwise readable history on restart', async t => {
  const dir = await temporary(t), id = randomUUID(), path = join(dir, id, 'run.json');
  const record = { id, kind: 'pelican', status: 'error', createdAt: '2026-12-04T01:00:00Z', api: 'responses',
    content: 'preserved output', error: 'HTTP 429: too many requests',
    diagnostic: JSON.parse('{"code":{"toString":null}}') };
  await mkdir(join(dir, id));
  const original = JSON.stringify(record); await writeFile(path, original);
  const store = new RunStore(dir), restored = await store.init();
  assert.equal(restored.unreadable, 0);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].diagnostic.code, 'rate-limit');
  const detail = await store.get(id);
  assert.equal(detail.content, 'preserved output');
  assert.equal(requestDiagnosticReport(detail).failure, 'rate-limit');
  assert.equal(await readFile(path, 'utf8'), original);
});

test('only string diagnostic codes can override failure inference', () => {
  const run = { kind: 'pelican', status: 'error', error: 'HTTP 429: too many requests' };
  for (const code of [JSON.parse('{"toString":null}'), ['timeout'], {}, [], null, 7, 'constructor', '__proto__']) {
    assert.equal(failureInfo({ ...run, diagnostic: { code } }).code, 'rate-limit');
    assert.equal(requestDiagnosticReport({ ...run, diagnostic: { code } }).failure, 'rate-limit');
  }
  assert.equal(failureInfo({ ...run, diagnostic: { code: 'timeout' } }).code, 'timeout');
});

for (const api of ['chat_completions', 'responses']) test(`${api} refusal as the first fingerprint event retains valid model-event evidence`, async t => {
  const remote = await fingerprintGateway(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-refusal' });
    chunk(api === 'responses' ? { type: 'response.refusal.delta', delta: 'Cannot answer this request.' }
      : { choices: [{ index: 0, delta: { refusal: 'Cannot answer this request.' } }] });
    res.end();
  } });
  const sample = await sampleFingerprint(new Gateway({ url: remote.url }),
    { model: 'fixture/model', api, maxTokens: 128, strict: true }, { prompt: 'numbers', expected_count: 100 });
  assert.equal(remote.seen.requests.length, 1);
  assert.equal(sample.state, 'failed');
  assert.match(sample.error, /拒绝/);
  assert.equal(sample.raw_text, ''); assert.equal(sample.count, 0);
  const report = requestDiagnosticReport({ kind: 'fingerprint', status: 'error', api, samples: [sample] });
  assert.equal(report.samples[0].httpStatus, 200);
  assert.equal(report.samples[0].bodyReceived, true);
  assert.equal(report.samples[0].modelEventReceived, true);
  assert.equal(report.samples[0].requestId, 'fixture-refusal');
  assert.notEqual(report.samples[0].stage, 'completed');
  assert.ok(!JSON.stringify(report).includes('Cannot answer'));
});

test('refusal recognition still rejects provider errors, unknown frames and malformed refusal payloads', () => {
  for (const api of ['chat_completions', 'responses', 'messages']) {
    for (const body of [{ type: 'error', error: { message: 'denied' } }, { type: 'ping' }, { type: 'unknown', delta: 'noise' },
      { type: 'response.refusal.delta', delta: {} }, { choices: [{ index: 0, delta: { refusal: {} } }] }]) {
      assert.equal(isModelEvent(body, api), false);
    }
  }
});
