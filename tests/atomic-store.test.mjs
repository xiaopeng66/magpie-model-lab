import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RunStore } from '../lib/store.mjs';
import { StateFile } from '../lib/state-file.mjs';
import { temporary } from './helpers.mjs';

test('malformed private state does not echo file contents in recovery feedback', async t => {
  const root = await temporary(t), file = new StateFile(root, '.settings', {}, () => {});
  await file.init(); await fs.writeFile(file.path, 'private-note-fragment'); await file.init();
  assert.match(file.recoveryError, /UTF-8 JSON/); assert.ok(!file.recoveryError.includes('private-note'));
  assert.equal(await fs.readFile(file.path, 'utf8'), 'private-note-fragment'); await file.close();
});

test('unreadable private state keeps expired candidates until a healthy primary is restored', async context => {
  const root = await temporary(context), saved = { schema: 1, revision: 3 };
  const openState = () => new StateFile(root, '.annotations', saved, value => assert.equal(value.schema, 1));
  const initial = openState(), candidate = join(initial.dir, `state.${randomUUID()}.tmp`);
  const pending = JSON.stringify({ schema: 1, revision: 4 });
  await fs.mkdir(initial.dir);
  await fs.writeFile(candidate, pending);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await fs.utimes(candidate, old, old);
  for (const primary of [null, '{broken', '{"schema":2}']) {
    if (primary !== null) await fs.writeFile(initial.path, primary);
    const state = openState();
    await state.init();
    assert.ok(state.recoveryError);
    assert.equal(await fs.readFile(candidate, 'utf8'), pending);
    assert.deepEqual(state.snapshot(), saved);
    await state.close();
  }
  await fs.writeFile(initial.path, JSON.stringify(saved));
  const restored = openState();
  await restored.init();
  assert.equal(restored.recoveryError, '');
  assert.deepEqual(restored.snapshot(), saved);
  await assert.rejects(fs.lstat(candidate), { code: 'ENOENT' });
  await restored.close();
});

test('private-state cleanup preserves linked and oversized temporary files', async context => {
  const root = await temporary(context), state = new StateFile(root, '.settings', {}, () => {}, { maxBytes: 64 });
  await state.init();
  const target = join(root, 'existing-file'), scratch = () => join(state.dir, `state.${randomUUID()}.tmp`);
  const hardLink = scratch(), symbolicLink = scratch(), oversized = scratch();
  await fs.writeFile(target, 'keep');
  await fs.link(target, hardLink);
  await fs.symlink(target, symbolicLink, 'file');
  await fs.writeFile(oversized, 'x'.repeat(65));
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await fs.utimes(target, old, old);
  await fs.lutimes(symbolicLink, old, old);
  await fs.utimes(oversized, old, old);
  await state.init();
  assert.equal(state.recoveryError, '');
  assert.equal((await fs.lstat(hardLink)).nlink, 2);
  assert.equal((await fs.lstat(symbolicLink)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(target, 'utf8'), 'keep');
  assert.equal(await fs.readFile(oversized, 'utf8'), 'x'.repeat(65));
  await state.close();
});

test('private-state startup removes only expired exact temporary files', async t => {
  const root = await temporary(t), initial = { schema: 1, revision: 0, value: 'old settings' };
  const first = new StateFile(root, '.settings', initial, value => assert.equal(value.schema, 1));
  await first.init(); await first.close();
  const expired = join(first.dir, `state.${randomUUID()}.tmp`);
  const recent = join(first.dir, `state.${randomUUID()}.tmp`);
  const unknown = join(first.dir, 'state.not-a-uuid.tmp');
  const directory = join(first.dir, `state.${randomUUID()}.tmp`);
  await fs.writeFile(expired, 'stale from an interrupted write');
  await fs.writeFile(recent, 'active writer scratch');
  await fs.writeFile(unknown, 'unrecognized scratch');
  await fs.mkdir(directory);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await fs.utimes(expired, old, old);
  const second = new StateFile(root, '.settings', initial, value => assert.equal(value.schema, 1));
  await second.init(); t.after(() => second.close());
  await assert.rejects(fs.stat(expired), error => error.code === 'ENOENT');
  assert.equal(await fs.readFile(recent, 'utf8'), 'active writer scratch');
  assert.equal(await fs.readFile(unknown, 'utf8'), 'unrecognized scratch');
  assert.equal((await fs.stat(directory)).isDirectory(), true);
});

test('three concurrent private-state startup processes safely sweep one expired temporary file', { timeout: 15000 }, async t => {
  const root = await temporary(t), dataDir = join(root, 'data'), initial = { schema: 1, revision: 0, value: 'old settings' };
  await fs.mkdir(dataDir);
  const first = new StateFile(dataDir, '.settings', initial, value => assert.equal(value.schema, 1));
  await first.init(); await first.close();
  const stale = join(dataDir, '.settings', 'state.' + randomUUID() + '.tmp'), active = join(dataDir, '.settings', 'state.' + randomUUID() + '.tmp');
  await fs.writeFile(stale, 'interrupted process scratch'); await fs.writeFile(active, 'recent process scratch');
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000); await fs.utimes(stale, old, old);
  const moduleUrl = new URL('../lib/state-file.mjs', import.meta.url).href;
  const source = 'import { StateFile } from ' + JSON.stringify(moduleUrl) + "; const state = new StateFile(process.argv[1], '.settings', { schema: 1, revision: 0, value: 'old settings' }, value => { if (value.schema !== 1) throw Error('invalid schema'); }); await state.init(); if (state.recoveryError) throw Error(state.recoveryError); await state.close();";
  const start = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, dataDir], { windowsHide: true, timeout: 12000, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error('startup child exited ' + code + ': ' + stderr)));
  });
  await Promise.all([start(), start(), start()]);
  await assert.rejects(fs.stat(stale), error => error.code === 'ENOENT');
  assert.equal(await fs.readFile(active, 'utf8'), 'recent process scratch');
});

