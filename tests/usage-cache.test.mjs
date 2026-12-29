import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeUsage, sumUsage, tokenUsage, usageBreakdown } from '../lib/usage.mjs';
import { UsageLedger } from '../lib/usage-ledger.mjs';
import { Gateway } from '../lib/gateway.mjs';
import { summary } from '../lib/result.mjs';
import { sampleFingerprint } from '../lib/fingerprint-sample.mjs';
import { temporary, fakeGateway, startTestServer, waitFor } from './helpers.mjs';
import { fingerprintGateway, numberReply } from './fingerprint-helpers.mjs';
import { Runner } from '../lib/runner.mjs';
import { RunStore } from '../lib/store.mjs';

const reported = { input_tokens: 8, output_tokens: 4, total_tokens: 12 };
for (const [api, frame] of [
  ['chat_completions', { choices: [{ delta: { refusal: 'declined' } }], usage: reported }],
  ['responses', { type: 'response.failed', response: { status: 'failed', error: { message: 'failed' }, usage: reported } }],
  ['messages', { type: 'error', error: { message: 'failed' }, usage: reported }],
  ['gemini', { candidates: [{ finishReason: 'SAFETY' }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 } }],
]) test(`${api} keeps usage reported by a failed final event without accepting the response`, async t => {
  const { dir, usage } = await ledger(t), store = new RunStore(dir); await store.init();
  const upstream = await fingerprintGateway(t, { handler({ res, chunk }) {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); chunk(frame); res.end();
  } });
  const runner = new Runner({ store, usage, gateway: new Gateway({ url: upstream.url }) });
  t.after(() => runner.close());
  const [run] = await runner.submit({ kind: 'candy', api, models: [{ id: 'fixture/chat' }] });
  await waitFor(() => runner.get(run.id).status === 'error' && !runner.busy(run.id));
  assert.equal(usage.summary().knownRequests, 1);
  assert.equal(usage.summary().tokens, 12);
  assert.equal(tokenUsage(runner.get(run.id)).total, 12);
});

for (const kind of ['candy', 'fingerprint']) test(`${kind} Messages text chunks do not queue repeated ledger writes`, async t => {
  const { dir, usage } = await ledger(t), store = new RunStore(dir); await store.init();
  const upstream = await fingerprintGateway(t, { handler({ res, chunk }) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk({ type: 'message_start', message: { usage: { input_tokens: 20, output_tokens: 0 } } });
    for (let index = 0; index < 32; index++) {
      chunk({ type: 'content_block_delta', delta: { type: 'text_delta', text: ' ' } });
    }
    chunk({ type: 'content_block_delta', delta: { type: 'text_delta', text: kind === 'candy' ? '最终答案：21' : numberReply() } });
    chunk({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 400 } });
    chunk({ type: 'message_stop' }); res.end();
  } });
  const bank = { load: async () => ({ meta: {}, detector: { analyze: () => ({ decision: 'scored' }) } }), close: async () => {} };
  const runner = new Runner({ store, usage, bank, gateway: new Gateway({ url: upstream.url }) });
  t.after(() => runner.close());
  const [run] = await runner.submit({ kind, api: 'messages', models: [{ id: 'fixture/messages' }] });
  await waitFor(() => !['queued', 'running'].includes(runner.runs.get(run.id).status) && !runner.busy(run.id), 15000);
  const requests = kind === 'candy' ? 1 : 3;
  assert.equal(runner.get(run.id).status, 'completed');
  assert.equal(usage.summary().knownRequests, requests);
  assert.equal(usage.summary().tokens, 420 * requests);
  assert.ok(usage.file.data.revision <= 6 * requests, `${usage.file.data.revision} ledger writes for ${requests} requests with only two usage updates each`);
});

const clock = () => Date.parse('2026-11-24T07:00:00Z');

