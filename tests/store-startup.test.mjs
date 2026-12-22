import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { RunStore } from '../lib/store.mjs';
import { temporary } from './helpers.mjs';

test('startup overlaps small reads within a bounded window and restores records in directory order', async t => {
  const dir = await temporary(t), store = new RunStore(dir);
  for (let n = 0; n < 40; n++) await fs.mkdir(join(dir, randomUUID()));
  const ids = (await fs.readdir(dir, { withFileTypes: true })).map(entry => entry.name);
  const [slow, missing, broken, failed, active, large1, large2] = ids;
  const large = new Set([large1, large2]);
  for (const id of ids) {
    if (id === missing) continue;
    const record = { id, kind: 'pelican', createdAt: '2026-01-01T00:00:00Z',
      status: id === active ? 'running' : 'completed', content: large.has(id) ? 'x'.repeat(1024 * 1024) : id };
    await fs.writeFile(join(dir, id, 'run.json'), id === broken ? '{' : JSON.stringify(record));
  }

  let reading = 0, largeReads = 0, peak = 0, overlappedLarge = false;
  const original = fs.readFile;
  t.mock.method(fs, 'readFile', async (path, ...args) => {
    const id = basename(dirname(path));
    if (!ids.includes(id)) return original(path, ...args);
    reading++;
    if (large.has(id)) largeReads++;
    peak = Math.max(peak, reading);
    if (largeReads && reading > 1) overlappedLarge = true;
    try {
      if (id === failed) throw Object.assign(new Error('simulated I/O error'), { code: 'EIO' });
      await delay(id === slow ? 25 : 1);
      return await original(path, ...args);
    } finally {
      reading--;
      if (large.has(id)) largeReads--;
    }
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(await store.init(), { interrupted: 1, unreadable: 3 });
  assert.ok(peak > 1 && peak <= 16, `peak concurrent reads: ${peak}`);
  assert.equal(overlappedLarge, false);
  assert.equal(reading, 0);
  assert.deepEqual([...store.records.keys()], ids.filter(id => ![missing, broken, failed].includes(id)));
  const restored = await store.get(active);
  assert.equal(restored.status, 'interrupted');
  assert.equal(restored.content, active);
});
