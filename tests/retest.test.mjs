import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Annotations } from "../lib/annotations.mjs";
import { Gateway } from "../lib/gateway.mjs";
import { Runner } from "../lib/runner.mjs";
import { RunStore } from "../lib/store.mjs";
import { FingerprintBank } from "../lib/fingerprint-bank.mjs";
import { fakeGateway, temporary, waitFor } from "./helpers.mjs";
import { fingerprintGateway, referenceFixture } from "./fingerprint-helpers.mjs";

async function setup(t, handler, runnerOptions = {}) {
  const dir = await temporary(t), upstream = await fakeGateway(t, handler);
  const store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }), ...runnerOptions });
  t.after(() => runner.close());
  return { runner, store, upstream, dir };
}

async function seed(runner, fields = {}) {
  const record = await runner.store.save({ id: randomUUID(), batchId: randomUUID(), kind: "pelican", model: "fixture/one", modelName: "one", provider: "fixture",
    effort: "high", prompt: "原来的测试提示词", maxTokens: 1234, concurrency: 1, status: "completed", createdAt: new Date().toISOString(),
    content: "原来的结果", reasoning: "原来的思考", html: "", error: "", ...fields });
  runner.runs.set(record.id, record); return record;
}

async function legacyRetest(runner, { incomplete = false } = {}) {
  const source = await seed(runner), runIds = [source.id];
  if (incomplete) runIds.push((await seed(runner, { batchId: source.batchId, model: "fixture/two" })).id);
  const request = { runIds, operationId: randomUUID() };
  const result = await seed(runner, { roundId: randomUUID(), retest: { operationId: request.operationId.toUpperCase(), sourceRunId: source.id,
    sourceBatchId: source.batchId, sourceMode: "manual", sourceTime: source.createdAt,
    selectionHash: createHash("sha256").update([...runIds].sort().join("\n")).digest("hex") } });
  return { request, result };
}

test("preview shows original conditions without generating or changing the source", async t => {
  const { runner, upstream } = await setup(t);
  const source = await seed(runner), before = await readFile(source.files.metadata, "utf8");
  assert.equal(typeof runner.previewRetest, "function", "Original-condition preview is missing");
  const preview = await runner.previewRetest({ runIds: [source.id] });
  assert.equal(preview.items[0].available, true);
  assert.equal(preview.items[0].conditions.prompt, "原来的测试提示词");
  assert.equal(preview.items[0].conditions.maxTokens, 1234);
  assert.equal(preview.items[0].conditions.effort, "high");
  assert.equal(upstream.seen.requests.length, 0);
  assert.equal(await readFile(source.files.metadata, "utf8"), before);
});

test("retest creates new manual results with each source's own prompt and output cap", async t => {
  const { runner, upstream } = await setup(t);
  const roundId = randomUUID();
  const first = await seed(runner, { roundId, maxTokens: 0, concurrency: 2 });
  const second = await seed(runner, { roundId, model: "fixture/two", effort: "low", maxTokens: 900, prompt: "第二条原题", concurrency: 1 });
  assert.equal(typeof runner.retest, "function", "Original-condition retest is missing");
  const result = await runner.retest({ runIds: [first.id, second.id], operationId: randomUUID() });
  await waitFor(() => result.runs.every(run => runner.get(run.id).status === "completed"));
  assert.equal(result.runs.length, 2);
  assert.ok(result.runs.every(run => run.source === "manual" && run.roundId === result.batchId));
  assert.equal(new Set(result.runs.map(run => run.batchId)).size, 2, "Different source request batches retain independent concurrency");
  assert.ok(result.runs.every(run => run.api === "chat_completions"), "Legacy records without interface metadata retest through Chat Completions");
  const firstPayload = upstream.seen.requests.find(payload => payload.model === "fixture/one"), secondPayload = upstream.seen.requests.find(payload => payload.model === "fixture/two");
  assert.equal(firstPayload.messages[0].content, "原来的测试提示词");
  assert.equal(Object.hasOwn(firstPayload, "max_tokens"), false);
  assert.equal(firstPayload.reasoning_effort, "high");
  assert.equal(secondPayload.messages[0].content, "第二条原题");
  assert.equal(secondPayload.max_tokens, 900);
  assert.equal(runner.get(first.id).content, "原来的结果");
  assert.equal(result.runs[0].retest.sourceRunId, first.id);
});