test('a later input count resolves a temporary cache contradiction without hiding decreases', async context => {
  const { usage } = await ledger(context);
  const id = await issue(usage, { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 } });
  assert.equal(usage.summary().usageNeedsReview, 1);
  await usage.observe(id, { prompt_tokens: 25 }, 2);
  assert.equal(usage.summary().usageNeedsReview, 1);
  await usage.observe(id, { prompt_tokens: 100, prompt_cache_hit_tokens: 20 }, 3);
  const value = usage.summary();
  assert.equal(value.usageNeedsReview, 0);
  for (const group of [value, ...value.providers, ...value.accounts]) assert.equal(group.tokenDetails.cacheHitRate, .2);
  await usage.observe(id, { prompt_tokens: 100, prompt_cache_hit_tokens: 10 }, 4);
  await usage.observe(id, { prompt_tokens: 100, prompt_cache_hit_tokens: 21 }, 5);
  assert.equal(usage.summary().usageNeedsReview, 1);
  assert.equal(usage.summary().tokenDetails.cacheHitRate, null);
});

test('a burst of changing usage is durable at settlement without one disk commit per token', async t => {
  const { dir, usage } = await ledger(t);
  const first = await issue(usage, { input_tokens: 20, output_tokens: 0 });
  const second = await issue(usage, { total_tokens: 10 });
  const before = usage.file.data.revision, pending = [];
  for (let revision = 2; revision <= 101; revision++) {
    pending.push(usage.observe(first, { input_tokens: 20, output_tokens: revision }, revision));
    pending.push(usage.observe(second, { total_tokens: 10 + revision }, revision));
  }
  pending.push(usage.observe(first, { output_tokens: 2 }, 102));
  pending.push(usage.observe(second, { total_tokens: 9999 }, 99));
  await usage.complete(first);
  await usage.complete(second);
  await Promise.all(pending);
  const saved = JSON.parse(await readFile(join(dir, '.budgets/state.json'), 'utf8'));
  assert.ok(saved.entries[first].settledAt && saved.entries[second].settledAt);
  assert.equal(saved.entries[first].tokens, 121);
  assert.equal(saved.entries[second].tokens, 111);
  assert.equal(usage.summary().usageNeedsReview, 1);
  t.diagnostic(`${saved.revision - before} ledger commits including both settlements`);
  assert.ok(saved.revision - before <= 5, `${saved.revision - before} writes delayed settlement of two requests`);
});

test('a ledger capacity error for one observation does not discard a preceding update that fits', async t => {
  const { dir, usage } = await ledger(t);
  const first = await issue(usage), second = await issue(usage);
  const initial = await readFile(join(dir, '.budgets/state.json'));
  usage.file.maxBytes = initial.length + 60;
  const counts = { input_tokens: 20, output_tokens: 15 };
  const outcomes = await Promise.allSettled([usage.observe(first, counts, 1), usage.observe(second, counts, 1)]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].reason?.status, 413);
  const saved = JSON.parse(await readFile(join(dir, '.budgets/state.json'), 'utf8'));
  assert.equal(saved.entries[first].tokens, 35);
  assert.equal(saved.entries[second].tokens, null);
});

test('usage batches respect settlement order and close drains accepted observations only', async t => {
  const { dir, usage } = await ledger(t);
  const first = await issue(usage), second = await issue(usage);
  const accepted = [usage.observe(first, { total_tokens: 20 }, 1), usage.complete(first), usage.observe(second, { total_tokens: 40 }, 1)];
  const closing = usage.close();
  await assert.rejects(usage.observe(second, { total_tokens: 55 }, 2), /关闭/);
  await closing;
  await Promise.all(accepted);
  const previous = JSON.parse(await readFile(join(dir, '.budgets/state.previous.json'), 'utf8'));
  const saved = JSON.parse(await readFile(join(dir, '.budgets/state.json'), 'utf8'));
  assert.ok(previous.entries[first].settledAt);
  assert.equal(previous.entries[first].tokens, 20);
  assert.equal(previous.entries[second].tokens, null);
  assert.equal(saved.entries[second].tokens, 40);
});

async function ledger(t) {
  const dir = await temporary(t), usage = new UsageLedger(dir, { now: clock, timeZone: 'UTC' });
  await usage.init(); t.after(() => usage.close()); return { dir, usage };
}
async function issue(usage, reported, provider = 'fixture', accountId = 'a') {
  const input = { physicalRequestId: randomUUID(), runId: randomUUID(), provider, accountId };
  await usage.reserve(input); await usage.start(input.physicalRequestId); await usage.markStarted(input.physicalRequestId);
  if (reported) await usage.observe(input.physicalRequestId, reported, 1);
  return input.physicalRequestId;
}

