// RYP: opt-in verification only; writes isolated evidence and never changes the installed plugin.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { Gateway, buildGenerationRequest } from '../lib/gateway.mjs';
import { RunStore } from '../lib/store.mjs';
import { Runner } from '../lib/runner.mjs';
import { Favorites } from '../lib/favorites.mjs';
import { Scheduler } from '../lib/scheduler.mjs';
import { Settings } from '../lib/settings.mjs';
import { UsageLedger } from '../lib/usage-ledger.mjs';
import { QueuePolicy, DEFAULT_QUEUE } from '../lib/queue-policy.mjs';
import { requestDiagnosticReport } from '../lib/diagnostics.mjs';
import { resolveApi } from '../lib/api-protocol.mjs';
import { fingerprintGateway, referenceFixture } from '../tests/fingerprint-helpers.mjs';
import { startTestServer, waitFor, FIXTURE_HTML } from '../tests/helpers.mjs';

const mode = process.argv[2], root = resolve(import.meta.dirname, '..');
const output = join(root, '.test-data', 'protocol-workflow');
await mkdir(output, { recursive: true });
const runtime = { bun: globalThis.Bun?.version || null, node: process.versions.node, executable: process.execPath, source: root };
const save = async (name, value) => writeFile(join(output, name), JSON.stringify(value, null, 2) + '\n');
const clock = at => at.toISOString().slice(11, 16);
const minute = at => Math.floor(at / 60000) * 60000;
const cleanups = [], lifecycle = { after: task => cleanups.push(task) };
async function cleanup() { for (const task of cleanups.reverse()) await task(); cleanups.length = 0; }

async function upstream() {
  return fingerprintGateway(lifecycle, { bank: referenceFixture('2026-12-04T00:00:00Z', true), handler: async ({ req, payload, complete }) => {
    await new Promise(resolve => setTimeout(resolve, 20));
    const prompt = payload.messages?.[0]?.content || payload.input?.[0]?.content || '';
    complete(prompt.includes('不放回') ? '最终答案：21' : prompt.includes('animate') ? FIXTURE_HTML : undefined);
  } });
}

async function scheduleEnvironment(label) {
  const dir = await mkdtemp(join(output, label + '-')), remote = await upstream();
  const store = new RunStore(dir); await store.init();
  const settings = new Settings(dir, { capabilities: { queue: true, usage: true } }); await settings.init();
  const usage = new UsageLedger(dir); await usage.init();
  const queuePolicy = new QueuePolicy(() => settings.snapshot().queue || DEFAULT_QUEUE, { dir }); await queuePolicy.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: remote.url }), settings, usage, queuePolicy });
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  cleanups.push(async () => { await runner.close(); await favorites.close(); await settings.close(); });
  const errors = []; runner.subscribe(event => { if (event.type?.endsWith('error')) errors.push(event.type); });
  const targets = [];
  for (const api of ['chat', 'responses', 'messages']) targets.push(await favorites.save({ modelId: `fixture/${api}`, prompt: 'animate', maxTokens: 128 }));
  await favorites.settings({ enabled: true, concurrency: 3 });
  return { dir, remote, store, runner, favorites, targets, errors };
}

async function plans(env, times) {
  for (const favorite of env.targets) for (const kind of ['candy', 'pelican']) await env.favorites.savePlan({
    favoriteIds: [favorite.id], kinds: [kind], mode: 'times', times, days: [0, 1, 2, 3, 4, 5, 6], timeZone: 'UTC', enabled: true,
  });
}

function scheduleResult(env) {
  const runs = env.runner.list(), keys = runs.map(run => `${run.model}:${run.kind}:${run.scheduledAt}`);
  const paths = Object.fromEntries(['/v1/chat/completions', '/v1/responses', '/v1/messages'].map(path => [path, env.remote.seen.requests.filter(request => request.path === path).length]));
  assert.equal(new Set(keys).size, runs.length); assert.ok(runs.every(run => run.status === 'completed'));
  assert.equal(env.remote.seen.requests.length, runs.length); assert.equal(env.runner.queue.length, 0); assert.equal(env.runner.active.size, 0);
  assert.equal(env.errors.length, 0);
  return { requests: runs.length, duplicateSlots: runs.length - new Set(keys).size, completed: runs.filter(run => run.status === 'completed').length,
    peakConcurrency: env.remote.seen.peak, pending: env.runner.queue.length, active: env.runner.active.size, paths, errors: env.errors };
}

