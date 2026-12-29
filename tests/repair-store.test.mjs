import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RunStore } from "../lib/store.mjs";
import { failureInfo } from "../lib/diagnostics.mjs";
import { summary } from "../lib/result.mjs";
import { temporary, fakeGateway, startTestServer } from "./helpers.mjs";

test('invalid UTF-8 in small and large active records is never repaired over original bytes', async context => {
  const dir = await temporary(context), store = new RunStore(dir), originals = new Map();
  const healthy = { id: randomUUID(), createdAt: new Date().toISOString(), status: 'completed', content: '中文\uFFFD' };
  await mkdir(join(dir, healthy.id));
  const path = join(dir, healthy.id, 'run.json');
  await writeFile(path, JSON.stringify(healthy));
  for (const size of [0, 256 * 1024]) {
    const id = randomUUID(), file = join(dir, id, 'run.json');
    const bytes = Buffer.from(JSON.stringify({ ...healthy, id, status: 'running', content: 'UNIQUE_BODY' + 'x'.repeat(size) }));
    bytes[bytes.indexOf('UNIQUE_BODY')] = 0xff;
    originals.set(file, bytes);
    await mkdir(join(dir, id));
    await writeFile(file, bytes);
  }
  assert.deepEqual(await store.init(), { interrupted: 0, unreadable: 2 });
  for (const [file, bytes] of originals) assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(store.list().map(run => run.id), [healthy.id]);
  assert.equal((await store.get(healthy.id)).content, healthy.content);
  assert.equal(store.getSync(healthy.id).content, healthy.content);
  const damaged = await readFile(path);
  damaged[damaged.indexOf('中文')] = 0xff;
  await writeFile(path, damaged);
  await assert.rejects(store.get(healthy.id), error => error.status === 502);
  assert.throws(() => store.getSync(healthy.id), error => error.status === 502);
  assert.deepEqual(await readFile(path), damaged);
});

test("A100-002: malformed optional samples are isolated without breaking healthy list, bootstrap or detail", async t => {
  const dir = await temporary(t), healthy = { id: randomUUID(), status: "completed", createdAt: new Date().toISOString(), kind: "candy", content: "最终答案：21" };
  const records = [healthy, ...[{ damaged: true }, [null], ["bad"], [{ error: {} }]].map(samples => ({ ...healthy, id: randomUUID(), samples }))];
  for (const run of records) { await mkdir(join(dir, run.id)); await writeFile(join(dir, run.id, "run.json"), JSON.stringify(run)); }
  const store = new RunStore(dir), recovery = await store.init();
  assert.equal(recovery.unreadable, 4);
  assert.deepEqual(store.list().map(run => run.id), [healthy.id]);
  for (const run of records) assert.deepEqual(JSON.parse(await readFile(join(dir, run.id, "run.json"), "utf8")), run);
  const upstream = await fakeGateway(t), service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  const token = (await (await fetch(service.url)).text()).match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  for (const path of ["api/runs", "api/bootstrap", "api/runs/" + healthy.id]) {
    const response = await fetch(service.url + path, { headers: { "x-pelican-token": token } });
    assert.equal(response.status, 200, path);
    const data = await response.json();
    if (data.runs) assert.deepEqual(data.runs.map(run => run.id), [healthy.id]);
    else assert.equal(data.id, healthy.id);
  }
  assert.equal(upstream.seen.requests.length, 0);
});