for (const [label, usage, total] of [
  ['Chat Completions cache is a subset of prompt tokens', { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 100 } }, 1100],
  ['Responses cache is a subset of input tokens', { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 800 } }, 1100],
  ['native Messages cache reads and writes complete the input total', { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 600, cache_creation_input_tokens: 200 }, 1100],
  ['an explicit total remains authoritative with cache details', { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 600, cache_creation_input_tokens: 200, total_tokens: 1100 }, 1100],
  ['DeepSeek cache hits are included in prompt tokens', { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 }, 1100],
  ['invalid cache counts never become inferred input', { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: -1, cache_creation_input_tokens: '300' }, null],
]) {
  test(label, () => assert.equal(tokenUsage({ usage }).total, total));
}

test('sanitizing a malformed native cache count does not turn unknown total usage into a smaller total', () => {
  const usage = mergeUsage(null, { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: -1 });
  assert.equal(tokenUsage({ usage }).total, null);
});

test('cumulative usage ignores unbounded top-level and detail keys while preserving supported counters', () => {
  const unknown = 'unknown-' + 'u'.repeat(1024 * 1024);
  const input = { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10, [unknown]: 1,
    prompt_tokens_details: { cached_tokens: 0, audio_tokens: 2, cache_write_tokens: 3, [unknown]: 2 },
    completion_tokens_details: { reasoning_tokens: 0, accepted_prediction_tokens: 4, rejected_prediction_tokens: 5, [unknown]: 3 } };
  const original = JSON.stringify(input), first = mergeUsage(null, input);
  assert.equal(Object.hasOwn(first, unknown), false, 'Unknown top-level counters must be discarded');
  assert.deepEqual(first, { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10,
    prompt_tokens_details: { cached_tokens: 0, audio_tokens: 2, cache_write_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: 0, accepted_prediction_tokens: 4, rejected_prediction_tokens: 5 } });
  assert.equal(JSON.stringify(input), original, 'Sanitizing must not modify an upstream frame');
  let accumulated = first;
  for (let frame = 0; frame < 100; frame++) accumulated = mergeUsage(accumulated, {
    ['extension-' + frame]: frame, input_tokens_details: { ['extension-' + frame]: frame, cached_tokens: 7 }, output_tokens: 15,
  });
  assert.deepEqual(accumulated, { ...first, input_tokens_details: { cached_tokens: 7 }, output_tokens: 15 });
  assert.ok(Buffer.byteLength(JSON.stringify(accumulated)) < 1024, 'Retained metadata cannot grow with the number of frames');
});

test('usage normalization also removes unknown keys from a previous snapshot and preserves native cache semantics', () => {
  const unknown = 'legacy-' + 'x'.repeat(4096);
  const previous = { [unknown]: 2, input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0, [unknown]: 3 } };
  assert.deepEqual(mergeUsage(previous, null), { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 } });
  const next = mergeUsage(previous, { cache_read_input_tokens: -1, output_tokens: 4, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 20 });
  assert.equal(next.cache_read_input_tokens, 0); assert.equal(usageBreakdown(next).input, 25);
  assert.equal(usageBreakdown(next).total, 29); assert.equal(Object.hasOwn(next, unknown), false);
  assert.deepEqual(sumUsage([{ usage: { ...next, [unknown]: 9 } }]), next);
});

test('historical summary usage stays bounded without erasing explicit unknown aggregate counters', () => {
  const unknown = 'legacy-' + 'u'.repeat(256 * 1024), usage = { total_tokens: null, prompt_tokens: 10, completion_tokens: 0, [unknown]: 1,
    completion_tokens_details: { reasoning_tokens: null, accepted_prediction_tokens: 0, [unknown]: 2 } };
  const before = JSON.stringify(usage), value = summary({ kind: 'candy', status: 'completed', usage });
  assert.equal(Object.hasOwn(value.usage, unknown), false);
  assert.deepEqual(value.usage, { total_tokens: null, prompt_tokens: 10, completion_tokens: 0,
    completion_tokens_details: { reasoning_tokens: null, accepted_prediction_tokens: 0 } });
  assert.deepEqual(value.tokens, { reasoning: null, output: 0, total: 10, partial: [] });
  assert.equal(JSON.stringify(usage), before, 'The raw historical record is not mutated for display');
});