// RYP: inject only the OS rename failure; retain the real writes, reads and cleanup.
function rejectReplacement(t, path, failures, code) {
  const original = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path && failures-- > 0) throw Object.assign(new Error('replacement rejected'), { code });
    return original(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test('Windows transient rename rejection still commits complete metadata and removes its temporary file', { skip: process.platform !== 'win32' }, async t => {
  const dir = await temporary(t), path = join(dir, 'run.json'), store = new RunStore(dir);
  await fs.writeFile(path, 'old metadata');
  rejectReplacement(t, path, 2, 'EPERM');
  await store.atomic(path, 'complete new metadata');
  assert.equal(await fs.readFile(path, 'utf8'), 'complete new metadata');
  assert.deepEqual(await fs.readdir(dir), ['run.json']);
});

test('Windows persistent rename rejection preserves old metadata and cleans up within a bounded wait', { skip: process.platform !== 'win32', timeout: 2000 }, async t => {
  const dir = await temporary(t), path = join(dir, 'run.json'), store = new RunStore(dir);
  await fs.writeFile(path, 'old metadata');
  rejectReplacement(t, path, Infinity, 'EPERM');
  await assert.rejects(store.atomic(path, 'uncommitted metadata'), { code: 'EPERM' });
  assert.equal(await fs.readFile(path, 'utf8'), 'old metadata');
  assert.deepEqual(await fs.readdir(dir), ['run.json']);
});

test('nontransient rename errors preserve old metadata without retrying a failed write', async t => {
  const dir = await temporary(t), path = join(dir, 'run.json'), store = new RunStore(dir);
  await fs.writeFile(path, 'old metadata');
  rejectReplacement(t, path, 1, 'ENOSPC');
  await assert.rejects(store.atomic(path, 'uncommitted metadata'), { code: 'ENOSPC' });
  assert.equal(await fs.readFile(path, 'utf8'), 'old metadata');
  assert.deepEqual(await fs.readdir(dir), ['run.json']);
});

async function privateState(t) {
  const dir = await temporary(t), initial = { schema: 1, revision: 0, value: 'old settings' };
  const state = new StateFile(dir, '.settings', initial, value => assert.equal(value.schema, 1));
  await state.init(); t.after(() => state.close());
  const backup = join(state.dir, 'state.previous.json'); await state.replace(backup, initial);
  return { state, initial, backup };
}

for (const stage of [1, 2]) test(`private-state replacement preserves an external edit during ${stage === 1 ? 'backup' : 'primary'} file sync`, async t => {
  const { state, initial, backup } = await privateState(t), external = { schema: 1, revision: 2, value: 'external protection must survive' };
  const bytes = JSON.stringify(external), probe = await fs.open(state.path, 'r');
  const handlePrototype = Object.getPrototypeOf(probe), originalSync = handlePrototype.sync;
  await probe.close(); let syncedFiles = 0, injected = false;
  // RYP: Bun does not rebind named fs imports; intercept the real shared handle sync instead.
  t.mock.method(handlePrototype, 'sync', async function (...args) {
    await originalSync.apply(this, args);
    if (++syncedFiles === stage) { await fs.writeFile(state.path, bytes); injected = true; }
  });
  t.after(() => t.mock.restoreAll());
  await assert.rejects(state.enqueue(() => state.commit({ schema: 1, revision: 1, value: 'stale local update' })), error => error.status === 409);
  assert.equal(injected, true); assert.equal(await fs.readFile(state.path, 'utf8'), bytes);
  assert.deepEqual(state.snapshot(), initial); assert.ok(state.recoveryError);
  assert.deepEqual(JSON.parse(await fs.readFile(backup, 'utf8')), initial);
  assert.deepEqual((await fs.readdir(state.dir)).sort(), ['state.json', 'state.previous.json']);
});

test('Windows private-state retry rechecks external changes after a sharing failure', { skip: process.platform !== 'win32' }, async t => {
  const { state, initial } = await privateState(t), bytes = JSON.stringify({ schema: 1, revision: 2, value: 'changed during retry' });
  const originalRename = fs.rename; let primaryAttempts = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === state.path && ++primaryAttempts === 1) {
      await fs.writeFile(state.path, bytes); throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
    }
    return originalRename(from, to);
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(state.enqueue(() => state.commit({ schema: 1, revision: 1, value: 'stale local update' })), error => error.status === 409);
  assert.equal(primaryAttempts, 1); assert.equal(await fs.readFile(state.path, 'utf8'), bytes);
  assert.deepEqual(state.snapshot(), initial); assert.ok(state.recoveryError);
});

