import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Gateway, safeError } from '../lib/gateway.mjs';
import { RunStore } from '../lib/store.mjs';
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

test('sensitive JSON keys with literal or escaped surrounding whitespace are redacted in plain and prefixed diagnostics', () => {
  const gateway = new Gateway({ key: 'synthetic-gateway-passphrase' });
  for (const field of ['api_key ', ' access_token', 'client_secret\t', 'authorization\u00a0', '\tapi_key', '\naccess_token', '\rclient_secret\t']) {
    const json = JSON.stringify({ [field]: unknownCredential, code: 'relay_denied' });
    for (const input of [json, `Provider failed: ${json}`, JSON.stringify({ message: json })]) {
      const output = gateway.redact(input);
      assert.equal(output.includes(unknownCredential), false, field);
      assert.ok(output.includes(hidden), field);
      assert.ok(output.includes('relay_denied'), field);
      assert.equal(safeError(output).includes(unknownCredential), false, field);
    }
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

const diagnosticMarker = /syntheticBasic|syntheticBearer|syntheticTail|syntheticRefresh|syntheticSecret|syntheticPassword/;
const authDiagnostic = 'Authorization: Basic syntheticBasic+/==, Bearer syntheticBearer~+/syntheticTail==, refresh_token=syntheticRefresh';

test('complete authentication values are hidden while separate diagnostic fields remain readable', () => {
  for (const message of [authDiagnostic, 'Authorization=Bearer syntheticBearer/syntheticTail+=',
    JSON.stringify({ message: JSON.stringify({ refreshToken: 'syntheticRefresh' }) }),
    'Authorization: "[已隐藏凭据]" syntheticBasic+/==, [已隐藏凭据]/syntheticTail==',
    'Authorization: "[已隐藏凭据]" syntheticBasic+/==. code=relay_denied',
    'Authorization: "[已隐藏凭据]"+syntheticTail==',
  ]) {
    const once = safeError(JSON.stringify({ message, code: 'relay_denied' }));
    for (const result of [once, safeError(once)]) {
      assert.doesNotMatch(result, diagnosticMarker);
      assert.match(result, /relay_denied/);
      assert.ok(result.includes(hidden));
    }
  }
  assert.match(safeError('Authorization: Basic syntheticBasic+/== 401 relay_denied'), /401 relay_denied/);
  assert.equal(safeError('Basic plan limit, code=quota_exhausted'), 'Basic plan limit, code=quota_exhausted');
});

for (const transport of ['http', 'stream']) test(`${transport} errors hide credentials before history, persistence and exports`, async t => {
  const dataDir = await temporary(t);
  const upstream = await fakeGateway(t, ({ res, chunk }) => {
    const error = { api_key: unknownCredential, code: 'relay_denied', detail: authDiagnostic,
      nested: { refresh_token: 'syntheticRefresh', client_secret: 'syntheticSecret', password: 'syntheticPassword' } };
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
    assert.doesNotMatch(JSON.stringify(value), diagnosticMarker, `${name} exposed a credential fragment`);
    assert.match(JSON.stringify(value), /relay_denied/);
  }
  assert.match(failed.error, /relay_denied/);
  assert.equal(upstream.seen.requests.length, 1);
});

function legacyFingerprint() {
  const body = 'Authorization: Basic example_in_model_output';
  return {
    id: randomUUID(), batchId: randomUUID(), createdAt: new Date().toISOString(), kind: 'fingerprint', model: 'fixture/one', status: 'error',
    error: 'Authorization: "[已隐藏凭据]" syntheticBasic+/==, code=relay_denied',
    prompt: body, content: body, reasoning: body, html: body,
    challenges: Array.from({ length: 3 }, () => ({ prompt: body, expected_count: 1 })),
    samples: [
      { state: 'failed', text: body, raw_text: body, error: '[已隐藏凭据]/syntheticTail==', provenance: { routeError: 'refresh_token=syntheticRefresh' } },
      { state: 'failed', text: '', raw_text: '', error: 'relay quota exhausted' },
      { state: 'complete', text: '1', raw_text: '1', error: null },
    ],
  };
}

test('legacy errors are hidden on indexed reads, detail and exports without rewriting the original or model text', async t => {
  const dataDir = await temporary(t), record = legacyFingerprint();
  const path = join(dataDir, record.id, 'run.json'), original = JSON.stringify(record);
  await mkdir(join(dataDir, record.id));
  await writeFile(path, original);
  const upstream = await fakeGateway(t);
  const service = await startTestServer({
    port: 0, dataDir, gatewayUrl: upstream.url, gatewayKey: 'fixture-gateway',
    gatewayConfigDir: join(dataDir, 'absent-synthetic-config'), bankSource: join(dataDir, 'absent-bank'),
    gifService: { async init() {}, async close() {}, async sweep() {} },
  });
  t.after(() => service.close());
  await service.ready;
  const page = await (await fetch(service.url)).text();
  const headers = { 'x-pelican-token': /name="pelican-token" content="([a-f0-9]+)"/.exec(page)[1] };
  const get = async route => {
    const response = await fetch(service.url + 'api/' + route, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const list = JSON.stringify(await get('runs'));
  assert.doesNotMatch(list, diagnosticMarker);
  assert.match(list, /relay_denied/);
  const batch = `batches/${record.batchId}/export`;
  for (const run of [await get(`runs/${record.id}`), (await get(batch)).runs[0], (await get(batch + '?shareMode=true')).runs[0]]) {
    assert.doesNotMatch(JSON.stringify(run), diagnosticMarker);
    assert.match(run.error, /relay_denied/);
    for (const field of ['prompt', 'content', 'reasoning', 'html']) assert.equal(run[field], record[field]);
    assert.equal(run.samples[0].raw_text, record.samples[0].raw_text);
    assert.equal(run.samples[0].text, record.samples[0].text);
    assert.equal(run.samples[1].error, 'relay quota exhausted');
    assert.equal(run.samples[2].error, null);
  }
  assert.equal(await readFile(path, 'utf8'), original);
});

test('saving a fingerprint scrubs only diagnostics in the index, run.json and samples.json', async t => {
  const store = new RunStore(await temporary(t)), record = legacyFingerprint();
  await store.init();
  const saved = await store.save(record);
  for (const value of [saved, store.records.get(record.id), store.getSync(record.id), await store.get(record.id),
    await readFile(saved.files.metadata, 'utf8'), await readFile(saved.files.samples, 'utf8')]) {
    assert.doesNotMatch(JSON.stringify(value), diagnosticMarker);
  }
  assert.equal(saved.samples[0].raw_text, record.samples[0].raw_text);
  assert.match(saved.error, /relay_denied/);
  assert.match(record.error, diagnosticMarker);
});
