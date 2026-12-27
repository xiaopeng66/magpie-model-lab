import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Annotations } from "../lib/annotations.mjs";
import { RunStore } from "../lib/store.mjs";
import { Runner } from "../lib/runner.mjs";
import { readDataOwner } from "../lib/data-owner.mjs";
import { fakeGateway, startTestServer, temporary } from "./helpers.mjs";

async function setup(t) {
  const dir = await temporary(t), id = randomUUID(), store = new RunStore(dir);
  await store.init();
  const at = new Date().toISOString();
  await store.save({ id, batchId: id, model: "fixture/one", status: "completed", createdAt: at, finishedAt: at, content: "reply", reasoning: "", html: "" });
  const annotations = new Annotations(dir); await annotations.init();
  await annotations.save({ runId: id, expectedRevision: 0, note: "keep with record" });
  const runner = new Runner({ store, gateway: {}, annotations });
  t.after(async () => { await runner.close(); await annotations.close(); });
  return { dir, id, store, annotations, runner };
}

test("failed final annotation commit is recovered after the record directory is gone", async t => {
  const { dir, id, store, annotations, runner } = await setup(t);
  const replace = annotations.file.replace.bind(annotations.file);
  annotations.file.replace = async (path, value, verifyCurrent) => {
    if (path === annotations.file.path && !Object.hasOwn(value.pendingDeletes || {}, id) && !Object.hasOwn(value.byRunId, id)) throw new Error("simulated final annotation commit failure");
    return replace(path, value, verifyCurrent);
  };
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.removed, [id]);
  assert.equal(result.annotationErrors.length, 1);
  assert.equal((await lstat(store.path(id)).catch(error => error.code)), "ENOENT");
  assert.match(annotations.snapshot().pendingDeletes[id].token, /^[0-9a-f-]{36}$/i);

  await runner.close(); await annotations.close();
  const restoredStore = new RunStore(dir); await restoredStore.init();
  const restored = new Annotations(dir); await restored.init();
  const recovery = await restored.reconcileOrphanRemovals(restoredStore);
  assert.deepEqual(recovery.removed, [id]);
  assert.equal(restored.detail(id).annotation, null);
  assert.deepEqual(restored.snapshot().pendingDeletes, {});
  await restored.close();
});

test("successful record cleanup scrubs removed annotations from the recovery snapshot", async t => {
  const { dir, id, store, annotations, runner } = await setup(t);
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.removed, [id]);
  const previous = JSON.parse(await readFile(join(dir, ".annotations", "state.previous.json"), "utf8"));
  assert.equal(previous.byRunId[id], undefined);
  assert.equal(previous.pendingDeletes?.[id], undefined);
  assert.equal(annotations.detail(id).annotation, null);
  assert.equal((await lstat(store.path(id)).catch(error => error.code)), "ENOENT");
});

test("receipt cleanup removes nested output and a directory link without touching its target", async context => {
  const { id, store, runner } = await setup(context);
  const external = await temporary(context), nested = join(store.path(id), "nested");
  await mkdir(nested);
  await writeFile(join(nested, "result.txt"), "nested output");
  await writeFile(join(external, "keep.txt"), "independent");
  await symlink(external, join(store.path(id), "linked"), process.platform === "win32" ? "junction" : "dir");
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.removed, [id]);
  assert.deepEqual(await store.deletionReceipts(), []);
  assert.equal(await readFile(join(external, "keep.txt"), "utf8"), "independent");
});

test("failure to persist deletion intent leaves the physical run intact", async t => {
  const { id, store, annotations, runner } = await setup(t);
  const replace = annotations.file.replace.bind(annotations.file);
  annotations.file.replace = async (path, value, verifyCurrent) => {
    if (path === annotations.file.path && Object.hasOwn(value.pendingDeletes || {}, id)) throw new Error("simulated intent write failure");
    return replace(path, value, verifyCurrent);
  };
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.removed, []);
  assert.equal(result.annotationErrors.length, 1);
  assert.equal((await lstat(store.path(id))).isDirectory(), true);
  assert.equal(annotations.detail(id).annotation.note, "keep with record");
});