test("automatic single retest does not inherit scheduling or favorite deduplication", async t => {
  const { runner } = await setup(t, ({ complete }) => complete("最终答案：21"));
  const source = await seed(runner, { kind: "candy", source: "automatic", favoriteId: randomUUID(), compareKey: "original", scheduledAt: new Date().toISOString(),
    plans: [], candy: { version: "shape-choice-v1", expected: 21, verdict: "match", answer: 21 }, prompt: "历史糖果原题" });
  assert.equal(typeof runner.retest, "function", "Automatic single-record retest is missing");
  const result = await runner.retest({ runIds: [source.id], operationId: randomUUID() });
  await waitFor(() => runner.get(result.runs[0].id).status === "completed");
  const run = runner.get(result.runs[0].id);
  assert.equal(run.prompt, "历史糖果原题");
  assert.equal(run.candy.verdict, "match");
  assert.equal(run.source, "manual");
  for (const key of ["favoriteId", "compareKey", "plans", "scheduledAt", "expiresAt"]) assert.equal(Object.hasOwn(run, key), false, key);
  assert.equal(run.retest.sourceMode, "automatic");
  assert.equal(run.retest.sourceTime, source.scheduledAt);
});

test("duplicate operations and restart retries reuse the created batch without new requests", async t => {
  const { runner, upstream, store, dir } = await setup(t);
  const source = await seed(runner), request = { runIds: [source.id], operationId: randomUUID() };
  assert.equal(typeof runner.retest, "function", "Idempotent retest is missing");
  const [first, duplicate] = await Promise.all([runner.retest(request), runner.retest(request)]);
  assert.equal(first.batchId, duplicate.batchId);
  assert.equal(first.runs[0].id, duplicate.runs[0].id);
  await waitFor(() => runner.get(first.runs[0].id).status === "completed" && !runner.busy(first.runs[0].id));
  await runner.close();
  const restoredStore = new RunStore(dir); await restoredStore.init();
  const restored = new Runner({ store: restoredStore, gateway: runner.gateway }); t.after(() => restored.close());
  const retry = await restored.retest(request);
  assert.equal(retry.batchId, first.batchId);
  assert.equal(upstream.seen.requests.length, 1);
  assert.ok((await store.get(first.runs[0].id)).retest);
  const other = await seed(restored);
  await assert.rejects(() => restored.retest({ runIds: [other.id], operationId: request.operationId }), /操作|重复/);
});

test("history cleanup and restart retain retest idempotency and cannot send again", async t => {
  const { runner, upstream, store, dir } = await setup(t);
  const source = await seed(runner), request = { runIds: [source.id], operationId: randomUUID() };
  const result = await runner.retest(request);
  await waitFor(() => runner.get(result.runs[0].id).status === "completed" && !runner.busy(result.runs[0].id));
  const cleanup = await runner.cleanup({ mode: "batch", batchId: result.batchId, runIds: result.runs.map(run => run.id), expectedProtectedIds: [] });
  assert.deepEqual(cleanup.removed, result.runs.map(run => run.id));
  assert.equal(runner.get(result.runs[0].id), null);
  await runner.close();

  const restoredStore = new RunStore(dir); await restoredStore.init();
  const restored = new Runner({ store: restoredStore, gateway: runner.gateway }); t.after(() => restored.close());
  const other = await seed(restored);
  await assert.rejects(() => restored.retest({ runIds: [other.id], operationId: request.operationId }), error => error.status === 409 && /不同的选择/.test(error.message));
  await assert.rejects(() => restored.retest(request), error => error.status === 409 && /复测|核对/.test(error.message));
  await assert.rejects(() => restored.retest({ ...request, operationId: request.operationId.toUpperCase() }), error => error.status === 409 && /复测|核对/.test(error.message));
  assert.equal(upstream.seen.requests.length, 1, "A cleared retest must not be generated a second time after restart");
});

