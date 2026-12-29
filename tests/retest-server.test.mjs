import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestServer as startServer, fakeGateway, temporary, waitFor } from "./helpers.mjs";
import { uiHarness } from "./ui-harness.mjs";

test("authenticated preview and retest APIs retain original conditions and expose their new batch", { timeout: 15000 }, async t => {
  let service;
  // Node runs after hooks in registration order: stop the runner before its gateway and storage.
  t.after(() => service?.close());
  const upstream = await fakeGateway(t);
  service = await startServer({ port: 0, dataDir: await temporary(t), gatewayUrl: upstream.url });
  const page = await (await fetch(service.url)).text(), token = page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const headers = { "x-pelican-token": token, "content-type": "application/json" };
  const post = (path, body, auth = headers) => fetch(service.url + path, { method: "POST", headers: auth, body: JSON.stringify(body) });
  assert.equal((await post("api/retests/preview", { runIds: [randomUUID()] }, {})).status, 403);
  assert.equal((await post("api/retests", { runIds: [randomUUID()], operationId: randomUUID() }, { ...headers, origin: "https://example.org" })).status, 403);
  const original = await (await post("api/runs", { models: [{ id: "fixture/one", effort: "low" }], prompt: "原题面", maxTokens: 456 })).json();
  const source = original.runs[0];
  await waitFor(async () => (await (await fetch(service.url + `api/runs/${source.id}`, { headers })).json()).status === "completed");
  const previewResponse = await post("api/retests/preview", { runIds: [source.id] });
  assert.equal(previewResponse.status, 200, "The original-condition preview API must exist");
  const preview = await previewResponse.json();
  assert.equal(preview.items[0].conditions.maxTokens, 456); assert.equal(preview.items[0].available, true);
  assert.equal(upstream.seen.requests.length, 1, "Preview must not generate");
  const request = { runIds: [source.id], operationId: randomUUID(), prompt: "不得被采纳", maxTokens: 999 };
  const response = await post("api/retests", request); assert.equal(response.status, 201);
  const created = await response.json(); assert.equal(created.runs[0].retest.sourceRunId, source.id);
  await waitFor(() => upstream.seen.requests.length === 2);
  assert.equal(upstream.seen.requests[1].messages[0].content, "原题面"); assert.equal(upstream.seen.requests[1].max_tokens, 456);
  await waitFor(async () => (await (await fetch(service.url + `api/runs/${created.runs[0].id}`, { headers })).json()).status === "completed");
  const duplicate = await (await post("api/retests", request)).json(); assert.equal(duplicate.batchId, created.batchId);
  const module = await fetch(service.url + "batch-retest.mjs"); assert.equal(module.status, 200);
  assert.match(module.headers.get("content-type"), /javascript/);
  const bootstrap = await (await fetch(service.url + "api/bootstrap", { headers })).json(); assert.equal(bootstrap.retestAvailable, true);
});

test("retrying a cleared retest through the service reports uncertainty without another upstream request", { timeout: 15000 }, async t => {
  let service;
  t.after(() => service?.close());
  const upstream = await fakeGateway(t);
  service = await startServer({ port: 0, dataDir: await temporary(t), gatewayUrl: upstream.url });
  const page = await (await fetch(service.url)).text(), token = page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const headers = { "x-pelican-token": token, "content-type": "application/json" };
  const post = (path, body) => fetch(service.url + path, { method: "POST", headers, body: JSON.stringify(body) });
  const original = await (await post("api/runs", { models: [{ id: "fixture/one", effort: "low" }], prompt: "原题面", maxTokens: 456 })).json();
  const source = original.runs[0];
  await waitFor(async () => (await (await fetch(service.url + `api/runs/${source.id}`, { headers })).json()).status === "completed");
  const protect = await post("api/runs/annotations", { runId: source.id, expectedRunRevision: 0, protected: true });
  assert.equal(protect.status, 200);
  const request = { runIds: [source.id], operationId: randomUUID() };
  const createdResponse = await post("api/retests", request); assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  await waitFor(async () => (await (await fetch(service.url + `api/runs/${created.runs[0].id}`, { headers })).json()).status === "completed");
  const cleanup = await post("api/runs/cleanup", { mode: "batch", batchId: created.batchId, runIds: created.runs.map(run => run.id), expectedProtectedIds: [] });
  assert.equal(cleanup.status, 200);
  assert.deepEqual((await cleanup.json()).removed, created.runs.map(run => run.id));
  const retry = await post("api/retests", request);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /复测|核对/);
  assert.equal(upstream.seen.requests.length, 2, "The cleared retest operation must not reach the gateway again");
});

for (const cleared of [false, true]) test(`a lost retest response retried in the original drawer never sends twice (${cleared ? 'cleared' : 'retained'})`, { timeout: 15000 }, async context => {
  let service, ui;
  context.after(async () => { ui?.closeStream(); await service?.close(); });
  const upstream = await fakeGateway(context, ({ complete }) => complete('21')), dataDir = await temporary(context);
  service = await startServer({ port: 0, dataDir, gatewayUrl: upstream.url, gatewayConfigDir: dataDir });
  await service.ready;
  const page = await (await fetch(service.url)).text();
  const headers = { 'content-type': 'application/json', 'x-pelican-token': page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1] };
  const request = (path, body) => fetch(service.url + path, { headers, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
  const api = async (path, body) => {
    const response = await request(path, body), data = await response.json();
    assert.ok(response.ok, `${path}: ${response.status} ${data.error ?? ''}`);
    return data;
  };
  const settle = id => waitFor(async () => (await api(`api/runs/${id}`)).status === 'completed');
  const source = (await api('api/runs', { kind: 'candy', targets: [{ modelId: 'fixture/one' }] })).runs[0];
  await settle(source.id);
  await api('api/runs/annotations', { runId: source.id, expectedRunRevision: 0, protected: true });
  const attempts = [];
  ui = await uiHarness({ bootstrap: await api('api/bootstrap'), search: '?view=candy', retests: async (path, body) => {
    const response = await request(path, body);
    if (path === 'api/retests') {
      attempts.push({ body, status: response.status, data: await response.clone().json() });
      if (attempts.length === 1) { await response.body.cancel(); throw new TypeError('lost response'); }
    }
    return response;
  } });
  const button = (container, label) => ui.descendants(ui.elements.get(container), 'button').find(item => item.textContent.startsWith(label));
  const open = await waitFor(() => button('candy-batch-actions', '原条件复测'));
  await open.fire('click');
  const start = button('drawer-footer', '开始复测');
  await start.fire('click');
  assert.equal(attempts[0].status, 201);
  assert.equal(start.disabled, false);
  const resultId = attempts[0].data.runs[0].id;
  await settle(resultId);
  if (cleared) {
    const { removed } = await api('api/runs/cleanup', { mode: 'all' });
    assert.deepEqual(removed, [resultId]);
    await ui.event('removed', { ids: removed });
  }
  assert.equal(upstream.seen.requests.length, 2);
  assert.equal((await api('api/usage')).knownRequests, 2);
  await start.fire('click');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].body, attempts[0].body);
  assert.equal(attempts[1].status, cleared ? 409 : 201);
  if (cleared) assert.match(ui.elements.get('drawer-status').textContent, /核对历史记录和每日用量/);
  else {
    assert.equal(attempts[1].data.batchId, attempts[0].data.batchId);
    assert.equal(attempts[1].data.runs[0].id, resultId);
    assert.equal(ui.elements.get('favorite-drawer').hidden, true);
  }
  assert.equal((await api('api/usage')).knownRequests, 2);
  assert.equal(upstream.seen.requests.length, 2);
});
