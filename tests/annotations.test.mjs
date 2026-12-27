import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Annotations } from "../lib/annotations.mjs";
import { temporary } from "./helpers.mjs";

test("protection persists with its own CAS and an explicit null after removal", async t => {
  const dir = await temporary(t), a = new Annotations(dir), id = randomUUID(); await a.init();
  const saved = await a.save({ runId: id, expectedRevision: 0, protected: true }); assert.equal(saved.revision, 1); assert.equal(a.isProtected(id), true);
  await assert.rejects(() => a.save({ runId: id, expectedRevision: 0, protected: false }), e => e.status === 409); await a.close();
  const restored = new Annotations(dir); await restored.init(); assert.equal(restored.isProtected(id), true);
  const cleared = await restored.save({ runId: id, expectedRevision: 1, protected: false }); assert.equal(cleared.annotation, null); assert.equal(cleared.revision, 2); await restored.close();
  assert.equal(JSON.parse(await readFile(join(dir, ".annotations/state.previous.json"), "utf8")).revision, 1);
});
test("schema 4 protection updates preserve notes and pending deletion intents", async t => {
  const dir = await temporary(t), annotations = new Annotations(dir), id = randomUUID(), pendingId = randomUUID(); await annotations.init();
  const noted = await annotations.save({ runId: id, expectedRunRevision: 0, note: "保留这条备注" });
  await annotations.prepareOrphanRemoval([pendingId]);
  const token = annotations.snapshot().pendingDeletes[pendingId].token;
  const protectedRecord = await annotations.save({ runId: id, expectedRevision: annotations.revision, protected: true });
  assert.equal(protectedRecord.annotation.note, "保留这条备注");
  assert.equal(protectedRecord.annotation.protected, true);
  assert.equal(annotations.snapshot().pendingDeletes[pendingId].token, token);
  const unprotectedRecord = await annotations.save({ runId: id, expectedRevision: annotations.revision, protected: false });
  assert.equal(unprotectedRecord.annotation.note, "保留这条备注");
  assert.equal(unprotectedRecord.annotation.protected, false);
  assert.equal(annotations.snapshot().pendingDeletes[pendingId].token, token);
  assert.equal(noted.annotation.note, "保留这条备注");
  await annotations.close();
});
test("schema 3 pending deletes migrate without treating a missing record as proof of deletion", async t => {
  const dir = await temporary(t), store = new (await import("../lib/store.mjs")).RunStore(dir), id = randomUUID();
  await store.init();
  const annotations = new Annotations(dir); await annotations.init();
  await annotations.save({ runId: id, expectedRunRevision: 0, note: "旧格式备注" });
  const state = annotations.snapshot(); state.schema = 3; state.pendingDeletes = { [id]: true };
  await annotations.file.commit(state);
  await store.remove(id);
  await annotations.close();

  const restoredStore = new (await import("../lib/store.mjs")).RunStore(dir); await restoredStore.init();
  const restored = new Annotations(dir); await restored.init();
  const recovery = await restored.reconcileOrphanRemovals(restoredStore);
  assert.equal(recovery.paused, true);
  assert.equal(restored.detail(id).annotation.note, "旧格式备注");
  assert.equal(restored.snapshot().schema, 3, "ambiguous old state stays untouched");
  await restored.close();
});
test("damaged or missing protection index stays read-only, preserving original files", async t => {
  for (const body of ["bad", null, JSON.stringify({ schema: 88 })]) {
    const dir = await temporary(t); await mkdir(join(dir, ".annotations")); if (body !== null) await writeFile(join(dir, ".annotations/state.json"), body);
    const a = new Annotations(dir); await a.init(); assert.ok(a.recoveryError);
    await assert.rejects(() => a.save({ runId: randomUUID(), expectedRevision: 0, protected: true }), e => e.status === 503);
    if (body !== null) assert.equal(await readFile(join(dir, ".annotations/state.json"), "utf8"), body); await a.close();
  }
});