test("complete legacy retest records without a durable receipt are adopted without sending again", async t => {
  const { runner, upstream, dir } = await setup(t);
  const source = await seed(runner), request = { runIds: [source.id], operationId: randomUUID() };
  const first = await runner.retest(request);
  await waitFor(() => runner.get(first.runs[0].id).status === "completed" && !runner.busy(first.runs[0].id));
  await rm(join(dir, ".retest-operations"), { recursive: true, force: true });
  await runner.close();

  const restoredStore = new RunStore(dir); await restoredStore.init();
  const restored = new Runner({ store: restoredStore, gateway: runner.gateway }); t.after(() => restored.close());
  const retry = await restored.retest(request);
  assert.equal(retry.batchId, first.batchId);
  assert.deepEqual(retry.runs.map(run => run.id), first.runs.map(run => run.id));
  assert.equal(upstream.seen.requests.length, 1, "Adopting a complete old result must not resend it");
});

test("cleanup before the first upgrade retry preserves complete and partial legacy operation IDs across restart", async context => {
  const { runner, upstream, dir } = await setup(context);
  const complete = await legacyRetest(runner), partial = await legacyRetest(runner, { incomplete: true });
  await runner.close();
  const store = new RunStore(dir); await store.init();
  const annotations = new Annotations(dir); await annotations.init();
  const upgraded = new Runner({ store, gateway: runner.gateway, annotations, retentionNow: () => Date.now() + 8 * 86400000 });
  for (const id of [...complete.request.runIds, ...partial.request.runIds]) await upgraded.annotate({ runId: id, protected: true, expectedRunRevision: 0 });
  const manual = await upgraded.cleanup({ mode: "batch", batchId: complete.result.roundId, expectedProtectedIds: [] });
  assert.deepEqual(manual.removed, [complete.result.id]);
  const expired = await upgraded.expireRetention();
  assert.deepEqual(expired.removed, [partial.result.id]);
  assert.equal(expired.skippedProtected, 3);
  await upgraded.close(); await annotations.close();

  const reopened = new RunStore(dir); await reopened.init();
  const restored = new Runner({ store: reopened, gateway: runner.gateway }); context.after(() => restored.close());
  for (const { request } of [complete, partial]) {
    for (const id of request.runIds) assert.ok(restored.get(id));
    await assert.rejects(restored.retest(request), { status: 409 });
  }
  assert.equal(upstream.seen.requests.length, 0);
});

test("a failed legacy receipt write preserves the retest result without blocking ordinary cleanup", async context => {
  const { runner, upstream, dir } = await setup(context, undefined, { retestOperationsMaxBytes: 80 });
  const { request, result } = await legacyRetest(runner), ordinary = await seed(runner);
  const annotations = runner.annotations = new Annotations(dir); await annotations.init(); context.after(() => annotations.close());
  await runner.annotate({ runId: request.runIds[0], protected: true, expectedRunRevision: 0 });
  const outcome = await runner.cleanup({ mode: "all" });
  assert.deepEqual(outcome.removed, [ordinary.id]);
  assert.deepEqual(outcome.errors.map(item => item.id), [result.id]);
  assert.match(outcome.errors[0].error, /复测/);
  assert.deepEqual(annotations.snapshot().pendingDeletes, {});
  assert.ok(await runner.store.get(result.id));
  await assert.rejects(runner.retest(request), { status: 413 });
  assert.equal(upstream.seen.requests.length, 0);
});

for (const unavailable of [false, true]) test(`startup ${unavailable ? "preserves" : "finishes"} a moved legacy retest without losing its operation ID`, async context => {
  const { runner, upstream, dir, store } = await setup(context);
  const { request, result } = await legacyRetest(runner);
  const annotations = new Annotations(dir); await annotations.init();
  const intents = await annotations.prepareOrphanRemoval([result.id]), token = intents[result.id];
  store.purgeDeletion = async () => { throw new Error("interrupted after moving legacy result"); };
  await assert.rejects(store.remove(result.id, token), /interrupted after moving/);
  await runner.close(); await annotations.close();
  if (unavailable) await mkdir(join(dir, ".retest-operations"));

  const upgraded = new RunStore(dir); await upgraded.init();
  const pending = new Annotations(dir); await pending.init(); context.after(() => pending.close());
  const recovery = await pending.reconcileOrphanRemovals(upgraded);
  if (unavailable) {
    assert.equal(recovery.paused, true);
    assert.equal(pending.snapshot().pendingDeletes[result.id].token, token);
    const saved = JSON.parse(await readFile(join(store.deletionPaths(token).tombstone, "run.json"), "utf8"));
    assert.equal(saved.id, result.id);
  } else {
    assert.deepEqual(recovery.removed, [result.id]);
    assert.deepEqual(await upgraded.deletionReceipts(), []);
  }
  const restored = new Runner({ store: upgraded, gateway: runner.gateway, annotations: pending }); context.after(() => restored.close());
  await assert.rejects(restored.retest(request), { status: unavailable ? 503 : 409 });
  assert.equal(upstream.seen.requests.length, 0);
  if (!unavailable) {
    const next = await restored.retest({ ...request, operationId: randomUUID() });
    await waitFor(() => restored.get(next.runs[0].id).status === "completed");
    assert.equal(upstream.seen.requests.length, 1);
  }
});

