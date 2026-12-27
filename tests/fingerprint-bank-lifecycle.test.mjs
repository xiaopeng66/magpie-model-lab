import test from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { FingerprintBank } from "../lib/fingerprint-bank.mjs";
import { startTestServer, temporary } from "./helpers.mjs";
import { referenceFixture } from "./fingerprint-helpers.mjs";

async function localSource(root, fixture) {
  const source = join(root, "source"); await mkdir(source);
  await writeFile(join(source, "unified_bank.json"), fixture.bundle);
  await writeFile(join(source, "shared_detector.bin"), fixture.detector);
  return source;
}

test("an identical verified update repairs a corrupted current snapshot in its isolated cache", async t => {
  const root = await temporary(t), fixture = referenceFixture("same-snapshot", true), source = await localSource(root, fixture);
  const dir = join(root, "cache"), initial = new FingerprintBank({ dir, source }); t.after(() => initial.close());
  const loaded = await initial.refresh(), path = join(dir, loaded.meta.sha256 + ".bin");
  await writeFile(path, Buffer.from("damaged snapshot"));

  const restored = new FingerprintBank({ dir, source }); t.after(() => restored.close());
  await restored.init();
  assert.equal(restored.status().state, "missing", "The bad pointer target must not be accepted during startup");
  const repaired = await restored.load();

  assert.equal(repaired.meta.sha256, loaded.meta.sha256);
  assert.deepEqual(await readFile(path), fixture.cache);
  assert.equal(JSON.parse(await readFile(join(dir, "current.json"), "utf8")).sha256, loaded.meta.sha256);
});

test("a newer current install preserves older hash snapshots for historical retests", async t => {
  const root = await temporary(t), dir = join(root, "cache"), bank = new FingerprintBank({ dir }); t.after(() => bank.close());
  const original = await bank.install(referenceFixture("2026-11-26T00:00:00Z", true).cache);
  const current = await bank.install(referenceFixture("2026-11-27T00:00:00Z", true).cache);
  const files = (await readdir(dir)).filter(name => /^[a-f0-9]{64}\.bin$/.test(name)).sort();

  assert.equal(files.length, 2, "Distinct installed snapshots accumulate until a separate reference-aware collector exists");
  assert.deepEqual(await bank.snapshotBytes(original.meta.sha256), referenceFixture("2026-11-26T00:00:00Z", true).cache);
  assert.equal((await bank.loadSnapshot(original.meta.sha256)).meta.sha256, original.meta.sha256);
  assert.equal(JSON.parse(await readFile(join(dir, "current.json"), "utf8")).sha256, current.meta.sha256);
});

test("reference-aware collection keeps current and retained run snapshots and removes only orphan snapshots", async t => {
  const root = await temporary(t), dir = join(root, "cache"), bank = new FingerprintBank({ dir }); t.after(() => bank.close());
  const retained = await bank.install(referenceFixture("retained", true).cache);
  const orphan = await bank.install(referenceFixture("orphan", true).cache);
  const current = await bank.install(referenceFixture("current", true).cache);

  const result = await bank.collectGarbage([{ kind: "fingerprint", bank: retained.meta }]);

  assert.deepEqual(result.removed, [orphan.meta.sha256]);
  await assert.doesNotReject(() => bank.snapshotBytes(retained.meta.sha256));
  await assert.doesNotReject(() => bank.snapshotBytes(current.meta.sha256));
  await assert.rejects(() => bank.snapshotBytes(orphan.meta.sha256), /快照已不存在/);
});

test("snapshot collection preserves an install while its current pointer is being replaced", async t => {
  const root = await temporary(t), dir = join(root, "cache"), bank = new FingerprintBank({ dir }); t.after(() => bank.close());
  const previous = await bank.install(referenceFixture("previous", true).cache);
  const next = referenceFixture("next", true);
  const atomic = bank.atomic.bind(bank); let pointerStarted, releasePointer;
  const pointerReady = new Promise(resolve => { pointerStarted = resolve; });
  const pointerHold = new Promise(resolve => { releasePointer = resolve; });
  bank.atomic = async (path, bytes) => {
    if (path.endsWith("current.json")) { pointerStarted(); await pointerHold; }
    return atomic(path, bytes);
  };

  const install = bank.install(next.cache);
  await pointerReady;
  const collection = await bank.collectGarbage([]);
  releasePointer();
  const current = await install;
  await collection;

  assert.deepEqual(await readFile(join(dir, current.meta.sha256 + ".bin")), next.cache);
  assert.equal(JSON.parse(await readFile(join(dir, "current.json"), "utf8")).sha256, current.meta.sha256);
  assert.ok((await readdir(dir)).includes(previous.meta.sha256 + ".bin"), "The old in-memory current remains protected during a concurrent install");
});