test("startup reconciliation keeps notes when a pending run path still exists", async t => {
  const { dir, id, store, annotations } = await setup(t);
  await annotations.prepareOrphanRemoval([id]);
  await annotations.close();
  const restored = new Annotations(dir); await restored.init();
  const recovery = await restored.reconcileOrphanRemovals(store);
  assert.deepEqual(recovery.removed, []);
  assert.equal(restored.detail(id).annotation.note, "keep with record");
  assert.deepEqual(restored.snapshot().pendingDeletes, {});
  await restored.close();
});

test("startup reconciliation pauses and preserves notes when a pending run path becomes a symlink", async t => {
  const { dir, id, store, annotations } = await setup(t);
  await annotations.prepareOrphanRemoval([id]);
  const moved = join(dir, "moved-run");
  await rename(store.path(id), moved);
  await symlink(moved, store.path(id), process.platform === "win32" ? "junction" : "dir");
  await annotations.close();
  const restored = new Annotations(dir); await restored.init();
  const recovery = await restored.reconcileOrphanRemovals(store);
  assert.equal(recovery.paused, true);
  assert.equal(restored.detail(id).annotation.note, "keep with record");
  assert.equal(typeof restored.snapshot().pendingDeletes[id].token, "string");
  assert.equal((await lstat(join(moved, "run.json"))).isFile(), true);
  await restored.close();
});

test("an externally moved pending run is not mistaken for a completed deletion", async t => {
  const { dir, id, store, annotations, runner } = await setup(t);
  const intent = await annotations.prepareOrphanRemoval([id]);
  const moved = join(dir, "moved-run");
  await rename(store.path(id), moved);
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.removed, []);
  assert.equal(result.errors.length, 1);
  assert.equal(annotations.detail(id).annotation.note, "keep with record");
  await runner.close(); await annotations.close();

  const restoredStore = new RunStore(dir); await restoredStore.init();
  const restored = new Annotations(dir); await restored.init();
  const recovery = await restored.reconcileOrphanRemovals(restoredStore);
  assert.equal(recovery.paused, true);
  assert.equal(restored.detail(id).annotation.note, "keep with record");
  assert.equal(restored.snapshot().pendingDeletes[id].token, intent[id]);
  assert.equal((await lstat(join(moved, "run.json"))).isFile(), true);
  await restored.close();
});

test("a failure after rename but before the moved receipt recovers the intended deletion", async t => {
  const { dir, id, store, annotations, runner } = await setup(t);
  const writeReceipt = store.writeDeletionReceipt.bind(store);
  store.writeDeletionReceipt = async (runId, token, phase, directoryId) => {
    if (phase === "moved") throw new Error("simulated interruption after rename");
    return writeReceipt(runId, token, phase, directoryId);
  };
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.removed, []);
  assert.equal(result.errors.length, 1);
  assert.equal(annotations.detail(id).annotation.note, "keep with record");
  const { token } = annotations.snapshot().pendingDeletes[id];
  assert.equal((await store.readDeletionReceipt(token)).phase, "prepared");
  assert.ok((await lstat(store.deletionPaths(token).tombstone)).isDirectory());
  store.writeDeletionReceipt = writeReceipt;
  await runner.close(); await annotations.close();

  const restoredStore = new RunStore(dir); await restoredStore.init();
  const restored = new Annotations(dir); await restored.init();
  const recovery = await restored.reconcileOrphanRemovals(restoredStore);
  assert.deepEqual(recovery.removed, [id]);
  assert.equal(restored.detail(id).annotation, null);
  assert.deepEqual(restored.snapshot().pendingDeletes, {});
  assert.deepEqual(await restoredStore.deletionReceipts(), []);
  await restored.close();
});