for (const issue of ["earlier protected tombstone", "damaged annotations", "orphaned tombstone"]) {
  test(`unverified legacy retest stays blocked after startup with ${issue}`, async context => {
    const { runner, upstream, dir, store } = await setup(context);
    const { request, result } = await legacyRetest(runner), known = await legacyRetest(runner);
    await runner.retest(known.request);
    const annotations = new Annotations(dir); await annotations.init();
    const ids = [result.id];
    if (issue === "earlier protected tombstone") {
      const first = await seed(runner);
      await annotations.save({ runId: first.id, protected: true, expectedRunRevision: 0 });
      ids.unshift(first.id);
    }
    const intents = await annotations.prepareOrphanRemoval(ids);
    store.purgeDeletion = async () => { throw new Error("interrupted after moving"); };
    for (const id of ids) await assert.rejects(store.remove(id, intents[id]), /interrupted after moving/);
    const path = join(store.deletionPaths(intents[result.id]).tombstone, "run.json"), before = await readFile(path);
    if (issue === "orphaned tombstone") await annotations.removeOrphans(ids);
    await runner.close(); await annotations.close();
    if (issue === "damaged annotations") await writeFile(annotations.file.path, "{");

    const reopened = new RunStore(dir); await reopened.init();
    const pending = new Annotations(dir); await pending.init(); context.after(() => pending.close());
    if (issue === "damaged annotations") assert.ok(pending.recoveryError);
    else {
      const recovery = await pending.reconcileOrphanRemovals(reopened);
      if (issue === "orphaned tombstone") assert.ok(recovery.receiptError);
      else assert.equal(recovery.paused, true);
    }
    const restored = new Runner({ store: reopened, gateway: runner.gateway, annotations: pending }); context.after(() => restored.close());
    assert.equal((await restored.retest(known.request)).batchId, known.result.roundId);
    await assert.rejects(restored.retest(request), { status: 503 });
    assert.deepEqual(await readFile(path), before);
    assert.equal(upstream.seen.requests.length, 0);
  });
}

for (const deferred of [false, true]) test(`rejected legacy result only blocks its own retest operation (${deferred ? "deferred" : "small"} read)`, async context => {
  const { runner, upstream, dir } = await setup(context);
  const { request, result } = await legacyRetest(runner), broken = await seed(runner);
  await runner.close();
  const rejected = JSON.parse(await readFile(result.files.metadata, "utf8"));
  if (deferred) {
    rejected.content = "x".repeat(256 * 1024);
    delete rejected.retest.sourceBatchId;
  } else rejected.status = "invalid-old-state";
  const original = JSON.stringify(rejected);
  await writeFile(result.files.metadata, original);
  await writeFile(broken.files.metadata, "{");

  const store = new RunStore(dir);
  assert.equal((await store.init()).unreadable, 2);
  const restored = new Runner({ store, gateway: runner.gateway }); context.after(() => restored.close());
  assert.equal(restored.get(result.id), null);
  await assert.rejects(restored.retest(request), { status: 409 });
  await assert.rejects(restored.retest({ ...request, operationId: request.operationId.toUpperCase() }), { status: 409 });
  assert.equal(upstream.seen.requests.length, 0);
  const fresh = await restored.retest({ ...request, operationId: randomUUID() });
  await waitFor(() => restored.get(fresh.runs[0].id).status === "completed");
  assert.equal(upstream.seen.requests.length, 1);
  assert.equal(await readFile(result.files.metadata, "utf8"), original);
});

