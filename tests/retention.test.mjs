import test from "node:test";
import assert from "node:assert/strict";
import { retentionCandidates, RetentionPreviews, measureRunFiles } from "../lib/retention.mjs";
import { Runner } from "../lib/runner.mjs";

for (const days of [null, 7]) test(`automatic retention scans history only when needed (days=${days})`, async () => {
  const ids = ['last', 'sample', 'protected', 'boundary', 'pending', 'active', 'first'];
  const records = new Map(ids.map(id => [id, { id, status: 'completed', createdAt: '2026-11-14T12:00:00Z' }]));
  records.get('boundary').finishedAt = '2026-11-15T12:00:00Z';
  const removed = [], runner = new Runner({
    store: { records, remove: async id => removed.push(id), completeDeletion: async () => {} }, gateway: {},
    retentionNow: () => Date.parse('2026-11-22T12:00:00Z'),
    settings: { capabilities: { retention: true }, snapshot: () => ({ retention: { days } }) },
    annotations: { isProtected: id => id === 'protected', prepareOrphanRemoval: async ids => Object.fromEntries(ids.map(id => [id, 'a62a60a3-ce4b-4533-8ab6-a5f558f38de3'])), removeOrphans: async () => {} },
  });
  runner.active.set('sample:0', { id: 'sample' });
  runner.active.set('active', {});
  runner.pendingFinishes.set('pending', Promise.resolve());
  let visits = 0;
  const values = runner.runs.values.bind(runner.runs);
  runner.runs.values = function* () { for (const run of values()) { visits++; yield run; } };
  const result = await runner.expireRetention();
  assert.deepEqual(result.removed, days === null ? [] : ['last', 'first']);
  assert.deepEqual(removed, result.removed);
  assert.equal(result.skippedActive, days === null ? 0 : 3);
  assert.equal(result.skippedProtected, days === null ? 0 : 1);
  assert.equal(visits, days === null ? 0 : ids.length);
});

test("elapsed-day retention uses finished time and strictly excludes its boundary, protection and active records", () => {
  const now = Date.parse("2026-11-22T12:00:00Z"), old = "2026-11-14T12:00:00Z", boundary = "2026-11-15T12:00:00Z";
  const runs = [{ id: "expired", status: "completed", createdAt: old, finishedAt: old }, { id: "protected", status: "error", createdAt: old }, { id: "active", status: "running", createdAt: old }, { id: "boundary", status: "completed", createdAt: old, finishedAt: boundary }];
  const options = { now, days: 7, isBusy: () => false, isProtected: id => id === "protected" };
  assert.deepEqual(retentionCandidates(runs, options).candidateIds, ["expired"]); assert.deepEqual(retentionCandidates(runs, { ...options, days: null }).candidateIds, []);
  for (const days of [0, -1, "7", 1.5, 36501]) assert.throws(() => retentionCandidates(runs, { ...options, days }), e => e.status === 400);
});
test("preview is tied to fixed time, revisions and candidates, expires after five minutes and cannot be consumed twice", () => {
  let now = 1000; const previews = new RetentionPreviews({ now: () => now });
  const context = { days: 7, previewAt: 1000, settingsRevision: 2, annotationsRevision: 4, candidateIds: ["b", "a"] };
  const token = previews.issue(context).previewToken; now = 3000;
  previews.verify(token, { ...context, candidateIds: ["a", "b"] });
  for (const change of [{ days: 1 }, { settingsRevision: 3 }, { annotationsRevision: 5 }, { candidateIds: ["b"] }]) assert.throws(() => previews.verify(token, { ...context, ...change }), e => e.status === 409);
  previews.consume(token); assert.throws(() => previews.verify(token, context), e => e.status === 409);
  const late = previews.issue(context).previewToken; now += 300000; assert.throws(() => previews.verify(late, context), e => e.status === 409);
});
test('retention confirmations and their 100 slots expire despite a calendar rollback', () => {
  let wall = 172800000, mono = 0;
  const previews = new RetentionPreviews({ now: () => wall, monoNow: () => mono });
  const context = { days: 1, previewAt: wall, settingsRevision: 2, annotationsRevision: 4, candidateIds: ['one'] };
  const first = previews.issue(context);
  assert.equal(Date.parse(first.expiresAt), wall + 300000);
  for (let index = 1; index < 100; index++) previews.issue(context);
  wall -= 86400000; mono = 299999;
  previews.verify(first.previewToken, context);
  assert.throws(() => previews.issue(context), error => error.status === 409);
  mono++;
  assert.throws(() => previews.verify(first.previewToken, context), error => error.status === 409);
  previews.issue(context);
  assert.equal(previews.tokens.size, 1);
});

test("file measurement returns partial at its deadline without waiting for stalled stat calls", async () => {
  const result = await measureRunFiles({ path: id => id }, ["a", "b", "c"], { deadlineMs: 20, readDirectory: async () => ["run.json"], stat: () => new Promise(() => {}) });
  assert.equal(result.partial, true); assert.equal(result.measuredFileBytes, 0);
});