async function soak() {
  const accelerated = await scheduleEnvironment('accelerated'), started = performance.now(), start = minute(Date.now());
  const times = Array.from({ length: 24 }, (_, index) => clock(new Date(start + index * 60000)));
  await plans(accelerated, times);
  const scheduler = new Scheduler(accelerated.favorites, () => new Date(start - 60000)); cleanups.push(() => scheduler.close());
  for (let index = 0; index < 24; index++) {
    if (index === 12) for (const target of accelerated.targets) await accelerated.favorites.save({ id: target.id, modelId: target.modelId,
      generationApis: { candy: 'responses', pelican: 'messages' }, maxTokens: target.modelId.endsWith('/messages') ? 0 : 128 });
    const at = new Date(start + index * 60000);
    await scheduler.tick(at); await scheduler.tick(at);
    await waitFor(() => accelerated.runner.list().length === (index + 1) * 6 && accelerated.runner.list().every(run => run.status === 'completed') && accelerated.runner.active.size === 0, 15000);
  }
  const acceleratedReport = { elapsedMs: Math.round(performance.now() - started), slotsPerPlan: 24, tickCalls: 48, ...scheduleResult(accelerated) };
  assert.equal(acceleratedReport.requests, 144); await scheduler.close();
  const realtime = await scheduleEnvironment('realtime'), realStart = Date.now(), base = minute(realStart);
  await plans(realtime, [1, 2, 3].map(index => clock(new Date(base + index * 60000))));
  const realScheduler = new Scheduler(realtime.favorites); let ticks = 0;
  const tick = realScheduler.tick.bind(realScheduler); realScheduler.tick = at => { ticks++; return tick(at); };
  cleanups.push(() => realScheduler.close()); realScheduler.start();
  const memory = [process.memoryUsage().heapUsed];
  for (let index = 0; index < 125; index++) { await new Promise(resolve => setTimeout(resolve, 1000)); memory.push(process.memoryUsage().heapUsed); }
  await realScheduler.close();
  await waitFor(() => realtime.runner.list().every(run => run.status === 'completed') && realtime.runner.active.size === 0, 15000);
  const report = { runtime, accelerated: acceleratedReport, realtime: { elapsedMs: Date.now() - realStart, tickCalls: ticks,
    observedMinuteBoundaries: Math.floor(Date.now() / 60000) - Math.floor(realStart / 60000), ...scheduleResult(realtime), heapBytes: { first: memory[0], last: memory.at(-1), peak: Math.max(...memory) } } };
  assert.ok(report.realtime.requests >= 12); assert.ok(report.realtime.peakConcurrency <= 3);
  await cleanup(); report.cleanedUp = true;
  await save('runtime.json', report); console.log(JSON.stringify(report));
}