test("damaged annotations alone do not block retesting when no moved run needs verification", async context => {
  const { runner, upstream, dir } = await setup(context), source = await seed(runner);
  await runner.close();
  await mkdir(join(dir, ".annotations"));
  await mkdir(join(dir, ".model-lab-deleting-not-a-token"));
  const annotations = new Annotations(dir); await annotations.init(); context.after(() => annotations.close());
  assert.ok(annotations.recoveryError);
  const store = new RunStore(dir); await store.init();
  const restored = new Runner({ store, gateway: runner.gateway, annotations }); context.after(() => restored.close());
  const created = await restored.retest({ runIds: [source.id], operationId: randomUUID() });
  await waitFor(() => restored.get(created.runs[0].id).status === "completed");
  assert.equal(upstream.seen.requests.length, 1);
});

test("partial cleanup of a multi-source retest stays fail-closed", async t => {
  const { runner, upstream } = await setup(t), batchId = randomUUID();
  const firstSource = await seed(runner, { batchId }), secondSource = await seed(runner, { batchId, model: "fixture/two" });
  const request = { runIds: [firstSource.id, secondSource.id], operationId: randomUUID() };
  const result = await runner.retest(request);
  await waitFor(() => result.runs.every(run => runner.get(run.id).status === "completed" && !runner.busy(run.id)));
  assert.equal(upstream.seen.requests.length, 2);
  await runner.store.remove(result.runs[0].id);
  runner.runs.delete(result.runs[0].id);
  await assert.rejects(() => runner.retest(request), error => error.status === 409 && /不完整|核对/.test(error.message));
  assert.equal(upstream.seen.requests.length, 2, "A partially cleaned operation must never dispatch a replacement request");
});

test("unreadable durable retest operation state blocks new physical requests", async t => {
  const { runner, upstream, dir } = await setup(t), source = await seed(runner);
  const operationDir = join(dir, ".retest-operations"); await mkdir(operationDir);
  await writeFile(join(operationDir, "state.json"), JSON.stringify({ schema: 1, revision: 0, operations: [] }));
  await assert.rejects(() => runner.retest({ runIds: [source.id], operationId: randomUUID() }), error => error.status === 503);
  assert.equal(upstream.seen.requests.length, 0, "An unavailable idempotency store must fail before dispatch");
});

test("valid JSON with incomplete retest receipts stays fail-closed", async t => {
  for (const incomplete of ["missing-field", "missing-member"]) {
    const { runner, upstream, dir } = await setup(t), first = await seed(runner), second = await seed(runner, { model: "fixture/two" });
    const operationId = randomUUID(), runIds = incomplete === "missing-member" ? [first.id, second.id] : [first.id];
    const selectionHash = createHash("sha256").update([...runIds].sort().join("\n")).digest("hex");
    const receipt = { selectionHash, sourceIds: incomplete === "missing-member" ? [first.id] : [first.id], state: "reserved", createdAt: new Date().toISOString() };
    if (incomplete === "missing-member") receipt.roundId = randomUUID();
    const operationDir = join(dir, ".retest-operations"); await mkdir(operationDir);
    await writeFile(join(operationDir, "state.json"), JSON.stringify({ schema: 1, revision: 1, operations: { [operationId]: receipt } }));
    await assert.rejects(() => runner.retest({ runIds, operationId }), error => error.status === (incomplete === "missing-member" ? 409 : 503));
    assert.equal(upstream.seen.requests.length, 0, `Incomplete receipt case ${incomplete} must not dispatch`);
  }
});

test("duplicate case-folded retest receipt keys fail closed before dispatch", async t => {
  const { runner, upstream, dir } = await setup(t), source = await seed(runner), operationId = randomUUID();
  const receipt = { selectionHash: createHash("sha256").update(source.id).digest("hex"), sourceIds: [source.id], roundId: randomUUID(),
    state: "reserved", createdAt: new Date().toISOString() };
  const operationDir = join(dir, ".retest-operations"); await mkdir(operationDir);
  await writeFile(join(operationDir, "state.json"), JSON.stringify({ schema: 1, revision: 2,
    operations: { [operationId]: receipt, [operationId.toUpperCase()]: { ...receipt, roundId: randomUUID() } } }));
  await assert.rejects(() => runner.retest({ runIds: [source.id], operationId }), error => error.status === 503);
  assert.equal(upstream.seen.requests.length, 0, "Ambiguous credentials must block dispatch");
});