test('fingerprint aggregation retains unknown native cache fields in any sample order', () => {
  for (const field of ['cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const samples = [
      { usage: mergeUsage(null, { input_tokens: 10, output_tokens: 4, [field]: -1 }) },
      { usage: { input_tokens: 10, output_tokens: 4, [field]: 5, total_tokens: 19 } },
      { usage: { input_tokens: 10, output_tokens: 4, [field]: 5, total_tokens: 19 } },
    ];
    for (const ordered of [samples, [...samples].reverse()]) {
      const usage = sumUsage(ordered);
      assert.equal(usage[field], null); assert.equal(usageBreakdown(usage).input, null);
      assert.deepEqual(tokenUsage({ kind: 'fingerprint', samples: ordered }),
        { reasoning: null, output: 12, total: 38, partial: ['total'] });
    }
  }
});

test('native cache input from a start frame survives later output-only frames without being added twice', async t => {
  const { usage } = await ledger(t);
  let reported = mergeUsage(null, { input_tokens: 200, output_tokens: 0, cache_read_input_tokens: 600, cache_creation_input_tokens: 200 });
  const id = await issue(usage, reported);
  reported = mergeUsage(reported, { output_tokens: 100 }); await usage.observe(id, reported, 2);
  reported = mergeUsage(reported, { output_tokens: 150 }); await usage.observe(id, reported, 3);
  assert.equal(usage.summary().tokens, 1150); assert.equal(usage.summary().tokenDetails.cacheRead, 600);
  assert.equal(usage.summary().tokenDetails.input, 1000); assert.equal(usage.summary().tokenDetails.cacheHitRate, .6);
});

test('daily cache details use cumulative snapshots and weighted coverage, including reported zero', async t => {
  const { usage } = await ledger(t);
  const first = await issue(usage, { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } });
  await usage.observe(first, { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } }, 1);
  await usage.observe(first, { prompt_tokens: 2000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 1600 } }, 2);
  await usage.complete(first);
  await usage.complete(await issue(usage, { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 600, cache_creation_input_tokens: 200 }));
  await usage.complete(await issue(usage, { total_tokens: 10 }));
  await usage.complete(await issue(usage, { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1000 }));
  const value = usage.summary();
  assert.equal(value.knownRequests, 4); assert.equal(value.tokens, 4410);
  assert.equal(value.tokenDetails?.input, 4000); assert.equal(value.tokenDetails.output, 400);
  assert.equal(value.tokenDetails.cacheRead, 2200); assert.equal(value.tokenDetails.cacheWrite, 200);
  assert.equal(value.tokenDetails.inputRequests, 3); assert.equal(value.tokenDetails.cacheReadRequests, 3);
  assert.equal(value.tokenDetails.cacheCoverageRequests, 3); assert.equal(value.tokenDetails.cacheHitRate, .55);
  assert.deepEqual(value.providers[0].tokenDetails, value.tokenDetails);
  assert.deepEqual(value.accounts[0].tokenDetails, value.tokenDetails);
});

test('cache detail snapshots remain available after restarting the ledger', async t => {
  const { dir, usage } = await ledger(t), id = await issue(usage, { input_tokens: 1000, output_tokens: 200, input_tokens_details: { cached_tokens: 700 } });
  await usage.complete(id); const before = usage.summary(); await usage.close();
  const restored = new UsageLedger(dir, { now: clock, timeZone: 'UTC' }); await restored.init(); t.after(() => restored.close());
  assert.equal(restored.recoveryError, ''); assert.equal(restored.summary().tokenDetails?.cacheRead, 700);
  assert.deepEqual(restored.summary(), before);
});

