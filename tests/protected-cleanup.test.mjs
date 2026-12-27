import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { RunStore } from "../lib/store.mjs";
import { Runner } from "../lib/runner.mjs";
import { Annotations } from "../lib/annotations.mjs";
import { temporary } from "./helpers.mjs";

async function setup(t, automatic = false) {
  const dir = await temporary(t), store = new RunStore(dir); await store.init();
  const first = randomUUID(), second = randomUUID(), batchId = randomUUID();
  for (const id of [first, second]) await store.save({ id, batchId, source: automatic ? "automatic" : "manual", kind: "pelican", model: "fixture/one", createdAt: "2026-11-12T00:00:00Z", finishedAt: "2026-11-12T01:00:00Z", status: "completed", content: "fixture", reasoning: "", html: "" });
  const annotations = new Annotations(dir); await annotations.init(); const runner = new Runner({ store, gateway: {}, annotations });
  t.after(async () => { await runner.close(); await annotations.close(); }); return { runner, annotations, first, second, batchId };
}
for (const mode of ["all", "before", "batch", "daily"]) test(`${mode} cleanup skips committed protection and removes the other saved directory`, async t => {
  const { runner, annotations, first, second, batchId } = await setup(t, mode === "daily");
  await runner.annotate({ runId: first, expectedRevision: 0, protected: true });
  const result = await runner.cleanup({ mode, before: "2026-11-22T00:00:00Z", batchId, runIds: [first, second] });
  assert.deepEqual(result.removed, [second]); assert.equal(result.skippedProtected, 1); assert.ok(await runner.read(first)); assert.equal(await runner.read(second), null); assert.equal(annotations.isProtected(first), true);
});
test("cleanup completed before annotation returns 404; broken annotations block all destructive cleanup", async t => {
  const { runner, annotations, first } = await setup(t);
  await runner.cleanup({ mode: "all" }); await assert.rejects(() => runner.annotate({ runId: first, expectedRevision: 0, protected: true }), e => e.status === 404);
  annotations.file.recoveryError = "broken index"; await assert.rejects(() => runner.cleanup({ mode: "all" }), e => e.status === 503);
});

for (const mode of ['batch', 'daily', 'all', 'before']) test(`${mode} cleanup cannot delete a record that lost protection after confirmation`, async context => {
  const { runner, annotations, first, second, batchId } = await setup(context, mode === 'daily');
  await runner.annotate({ runId: first, expectedRunRevision: 0, protected: true });
  const request = { mode, expectedProtectedIds: [first] };
  if (mode === 'before') request.before = '2026-11-22T00:00:00Z';
  if (mode === 'batch') request.batchId = batchId;
  if (mode === 'batch' || mode === 'daily') request.runIds = [second, first];
  const unlocking = runner.annotate({ runId: first, expectedRunRevision: 1, protected: false });
  const deletion = runner.cleanup(request);
  await unlocking;
  await assert.rejects(deletion, error => error.status === 409 && /保护/.test(error.message));
  assert.ok(await runner.read(first));
  assert.ok(await runner.read(second));
  assert.equal(annotations.isProtected(first), false);
  await runner.annotate({ runId: first, expectedRunRevision: 2, protected: true });
  await runner.annotate({ runId: second, expectedRunRevision: 0, note: 'unrelated edit' });
  assert.deepEqual((await runner.cleanup(request)).removed, [second]);
  assert.ok(await runner.read(first));
});

test('bulk cleanup checks protection only for records it would delete and keeps new protections', async context => {
  const { runner, first, second } = await setup(context);
  for (const expectedProtectedIds of [null, ['invalid'], [first, first]]) {
    await assert.rejects(runner.cleanup({ mode: 'all', expectedProtectedIds }), error => error.status === 400);
  }
  const range = await runner.cleanup({ mode: 'before', before: '2026-11-12T01:00:00Z', expectedProtectedIds: [first] });
  assert.deepEqual(range.removed, []);
  await runner.annotate({ runId: second, expectedRunRevision: 0, protected: true });
  const outcome = await runner.cleanup({ mode: 'all', expectedProtectedIds: [randomUUID()] });
  assert.deepEqual(outcome.removed, [first]);
  assert.equal(outcome.skippedProtected, 1);
  assert.ok(await runner.read(second));
});

test('before cleanup does not count protected records at or after the cutoff as skipped', async context => {
  const { runner, first, second } = await setup(context);
  await runner.annotate({ runId: first, expectedRunRevision: 0, protected: true });
  for (const before of ['2026-11-12T00:59:59Z', '2026-11-12T01:00:00Z']) {
    const result = await runner.cleanup({ mode: 'before', before });
    assert.equal(result.skippedProtected, 0);
    assert.deepEqual(result.removed, []);
  }
  const result = await runner.cleanup({ mode: 'before', before: '2026-11-12T01:00:00.001Z' });
  assert.equal(result.skippedProtected, 1);
  assert.deepEqual(result.removed, [second]);
});

test('batch cleanup checks the entire displayed group before deleting anything and preserves legacy requests', async context => {
  const { runner, first, second, batchId } = await setup(context);
  const request = { mode: 'batch', batchId };
  for (const runIds of [[first], [first, randomUUID()], [first, second, randomUUID()]]) {
    await assert.rejects(runner.cleanup({ ...request, runIds }), error => error.status === 409);
  }
  for (const runIds of [null, [], [first, first], [first, 'invalid']]) {
    await assert.rejects(runner.cleanup({ ...request, runIds }), error => error.status === 400);
  }
  for (const expectedProtectedIds of ['invalid', [first, first], [randomUUID()]]) {
    await assert.rejects(runner.cleanup({ ...request, runIds: [first, second], expectedProtectedIds }), error => error.status === 400);
  }
  await runner.annotate({ runId: second, expectedRunRevision: 0, protected: true });
  const outcome = await runner.cleanup({ ...request, runIds: [second, first] });
  assert.deepEqual(outcome.removed, [first]);
  assert.equal(outcome.skippedProtected, 1);
  await runner.annotate({ runId: second, expectedRunRevision: 1, protected: false });
  await assert.rejects(runner.cleanup({ ...request, runIds: [first, second] }), error => error.status === 409);
  assert.deepEqual((await runner.cleanup(request)).removed, [second]);
});