test("retest credential replacement failure blocks dispatch", async t => {
  const { runner, upstream } = await setup(t), source = await seed(runner), operationId = randomUUID();
  const file = await runner.ensureRetestOperations(), replace = file.replace.bind(file);
  file.replace = async (path, ...args) => {
    if (path === file.path) { const error = new Error("Injected credential rename failure"); error.code = "EIO"; throw error; }
    return replace(path, ...args);
  };
  await assert.rejects(() => runner.retest({ runIds: [source.id], operationId }), error => error.status === 503 && /未发送请求/.test(error.message));
  assert.equal(runner.queue.length, 0);
  assert.equal(upstream.seen.requests.length, 0, "A credential replacement failure must happen before dispatch");
});

test("durable retest operation capacity is bounded and refuses before dispatch", async t => {
  const { runner, upstream } = await setup(t, undefined, { retestOperationsMaxBytes: 360 });
  const source = await seed(runner);
  const first = await runner.retest({ runIds: [source.id], operationId: randomUUID() });
  await waitFor(() => runner.get(first.runs[0].id).status === "completed" && !runner.busy(first.runs[0].id));
  assert.equal(upstream.seen.requests.length, 1);
  await assert.rejects(() => runner.retest({ runIds: [source.id], operationId: randomUUID() }), error => error.status === 413 && /未发送请求/.test(error.message));
  assert.equal(upstream.seen.requests.length, 1, "Capacity rejection must happen before gateway dispatch");
});

test("malformed operation IDs cannot create untraceable or non-idempotent retests", async t => {
  const { runner, upstream } = await setup(t), source = await seed(runner);
  await assert.rejects(() => runner.retest({ runIds: [source.id], operationId: [randomUUID()] }), /操作标识/);
  assert.equal(runner.list().length, 1);
  assert.equal(upstream.seen.requests.length, 0);
});

test("unavailable and active sources are explained and an invalid selection starts nothing", async t => {
  const { runner, upstream } = await setup(t);
  const batchId = randomUUID();
  const sources = await Promise.all([
    seed(runner, { batchId, status: "running" }), seed(runner, { batchId, model: "fixture/missing" }),
    seed(runner, { batchId, effort: "impossible" }), seed(runner, { batchId, prompt: undefined }), seed(runner, { batchId, status: "cancelled" }),
  ]);
  assert.equal(typeof runner.previewRetest, "function", "Retest eligibility checks are missing");
  const preview = await runner.previewRetest({ runIds: sources.map(run => run.id) });
  assert.deepEqual(preview.items.map(item => item.available), [false, false, false, false, true]);
  assert.ok(preview.items.slice(0, 4).every(item => item.reason));
  await assert.rejects(() => runner.retest({ runIds: sources.slice(0, 2).map(run => run.id), operationId: randomUUID() }));
  assert.equal(upstream.seen.requests.length, 0);
});

test("a malformed original automatic timestamp blocks retest before creating an untraceable result", async t => {
  const { runner, upstream } = await setup(t);
  const source = await seed(runner, { source: "automatic", scheduledAt: "not-a-time" });
  const preview = await runner.previewRetest({ runIds: [source.id] });
  assert.equal(preview.items[0].available, false); assert.match(preview.items[0].reason, /时间/);
  await assert.rejects(() => runner.retest({ runIds: [source.id], operationId: randomUUID() }), /时间/);
  assert.equal(upstream.seen.requests.length, 0); assert.equal(runner.list().length, 1);
});

test("retest rejects multiple automatic times, unrelated manual batches and mixed kinds", async t => {
  const { runner, upstream } = await setup(t), roundId = randomUUID();
  const auto = await seed(runner, { source: "automatic" }), otherAuto = await seed(runner, { source: "automatic" });
  const one = await seed(runner, { roundId }), two = await seed(runner);
  const candy = await seed(runner, { roundId, kind: "candy", candy: { version: "shape-choice-v1", expected: 21 } });
  assert.equal(typeof runner.retest, "function", "Retest source scope validation is missing");
  for (const records of [[auto, otherAuto], [one, two], [one, candy], [one, one]]) {
    await assert.rejects(() => runner.retest({ runIds: records.map(run => run.id), operationId: randomUUID() }));
  }
  assert.equal(upstream.seen.requests.length, 0);
});

