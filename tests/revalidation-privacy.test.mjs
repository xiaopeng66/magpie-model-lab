import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Gateway, safeError } from '../lib/gateway.mjs';
import { temporary, fakeGateway, startTestServer, waitFor } from './helpers.mjs';

// Every credential in these fixtures is synthetic. The unknown credential is
// deliberately unlike a provider's usual token so only its field identifies it.
const unknownCredential = 'private relay phrase qR7 19!';
const hidden = '[已隐藏凭据]';
const cases = [
  { key: 'key', field: 'api_key' },
  { key: 'api_key', field: 'api_key' },
  { key: 'authorization', field: 'authorization' },
  { key: 'token', field: 'access_token' },
];

test('known gateway credentials cannot change sensitive labels before their values are hidden', () => {
  for (const { key, field } of cases) {
    const gateway = new Gateway({ key });
    const json = JSON.stringify({ [field]: unknownCredential, code: 'relay_denied' });
    const nested = JSON.stringify({ message: json });
    for (const input of [json, nested, `${field}="${unknownCredential}" code=relay_denied`]) {
      const output = gateway.redact(input);
      assert.equal(output.includes(unknownCredential), false, `${key}/${field}: ${input}`);
      assert.ok(output.includes('relay_denied'));
      assert.ok(output.includes(hidden));
      assert.equal(safeError(output).includes(unknownCredential), false);
    }
  }
});

test('known provider credentials cannot change sensitive labels before their values are hidden', () => {
  const gateway = new Gateway({ key: 'synthetic-gateway-passphrase' });
  for (const { key, field } of cases) {
    const hideProvider = value => value.replaceAll(key, hidden);
    for (const input of [
      JSON.stringify({ [field]: { value: unknownCredential }, message: 'relay denied' }),
      `${field}="${unknownCredential}" status=denied`,
    ]) assert.equal(gateway.redact(input, hideProvider).includes(unknownCredential), false, `${key}/${field}`);
  }
});

test('redacting credentials preserves ordinary diagnostics and known quoted credentials', () => {
  assert.equal(new Gateway({ key: 'synthetic-auth' }).redact('relay quota exhausted'), 'relay quota exhausted');
  for (const key of ['known"quote\\slash', '{"synthetic":"credential"}', 'quoted\'key/with=punctuation']) {
    const output = new Gateway({ key }).redact(JSON.stringify({ message: `rejected ${key}`, code: 'relay_denied' }));
    const decoded = JSON.parse(output);
    assert.equal(decoded.message.includes(key), false);
    assert.equal(decoded.code, 'relay_denied');
  }
  assert.equal(new Gateway({ key: '654321' }).redact('{"count":654321,"code":"relay_denied"}').includes('654321'), false);
  assert.equal(new Gateway({ key: 'synthetic-auth' }).redact('authorization=Bearer synthetic_bearer_marker').includes('synthetic_bearer_marker'), false);
});

test('known credentials spanning diagnostic token boundaries leave no trailing credential fragments', () => {
  for (const key of ['api_key=synthetic_fragment tail_marker', 'Bearer synthetic_fragment tail_marker', 'sk-synthetic_fragment tail_marker']) {
    const gateway = new Gateway({ key });
    for (const input of [`relay rejected ${key}`, JSON.stringify({ message: `relay rejected ${key}` })]) {
      const output = gateway.redact(input);
      assert.equal(output.includes('tail_marker'), false);
      assert.equal(output.includes('synthetic_fragment'), false);
    }
  }
});

for (const transport of ['http', 'stream']) test(`${transport} errors hide overlapping-label credentials before history, persistence and exports`, async t => {
  const dataDir = await temporary(t);
  const upstream = await fakeGateway(t, ({ res, chunk }) => {
    const error = { api_key: unknownCredential, code: 'relay_denied' };
    if (transport === 'http') {
      res.writeHead(401, { 'content-type': 'application/json', 'x-request-id': 'synthetic-denied' });
      res.end(JSON.stringify({ error }));
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      chunk({ error: { message: JSON.stringify(error) } });
      res.end();
    }
  });
  const service = await startTestServer({
    port: 0, dataDir, gatewayUrl: upstream.url, gatewayKey: 'key',
    gatewayConfigDir: join(dataDir, 'absent-synthetic-config'), bankSource: join(dataDir, 'absent-bank'),
    gifService: { async init() {}, async close() {}, async sweep() {} },
  });
  t.after(() => service.close());
  await service.ready;
  const page = await (await fetch(service.url)).text();
  const token = /name="pelican-token" content="([a-f0-9]+)"/.exec(page)[1];
  const headers = { 'x-pelican-token': token, 'content-type': 'application/json' };
  const response = await fetch(service.url + 'api/runs', {
    method: 'POST', headers,
    body: JSON.stringify({ kind: 'pelican', models: [{ id: 'fixture/one' }], prompt: 'synthetic failure', maxTokens: 128 }),
  });
  assert.equal(response.status, 201);
  const { runs: [created] } = await response.json();
  const get = async path => {
    const response = await fetch(service.url + 'api/' + path, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const failed = await waitFor(async () => {
    const value = await get('runs/' + created.id);
    return value.status === 'error' && value;
  });
  const disk = await readFile(join(dataDir, created.id, 'run.json'), 'utf8');
  const list = await get('runs');
  const normal = await get(`batches/${failed.batchId}/export`);
  const shared = await get(`batches/${failed.batchId}/export?shareMode=true`);
  for (const [name, value] of Object.entries({ detail: failed, disk, list, normal, shared })) {
    assert.equal(JSON.stringify(value).includes(unknownCredential), false, `${name} exposed an upstream credential`);
  }
  assert.match(failed.error, /relay_denied/);
  assert.equal(upstream.seen.requests.length, 1);
});