test("invalid fingerprint references stop snapshot collection without deleting any candidate", async t => {
  const root = await temporary(t), dir = join(root, "cache"), bank = new FingerprintBank({ dir }); t.after(() => bank.close());
  const current = await bank.install(referenceFixture("current", true).cache);
  const orphan = await bank.install(referenceFixture("orphan", true).cache);

  await assert.rejects(() => bank.collectGarbage([{ kind: "fingerprint", bank: {} }]), /引用/);
  await assert.doesNotReject(() => bank.snapshotBytes(current.meta.sha256));
  await assert.doesNotReject(() => bank.snapshotBytes(orphan.meta.sha256));
});

test("snapshot collection preserves a historical snapshot while a read is in flight", async t => {
  const root = await temporary(t), dir = join(root, "cache"), bank = new FingerprintBank({ dir }); t.after(() => bank.close());
  const historical = await bank.install(referenceFixture("historical", true).cache);
  await bank.install(referenceFixture("current", true).cache);
  const readFile = bank.readSnapshotFile.bind(bank); let readStarted, releaseRead;
  const readReady = new Promise(resolve => { readStarted = resolve; });
  const readHold = new Promise(resolve => { releaseRead = resolve; });
  bank.readSnapshotFile = async sha => { readStarted(); await readHold; return readFile(sha); };

  const read = bank.snapshotBytes(historical.meta.sha256);
  await readReady;
  const duringRead = await bank.collectGarbage([]);
  releaseRead();
  await read;
  const afterRead = await bank.collectGarbage([]);

  assert.ok(!duringRead.removed.includes(historical.meta.sha256));
  assert.ok(afterRead.removed.includes(historical.meta.sha256));
});

test("new snapshot reads wait for collection to finish its final unlink check", async t => {
  const root = await temporary(t), dir = join(root, "cache"), bank = new FingerprintBank({ dir }); t.after(() => bank.close());
  const historical = await bank.install(referenceFixture("historical", true).cache);
  await bank.install(referenceFixture("current", true).cache);
  const sweepSnapshots = bank.sweepSnapshots.bind(bank); let sweepStarted, releaseSweep, readStarted = false;
  const sweepReady = new Promise(resolve => { sweepStarted = resolve; });
  const sweepHold = new Promise(resolve => { releaseSweep = resolve; });
  bank.sweepSnapshots = async records => { sweepStarted(); await sweepHold; return sweepSnapshots(records); };
  const readSnapshotFile = bank.readSnapshotFile.bind(bank);
  bank.readSnapshotFile = async sha => { readStarted = true; return readSnapshotFile(sha); };

  const collection = bank.collectGarbage([]);
  await sweepReady;
  const read = bank.snapshotBytes(historical.meta.sha256);
  await Promise.resolve();
  assert.equal(readStarted, false, "A new read must not race an orphan snapshot's final unlink");
  releaseSweep();
  await collection;
  await assert.rejects(read, /快照已不存在/);
});

test("bank close waits for active snapshot collection before releasing storage ownership", async t => {
  const root = await temporary(t), dir = join(root, "cache"), bank = new FingerprintBank({ dir });
  const installed = await bank.install(referenceFixture("current", true).cache);
  const sweepSnapshots = bank.sweepSnapshots.bind(bank); let sweepStarted, releaseSweep, closed = false;
  const sweepReady = new Promise(resolve => { sweepStarted = resolve; });
  const sweepHold = new Promise(resolve => { releaseSweep = resolve; });
  bank.sweepSnapshots = async records => { sweepStarted(); await sweepHold; return sweepSnapshots(records); };

  const collection = bank.collectGarbage([]);
  await sweepReady;
  const closing = bank.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  releaseSweep();
  await Promise.all([collection, closing]);
  assert.ok(installed.meta.sha256);
});