test("retest rolls back every child batch before any request starts when saving fails", async t => {
  const { runner, upstream, store, dir } = await setup(t), roundId = randomUUID();
  const first = await seed(runner, { roundId }), second = await seed(runner, { roundId, model: "fixture/two" });
  const save = store.save.bind(store); let writes = 0;
  store.save = async record => { const saved = await save(record); if (++writes === 2) throw new Error("Retest disk failure"); return saved; };
  assert.equal(typeof runner.retest, "function", "Atomic retest creation is missing");
  await assert.rejects(() => runner.retest({ runIds: [first.id, second.id], operationId: randomUUID() }), /Retest disk failure/);
  assert.equal(runner.list().length, 2); assert.equal(store.list().length, 2);
  assert.equal(runner.queue.length, 0); assert.equal(upstream.seen.requests.length, 0);
  assert.equal((await readdir(dir)).filter(name => /^[0-9a-f-]{36}$/i.test(name)).length, 2);
});

test("fingerprint retest reuses all original challenges, interface, account and old bank without changing the current pointer", async t => {
  const dir = await temporary(t), upstream = await fingerprintGateway(t, { bank: referenceFixture("download") });
  const store = new RunStore(dir); await store.init();
  const bank = new FingerprintBank({ dir: join(dir, ".fingerprint-bank"), source: upstream.url + "/data/" });
  const originalBank = await bank.install(referenceFixture("original", true).cache);
  bank.current = await bank.install(referenceFixture("current", true).cache);
  const runner = new Runner({ store, bank, gateway: new Gateway({ url: upstream.url }) });
  t.after(async () => { await runner.close(); await bank.close(); });
  const challenges = ["原题一", "Original probe two", "Ancienne question trois"].map((prompt, index) => ({ id: `original-${index}`, prompt, expected_count: 280 }));
  const source = await seed(runner, { kind: "fingerprint", model: "fixture/chat", prompt: undefined, bank: originalBank.meta,
    api: "chat_completions", requestedApi: "auto", strict: true, serviceTier: "fast", account: "北冥", challenges,
    samples: challenges.map(challenge => ({ state: "complete", raw_text: "原回答", text: "原回答", count: 280, expected_count: challenge.expected_count })) });
  const pointer = await readFile(join(bank.dir, "current.json"), "utf8");
  assert.equal(typeof runner.retest, "function", "Fingerprint original-condition retest is missing");
  const result = await runner.retest({ runIds: [source.id], operationId: randomUUID() });
  await waitFor(() => upstream.seen.requests.length === 3);
  await waitFor(() => !runner.busy(result.runs[0].id) && !["queued", "running"].includes(runner.get(result.runs[0].id).status));
  const run = runner.get(result.runs[0].id);
  assert.deepEqual(run.challenges, challenges); assert.equal(run.bank.sha256, originalBank.meta.sha256);
  assert.equal(run.strict, true); assert.equal(run.api, "chat_completions"); assert.equal(run.serviceTier, "fast");
  assert.equal(run.account, "北冥");
  assert.deepEqual(upstream.seen.requests.map(item => item.payload.messages.at(-1).content), challenges.map(challenge => challenge.prompt));
  assert.ok(upstream.seen.requests.every(item => item.headers["x-magpie-account"] === encodeURIComponent("北冥")));
  assert.equal(await readFile(join(bank.dir, "current.json"), "utf8"), pointer);
  assert.equal(bank.current.meta.builtAt, "current");
});

