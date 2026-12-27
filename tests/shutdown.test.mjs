import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ConfigTransfer, configDigest } from '../lib/config-transfer.mjs';
import { startServer } from '../lib/server.mjs';
import { StateFile } from '../lib/state-file.mjs';
import { acquireDataOwner } from '../lib/data-owner.mjs';
import { fakeGateway, startTestServer, temporary, waitFor } from './helpers.mjs';

async function setup(t) {
  const dir = await temporary(t), upstream = await fakeGateway(t);
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url });
  t.after(() => service.close());
  const html = await (await fetch(service.url)).text();
  const headers = { 'x-pelican-token': html.match(/name="pelican-token" content="([^"]+)"/)[1], 'content-type': 'application/json' };
  const post = (path, body) => fetch(service.url + 'api/' + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { dir, upstream, service, headers, post };
}

for (const failCleanup of [false, true]) {
  const outcome = failCleanup ? 'fails' : 'succeeds';
  test(`shutdown holds ownership through GIF cleanup and releases it when cleanup ${outcome}`, async context => {
    const dir = await temporary(context), failure = new Error('fixture GIF close failure');
    let release, calls = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const gifService = { async init() {}, async close() { calls++; await gate; if (failCleanup) throw failure; } };
    const service = await startServer({ port: 0, dataDir: dir, bankSource: dir, gifService });
    await service.ready;
    const closing = service.close();
    try {
      assert.equal(service.close(), closing);
      await waitFor(() => calls === 1);
      await assert.rejects(acquireDataOwner(dir), error => error.status === 503);
    } finally {
      release();
      if (failCleanup) await assert.rejects(closing, error => error === failure);
      else await closing;
    }
    assert.equal(service.listening, false);
    assert.equal(calls, 1);
    const owner = await acquireDataOwner(dir); await owner.release();
  });

  test(`failed startup drains writers and keeps the original error when GIF cleanup ${outcome}`, { timeout: 8000 }, async context => {
    const dir = await temporary(context), failure = new Error('fixture initialization failure');
    const logged = context.mock.method(console, 'error', () => {});
    let release, draining = false, gifCloses = 0, sessionCloses = 0;
    const gate = new Promise(resolve => { release = resolve; }), closeFile = StateFile.prototype.close;
    context.mock.method(StateFile.prototype, 'close', async function () {
      if (this.path === join(dir, '.settings', 'state.json')) { draining = true; await gate; }
      return closeFile.call(this);
    });
    const hostSessions = { setOwner() {}, setReady() { throw failure; }, close() { sessionCloses++; } };
    const gifService = { async init() {}, async close() { gifCloses++; if (failCleanup) throw new Error('fixture GIF close failure'); } };
    const starting = startServer({ port: 0, dataDir: dir, bankSource: dir, gifService, hostSessions });
    try {
      await waitFor(() => draining);
      assert.equal(gifCloses, 0);
      await assert.rejects(acquireDataOwner(dir), error => error.status === 503);
    } finally { release(); }
    const service = await starting;
    await assert.rejects(service.ready, error => error === failure);
    assert.equal(service.listening, false);
    const owner = await acquireDataOwner(dir); await owner.release();
    await service.close();
    assert.equal(gifCloses, 1);
    assert.equal(sessionCloses, 1);
    assert.equal(logged.mock.calls.some(call => String(call.arguments[0]).includes('fixture GIF close failure')), failCleanup);
  });
}

test('shutdown retains ownership until an accepted configuration import finishes its two-file transaction', async t => {
  const { dir, upstream, service, post } = await setup(t);
  const document = await (await post('config/export', {})).json();
  document.payload.settings.progressNotice.enabled = false;
  document.digest = configDigest(document.payload);
  const preview = await (await post('config/import/preview', { document, choices: { settings: { progressNotice: 'overwrite' } } })).json();
  assert.ok(preview.token);
  let release, entered = false, closed = false;
  const gate = new Promise(resolve => { release = resolve; }), commit = ConfigTransfer.prototype.commit;
  t.mock.method(ConfigTransfer.prototype, 'commit', async function (...args) {
    const step = this.io.step;
    this.io.step = async (stage, action) => {
      if (stage === 'replaced:favorites') { entered = true; await gate; }
      return step(stage, action);
    };
    return commit.apply(this, args);
  });
  const applying = post('config/import/apply', { token: preview.token, confirm: true }).then(async response => ({ status: response.status, body: await response.json() }), error => ({ error }));
  let closing;
  try {
    await waitFor(() => entered);
    assert.equal(JSON.parse(await readFile(join(dir, '.settings', 'state.json'), 'utf8')).progressNotice.enabled, false);
    assert.equal(JSON.parse(await readFile(join(dir, '.imports', 'journal.json'), 'utf8')).phase, 'prepared');
    assert.equal((await post('config/import/apply', { token: preview.token, confirm: true })).status, 409, 'A rejected duplicate must not replace the transaction being drained');
    closing = service.close().then(() => { closed = true; });
    await delay(100);
    assert.equal(closed, false, 'Shutdown cannot finish while the import still owns a partially committed journal');
    await assert.rejects(() => acquireDataOwner(dir), error => error.status === 503);
  } finally {
    release(); await closing; await applying;
  }
  const result = await applying;
  assert.deepEqual(result, { status: 200, body: { applied: true, candidateDigest: preview.candidateDigest, pausedPlanIds: [] } });
  assert.equal((await readdir(join(dir, '.imports'))).includes('journal.json'), false);
  const owner = await acquireDataOwner(dir); await owner.release();
  const restored = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url });
  try {
    await restored.ready;
    assert.equal(JSON.parse(await readFile(join(dir, '.settings', 'state.json'), 'utf8')).progressNotice.enabled, false);
  } finally { await restored.close(); }
  assert.equal(upstream.seen.requests.length, 0);
});

test('concurrent shutdown callers all wait for the accepted settings write and directory release', async t => {
  const { dir, upstream, service, post, headers } = await setup(t);
  const settings = (await (await fetch(service.url + 'api/settings', { headers })).json()).settings;
  let release, entered = false, firstClosed = false, secondClosed = false;
  const gate = new Promise(resolve => { release = resolve; }), replace = StateFile.prototype.replace;
  t.mock.method(StateFile.prototype, 'replace', async function (path, value) {
    if (path === join(dir, '.settings', 'state.json')) { entered = true; await gate; }
    return replace.call(this, path, value);
  });
  const saving = post('settings/save', { expectedRevision: settings.revision, patch: { progressNotice: { enabled: false } } }).then(async response => ({ status: response.status, body: await response.json() }), error => ({ error }));
  let first, second;
  try {
    await waitFor(() => entered);
    first = service.close().then(() => { firstClosed = true; });
    second = service.close().then(() => { secondClosed = true; });
    await delay(100);
    assert.equal(firstClosed, false);
    assert.equal(secondClosed, false, 'Every close caller must wait for the same drain operation');
    await assert.rejects(() => acquireDataOwner(dir), error => error.status === 503);
  } finally { release(); await Promise.all([first, second, saving]); }
  assert.equal(JSON.parse(await readFile(join(dir, '.settings', 'state.json'), 'utf8')).progressNotice.enabled, false);
  const owner = await acquireDataOwner(dir); await owner.release();
  assert.equal(upstream.seen.requests.length, 0);
});
