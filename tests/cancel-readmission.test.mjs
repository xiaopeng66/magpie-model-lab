import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { enhancementSetup } from './enhancement-helpers.mjs';
import { waitFor } from './helpers.mjs';
import { DEFAULT_QUEUE } from '../lib/queue-policy.mjs';

test('a request sent back to the queue reports a fresh waiting phase before its only fetch', async t => {
  const { runner, settings, seen } = await enhancementSetup(t);
  const events = [], start = runner.usage.start.bind(runner.usage);
  runner.subscribe(event => {
    if (event.type === 'run') events.push({ status: event.run.status, phase: event.run.progress.phase,
      revision: event.run.progress.revision, elapsed: event.run.runtimeTiming?.elapsedMs, sends: seen.length });
  });
  t.mock.method(runner.usage, 'start', async (...args) => {
    const result = await start(...args);
    await settings.save({ expectedRevision: settings.snapshot().revision, patch: { queue: { ...structuredClone(DEFAULT_QUEUE), providerConcurrency: 2 } } });
    return result;
  }, { times: 1 });
  const [run] = await runner.submit({ kind: 'pelican', prompt: 'policy change', targets: [{ modelId: 'fixture/one' }] });
  await waitFor(() => runner.get(run.id).status === 'completed');
  const states = events.filter((event, index) => event.status !== events[index - 1]?.status);
  assert.deepEqual(states.map(event => event.status), ['queued', 'running', 'queued', 'running', 'completed']);
  assert.equal(states[2].phase, 'queued');
  assert.equal(states[2].elapsed, undefined);
  assert.equal(states[2].sends, 0);
  assert.ok(states[1].revision < states[2].revision && states[2].revision < states[3].revision);
  assert.equal(seen.length, 1);
  assert.equal(runner.usage.summary().knownRequests, 1);
});

const phases = [['pelican', 'saving'], ['candy', 'saving'], ['fingerprint', 'saving'], ['fingerprint', 'requeued']];

for (const kind of ['pelican', 'fingerprint']) for (const shutdown of [false, true]) {
  test(`a late timeout preserves ${kind} ${shutdown ? 'shutdown' : 'cancellation'} during initial save`, async context => {
    const bank = { load: async () => ({ meta: { sha256: 'a'.repeat(64), builtAt: 'test', sdkVersion: '0.2.0' } }), close: async () => {} };
    const { runner, store, seen } = await enhancementSetup(context, { runnerOptions: { bank } });
    const save = store.save.bind(store), original = globalThis.setTimeout;
    let release, expire, entered = false;
    const gate = new Promise(resolve => { release = resolve; });
    context.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
      if (delay === 123456) expire = callback;
      return original(callback, delay, ...args);
    });
    context.mock.method(store, 'save', async value => {
      if (!entered && value.status === 'running') { entered = true; await gate; }
      return save(value);
    });
    const [run] = await runner.submit({ kind, timeoutMs: 123456, concurrency: 1, prompt: 'cancel before fetch', targets: [{ modelId: 'fixture/one' }] });
    let stopping;
    try {
      await waitFor(() => entered);
      stopping = shutdown ? runner.close() : runner.cancel(run.id);
      expire();
    } finally { release(); }
    await stopping;
    const result = runner.get(run.id);
    assert.equal(result.status, shutdown ? 'interrupted' : 'cancelled');
    if (kind === 'fingerprint') assert.ok(result.samples.every(sample => sample.state === 'cancelled'));
    assert.equal(seen.length, 0);
    assert.equal(runner.usage.summary().knownRequests, 0);
  });
}