async function serve() {
  const remote = await upstream(), dir = await mkdtemp(join(output, 'browser-'));
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: remote.url, bankSource: remote.url + '/data/bundle.json' });
  cleanups.push(() => service.close()); await service.ready;
  const html = await (await fetch(service.url)).text(), token = /name="pelican-token" content="([a-f0-9]+)"/.exec(html)[1];
  const headers = { 'content-type': 'application/json', 'x-pelican-token': token, origin: 'null' };
  const api = async (path, body) => {
    const response = await fetch(service.url + path, { headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    const value = await response.json(); assert.ok(response.ok, value.error); return value;
  };
  const runs = [];
  for (const kind of ['pelican', 'candy']) {
    const result = await api('api/runs', { kind, models: [{ id: 'fixture/responses' }], api: 'auto', prompt: 'animate', maxTokens: 128 }); runs.push(...result.runs);
  }
  await waitFor(async () => (await api('api/runs')).runs.every(run => run.status === 'completed'), 15000);
  const { favorite } = await api('api/favorites/save', { modelId: 'fixture/messages', maxTokens: 0, generationApis: { candy: 'messages', pelican: 'responses' } });
  await api('api/schedules/save', { favoriteIds: [favorite.id], kinds: ['candy'], mode: 'times', times: ['09:00', '18:00'], days: [0, 1, 2, 3, 4, 5, 6], timeZone: 'Asia/Shanghai', enabled: false });
  const module = await fetch(service.url + 'lib/api-protocol.mjs'); assert.equal(module.status, 200);
  const report = { runtime, url: service.url, dir, publicModuleStatus: module.status, seededRuns: runs.length, automaticPlansEnabled: false };
  await save('browser-fixture.json', report); console.log(JSON.stringify(report));
  process.stdin.setEncoding('utf8');
  await new Promise(resolve => { process.stdin.on('data', data => { if (data.includes('stop')) resolve(); }); process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
}

async function live() {
  const gateway = new Gateway({ url: 'http://127.0.0.1:3425' }), models = await gateway.models();
  const history = join(homedir(), '.config', 'magpie', 'magpie-pelican-bench', 'runs');
  const candidates = [];
  for (const entry of await readdir(history, { withFileTypes: true })) if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)) {
    const path = join(history, entry.name, 'run.json'); try { candidates.push({ path, time: (await stat(path)).mtimeMs }); } catch { /* history is read only */ }
  }
  let target;
  for (const entry of candidates.sort((a, b) => b.time - a.time).slice(0, 40)) {
    const record = JSON.parse(await readFile(entry.path, 'utf8'));
    if (record.kind === 'pelican' && ['error', 'cancelled'].includes(record.status) && models.some(model => model.id === record.model)) { target = models.find(model => model.id === record.model); break; }
  }
  assert.ok(target, 'No unambiguous historical failed target in the current catalog');
  const controls = [models.find(model => model.id === 'nofx/gpt-6.2-sol'), models.find(model => model.id !== target.id && resolveApi('auto', model, 128).api === 'messages')].filter(Boolean);
  const cases = [...['responses', 'chat_completions', 'messages'].map(api => ({ label: 'historical-failed-target', model: target, api })),
    ...controls.filter((model, index, list) => list.findIndex(item => item.id === model.id) === index).map((model, index) => ({ label: `control-${index + 1}`, model, api: 'auto' }))];
  const report = { runtime, catalogSize: models.length, catalogApiCounts: Object.fromEntries(['responses', 'chat_completions', 'messages'].map(api => [api, models.filter(model => resolveApi('auto', model, 128).api === api).length])),
    headers: 'normal-plugin', timeoutMs: 45000, maxTokens: 128, cases: [] };
  for (const item of cases) {
    const selection = resolveApi(item.api, item.model, 128), started = performance.now();
    const run = { kind: 'pelican', api: selection.api, requestedApi: item.api, apiSelection: selection, status: 'running' };
    let outputChars = 0, reasoningChars = 0;
    try {
      const meta = await gateway.generate(buildGenerationRequest(gateway.url + '/v1', item.model, { api: selection.api, prompt: 'Reply exactly OK.', maxTokens: 128, effort: '' }), {
        signal: AbortSignal.timeout(45000), onDiagnostic: ({ requestId, ...facts }) => { run.requestDiagnostic = facts; if (requestId) run.requestId = requestId; },
        onChunk: ({ content = '', reasoning = '' }) => { outputChars += content.length; reasoningChars += reasoning.length; },
      });
      Object.assign(run, { status: meta.finishReason === 'length' ? 'truncated' : 'completed', finishReason: meta.finishReason });
    } catch (error) { Object.assign(run, { status: 'error', error: gateway.redact(error), upstreamStatus: error.upstreamStatus, failureKind: error.name === 'TimeoutError' ? 'timeout' : undefined }); }
    const result = { label: item.label, modelId: item.model.id, nativeEndpoints: item.model.nativeEndpoints, elapsedMs: Math.round(performance.now() - started), outputChars, reasoningChars,
      diagnostic: requestDiagnosticReport(run) };
    report.cases.push(result); await save('live.json', report); console.log(JSON.stringify(result));
  }
}

try {
  if (mode === 'soak') await soak();
  else if (mode === 'serve') await serve();
  else if (mode === 'live') await live();
  else throw new Error('Usage: <runtime> tools/verify-protocol-workflow.mjs soak|serve|live');
} finally { await cleanup(); }