test("service startup reclaims only expired, ordinary fingerprint-bank scratch files in its owned cache", async t => {
  const root = await temporary(t), dataDir = join(root, "runs"), dir = join(dataDir, ".fingerprint-bank");
  const fixture = referenceFixture("2026-11-27T00:00:00Z", true), source = await localSource(root, fixture);
  const bank = new FingerprintBank({ dir, source }); t.after(() => bank.close());
  const previous = await bank.install(referenceFixture("2026-11-26T00:00:00Z", true).cache);
  const { meta } = await bank.refresh();
  const previousSnapshot = previous.meta.sha256 + ".bin", currentSnapshot = meta.sha256 + ".bin";
  const stale = [currentSnapshot + "." + randomUUID() + ".tmp", "current.json." + randomUUID() + ".tmp"];
  const recent = "current.json." + randomUUID() + ".tmp", unknown = "current.json.unknown.tmp";
  const oversized = "current.json." + randomUUID() + ".tmp", directory = "current.json." + randomUUID() + ".tmp";
  const linked = currentSnapshot + "." + randomUUID() + ".tmp";
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const name of [...stale, recent, unknown]) await writeFile(join(dir, name), "interrupted write");
  await writeFile(join(dir, oversized), Buffer.alloc(65537));
  await mkdir(join(dir, directory));
  await link(join(dir, previousSnapshot), join(dir, linked));
  for (const name of [...stale, unknown, oversized, directory, linked]) await utimes(join(dir, name), old, old);

  const service = await startTestServer({ port: 0, dataDir, bankSource: source });
  try {
    await service.ready;
    const names = await readdir(dir);
    for (const name of stale) assert.ok(!names.includes(name), `Old scratch file was retained: ${name}`);
    for (const name of [recent, unknown, oversized, directory, linked, previousSnapshot, currentSnapshot, "current.json"]) {
      assert.ok(names.includes(name), `Non-candidate was removed: ${name}`);
    }
    assert.deepEqual(await readFile(join(dir, currentSnapshot)), fixture.cache);
    assert.equal(JSON.parse(await readFile(join(dir, "current.json"), "utf8")).sha256, meta.sha256);
  } finally { await service.close(); }
});

test("run cleanup collects only snapshots no longer referenced by any retained fingerprint run", async t => {
  const root = await temporary(t), dataDir = join(root, "runs"), dir = join(dataDir, ".fingerprint-bank");
  const storeRoot = await import("../lib/store.mjs");
  const runnerRoot = await import("../lib/runner.mjs");
  const gatewayRoot = await import("../lib/gateway.mjs");
  const annotationsRoot = await import("../lib/annotations.mjs");
  const bank = new FingerprintBank({ dir });
  const retained = await bank.install(referenceFixture("retained", true).cache);
  const removed = await bank.install(referenceFixture("removed", true).cache);
  const current = await bank.install(referenceFixture("current", true).cache);
  const store = new storeRoot.RunStore(dataDir); await store.init();
  const annotations = new annotationsRoot.Annotations(dataDir); await annotations.init();
  const runner = new runnerRoot.Runner({ store, bank, annotations, gateway: new gatewayRoot.Gateway({ url: "http://127.0.0.1:1" }) });
  t.after(async () => { await runner.close(); await annotations.close(); await bank.close(); });
  const fingerprintRun = async (snapshot, createdAt) => {
    const id = randomUUID();
    await store.save({ id, batchId: randomUUID(), kind: "fingerprint", status: "completed", createdAt, finishedAt: createdAt,
      model: "fixture/chat", provider: "fixture", effort: "low", bank: snapshot.meta, api: "chat_completions", requestedApi: "auto",
      account: "", strict: false, serviceTier: "default", challenges: [0, 1, 2].map(index => ({ id: "challenge-" + index, prompt: "Question " + index, expected_count: 280 })),
      samples: [0, 1, 2].map(() => ({ state: "complete", raw_text: "raw", text: "raw" })) });
    runner.runs.set(id, store.records.get(id));
    return id;
  };
  const keepId = await fingerprintRun(retained, "2020-01-01T00:00:00.000Z");
  const removeId = await fingerprintRun(removed, "2020-01-01T00:00:00.000Z");
  await annotations.save({ runId: keepId, expectedRevision: annotations.revision, protected: true });

  const outcome = await runner.cleanup({ mode: "all" });

  assert.deepEqual(outcome.removed, [removeId]);
  assert.equal(outcome.bankErrors, undefined);
  await assert.doesNotReject(() => bank.snapshotBytes(retained.meta.sha256));
  await assert.doesNotReject(() => bank.snapshotBytes(current.meta.sha256));
  await assert.rejects(() => bank.snapshotBytes(removed.meta.sha256), /快照已不存在/);
});
