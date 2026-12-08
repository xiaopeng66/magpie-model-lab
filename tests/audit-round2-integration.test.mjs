import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { uiHarness } from './ui-harness.mjs';
import { temporary, fakeGateway, startTestServer, waitFor } from './helpers.mjs';

test('grade-only compatible candy history keeps its verdict in the original-condition retest drawer', async t => {
  const runs = [
    { grade: { verdict: 'match', answer: 21, expected: 21 }, expectedText: '命中 · 21', tone: 'success' },
    { grade: { verdict: 'mismatch', answer: 20, expected: 21 }, expectedText: '答错 · 20', tone: 'error' },
  ].map(item => ({ ...item, id: randomUUID(), batchId: randomUUID(), kind: 'candy', model: 'fixture/one', modelName: 'One', provider: 'fixture',
    providerName: 'Fixture', status: 'completed', createdAt: '2026-12-07T01:00:00Z', prompt: 'saved original question', maxTokens: 100, timeoutMs: 600000, concurrency: 1 }));
  const ui = await uiHarness({ bootstrap: { models: [{ id: 'fixture/one', name: 'One', provider: 'fixture', efforts: [] }], runs,
    defaultPrompt: 'animate', candyAvailable: true, retestAvailable: true, historyTimeZone: 'UTC' }, search: '?view=candy', detail: id => runs.find(run => run.id === id),
    retests: async () => ({ items: runs.map(run => ({ id: run.id, kind: 'candy', run, available: true, abnormal: run.grade.verdict === 'mismatch',
      conditions: { kind: 'candy', prompt: run.prompt, effort: '', maxTokens: 100, timeoutMs: 600000, concurrency: 1 } })) }) });
  t.after(() => ui.closeStream());
  const opener = await waitFor(() => ui.descendants(ui.elements.get('candy-batch-actions'), 'button').find(button => button.textContent === '原条件复测'));
  await opener.fire('click');
  const labels = ui.descendants(ui.elements.get('drawer-content')).filter(element => element.className === 'retest-original-result');
  assert.deepEqual(labels.map(element => element.textContent), ['命中 · 21', '答错 · 20']);
  assert.deepEqual(labels.map(element => element.dataset.tone), ['success', 'error']);
});

test('excessively nested JSON is rejected as input before cloning and leaves ordinary API requests usable', async t => {
  const dir = await temporary(t), upstream = await fakeGateway(t);
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url, gatewayConfigDir: dir });
  t.after(() => service.close());
  const page = await (await fetch(service.url)).text(), token = /name="pelican-token" content="([a-f0-9]+)"/.exec(page)[1];
  const headers = { 'content-type': 'application/json', 'x-pelican-token': token };
  const depth = 10000, payload = '{"models":[],"extension":' + '['.repeat(depth) + '0' + ']'.repeat(depth) + '}';
  const response = await fetch(service.url + 'api/runs', { method: 'POST', headers, body: payload });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /JSON.*嵌套/);
  const ordinary = await fetch(service.url + 'api/runs', { headers });
  assert.equal(ordinary.status, 200); assert.deepEqual((await ordinary.json()).runs, []);
  assert.equal(upstream.seen.requests.length, 0);
});