test("a prepared deletion that has not moved preserves the run and discards the intent on restart", async t => {
  const { dir, id, store, annotations, runner } = await setup(t);
  store.checkDeletionDirectory = async () => { throw new Error("simulated interruption before rename"); };
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.removed, []);
  assert.equal(result.errors.length, 1);
  const { token } = annotations.snapshot().pendingDeletes[id];
  assert.equal((await store.readDeletionReceipt(token)).phase, "prepared");
  await runner.close(); await annotations.close();

  const restoredStore = new RunStore(dir); await restoredStore.init();
  const restored = new Annotations(dir); await restored.init();
  assert.deepEqual(await restored.reconcileOrphanRemovals(restoredStore), { removed: [] });
  assert.equal(restored.detail(id).annotation.note, "keep with record");
  assert.deepEqual(restored.snapshot().pendingDeletes, {});
  assert.equal(await restoredStore.readDeletionReceipt(token), null);
  assert.ok(await restoredStore.get(id));
  await restored.close();
});

test("a moved receipt without its tombstone does not prove that records were deleted", async t => {
  const { dir, id, store, annotations, runner } = await setup(t);
  const writeReceipt = store.writeDeletionReceipt.bind(store), moved = join(dir, "externally-moved");
  store.writeDeletionReceipt = async (runId, token, phase, directoryId) => {
    await writeReceipt(runId, token, phase, directoryId);
    if (phase === "moved") await rename(store.deletionPaths(token).tombstone, moved);
  };
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.removed, []);
  assert.equal(result.errors.length, 1);
  const { token } = annotations.snapshot().pendingDeletes[id];
  assert.equal((await store.readDeletionReceipt(token)).phase, "moved");
  await runner.close(); await annotations.close();

  const restoredStore = new RunStore(dir); await restoredStore.init();
  const restored = new Annotations(dir); await restored.init();
  assert.equal((await restored.reconcileOrphanRemovals(restoredStore)).paused, true);
  assert.equal(restored.detail(id).annotation.note, "keep with record");
  assert.deepEqual(restored.snapshot().pendingDeletes[id], { token });
  assert.equal((await restoredStore.readDeletionReceipt(token)).phase, "moved");
  assert.ok((await lstat(join(moved, "run.json"))).isFile());
  await restored.close();
});

for (const timing of ["before", "after"]) test(`cleanup recovers an interruption ${timing} the purge receipt without retaining a deleted note`, async context => {
  const { dir, id, store, annotations, runner } = await setup(context);
  const writeReceipt = store.writeDeletionReceipt.bind(store);
  store.writeDeletionReceipt = async (runId, token, phase, directoryId) => {
    if (phase === "purged" && timing === "before") throw new Error("interrupted before receipt");
    await writeReceipt(runId, token, phase, directoryId);
    if (phase === "purged") throw new Error("interrupted after receipt");
  };
  const result = await runner.cleanup({ mode: "all" });
  assert.equal(result.errors.length, 1);
  const { token } = annotations.snapshot().pendingDeletes[id];
  assert.equal(annotations.detail(id).annotation.note, "keep with record");
  await runner.close(); await annotations.close();

  const reopened = new RunStore(dir); await reopened.init();
  const restored = new Annotations(dir); await restored.init();
  context.after(() => restored.close());
  assert.deepEqual(await restored.reconcileOrphanRemovals(reopened), { removed: [id] });
  assert.equal(restored.detail(id).annotation, null);
  assert.deepEqual(restored.snapshot().pendingDeletes, {});
  const previous = JSON.parse(await readFile(join(dir, ".annotations", "state.previous.json"), "utf8"));
  assert.equal(previous.byRunId[id], undefined);
  assert.equal(previous.pendingDeletes?.[id], undefined);
  assert.deepEqual(await reopened.deletionReceipts(), []);
  await assert.rejects(lstat(reopened.deletionPaths(token).tombstone), { code: "ENOENT" });
  assert.deepEqual(await restored.reconcileOrphanRemovals(reopened), { removed: [] });
});