test("missing or corrupted historical fingerprint bank blocks retest without downloading a replacement", async t => {
  const dir = await temporary(t), upstream = await fingerprintGateway(t, { bank: referenceFixture("download") });
  const store = new RunStore(dir); await store.init();
  const bank = new FingerprintBank({ dir: join(dir, ".fingerprint-bank"), source: upstream.url + "/data/" });
  const originalBank = await bank.install(referenceFixture("original", true).cache);
  const runner = new Runner({ store, bank, gateway: new Gateway({ url: upstream.url }) });
  t.after(async () => { await runner.close(); await bank.close(); });
  const challenges = [0, 1, 2].map(index => ({ id: `original-${index}`, prompt: `原题 ${index}`, expected_count: 280 }));
  const source = await seed(runner, { kind: "fingerprint", model: "fixture/chat", bank: originalBank.meta, api: "chat_completions", requestedApi: "auto", strict: false,
    serviceTier: "default", account: "", challenges, samples: challenges.map(() => ({ state: "complete", raw_text: "old", text: "old" })) });
  assert.equal(typeof runner.previewRetest, "function", "Historical bank validation is missing");
  const path = join(bank.dir, `${originalBank.meta.sha256}.bin`);
  for (const corruption of [false, true]) {
    if (corruption) await writeFile(path, "damaged"); else await rm(path);
    const preview = await runner.previewRetest({ runIds: [source.id] });
    assert.equal(preview.items[0].available, false); assert.match(preview.items[0].reason, /参考库/);
    await assert.rejects(() => runner.retest({ runIds: [source.id], operationId: randomUUID() }), /参考库/);
  }
  assert.equal(upstream.seen.downloads.length, 0); assert.equal(upstream.seen.requests.length, 0);
});

test("a catalog refresh during fingerprint preparation keeps the validated models for the whole retest", async t => {
  const dir = await temporary(t), upstream = await fingerprintGateway(t);
  const store = new RunStore(dir); await store.init();
  const bank = new FingerprintBank({ dir: join(dir, ".fingerprint-bank") });
  const snapshot = await bank.install(referenceFixture("original", true).cache);
  const runner = new Runner({ store, bank, gateway: new Gateway({ url: upstream.url }) });
  t.after(async () => { await runner.close(); await bank.close(); });
  const batchId = randomUUID(), challenges = [0, 1, 2].map(index => ({ id: `original-${index}`, prompt: `Original probe ${index}`, expected_count: 280 }));
  const fields = { batchId, kind: "fingerprint", bank: snapshot.meta, api: "chat_completions", requestedApi: "auto", strict: false,
    serviceTier: "default", account: "", challenges, samples: challenges.map(() => ({ state: "complete", raw_text: "old", text: "old" })) };
  const first = await seed(runner, { ...fields, model: "fixture/chat" }), second = await seed(runner, { ...fields, model: "fixture/messages" });
  const loadSnapshot = bank.loadSnapshot.bind(bank); let release, preparing = false;
  bank.loadSnapshot = async sha => { preparing = true; await new Promise(resolve => { release = resolve; }); return loadSnapshot(sha); };
  const completion = runner.retest({ runIds: [first.id, second.id], operationId: randomUUID() });
  await waitFor(() => preparing);
  runner.gateway.models = async () => [];
  await runner.models(true);
  release();
  const result = await completion;
  assert.deepEqual(result.runs.map(run => run.model), [first.model, second.model]);
  await waitFor(() => result.runs.every(run => !runner.busy(run.id) && !["queued", "running"].includes(runner.get(run.id).status)));
  assert.equal(upstream.seen.requests.length, 6);
  assert.ok(upstream.seen.requests.every(request => [first.model, second.model].includes(request.payload.model)));
});

test("restart rejects malformed retest links while retaining ordinary old history", async t => {
  const { runner, dir } = await setup(t);
  const old = await seed(runner), bad = await seed(runner, { retest: { sourceRunId: "../bad", sourceTime: "not-a-date" } });
  const restored = new RunStore(dir); await restored.init();
  assert.ok(restored.records.has(old.id));
  assert.equal(restored.records.has(bad.id), false, "Malformed source links must not reach the UI after restart");
});

test("restart rejects arrays in retest identifiers while keeping valid source links", async t => {
  const { runner, dir } = await setup(t);
  const link = { sourceRunId: randomUUID(), sourceBatchId: randomUUID(), operationId: randomUUID(), sourceMode: "manual",
    sourceTime: "2026-11-20T01:00:00Z", selectionHash: "a".repeat(64) };
  const valid = await seed(runner, { retest: link });
  const malformed = [];
  for (const key of ["sourceRunId", "sourceBatchId", "operationId"]) malformed.push(await seed(runner, { retest: { ...link, [key]: [link[key]] } }));
  const restored = new RunStore(dir); await restored.init();
  assert.ok(restored.records.has(valid.id));
  assert.deepEqual(malformed.map(run => restored.records.has(run.id)), [false, false, false]);
  assert.equal(restored.unreadable, 3);
});