test('Windows transient private-state backup rejection still commits the acknowledged settings', { skip: process.platform !== 'win32' }, async t => {
  const { state, initial, backup } = await privateState(t);
  rejectReplacement(t, backup, 2, 'EPERM'); const next = { schema: 1, revision: 1, value: 'new settings' };
  await state.enqueue(() => state.commit(next));
  assert.deepEqual(JSON.parse(await fs.readFile(state.path, 'utf8')), next);
  assert.deepEqual(JSON.parse(await fs.readFile(backup, 'utf8')), initial);
  assert.deepEqual(state.snapshot(), next); assert.equal(state.recoveryError, '');
  assert.deepEqual((await fs.readdir(state.dir)).sort(), ['state.json', 'state.previous.json']);
});

test('Windows persistent private-state rejection preserves both versions and pauses later writes', { skip: process.platform !== 'win32', timeout: 2000 }, async t => {
  const { state, initial, backup } = await privateState(t);
  rejectReplacement(t, backup, Infinity, 'EPERM');
  await assert.rejects(state.enqueue(() => state.commit({ schema: 1, revision: 1, value: 'not saved' })), error => error.status === 503);
  assert.deepEqual(JSON.parse(await fs.readFile(state.path, 'utf8')), initial);
  assert.deepEqual(JSON.parse(await fs.readFile(backup, 'utf8')), initial);
  await assert.rejects(state.enqueue(() => state.commit(initial)), error => error.status === 503);
  assert.deepEqual((await fs.readdir(state.dir)).sort(), ['state.json', 'state.previous.json']);
});

test('a nontransient private-state replacement error cannot retry past a failed write', async t => {
  const { state, initial, backup } = await privateState(t);
  rejectReplacement(t, backup, 1, 'ENOSPC');
  await assert.rejects(state.enqueue(() => state.commit({ schema: 1, revision: 1, value: 'not saved' })), error => error.status === 503);
  assert.deepEqual(JSON.parse(await fs.readFile(state.path, 'utf8')), initial);
  assert.deepEqual(state.snapshot(), initial);
  assert.deepEqual((await fs.readdir(state.dir)).sort(), ['state.json', 'state.previous.json']);
});