for (const kind of ['pelican', 'candy', 'fingerprint']) test(`concurrent run and batch cancellation wait for the same queued ${kind} result`, async t => {
  const bank = { load: async () => ({ meta: { sha256: 'a'.repeat(64), builtAt: 'test', sdkVersion: '0.2.0' }, detector: { analyze() { throw new Error('A cancelled sample must never be scored'); } } }), close: async () => {} };
  const { runner, store, seen, dir } = await enhancementSetup(t, {
    handler: ({ res }) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': waiting\n\n'); },
    settings: { queue: { ...structuredClone(DEFAULT_QUEUE), providerConcurrency: 1 } }, runnerOptions: { bank },
  });
  const [blocker] = await runner.submit({ kind: 'pelican', prompt: 'occupy provider', targets: [{ modelId: 'fixture/one' }] });
  await waitFor(() => seen.length === 1);
  const [run] = await runner.submit({ kind, prompt: 'cancel queued work', targets: [{ modelId: 'fixture/one' }] });
  await waitFor(() => !runner.pumping);
  assert.equal(runner.get(run.id).status, 'queued');
  let entered = false, writes = 0, release, singleDone = false, batchDone = false;
  const gate = new Promise(resolve => { release = resolve; }), save = store.save.bind(store);
  t.mock.method(store, 'save', async value => {
    if (value.id === run.id && value.status === 'cancelled') { entered = true; writes++; await gate; }
    return save(value);
  });
  const single = runner.cancel(run.id).then(result => { singleDone = true; return result; });
  const batch = runner.cancelBatch(run.batchId).then(result => { batchDone = true; return result; });
  try {
    await waitFor(() => entered);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(singleDone, false, 'The run cancellation must await the final save');
    assert.equal(batchDone, false, 'The overlapping batch cancellation must await that same save');
  } finally { release(); }
  const [singleResult, batchResult] = await Promise.all([single, batch]);
  assert.equal(singleResult.status, 'cancelled');
  assert.equal(batchResult[0].status, 'cancelled');
  assert.equal(writes, 1, 'Overlapping stop operations must share one final save');
  assert.equal(runner.get(run.id).status, 'cancelled');
  assert.equal(runner.queue.some(key => runner.queuedId(key) === run.id), false);
  assert.equal(runner.payloads.has(run.id), false);
  const disk = JSON.parse(await readFile(join(dir, run.id, 'run.json'), 'utf8'));
  assert.equal(disk.status, 'cancelled'); assert.equal(disk.progress.phase, 'ended');
  if (kind === 'fingerprint') assert.ok(disk.samples.every(sample => sample.state === 'cancelled' && sample.progress.phase === 'ended'));
  assert.equal(seen.length, 1, 'Queued cancellation cannot send another upstream request');
  assert.equal(runner.usage.summary().knownRequests, 1);
  await runner.cancel(blocker.id);
});

for (const [kind, phase] of phases) for (const scope of ['run', 'batch', 'shutdown']) {
  test(`${kind} ${scope} cancellation settles a request during readmission (${phase})`, async t => {
    const bank = { load: async () => ({ meta: { sha256: 'a'.repeat(64), builtAt: 'test', sdkVersion: '0.2.0' }, detector: { analyze() { throw new Error('A cancelled sample must never be scored'); } } }), close: async () => {} };
    const { runner, settings, store, seen, dir } = await enhancementSetup(t, { runnerOptions: { bank } });
    let changed = false, entered = false, release;
    const gate = new Promise(resolve => { release = resolve; }), start = runner.usage.start.bind(runner.usage), save = store.save.bind(store);
    // Change the real admission policy after reservation, before the physical fetch.
    t.mock.method(runner.usage, 'start', async (...args) => {
      const result = await start(...args);
      if (!changed) {
        changed = true;
        await settings.save({ expectedRevision: settings.snapshot().revision, patch: { queue: { ...structuredClone(DEFAULT_QUEUE), providerConcurrency: 2 } } });
      }
      return result;
    });
    const cancel = run => scope === 'shutdown' ? runner.close() : scope === 'batch' ? runner.cancelBatch(run.batchId) : runner.cancel(run.id);
    let cancelling;
    if (phase === 'saving') {
      t.mock.method(store, 'save', async run => {
        if (!entered && run.physicalRequests?.some(request => request.state === 'released')) { entered = true; await gate; }
        return save(run);
      });
    } else {
      runner.subscribe(event => {
        if (event.type !== 'run' || entered || !changed || event.run.status !== 'queued') return;
        entered = true;
        cancelling = cancel(event.run);
      });
    }
    const [run] = await runner.submit({ kind, prompt: 'test cancellation', concurrency: 1, targets: [{ modelId: 'fixture/one' }] });
    try {
      await waitFor(() => entered);
      if (phase === 'saving') cancelling = cancel(run);
    } finally { release(); }
    const result = await cancelling;
    const expectedStatus = scope === 'shutdown' ? 'interrupted' : 'cancelled';
    assert.equal((scope === 'shutdown' ? runner.get(run.id) : scope === 'batch' ? result[0] : result).status, expectedStatus, 'Cancellation cannot return while readmission has left the run queued or running');
    await waitFor(() => !runner.pumping && !runner.busy(run.id));
    assert.equal(runner.get(run.id).status, expectedStatus);
    assert.equal(runner.queue.some(key => runner.queuedId(key) === run.id), false);
    assert.equal(runner.payloads.has(run.id), false);
    const disk = JSON.parse(await readFile(join(dir, run.id, 'run.json'), 'utf8'));
    assert.equal(disk.status, expectedStatus); assert.equal(disk.progress.phase, 'ended');
    if (kind === 'fingerprint') assert.ok(disk.samples.every(sample => sample.state === 'cancelled' && sample.progress.phase === 'ended'));
    assert.equal(seen.length, 0, 'A cancelled readmission must never become another physical request');
    assert.equal(runner.usage.summary().knownRequests, 0);
  });
}
