import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, fakeGateway, temporary } from "./helpers.mjs";

test('versioned presets survive legacy edits and allow explicit removal without changing manual defaults', async context => {
  const upstream = await fakeGateway(context), service = await startTestServer({ port: 0, dataDir: await temporary(context), gatewayUrl: upstream.url });
  context.after(() => service.close());
  const html = await (await fetch(service.url)).text();
  const headers = { 'x-pelican-token': html.match(/name="pelican-token" content="([^"]+)"/)[1], 'content-type': 'application/json' };
  const version = '?parameterVersion=2';
  const read = async suffix => (await (await fetch(service.url + 'api/settings' + suffix, { headers })).json()).settings;
  const save = (expectedRevision, presetUpsert, suffix = version) => fetch(service.url + 'api/settings/save' + suffix, {
    method: 'POST', headers, body: JSON.stringify({ expectedRevision, patch: { presetUpsert } }),
  });
  const preset = { name: 'test', kind: 'candy', parameters: { clientMode: 'standard' } };
  assert.equal((await save(0, preset)).status, 200);
  const legacy = (await read('')).presets[0];
  assert.equal(legacy.parameters.clientMode, undefined);
  const edit = { id: legacy.id, kind: 'candy', name: 'renamed', parameters: legacy.parameters };
  const response = await (await save(1, edit, '')).json();
  assert.equal(response.preset.parameters.clientMode, undefined);
  assert.equal((await read(version)).presets[0].parameters.clientMode, 'standard');
  assert.equal((await save(1, edit)).status, 409);
  assert.equal((await save(2, { ...edit, parameters: { clientMode: 'unknown' } })).status, 400);
  assert.equal((await save(2, { ...edit, parameters: { clientMode: null } })).status, 200);
  assert.equal((await read(version)).presets[0].parameters.clientMode, undefined);
  assert.equal(upstream.seen.requests.length, 0);
});

test("settings API requires page auth, enforces CAS and 1 MiB, and never generates", async t => {
  const upstream = await fakeGateway(t), service = await startTestServer({ port: 0, dataDir: await temporary(t), gatewayUrl: upstream.url }); t.after(() => service.close());
  const html = await (await fetch(service.url)).text(), token = html.match(/name="pelican-token" content="([^"]+)"/)[1], headers = { "x-pelican-token": token, "content-type": "application/json" };
  assert.equal((await fetch(service.url + "api/settings")).status, 403);
  assert.equal((await fetch(service.url + "api/settings", { headers: { ...headers, origin: "https://elsewhere.example" } })).status, 403);
  const snapshot = await (await fetch(service.url + "api/settings", { headers })).json(); assert.equal(snapshot.settings.revision, 0);
  const post = body => fetch(service.url + "api/settings/save", { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await post({ expectedRevision: 0, patch: { manual: { candy: { timeoutMs: 0, concurrency: 0, maxTokens: 0 } } } })).status, 200);
  assert.equal((await post({ expectedRevision: 0, patch: { progressNotice: { enabled: false } } })).status, 409);
  assert.equal((await post({ expectedRevision: 1, patch: { mystery: 1 } })).status, 400);
  assert.equal((await post({ expectedRevision: 1, patch: { mystery: "x".repeat(1024 * 1024) } })).status, 413);
  const module = await fetch(service.url + "lib/test-parameters.mjs"); assert.equal(module.status, 200); assert.match(module.headers.get("content-type"), /javascript/);
  assert.equal(upstream.seen.requests.length, 0);
});