test('legacy totals stay readable without inventing cache details or rewriting settled entries', async t => {
  const { dir, usage } = await ledger(t), id = await issue(usage, { total_tokens: 30 }); await usage.complete(id); await usage.close();
  const path = join(dir, '.budgets/state.json'), stored = JSON.parse(await readFile(path, 'utf8'));
  for (const name of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) delete stored.entries[id][name];
  await writeFile(path, JSON.stringify(stored)); const before = await readFile(path);
  const restored = new UsageLedger(dir, { now: clock, timeZone: 'UTC' }); await restored.init(); t.after(() => restored.close());
  assert.equal(restored.recoveryError, ''); assert.equal(restored.summary().tokens, 30);
  assert.equal(restored.summary().tokenDetails?.cacheRead, null); assert.equal(restored.summary().tokenDetails.cacheHitRate, null);
  assert.equal(restored.summary().tokenDetails.cacheCoverageRequests, 0); assert.deepEqual(await readFile(path), before);
});

test('a decreasing cache snapshot preserves the observed count and flags it for review', async t => {
  const { usage } = await ledger(t), id = await issue(usage, { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } });
  await usage.observe(id, { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 600 } }, 2);
  assert.equal(usage.summary().tokenDetails?.cacheRead, 800); assert.equal(usage.summary().usageNeedsReview, 1);
});

test('cache counts greater than input are excluded from the hit rate rather than clamped', async t => {
  const { usage } = await ledger(t); await issue(usage, { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 20 } });
  assert.equal(usage.summary().tokens, 12); assert.equal(usage.summary().tokenDetails?.cacheRead, 20);
  assert.equal(usage.summary().tokenDetails.cacheHitRate, null); assert.equal(usage.summary().usageNeedsReview, 1);
});

test('impossible totals keep reported tokens but never inflate cache coverage, even after restart and archival', async t => {
  const { dir, usage } = await ledger(t);
  for (const [input, output, total, cache] of [[100, 20, 1, 90], [100, 20, 120, 60]]) {
    await usage.complete(await issue(usage, { input_tokens: input, output_tokens: output, total_tokens: total, prompt_cache_hit_tokens: cache }));
  }
  const before = usage.summary();
  assert.equal(before.usageNeedsReview, 1);
  assert.equal(before.tokens, 121);
  for (const group of [before, before.providers[0], before.accounts[0]]) {
    assert.equal(group.tokenDetails.cacheCoverageRequests, 1);
    assert.equal(group.tokenDetails.cacheHitRate, .6);
  }
  await usage.close();
  const restored = new UsageLedger(dir, { now: clock, timeZone: 'UTC' }); await restored.init(); t.after(() => restored.close());
  assert.deepEqual(restored.summary(), before);
  restored.now = () => clock() + 4 * 86400000;
  await issue(restored);
  assert.equal(restored.file.data.archive.usageNeedsReview, 1);
  assert.equal(restored.file.data.archive.tokens, 121);
});

test('a later total can complete a split usage report, and unavailable fields remain unknown', async t => {
  const { usage } = await ledger(t);
  const id = await issue(usage, { output_tokens: 40, total_tokens: 10 });
  assert.equal(usage.summary().usageNeedsReview, 1);
  await usage.observe(id, { input_tokens: 20, total_tokens: 60, prompt_cache_hit_tokens: 10 }, 2);
  await usage.complete(id);
  await issue(usage, { input_tokens: 20, prompt_cache_hit_tokens: 10 });
  assert.equal(usage.summary().usageNeedsReview, 0);
  assert.equal(usage.summary().tokenDetails.cacheHitRate, .5);
  assert.equal(usage.summary().unknownUsage, 1);
});

test('negative stored Token details pause writes without replacing the original ledger', async t => {
  const { dir, usage } = await ledger(t), id = await issue(usage, { total_tokens: 30 }); await usage.complete(id); await usage.close();
  const path = join(dir, '.budgets/state.json'), stored = JSON.parse(await readFile(path, 'utf8')); stored.entries[id].cacheReadTokens = -1;
  await writeFile(path, JSON.stringify(stored)); const before = await readFile(path);
  const restored = new UsageLedger(dir, { now: clock, timeZone: 'UTC' }); await restored.init(); t.after(() => restored.close());
  assert.match(restored.recoveryError, /用量/); assert.deepEqual(await readFile(path), before);
});