test("owned service startup reclaims only old, exact RunStore scratch files", async t => {
  const dir = await temporary(t), id = randomUUID(), store = new RunStore(dir); await store.init();
  const at = new Date().toISOString();
  await store.save({ id, kind: "candy", status: "completed", createdAt: at, finishedAt: at, content: "retained", reasoning: "", html: "" });
  const favoritesDir = join(dir, ".favorites"); await mkdir(favoritesDir);
  const staleRun = `run.json.${randomUUID()}.tmp`, staleFavorites = `state.json.${randomUUID()}.tmp`;
  const recent = `response.txt.${randomUUID()}.tmp`, unknown = "run.json.unknown.tmp", directory = `run.json.${randomUUID()}.tmp`, linked = `response.txt.${randomUUID()}.tmp`;
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await writeFile(join(dir, id, staleRun), "interrupted metadata"); await writeFile(join(favoritesDir, staleFavorites), "interrupted migration");
  await writeFile(join(dir, id, recent), "recent output"); await writeFile(join(dir, id, unknown), "unknown output");
  await mkdir(join(dir, id, directory)); await link(join(dir, id, "response.txt"), join(dir, id, linked));
  for (const path of [join(dir, id, staleRun), join(favoritesDir, staleFavorites), join(dir, id, unknown), join(dir, id, linked)]) await utimes(path, old, old);

  const unowned = new RunStore(dir); await unowned.init();
  assert.ok((await readdir(join(dir, id))).includes(staleRun), "unowned store initialization cannot reclaim scratch files");
  const upstream = await fakeGateway(t), service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  assert.ok(!(await readdir(join(dir, id))).includes(staleRun));
  assert.ok((await readdir(favoritesDir)).includes(staleFavorites), "missing favorites state preserves migration scratch");
  for (const name of [recent, unknown, directory, linked, "run.json", "response.txt"]) assert.ok((await readdir(join(dir, id))).includes(name), `Preserved ${name}`);
  assert.equal(upstream.seen.requests.length, 0);
});

test("A100-002: diagnostics tolerate damaged samples and retain errors from valid samples", () => {
  for (const samples of [{ damaged: true }, [null], ["bad"]]) assert.equal(failureInfo({ status: "error", error: "HTTP 429", samples }).code, "rate-limit");
  assert.equal(failureInfo({ status: "error", samples: [null, { error: "ECONNRESET" }] }).code, "connection");
});

for (const active of [true, false]) test(`startup repair write failure keeps ${active ? "interrupted" : "legacy completed"} history readable`, async t => {
  const dir = await temporary(t), id = randomUUID(), path = join(dir, id, "run.json");
  const run = { id, kind: "pelican", status: active ? "running" : "completed", createdAt: new Date().toISOString(),
    content: "retained output", html: "<body>retained animation</body>" };
  await mkdir(join(dir, id)); const bytes = JSON.stringify(run); await writeFile(path, bytes);
  const store = new RunStore(dir);
  store.atomic = async () => { throw Object.assign(new Error("private failure path"), { code: "ENOSPC" }); };
  const recovery = await store.init();
  assert.equal(recovery.unreadable, 0); assert.equal(recovery.repairWarnings, 1);
  assert.equal(store.list().length, 1); assert.equal(store.list()[0].status, active ? "interrupted" : "completed");
  const detail = await store.get(id);
  assert.equal(detail.status, active ? "interrupted" : "completed"); assert.equal(detail.content, "retained output");
  assert.ok(detail.recoveryWarning); assert.ok(!detail.recoveryWarning.includes("private failure path"));
  if (!active) assert.match(detail.previewKey, /^[a-f0-9]{64}$/);
  assert.deepEqual(store.getSync(id), detail); assert.equal(await readFile(path, "utf8"), bytes);
  const recovered = new RunStore(dir); await recovered.init();
  assert.equal((await recovered.get(id)).status, active ? "interrupted" : "completed");
  assert.ok(recovered.sizes.get(id) >= Buffer.byteLength(await readFile(path, "utf8")), "Export and retention budgets include the repaired file's formatted metadata");
});

