import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { UsageLedger } from '../lib/usage-ledger.mjs';
import { temporary } from './helpers.mjs';

const bytes = input => Buffer.byteLength(JSON.stringify(input));
const request = () => ({ physicalRequestId: randomUUID(), runId: randomUUID(), provider: 'fixture', accountId: '', admissionPolicyHash: 'a'.repeat(64) });

for (const released of [false, true]) test(`a real 16 MiB ledger frees ${released ? 'released' : 'settled'} entries at exactly 72 hours`, { timeout: 60000 }, async context => {
  const dir = await temporary(context), start = Date.parse('2030-01-01T00:00:00Z');
  let clock = start;
  const options = { now: () => clock, timeZone: 'UTC' }, usage = new UsageLedger(dir, options);
  context.after(() => usage.close());
  await usage.init();
  const first = request(), id = first.physicalRequestId, { file } = usage;
  assert.equal(file.maxBytes, 16 * 1024 * 1024);
  await usage.reserve(first);
  if (released) await usage.release(id);
  else {
    await usage.start(id);
    await usage.markStarted(id);
    await usage.observe(id, { prompt_tokens: 40, completion_tokens: 120, total_tokens: 160 }, 1);
    await usage.complete(id);
  }
  const full = file.snapshot(), headerSize = bytes({ ...full, entries: {} }), rowSize = bytes(full) - headerSize + 1;
  const count = Math.floor((file.maxBytes - headerSize - 10) / rowSize);
  for (let index = 1; index < count; index++) {
    const row = { ...full.entries[id], ...request() };
    full.entries[row.physicalRequestId] = row;
  }
  full.revision *= count;
  await file.commit(full);
  const size = (await stat(file.path)).size;
  context.diagnostic(`${count} ${released ? 'released' : 'settled'} entries, ${size} bytes`);
  assert.ok(size <= file.maxBytes && size > file.maxBytes - rowSize - 10);
  const next = request();
  clock = start + 72 * 3600000 - 1;
  await assert.rejects(usage.reserve(next), { status: 413 });
  assert.equal(usage.recoveryError, '');
  assert.equal((await stat(file.path)).size, size);
  clock++;
  await usage.reserve(next);
  assert.deepEqual(Object.keys(file.data.entries), [next.physicalRequestId]);
  const total = released ? 0 : count;
  assert.deepEqual(file.data.archive, { requests: total, knownUsage: total, unknownUsage: 0, tokens: total * 160, usageNeedsReview: 0, possibleUnsent: 0 });
  await usage.close();
  const restored = new UsageLedger(dir, options);
  context.after(() => restored.close());
  await restored.init();
  assert.equal(restored.recoveryError, '');
  assert.deepEqual(restored.file.data.archive, file.data.archive);
  assert.equal(restored.file.data.entries[next.physicalRequestId].state, 'released');
  clock = start + 1;
  assert.equal(restored.summary().partial, !released);
});
