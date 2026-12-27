import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { previous: { type: 'string' }, candidate: { type: 'string' }, output: { type: 'string' } } });
assert.ok(values.previous && values.candidate && values.output, 'Pass --previous, --candidate and --output');
const load = (directory, file) => import(pathToFileURL(resolve(directory, file)).href);
const previous = await load(values.previous, 'tests/helpers.mjs');
const candidate = await load(values.candidate, 'tests/helpers.mjs');
const version = async dir => JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8')).version;
const previousVersion = await version(values.previous), candidateVersion = await version(values.candidate);
assert.notEqual(previousVersion, candidateVersion);
const { planRequests } = await load(values.candidate, 'lib/request-plan.mjs');
const root = await mkdtemp(join(resolve(values.output), 'upgrade-'));
const before = join(root, 'before'), after = join(root, 'after'), restored = join(root, 'restored');
const modelId = 'fixture/one', note = '保留的旧备注';
const cleanups = [], gateway = await candidate.fakeGateway({ after: cleanup => cleanups.push(cleanup) });
const report = [];
const readAnnotations = async (directory, file = 'state.json') =>
  JSON.parse(await readFile(join(directory, 'runs', '.annotations', file), 'utf8'));

async function withService(build, directory, action) {
  const service = await build.startTestServer({ port: 0, dataDir: join(directory, 'runs'), gatewayConfigDir: directory,
    gatewayUrl: gateway.url, gatewayKey: 'fixture', bankSource: gateway.url + '/data/' });
  try {
    await service.ready;
    const page = await (await fetch(service.url)).text();
    const headers = { 'content-type': 'application/json', 'x-pelican-token': page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1] };
    async function call(path, body) {
      const response = await fetch(service.url + 'api/' + path, { headers, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
      const result = await response.json();
      assert.ok(response.ok, `${path} ${response.status} ${result.error || ''}`);
      return result;
    }
    const boot = await call('bootstrap');
    assert.equal(boot.version, build === previous ? previousVersion : candidateVersion);
    return await action(call, boot);
  } finally { await service.close(); }
}

async function completed(call, count) {
  return candidate.waitFor(async () => {
    const { runs } = await call('runs');
    return runs.length === count && runs.every(run => run.status === 'completed') && runs;
  }, 10000);
}

async function inspect(call, phase, runId, count, sends) {
  const runs = await completed(call, count);
  const { settings } = await call('settings');
  const { favorites, plans } = await call('favorites');
  const { annotation, html } = await call('runs/' + runId);
  const { payload, digest } = await call('config/export', { shareMode: false });
  const { knownRequests, tokens } = await call('usage');
  assert.equal(settings.manual.candy.concurrency, 3);
  assert.equal(settings.presets[0].name, '旧方案');
  assert.equal(favorites.length, 1);
  assert.equal(favorites[0].modelId, modelId);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].enabled, false);
  assert.deepEqual(plans[0].favoriteIds, [favorites[0].id]);
  assert.equal(annotation.annotation.note, note);
  assert.equal(annotation.annotation.protected, true);
  assert.match(html, /id="bird"/);
  assert.equal(knownRequests, count);
  assert.equal(tokens, 160 * count);
  assert.equal(gateway.seen.requests.length, sends);
  report.push({ phase, records: runs.length, knownRequests, tokens, totalGatewayRequests: sends, scheduleEnabled: plans[0].enabled,
    annotationRevision: annotation.revision, runRevision: annotation.runRevision });
  return { payload, digest, annotation, favoriteId: favorites[0].id, planId: plans[0].id, html };
}

try {
  const { runId, baseline } = await withService(previous, before, async call => {
    await call('settings/save', { expectedRevision: 0, patch: { manual: { candy: { concurrency: 3 } },
      presetUpsert: { name: '旧方案', kind: 'candy', parameters: { maxTokens: 512 } } } });
    const { favorite } = await call('favorites/save', { modelId });
    await call('schedules/save', { favoriteIds: [favorite.id], kinds: ['candy'], mode: 'times', times: ['09:00'], days: [1, 2], enabled: false });
    await call('runs', { kind: 'pelican', models: [{ id: modelId }], prompt: 'Synthetic animation' });
    const [{ id }] = await completed(call, 1);
    await call('runs/annotations', { runId: id, expectedRunRevision: 0, note, protected: true });
    return { runId: id, baseline: await inspect(call, previousVersion, id, 1, 1) };
  });
  const original = await readAnnotations(before);
  assert.ok([2, 4].includes(original.schema));
  assert.equal(original.revision, baseline.annotation.revision);
  const migrated = original.schema === 2 ? { ...original, schema: 4, revision: original.revision + 1, pendingDeletes: {} } : original;
  const upgraded = { ...baseline, annotation: { ...baseline.annotation, revision: migrated.revision } };
  await cp(before, after, { recursive: true });
  const input = await withService(candidate, after, async (call, boot) => {
    assert.deepEqual(await readAnnotations(after), migrated);
    if (original.schema === 2) assert.deepEqual(await readAnnotations(after, 'state.previous.json'), original);
    assert.deepEqual(await inspect(call, 'upgrade', runId, 1, 1), upgraded);
    assert.equal(boot.requestPlanVersion, 1);
    // This fixture only provides a gateway. A simulated client would require a direct route.
    const params = { kind: 'pelican', targets: [{ modelId }], clientMode: 'standard', compareStandard: false, prompt: boot.defaultPrompt };
    const { planDigest, error, groups } = planRequests(params, boot.models);
    assert.equal(error, '');
    assert.deepEqual(groups.map(group => [group.route, group.client, group.runs]), [['gateway', 'standard', 1]]);
    assert.match(planRequests({ ...params, clientMode: 'match' }, boot.models).error, /没有可用的客户端模拟/);
    const input = { ...params, planDigest, operationId: randomUUID() };
    await call('runs/planned', input);
    assert.deepEqual(await inspect(call, 'new request', runId, 2, 2), upgraded);
    return input;
  });
  await withService(candidate, after, async call => {
    const status = await call('runs/planned/status', { operationId: input.operationId });
    const replay = await call('runs/planned', input);
    assert.equal(status.runs[0].id, replay.runs[0].id);
    assert.notEqual(status.runs[0].id, runId);
    assert.deepEqual(await inspect(call, 'restart and replay', runId, 2, 2), upgraded);
  });
  assert.deepEqual(await readAnnotations(after), migrated);
  await cp(before, restored, { recursive: true });
  await withService(previous, restored, async call => {
    assert.deepEqual(await inspect(call, 'rollback', runId, 1, 2), baseline);
  });
  assert.deepEqual(await readAnnotations(restored), original);
  await writeFile(join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(root, report);
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}