for (const timing of ["before", "after"]) test(`cleanup preserves new files appearing ${timing} the purge receipt across restarts`, async context => {
  const { dir, id, store, annotations, runner } = await setup(context);
  const syncDirectory = store.syncDataDirectory.bind(store);
  store.syncDataDirectory = async path => {
    await syncDirectory(path);
    if (timing === "before" && path && path !== dir) await writeFile(join(path, "after.txt"), "new file", { flag: "wx" });
  };
  const writeReceipt = store.writeDeletionReceipt.bind(store);
  store.writeDeletionReceipt = async (runId, token, phase, directoryId) => {
    await writeReceipt(runId, token, phase, directoryId);
    if (phase !== "purged" || timing !== "after") return;
    const { tombstone } = store.deletionPaths(token);
    await mkdir(tombstone, { recursive: true });
    await writeFile(join(tombstone, "after.txt"), "new file");
  };
  const result = await runner.cleanup({ mode: "all" });
  assert.deepEqual(result.removed, []);
  const { token } = annotations.snapshot().pendingDeletes[id];
  assert.equal(await readFile(join(store.deletionPaths(token).tombstone, "after.txt"), "utf8"), "new file");
  await runner.close(); await annotations.close();
  const reopened = new RunStore(dir); await reopened.init();
  const restored = new Annotations(dir); await restored.init();
  context.after(() => restored.close());
  assert.equal((await restored.reconcileOrphanRemovals(reopened)).paused, true);
  assert.equal(await readFile(join(reopened.deletionPaths(token).tombstone, "after.txt"), "utf8"), "new file");
  assert.equal(restored.detail(id).annotation.note, "keep with record");
});

test("failed deletion does not acknowledge a new note or protection that recovery would discard", async context => {
  const { id, store, annotations, runner } = await setup(context);
  store.purgeDeletion = async () => { throw new Error("interrupted after move"); };
  assert.equal((await runner.cleanup({ mode: "all" })).errors.length, 1);
  const revision = annotations.revision, expectedRunRevision = annotations.detail(id).runRevision;
  await assert.rejects(runner.annotate({ runId: id, expectedRunRevision, protected: true }), { status: 423, message: /清理/ });
  await assert.rejects(runner.annotate({ runId: id, expectedRevision: revision, note: "later note" }), { status: 423, message: /清理/ });
  assert.equal(annotations.revision, revision);
  assert.equal(annotations.detail(id).annotation.note, "keep with record");
  assert.equal(annotations.isProtected(id), false);
});

test("startup preserves an already protected run left in a pending deletion by an earlier version", async context => {
  const { dir, id, store, annotations, runner } = await setup(context);
  store.purgeDeletion = async () => { throw new Error("interrupted after move"); };
  assert.equal((await runner.cleanup({ mode: "all" })).errors.length, 1);
  const legacy = annotations.snapshot(), { token } = legacy.pendingDeletes[id];
  legacy.byRunId[id].protected = true;
  legacy.byRunId[id].revision++;
  legacy.revision++;
  await annotations.file.commit(legacy);
  await runner.close(); await annotations.close();
  const reopened = new RunStore(dir); await reopened.init();
  const restored = new Annotations(dir); await restored.init();
  context.after(() => restored.close());
  assert.equal((await restored.reconcileOrphanRemovals(reopened)).paused, true);
  assert.equal(restored.isProtected(id), true);
  assert.equal(restored.snapshot().pendingDeletes[id].token, token);
  assert.equal(await readFile(join(reopened.deletionPaths(token).tombstone, "response.txt"), "utf8"), "reply");
});

test("a protected run that never moved can cancel its pending deletion and accept notes again", async context => {
  const { dir, id, store, annotations, runner } = await setup(context);
  store.checkDeletionDirectory = async () => { throw new Error("interrupted before move"); };
  assert.equal((await runner.cleanup({ mode: "all" })).errors.length, 1);
  const legacy = annotations.snapshot();
  legacy.byRunId[id].restoreProtection = true;
  await annotations.file.commit(legacy);
  await runner.close(); await annotations.close();
  const reopened = new RunStore(dir); await reopened.init();
  const restored = new Annotations(dir); await restored.init();
  context.after(() => restored.close());
  assert.deepEqual(await restored.reconcileOrphanRemovals(reopened), { removed: [] });
  assert.deepEqual(restored.snapshot().pendingDeletes, {});
  assert.deepEqual(await reopened.deletionReceipts(), []);
  assert.equal((await reopened.get(id)).content, "reply");
  const updated = await restored.save({ runId: id, expectedRevision: restored.revision, note: "updated" });
  assert.equal(updated.annotation.protected, true);
  assert.equal(updated.annotation.note, "updated");
});

