import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { RunStore } from '../lib/store.mjs';
import { temporary } from './helpers.mjs';

const at = '2026-12-08T08:00:00.000Z';
const savedRun = () => ({ id: randomUUID(), status: 'completed', kind: 'pelican', createdAt: at, content: 'original answer', reasoning: 'original thought', html: '<html><body>original</body></html>', error: '' });

test('three legal four-MiB fingerprint replies survive JSON escaping, immediate reads and restart', async t => {
  const dir = await temporary(t), store = new RunStore(dir); await store.init();
  const numbers = Array.from({ length: 300 }, (_, index) => index + 10).join(', ') + '.';
  const reply = '\u0001'.repeat(4 * 1024 * 1024 - Buffer.byteLength(numbers)) + numbers;
  const sample = { state: 'complete', raw_text: reply, text: reply, count: 300, expected_count: 300 };
  const run = { id: randomUUID(), kind: 'fingerprint', status: 'completed', createdAt: at,
    samples: Array.from({ length: 3 }, () => ({ ...sample })), challenges: Array.from({ length: 3 }, () => ({ prompt: 'synthetic numbers', expected_count: 300 })) };
  await store.save(run);
  assert.ok((await stat(join(dir, run.id, 'run.json'))).size > 140 * 1024 * 1024, 'The input exercises JSON expansion beyond the old 64-MiB reader');
  const verify = value => { assert.equal(value.samples.length, 3); for (const item of value.samples) { assert.equal(item.raw_text, reply); assert.equal(item.text, reply); assert.equal(item.count, 300); } };
  verify(await store.get(run.id)); verify(store.getSync(run.id));
  const reopened = new RunStore(dir), recovery = await reopened.init();
  assert.equal(recovery.unreadable, 0); assert.equal(reopened.list().length, 1); verify(await reopened.get(run.id));
});

test('oversized metadata is rejected before replacing any previously acknowledged sidecar or metadata', async t => {
  const dir = await temporary(t), store = new RunStore(dir); await store.init();
  const run = savedRun(); await store.save(run);
  const runDir = join(dir, run.id), names = await readdir(runDir), before = new Map(await Promise.all(names.map(async name => [name, await readFile(join(runDir, name))])));
  await assert.rejects(store.save({ ...run, content: '\u0001'.repeat(28 * 1024 * 1024), reasoning: 'must not replace original thought', html: '<html>must not replace original</html>' }), error => error.status === 413);
  assert.deepEqual(await readdir(runDir), names);
  for (const [name, bytes] of before) assert.deepEqual(await readFile(join(runDir, name)), bytes, name + ' must retain acknowledged bytes');
  assert.equal((await store.get(run.id)).content, 'original answer');
  const reopened = new RunStore(dir); assert.equal((await reopened.init()).unreadable, 0); assert.equal((await reopened.get(run.id)).content, 'original answer');
});

test('legacy records close to the original 64-MiB budget stay readable without changing their bytes', async t => {
  const dir = await temporary(t), run = { ...savedRun(), content: 'a'.repeat(64 * 1024 * 1024 - 4096), html: '', reasoning: '' }, path = join(dir, run.id, 'run.json');
  await mkdir(join(dir, run.id)); const bytes = JSON.stringify(run); await writeFile(path, bytes);
  const store = new RunStore(dir); assert.equal((await store.init()).unreadable, 0);
  assert.equal((await store.get(run.id)).content.length, 64 * 1024 * 1024 - 4096);
  assert.equal(await readFile(path, 'utf8'), bytes);
});

test('oversized or non-file history metadata is still refused on restart', async t => {
  const dir = await temporary(t), oversized = randomUUID(), nonFile = randomUUID();
  await mkdir(join(dir, oversized)); const path = join(dir, oversized, 'run.json'); await writeFile(path, '{}'); await truncate(path, 161 * 1024 * 1024);
  await mkdir(join(dir, nonFile, 'run.json'), { recursive: true });
  const store = new RunStore(dir); assert.equal((await store.init()).unreadable, 2); assert.equal(store.list().length, 0);
  assert.equal((await stat(path)).size, 161 * 1024 * 1024); assert.ok((await stat(join(dir, nonFile, 'run.json'))).isDirectory());
});