test('optional fingerprint thought counters cannot coerce strings, throw or corrupt aggregate counts', () => {
  for (const value of [{ toString: null }, ['12'], '12', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, undefined]) {
    const run = { kind: 'fingerprint', samples: [{ state: 'complete', raw_text: '1,2', reasoningChars: value },
      { state: 'complete', raw_text: '3,4', reasoningChars: 4 }, { state: 'complete', raw_text: '5,6', reasoningChars: 0 }] };
    assert.equal(summary(run).reasoningChars, 4, 'Only nonnegative safe integer counts may contribute');
    assert.equal(summary(run).contentChars, 9);
  }
  assert.equal(summary({ kind: 'fingerprint', samples: [{ state: 'complete', reasoningChars: 0 }, { state: 'complete', reasoningChars: 5 }] }).reasoningChars, 5);
  assert.equal(summary({ kind: 'fingerprint', samples: [{ state: 'complete', reasoningChars: Number.MAX_SAFE_INTEGER }, { state: 'complete', reasoningChars: 0 }] }).reasoningChars, Number.MAX_SAFE_INTEGER);
  assert.equal(summary({ kind: 'fingerprint', samples: [{ state: 'complete', reasoningChars: Number.MAX_SAFE_INTEGER }, { state: 'complete', reasoningChars: 1 }] }).reasoningChars, null, 'An unrepresentable aggregate remains unknown rather than displaying a rounded count');
});

test('malformed optional fingerprint thought counts remain visible after restart and HTTP detail preserves original records', async t => {
  const dir = await temporary(t), base = { kind: 'fingerprint', status: 'completed', createdAt: new Date().toISOString(), model: 'fixture/one',
    challenges: Array.from({ length: 3 }, () => ({ prompt: 'synthetic', expected_count: 3 })),
    samples: Array.from({ length: 3 }, () => ({ state: 'complete', raw_text: '1,2,3', text: '1,2,3', count: 3, expected_count: 3, reasoningChars: 2 })) };
  const originals = [];
  for (const value of [0, { toString: null }, 'not-a-count']) {
    const run = { ...structuredClone(base), id: randomUUID() }; run.samples[0].reasoningChars = value;
    const path = join(dir, run.id, 'run.json'), bytes = JSON.stringify(run); await mkdir(join(dir, run.id)); await writeFile(path, bytes);
    originals.push({ run, path, bytes });
  }
  const store = new RunStore(dir), recovery = await store.init();
  assert.equal(recovery.unreadable, 0); assert.equal(store.list().length, 3);
  for (const { run } of originals) {
    assert.equal(store.list().find(item => item.id === run.id).reasoningChars, 4);
    assert.deepEqual((await store.get(run.id)).samples, run.samples, 'Detail preserves optional raw metadata rather than rewriting the record');
  }
  const upstream = await fakeGateway(t), service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  const token = (await (await fetch(service.url)).text()).match(/name="pelican-token" content="([a-f0-9]+)"/)[1], headers = { 'x-pelican-token': token };
  const list = await fetch(service.url + 'api/runs', { headers }); assert.equal(list.status, 200); assert.equal((await list.json()).runs.length, 3);
  for (const { run, path, bytes } of originals) {
    const response = await fetch(service.url + 'api/runs/' + run.id, { headers }); assert.equal(response.status, 200);
    const detail = await response.json(); assert.equal(detail.reasoningChars, 4); assert.deepEqual(detail.samples, run.samples);
    assert.equal(await readFile(path, 'utf8'), bytes, 'Read/recovery must not change the original saved answer');
  }
  assert.equal(upstream.seen.requests.length, 0);
});