test("startup retains receipts without proof of deletion and removes only expired receipt temporaries", async t => {
  const { dir, id, store, annotations } = await setup(t);
  const pendingToken = randomUUID(), finishedToken = randomUUID(), otherId = randomUUID();
  const { receipt, tombstone } = store.deletionPaths(pendingToken);
  const finished = store.deletionPaths(finishedToken).receipt;
  await mkdir(tombstone);
  await writeFile(receipt, JSON.stringify({ schema: 1, id, token: pendingToken, phase: "moved" }));
  await writeFile(finished, JSON.stringify({ schema: 1, id: otherId, token: finishedToken, phase: "purged" }));
  const old = Date.now() / 1000 - 2 * 86400;
  const expired = receipt + "." + randomUUID() + ".tmp", fresh = receipt + "." + randomUUID() + ".tmp";
  const unknown = receipt + ".not-owned.tmp", directory = receipt + "." + randomUUID() + ".tmp";
  const oversized = receipt + "." + randomUUID() + ".tmp";
  await mkdir(directory); await utimes(directory, old, old);
  for (const name of [expired, unknown, oversized]) { await writeFile(name, name === oversized ? Buffer.alloc(1025) : "partial"); await utimes(name, old, old); }
  await writeFile(fresh, "recent");

  const recovery = await annotations.reconcileOrphanRemovals(store);
  assert.match(recovery.receiptError, /残留清理凭据无法确认/);
  assert.equal((await store.readDeletionReceipt(pendingToken)).phase, "moved");
  assert.ok((await lstat(tombstone)).isDirectory());
  assert.equal(await store.readDeletionReceipt(finishedToken), null);
  await assert.rejects(lstat(expired), { code: "ENOENT" });
  for (const name of [fresh, unknown, directory, oversized]) assert.ok(await lstat(name));
  assert.equal(annotations.detail(id).annotation.note, "keep with record");
});

test("a failed startup reconciliation commit keeps notes, intent and the purged receipt", async t => {
  const { dir, id, store, annotations, runner } = await setup(t);
  const intents = await annotations.prepareOrphanRemoval([id]), token = intents[id];
  await store.remove(id, token); await runner.close(); await annotations.close();
  const restored = new Annotations(dir); await restored.init();
  restored.file.commit = async () => { throw new Error("simulated write failure during recovery"); };
  const result = await restored.reconcileOrphanRemovals(store);
  assert.equal(result.paused, true);
  assert.deepEqual(result.removed, [id]);
  assert.equal(restored.detail(id).annotation.note, "keep with record");
  assert.deepEqual(restored.snapshot().pendingDeletes[id], { token });
  assert.equal((await store.readDeletionReceipt(token)).phase, "purged");
  await restored.close();
});

test("server reconciles only under data ownership and pauses cleanup on inspection failure", async t => {
  const { dir, id, store, annotations, runner } = await setup(t);
  await annotations.prepareOrphanRemoval([id]);
  await store.remove(id);
  await runner.close(); await annotations.close();

  const original = RunStore.prototype.reconcileDeletion;
  let ownerObserved = false;
  RunStore.prototype.reconcileDeletion = async function () {
    ownerObserved = Boolean((await readDataOwner(this.dir))?.token);
    throw new Error("simulated reconciliation inspection failure");
  };
  t.after(() => { RunStore.prototype.reconcileDeletion = original; });
  const upstream = await fakeGateway(t);
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url });
  t.after(() => service.close());
  assert.equal(ownerObserved, true, "startup must acquire the data owner before reconciliation");

  const page = await (await fetch(service.url)).text();
  const token = page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const response = await fetch(service.url + "api/runs/cleanup", { method: "POST", headers: { "x-pelican-token": token, "content-type": "application/json", origin: "null" }, body: '{"mode":"all"}' });
  assert.equal(response.status, 503, "cleanup must fail closed while pending-delete recovery is uncertain");
  const saved = JSON.parse(await readFile(join(dir, ".annotations", "state.json"), "utf8"));
  assert.equal(typeof saved.pendingDeletes[id].token, "string");
  assert.equal(saved.byRunId[id].note, "keep with record");
});