test('native Messages fingerprint sampling retains the cache-inclusive derived total', async t => {
  const upstream = await fingerprintGateway(t, { models: ['one'], handler: ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: numberReply(300) }], stop_reason: 'end_turn',
      usage: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 600, cache_creation_input_tokens: 200 } }));
  } });
  const value = await sampleFingerprint(new Gateway({ url: upstream.url }), { model: 'fixture/one', api: 'messages', maxTokens: 2000, strict: true }, { prompt: 'numbers', expected_count: 300 });
  assert.equal(value.state, 'complete'); assert.equal(value.usage.total_tokens, 1100);
});

test('the daily usage API delivers cached Token details for an actual isolated generation', async t => {
  const dir = await temporary(t), upstream = await fakeGateway(t, ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk({ choices: [{ delta: { content: '最终答案：21' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 800 } } });
    res.end('data: [DONE]\n\n');
  });
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  await service.ready;
  const page = await (await fetch(service.url)).text(), headers = { 'content-type': 'application/json', 'x-pelican-token': page.match(/name="pelican-token" content="([^"]+)"/)[1] };
  const create = await fetch(service.url + 'api/runs', { method: 'POST', headers, body: JSON.stringify({ kind: 'candy', models: [{ id: 'fixture/one' }], concurrency: 1 }) });
  assert.equal(create.status, 201); const id = (await create.json()).runs[0].id;
  await waitFor(async () => (await (await fetch(service.url + 'api/runs/' + id, { headers })).json()).status === 'completed');
  await waitFor(async () => (await (await fetch(service.url + 'api/usage', { headers })).json()).tokens === 1100);
  const value = await (await fetch(service.url + 'api/usage', { headers })).json();
  assert.equal(value.tokenDetails?.cacheRead, 800);
  assert.equal(value.tokens, 1100); assert.equal(value.tokenDetails.input, 1000); assert.equal(value.tokenDetails.output, 100);
  assert.equal(value.tokenDetails.cacheHitRate, .8); assert.equal(value.tokenDetails.cacheCoverageRequests, 1);
});

test('unknown streamed usage fields never reach persisted runs or lightweight history summaries', async t => {
  const dir = await temporary(t), unknown = 'frame-' + 'u'.repeat(1024 * 1024);
  const upstream = await fakeGateway(t, ({ res, chunk }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk({ choices: [{ delta: { content: '最终答案：21' } }] });
    for (let index = 0; index < 5; index++) chunk({ usage: { [unknown + index]: index,
      output_tokens_details: { [unknown + index]: index, reasoning_tokens: 0 } } });
    chunk({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } });
    res.end('data: [DONE]\n\n');
  });
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  const page = await (await fetch(service.url)).text(), headers = { 'content-type': 'application/json', 'x-pelican-token': page.match(/name="pelican-token" content="([^"]+)"/)[1] };
  const created = await fetch(service.url + 'api/runs', { method: 'POST', headers, body: JSON.stringify({ kind: 'candy', models: [{ id: 'fixture/one' }] }) });
  assert.equal(created.status, 201); const id = (await created.json()).runs[0].id;
  await waitFor(async () => (await (await fetch(service.url + 'api/runs/' + id, { headers })).json()).status === 'completed');
  const stored = await readFile(join(dir, id, 'run.json'), 'utf8'), record = JSON.parse(stored);
  assert.equal(record.content, '最终答案：21');
  assert.ok(Buffer.byteLength(JSON.stringify(record.usage)) < 4096, 'Unknown streaming fields must not accumulate in usage');
  assert.deepEqual(record.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15, output_tokens_details: { reasoning_tokens: 0 } });
  assert.ok(Buffer.byteLength(stored) < 16384, 'Metadata stays bounded independently of streamed unknown usage');
  const listed = await (await fetch(service.url + 'api/runs', { headers })).json();
  assert.deepEqual(listed.runs[0].usage, record.usage); assert.ok(Buffer.byteLength(JSON.stringify(listed)) < 16384);
});