test('legacy run and fingerprint usage are bounded on recovery and HTTP reads without changing source bytes', async t => {
  const dir = await temporary(t), unknown = 'legacy-' + 'u'.repeat(256 * 1024);
  const usage = { prompt_tokens: 10, completion_tokens: 0, total_tokens: null, [unknown]: 1,
    completion_tokens_details: { reasoning_tokens: null, accepted_prediction_tokens: 0, [unknown]: 2 } };
  const sampleUsage = { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, [unknown]: 3,
    output_tokens_details: { reasoning_tokens: null, [unknown]: 4 } };
  const safeUsage = { prompt_tokens: 10, completion_tokens: 0, total_tokens: null, completion_tokens_details: { reasoning_tokens: null, accepted_prediction_tokens: 0 } };
  const safeSampleUsage = { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens_details: { reasoning_tokens: null } };
  const records = ['candy', 'fingerprint'].map(kind => ({ id: randomUUID(), kind, model: 'fixture/one', status: 'completed', createdAt: new Date().toISOString(), content: 'retained answer', usage,
    ...(kind === 'fingerprint' ? { samples: Array.from({ length: 3 }, () => ({ raw_text: '1,2,3', text: '1,2,3', state: 'complete', count: 3, expected_count: 3, usage: sampleUsage })),
      challenges: Array.from({ length: 3 }, () => ({ prompt: 'synthetic', expected_count: 3 })) } : {}) }));
  const originals = [];
  for (const run of records) { const path = join(dir, run.id, 'run.json'), bytes = JSON.stringify(run); await mkdir(join(dir, run.id)); await writeFile(path, bytes); originals.push({ path, bytes }); }
  const store = new RunStore(dir), recovery = await store.init(); assert.equal(recovery.unreadable, 0);
  for (const run of records) {
    const listed = store.list().find(item => item.id === run.id), detail = await store.get(run.id);
    assert.equal(Object.hasOwn(listed.usage, unknown), false); assert.deepEqual(listed.usage, safeUsage);
    assert.deepEqual(detail.usage, safeUsage); assert.deepEqual(store.getSync(run.id).usage, safeUsage); assert.equal(detail.content, run.content);
    for (const sample of detail.samples || []) { assert.deepEqual(sample.usage, safeSampleUsage); assert.equal(sample.raw_text, '1,2,3'); }
    assert.ok(Buffer.byteLength(JSON.stringify(listed)) < 16384); assert.ok(Buffer.byteLength(JSON.stringify(detail)) < 16384);
  }
  const upstream = await fakeGateway(t), service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  const page = await (await fetch(service.url)).text(), headers = { 'x-pelican-token': page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1] };
  for (const path of ['api/runs', ...records.map(run => 'api/runs/' + run.id)]) {
    const response = await fetch(service.url + path, { headers }); assert.equal(response.status, 200);
    const text = await response.text(); assert.ok(Buffer.byteLength(text) < 32768); assert.equal(text.includes(unknown), false);
    const value = JSON.parse(text); if (value.samples) for (const sample of value.samples) assert.deepEqual(sample.usage, safeSampleUsage);
  }
  for (const { path, bytes } of originals) assert.equal(await readFile(path, 'utf8'), bytes, 'Read normalization is not an on-disk migration');
  assert.equal(upstream.seen.requests.length, 0);
});

test('saving a directly supplied run bounds top-level and sample usage before returning and persisting it', async t => {
  const dir = await temporary(t), store = new RunStore(dir); await store.init();
  const unknown = 'injected-' + 'x'.repeat(256 * 1024), usage = { total_tokens: null, completion_tokens: 0, [unknown]: 1,
    completion_tokens_details: { reasoning_tokens: null, [unknown]: 2 } };
  const run = { id: randomUUID(), kind: 'fingerprint', model: 'fixture/one', status: 'completed', createdAt: new Date().toISOString(), usage,
    challenges: Array.from({ length: 3 }, () => ({ prompt: 'synthetic', expected_count: 3 })),
    samples: Array.from({ length: 3 }, () => ({ raw_text: '1,2,3', text: '1,2,3', state: 'complete', usage })) };
  const original = JSON.stringify(run), saved = await store.save(run), safe = { total_tokens: null, completion_tokens: 0, completion_tokens_details: { reasoning_tokens: null } };
  assert.equal(Object.hasOwn(saved.usage, unknown), false); assert.deepEqual(saved.usage, safe);
  for (const sample of saved.samples) assert.deepEqual(sample.usage, safe);
  for (const name of ['run.json', 'samples.json']) { const bytes = await readFile(join(dir, run.id, name), 'utf8'); assert.equal(bytes.includes(unknown), false); assert.ok(Buffer.byteLength(bytes) < 16384); }
  assert.equal(JSON.stringify(run), original, 'The caller object retains its raw input');
});
