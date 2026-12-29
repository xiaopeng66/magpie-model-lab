import test from "node:test";
import assert from "node:assert/strict";
import { createSettingsUI } from "../ui/settings.mjs";
import { parameterDefaults } from "../lib/test-parameters.mjs";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";

const initial = () => ({ revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(kind => [kind, parameterDefaults(kind, "animate")])), retention: { days: 7 }, progressNotice: { enabled: true }, presets: [] });
function clock() {
  let now = 0, id = 0; const pending = new Map();
  return { setTimeout(fn, delay) { pending.set(++id, { fn, at: now + delay }); return id; }, clearTimeout(id) { pending.delete(id); },
    async advance(ms) { now += ms; for (let pass = 0; pass < 30; pass++) { const ready = [...pending].filter(([, v]) => v.at <= now); for (const [key, value] of ready) { pending.delete(key); value.fn(); } await Promise.resolve(); } } };
}
function setup(api) {
  const timers = clock(); let fields = parameterDefaults("pelican", "animate"), status;
  const ui = createSettingsUI({ api, defaultPrompt: "animate", readFields: () => structuredClone(fields), writeFields: value => { fields = structuredClone(value); }, setSaveStatus: value => { status = value; }, timers });
  ui.load(initial(), { memory: true });
  return { ui, timers, get fields() { return fields; }, get status() { return status; } };
}
test("600 ms debounce coalesces edits; an old response never clears the newer draft", async () => {
  const jobs = []; const s = setup((_path, options) => new Promise(resolve => jobs.push({ body: JSON.parse(options.body), resolve })));
  s.fields.timeoutMs = 1800000; s.ui.changed(); await s.timers.advance(599); assert.equal(jobs.length, 0);
  await s.timers.advance(1); assert.equal(jobs.length, 1);
  s.fields.timeoutMs = 0; s.ui.changed(); await s.timers.advance(600); assert.equal(jobs.length, 1);
  jobs[0].resolve({ revision: 1, changed: { manual: jobs[0].body.patch.manual } }); await s.timers.advance(0);
  assert.equal(jobs.length, 2); assert.equal(jobs[1].body.patch.manual.pelican.timeoutMs, 0); assert.equal(jobs[1].body.expectedRevision, 1);
  jobs[1].resolve({ revision: 2, changed: { manual: jobs[1].body.patch.manual } }); await s.timers.advance(0);
  assert.equal(s.status.state, "saved"); assert.equal(s.ui.capture("pelican").timeoutMs, 0); s.ui.dispose();
});

test("a temporarily rejected settings command must be resubmitted at its source, not replayed by draft retry", async () => {
  let writes = 0;
  const session = setup(async path => {
    if (path === "api/settings") return { settings: initial() };
    writes++;
    throw Object.assign(new Error("暂时无法写入，请稍后重试。"), { status: 503 });
  });
  const result = await session.ui.savePatch({ progressNotice: { enabled: false } });
  assert.equal(result.state, "failed");
  assert.match(result.message, /暂时无法写入.*重新提交/);
  assert.doesNotMatch(result.message, /修改后|重试保存|请稍后重试/);
  const retry = await session.ui.retry();
  assert.equal(retry.state, "failed");
  assert.match(retry.message, /重新提交/);
  assert.doesNotMatch(retry.message, /修改后|重试保存/);
  assert.equal(writes, 1);
  session.ui.dispose();
});

for (const preview of ["retentionPreview", "configPreview"]) test(`${preview} checks current settings after a rejected reminder without replaying the command`, async () => {
  const remote = initial(), writes = []; let reads = 0;
  const session = setup(async (path, options) => {
    if (path === "api/settings") { reads++; return { settings: remote }; }
    writes.push(JSON.parse(options.body));
    throw Object.assign(new Error("提醒未保存"), { status: 503 });
  });
  const failed = await session.ui.savePatch({ progressNotice: { enabled: false } });
  assert.equal(failed.state, "failed");
  remote.retention.days = 42; remote.revision++;
  const memory = await session.ui.flush({ [preview]: true });
  assert.equal(memory.state, "saved"); assert.equal(memory.revision, 1);
  assert.doesNotMatch(memory.message, /已保存/); assert.match(memory.message, /未保存/);
  assert.deepEqual(await session.ui.flush({ [preview]: true }), memory);
  assert.deepEqual(await session.ui.flush(), memory);
  assert.equal(session.ui.snapshot().retention.days, 42); assert.equal(session.ui.snapshot().progressNotice.enabled, true);
  assert.equal(writes.length, 1); assert.equal(reads, 1); session.ui.dispose();
});

for (const preview of ["retentionPreview", "configPreview"]) test(`${preview} can retry a failed read without inventing a draft or saving the rejected reminder`, async () => {
  const requests = [];
  const session = setup(async path => {
    requests.push(path);
    if (path === "api/settings/save") throw Object.assign(new Error("提醒未保存"), { status: 503 });
    if (requests.length === 2) throw Object.assign(new Error(preview === "configPreview" ? "核对失败，请稍后重试。" : "核对失败。"), { status: 503 });
    return { settings: initial() };
  });
  await session.ui.savePatch({ progressNotice: { enabled: false } });
  const failed = await session.ui.flush({ [preview]: true });
  assert.equal(failed.state, "failed"); assert.match(failed.message, /核对失败.*重新预览/);
  assert.doesNotMatch(failed.message, /草稿|已保存|。；|请稍后重试/);
  const recovered = await session.ui.flush({ [preview]: true });
  assert.equal(recovered.state, "saved"); assert.match(recovered.message, /原操作未保存/);
  assert.deepEqual(requests, ["api/settings/save", "api/settings", "api/settings"]);
  session.ui.dispose();
});

test("an idle settings flush does not announce a write before any change", async () => {
  const session = setup(async () => assert.fail("no settings request expected"));
  const initialState = await session.ui.flush();
  assert.equal(initialState.state, "saved"); assert.equal(initialState.message, "");
  session.ui.dispose();
});

test("retention preview recovery keeps manual conflicts and never replays the rejected policy", async () => {
  const remote = initial(), writes = [];
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const { patch } = JSON.parse(options.body); writes.push(patch);
    if (patch.retention) throw Object.assign(new Error("预览已过期"), { status: 409 });
    return { revision: ++remote.revision, changed: patch };
  });
  const failed = await session.ui.savePatch({ retention: { days: 2 } }); assert.equal(failed.state, "failed");
  session.fields.timeoutMs = 1800000; session.ui.changed();
  remote.manual.pelican.timeoutMs = 300000; remote.revision++;
  assert.equal((await session.ui.flush({ retentionPreview: true })).state, "conflict");
  assert.equal((await session.ui.flush({ retentionPreview: true })).state, "conflict");
  assert.equal(session.ui.capture().timeoutMs, 1800000); assert.equal(writes.length, 1);
  session.ui.resolveConflict("local"); await session.timers.advance(0);
  assert.equal(writes.length, 2); assert.equal(writes[1].manual.pelican.timeoutMs, 1800000);
  assert.equal(session.ui.snapshot().retention.days, 7); session.ui.dispose();
});

test("retention preview never clears an unknown outcome or resubmits a policy while checking it", async () => {
  let reads = 0, writes = 0;
  const session = setup(async path => {
    if (path === "api/settings") { reads++; return { settings: initial() }; }
    writes++; throw new Error("响应丢失");
  });
  assert.equal((await session.ui.savePatch({ retention: { days: 2 } })).state, "failed");
  assert.equal((await session.ui.flush({ retentionPreview: true })).state, "failed");
  assert.equal(writes, 1); assert.equal(reads, 1); session.ui.dispose();
});

test("retention retry after a rejection reloads the policy but does not announce or replay a save", async () => {
  const remote = initial(); let writes = 0;
  const session = setup(async path => {
    if (path === "api/settings") return { settings: remote };
    writes++; throw Object.assign(new Error("预览已过期"), { status: 409 });
  });
  assert.equal((await session.ui.savePatch({ retention: { days: 2 } })).state, "failed");
  remote.retention.days = 1; remote.revision++;
  const retried = await session.ui.retry();
  assert.equal(retried.state, "saved"); assert.match(retried.message, /重新预览/); assert.doesNotMatch(retried.message, /已保存/);
  assert.equal(session.ui.snapshot().retention.days, 1); assert.equal(writes, 1); session.ui.dispose();
});

for (const offline of [false, true]) test(`a reconciled policy cannot overwrite another window's manual change (${offline ? "retry" : "first read"})`, async () => {
  const remote = initial(), writes = []; let disconnect, reads = 0;
  const session = setup(async (path, options) => {
    if (path === "api/settings") {
      if (++reads === 1 && offline) throw new Error("读取失败");
      return { settings: remote };
    }
    const { patch } = JSON.parse(options.body); writes.push(patch);
    if (patch.retention) return new Promise((_resolve, reject) => { disconnect = reject; });
    return { revision: ++remote.revision, changed: patch };
  });
  const submitted = session.ui.savePatch({ retention: { days: 2 } }, { previewRevision: 0 });
  await session.timers.advance(0);
  session.fields.timeoutMs = 1800000; session.ui.changed();
  remote.revision = 2; remote.retention.days = 2; remote.manual.pelican.timeoutMs = 300000;
  disconnect(new Error("响应丢失"));
  assert.equal((await submitted).state, offline ? "failed" : "saved");
  if (offline) await session.ui.retry();
  await session.timers.advance(1000);
  assert.equal(writes.length, 1); assert.equal(session.status.state, "conflict");
  assert.equal(session.ui.snapshot().retention.days, 2); assert.equal(session.ui.capture().timeoutMs, 1800000);
  assert.equal((await session.ui.retry()).state, "conflict"); assert.equal(writes.length, 1);
  await session.ui.resolveConflict("server"); assert.equal(session.ui.capture().timeoutMs, 300000);
  assert.equal(writes.length, 1); session.ui.dispose();
});

test("refresh and a checkpoint cannot rebase an unsaved draft on another window's change", async () => {
  const remote = initial(); let writes = 0;
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    writes++; return { revision: ++remote.revision, changed: JSON.parse(options.body).patch };
  });
  session.fields.timeoutMs = 1800000; session.ui.changed();
  remote.manual.pelican.timeoutMs = 300000; remote.revision++;
  await session.ui.refresh(); await session.timers.advance(600);
  assert.equal(writes, 0); assert.equal(session.status.state, "conflict");
  const checkpoint = session.ui.checkpoint();
  assert.equal(checkpoint.drafts[0].base.timeoutMs, initial().manual.pelican.timeoutMs);
  const reopened = setup(async () => { writes++; throw new Error("unexpected write"); });
  reopened.ui.load(remote, { memory: true }); reopened.ui.restoreCheckpoint(checkpoint);
  assert.equal(reopened.status.state, "conflict"); assert.equal(writes, 0); reopened.ui.dispose();
  session.ui.resolveConflict("local"); await session.timers.advance(0);
  assert.equal(writes, 1); assert.equal(session.status.state, "saved"); session.ui.dispose();
});

for (const restore of [false, true]) test(`using server parameters keeps unrelated edits in another mode (${restore ? "checkpoint" : "refresh"})`, async () => {
  const remote = initial(), writes = [];
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const body = JSON.parse(options.body); writes.push(body);
    return { revision: ++remote.revision, changed: body.patch };
  });
  const editor = restore ? setup(async () => assert.fail("checkpoint should not save")) : session;
  editor.fields.timeoutMs = 123000; editor.ui.changed(); editor.ui.switchKind("candy");
  editor.fields.timeoutMs = 258000; editor.ui.changed();
  remote.manual.pelican.timeoutMs = 432000; remote.revision++;
  if (restore) {
    session.ui.load(remote, { memory: true });
    session.ui.restoreCheckpoint(editor.ui.checkpoint()); editor.ui.dispose();
  } else { await session.ui.refresh(); await session.timers.advance(600); }
  assert.equal(session.status.state, "conflict"); assert.equal(writes.length, 0);
  await session.ui.resolveConflict("server"); await session.timers.advance(0);
  assert.equal(session.ui.capture("pelican").timeoutMs, 432000);
  assert.equal(session.ui.capture("candy").timeoutMs, 258000);
  assert.deepEqual(writes.map(body => [body.expectedRevision, Object.keys(body.patch.manual)]), [[1, ["candy"]]]);
  assert.equal(writes[0].patch.manual.candy.timeoutMs, 258000);
  assert.equal(session.status.state, "saved"); session.ui.dispose();
});

test("each changed mode needs its own choice after a conflicting save", async () => {
  const remote = initial(), writes = [];
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const body = JSON.parse(options.body); writes.push(body);
    if (writes.length === 1) throw Object.assign(new Error("参数冲突"), { status: 409 });
    return { revision: ++remote.revision, changed: body.patch };
  });
  session.fields.timeoutMs = 111000; session.ui.changed(); session.ui.switchKind("candy");
  session.fields.timeoutMs = 222000; session.ui.changed();
  remote.manual.pelican.timeoutMs = 333000; remote.manual.candy.timeoutMs = 444000; remote.revision++;
  await session.timers.advance(600); assert.equal(session.status.state, "conflict");
  assert.match(session.status.message, /动画/);
  session.ui.resolveConflict("local"); await session.timers.advance(0);
  assert.equal(session.status.state, "conflict"); assert.match(session.status.message, /糖果/);
  assert.equal(writes.length, 1); assert.equal(session.ui.capture().timeoutMs, 222000);
  await session.ui.resolveConflict("server"); await session.timers.advance(0);
  assert.equal(writes.length, 2); assert.equal(writes[1].expectedRevision, 1);
  assert.deepEqual(Object.keys(writes[1].patch.manual), ["pelican"]);
  assert.equal(writes[1].patch.manual.pelican.timeoutMs, 111000);
  assert.equal(session.ui.capture().timeoutMs, 444000); assert.equal(session.status.state, "saved"); session.ui.dispose();
});

test("a conflict choice cannot silently adopt a newer server value read after the prompt", async () => {
  const remote = initial(), writes = [];
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const body = JSON.parse(options.body); writes.push(body);
    return { revision: ++remote.revision, changed: body.patch };
  });
  session.fields.timeoutMs = 111000; session.ui.changed();
  remote.manual.pelican.timeoutMs = 222000; remote.revision++;
  await session.ui.refresh(); await session.timers.advance(600);
  assert.equal(session.status.state, "conflict");
  remote.manual.pelican.timeoutMs = 333000; remote.revision++;
  await session.ui.refresh(); session.ui.resolveConflict("local"); await session.timers.advance(0);
  assert.equal(writes.length, 0); assert.equal(session.status.state, "conflict"); assert.match(session.status.message, /再次/);
  await session.ui.resolveConflict("server"); assert.equal(session.ui.capture().timeoutMs, 333000);
  assert.equal(writes.length, 0); session.ui.dispose();
});

for (const interruption of ["none", "failed read", "missing revision", "invalid parameters", "new edit", "new notification"]) test(`using server parameters rechecks the choice and protects the draft during ${interruption}`, async () => {
  const remote = initial(), pending = Promise.withResolvers(); let reads = 0;
  const session = setup(async path => {
    assert.equal(path, "api/settings"); reads++;
    if (reads === 2) await pending.promise;
    const settings = structuredClone(remote);
    if (reads === 2 && interruption === "missing revision") delete settings.revision;
    if (reads === 2 && interruption === "invalid parameters") settings.manual.pelican.timeoutMs = -1;
    return { settings };
  });
  session.fields.timeoutMs = 123000; session.ui.changed();
  remote.manual.pelican.timeoutMs = 111000; remote.revision++;
  await session.ui.refresh(); await session.timers.advance(600);
  assert.equal(session.status.state, "conflict");
  remote.manual.pelican.timeoutMs = 222000; remote.revision++;
  await session.ui.invalidate();
  const usingServer = session.ui.resolveConflict("server");
  await session.timers.advance(0);
  assert.equal(session.ui.snapshot().checkingConflict, true);
  await session.ui.resolveConflict("local"); await session.ui.resolveConflict("server");
  if (interruption === "new edit") { session.fields.timeoutMs = 987000; session.ui.changed(); }
  if (interruption === "new notification") await session.ui.invalidate();
  if (interruption === "failed read") pending.reject(new Error("读取失败，请稍后重试。"));
  else pending.resolve();
  await usingServer;
  assert.equal(reads, 2); assert.equal(session.ui.snapshot().checkingConflict, false);
  if (interruption !== "none") {
    assert.equal(session.status.state, "conflict"); assert.match(session.status.message, /草稿/);
    if (interruption === "failed read") {
      assert.match(session.status.message, /读取失败.*重新选择/);
      assert.doesNotMatch(session.status.message, /请稍后重试/);
    }
    if (interruption === "invalid parameters") {
      assert.match(session.status.message, /服务器.*生成超时.*按秒.*草稿.*重新选择/);
      assert.doesNotMatch(session.status.message, /毫秒/);
    }
    assert.equal(session.ui.capture().timeoutMs, interruption === "new edit" ? 987000 : 123000);
    await session.ui.resolveConflict("server"); assert.equal(reads, 3);
  }
  assert.equal(session.status.state, "saved"); assert.equal(session.ui.capture().timeoutMs, 222000);
  assert.equal(session.ui.snapshot().revision, 2); session.ui.dispose();
});

test("a retry checks for a newer revision before releasing an unknown policy without replaying it", async () => {
  const remote = initial(); let writes = 0;
  const session = setup(async path => {
    if (path === "api/settings") return { settings: remote };
    writes++; throw new Error("响应丢失");
  });
  assert.equal((await session.ui.savePatch({ retention: { days: 2 } })).state, "failed");
  const unknown = await session.ui.retry();
  assert.equal(unknown.state, "failed"); assert.match(unknown.message, /尚未确认/);
  remote.revision++; remote.progressNotice.enabled = false;
  const recovered = await session.ui.retry();
  assert.equal(recovered.state, "saved"); assert.match(recovered.message, /重新预览/);
  assert.doesNotMatch(recovered.message, /已保存/); assert.equal(writes, 1);
  assert.equal((await session.ui.flush({ retentionPreview: true })).state, "saved"); session.ui.dispose();
});

test("a superseded policy never asks for a manual draft choice or claims the policy was saved", async () => {
  const remote = initial(); remote.revision = 1; remote.retention.days = 1; let writes = 0;
  const session = setup(async path => {
    if (path === "api/settings") return { settings: remote };
    writes++; throw new Error("响应丢失");
  });
  const lost = await session.ui.savePatch({ retention: { days: 2 } });
  assert.equal(lost.state, "failed"); assert.match(lost.message, /重新预览/);
  assert.doesNotMatch(lost.message, /已保存/); assert.equal(session.ui.snapshot().retention.days, 1);
  assert.equal((await session.ui.flush({ retentionPreview: true })).state, "saved");
  assert.equal(writes, 1); session.ui.dispose();
});

test("two retries of an unknown policy share one read and cannot restore an old failure", async () => {
  const pending = []; let reads = 0, writes = 0;
  const session = setup(async path => {
    if (path !== "api/settings") { writes++; throw new Error("响应丢失"); }
    if (++reads === 1) throw new Error("断网");
    return new Promise(resolve => pending.push(resolve));
  });
  assert.equal((await session.ui.savePatch({ retention: { days: 2 } })).state, "failed");
  const first = session.ui.retry(), second = session.ui.retry(); await session.timers.advance(0);
  const remote = initial(); remote.revision++; remote.retention.days = 2;
  pending.pop()({ settings: remote }); await session.timers.advance(0);
  for (const finish of pending) finish({ settings: initial() });
  assert.deepEqual((await Promise.all([first, second])).map(value => value.state), ["saved", "saved"]);
  assert.equal(reads, 2); assert.equal(writes, 1); assert.equal(session.status.state, "saved"); session.ui.dispose();
});

test("restoring the previous timeout after an unknown save is a new edit, not a clean draft", async () => {
  const remote = initial(), writes = []; let reads = 0;
  const session = setup(async (path, options) => {
    if (path === "api/settings") {
      if (++reads === 1) throw new Error("断网");
      return { settings: remote };
    }
    const body = JSON.parse(options.body); writes.push(body);
    remote.manual.pelican = body.patch.manual.pelican; remote.revision++;
    if (writes.length === 1) throw new Error("响应丢失");
    return { revision: remote.revision, changed: body.patch };
  });
  const original = session.fields.timeoutMs;
  session.fields.timeoutMs = 1800000; session.ui.changed(); await session.timers.advance(600);
  assert.equal(session.status.state, "failed"); session.fields.timeoutMs = original; session.ui.changed();
  assert.equal(session.ui.checkpoint().drafts[0]?.value.timeoutMs, original);
  await session.ui.retry(); await session.timers.advance(0);
  assert.equal(session.fields.timeoutMs, original); assert.equal(remote.manual.pelican.timeoutMs, original);
  assert.equal(writes.length, 2); assert.equal(writes[1].expectedRevision, 1); session.ui.dispose();
});

for (const offlineRead of [true, false]) test(`manual retry submits only the latest draft after ${offlineRead ? "a failed read" : "two lost writes and an unrelated revision"}`, async () => {
  const remote = initial(), writes = []; let offline = true;
  const session = setup(async (path, options) => {
    if (path === "api/settings") {
      if (offline && offlineRead) throw new Error("读取断网");
      return { settings: remote };
    }
    const body = JSON.parse(options.body); writes.push(body);
    if (offline) throw new Error("保存断网");
    remote.manual.pelican = body.patch.manual.pelican;
    return { revision: ++remote.revision, changed: body.patch };
  });
  session.fields.timeoutMs = 1800000; session.ui.changed(); await session.timers.advance(600);
  assert.equal(session.status.state, "failed"); assert.equal(writes.length, offlineRead ? 1 : 2);
  offline = false;
  if (!offlineRead) { remote.progressNotice.enabled = false; remote.revision++; }
  session.fields.timeoutMs = 123000; session.ui.changed();
  await session.ui.retry(); await session.timers.advance(1000);
  assert.equal(session.status.state, "saved"); assert.equal(remote.manual.pelican.timeoutMs, 123000);
  assert.equal(writes.length, offlineRead ? 2 : 3);
  assert.equal(writes.at(-1).expectedRevision, offlineRead ? 0 : 1);
  assert.equal(writes.at(-1).patch.manual.pelican.timeoutMs, 123000); session.ui.dispose();
});

test("a manually retried revert supersedes a write that could still arrive at the same revision", async () => {
  const remote = initial(), writes = []; let offline = true;
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const body = JSON.parse(options.body); writes.push(body);
    if (offline) throw new Error("响应未知");
    return { revision: ++remote.revision, changed: body.patch };
  });
  const original = session.fields.timeoutMs;
  session.fields.timeoutMs = 1800000; session.ui.changed(); await session.timers.advance(600);
  assert.equal(writes.length, 2); offline = false;
  session.fields.timeoutMs = original; session.ui.changed(); await session.ui.retry(); await session.timers.advance(600);
  assert.equal(writes.length, 3); assert.equal(writes.at(-1).expectedRevision, 0);
  assert.equal(writes.at(-1).patch.manual.pelican.timeoutMs, original);
  assert.equal(session.status.state, "saved"); assert.equal(session.ui.snapshot().revision, 1); session.ui.dispose();
});

for (const invalid of [false, true]) test(`a lost manual write stays unconfirmed across ${invalid ? "invalid input" : "a lost revert at the initial revision"}`, async () => {
  const remote = initial(), writes = [], first = Promise.withResolvers();
  let online = false;
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const body = JSON.parse(options.body); writes.push(body);
    if (writes.length === 1) return first.promise;
    if (!online) throw new Error("写入未确认");
    return { revision: ++remote.revision, changed: body.patch };
  });
  const original = session.fields.timeoutMs;
  session.fields.timeoutMs = 1800000; session.ui.changed(); await session.timers.advance(600);
  session.fields.timeoutMs = invalid ? -1 : original; session.ui.changed();
  first.reject(new Error("响应丢失")); await session.timers.advance(0);
  assert.equal(session.status.state, "failed"); assert.equal(writes.length, invalid ? 1 : 2);
  if (invalid) { session.fields.timeoutMs = original; session.ui.changed(); }
  assert.equal(session.ui.checkpoint().drafts[0]?.value.timeoutMs, original);
  online = true; await session.ui.retry(); await session.timers.advance(0);
  assert.equal(writes.length, invalid ? 2 : 3); assert.equal(writes.at(-1).expectedRevision, 0);
  assert.equal(writes.at(-1).patch.manual.pelican.timeoutMs, original);
  assert.equal(session.status.state, "saved"); assert.equal(session.ui.snapshot().revision, 1); session.ui.dispose();
});

test("a changed preset cannot be deleted by a manual conflict choice after a rejected CAS", async () => {
  const remote = initial(); let writes = 0;
  remote.presets = [{ id: "sample", name: "原方案", kind: "pelican", parameters: remote.manual.pelican }];
  const session = setup(async path => {
    if (path === "api/settings") return { settings: remote };
    writes++; remote.presets[0].name = "其他页面更新"; remote.revision++;
    throw Object.assign(new Error("冲突"), { status: 409 });
  });
  session.ui.load(remote, { memory: true, presets: true });
  const result = await session.ui.savePatch({ presetDelete: { id: "sample" } });
  session.ui.resolveConflict("local"); await session.timers.advance(0);
  assert.equal(writes, 1); assert.equal(result.state, "failed"); assert.match(result.message, /核对/);
  assert.equal(session.ui.snapshot().presets[0].name, "其他页面更新"); session.ui.dispose();
});

for (const removed of [false, true]) test(`a queued preset deletion cannot adopt a ${removed ? "removed" : "renamed"} preset's revision during reconciliation`, async () => {
  const remote = initial(), writes = []; let disconnect;
  remote.presets = [{ id: "sample", name: "原方案", kind: "pelican", parameters: remote.manual.pelican }];
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const { patch } = JSON.parse(options.body); writes.push(patch);
    if (patch.manual) return new Promise((_resolve, reject) => { disconnect = reject; });
    return { revision: ++remote.revision, changed: {} };
  });
  session.ui.load(remote, { memory: true, presets: true });
  session.fields.timeoutMs = 1800000; session.ui.changed(); await session.timers.advance(600);
  const removing = session.ui.savePatch({ presetDelete: { id: "sample" } });
  remote.manual.pelican.timeoutMs = 1800000; remote.revision = 2;
  if (removed) remote.presets = []; else remote.presets[0].name = "已重命名";
  disconnect(new Error("响应丢失")); await session.timers.advance(0);
  assert.equal(writes.length, 1);
  const result = await removing;
  assert.equal(result.state, "failed"); assert.match(result.message, /核对/);
  assert.equal(session.ui.snapshot().presets[0]?.name, removed ? undefined : "已重命名"); session.ui.dispose();
});

test("choosing server parameters cancels a queued command without reporting a successful write", async () => {
  const remote = initial(); let disconnect, writes = 0;
  const session = setup(async path => {
    if (path === "api/settings") return { settings: remote };
    writes++; return new Promise((_resolve, reject) => { disconnect = reject; });
  });
  session.fields.timeoutMs = 1800000; session.ui.changed(); await session.timers.advance(600);
  let result;
  const saving = session.ui.savePatch({ progressNotice: { enabled: false } }).then(value => { result = value; });
  remote.manual.pelican.timeoutMs = 300000; remote.revision++;
  disconnect(new Error("冲突")); await session.timers.advance(0); assert.equal(session.status.state, "conflict");
  await session.ui.resolveConflict("server"); await session.timers.advance(0);
  assert.equal(result?.state, "failed"); assert.match(result.message, /取消|未提交/); await saving;
  assert.equal(writes, 1); assert.equal(session.ui.snapshot().progressNotice.enabled, true); session.ui.dispose();
});

for (const conflict of [false, true]) test(`a rejected reminder cannot block unrelated manual draft recovery (${conflict ? "conflict" : "unchanged"})`, async () => {
  const remote = initial(), writes = [];
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const body = JSON.parse(options.body); writes.push(body);
    if (body.patch.progressNotice) throw Object.assign(new Error("提醒未保存"), { status: 503 });
    remote.manual.pelican = body.patch.manual.pelican;
    return { revision: ++remote.revision, changed: body.patch };
  });
  const result = await session.ui.savePatch({ progressNotice: { enabled: false } }); assert.equal(result.state, "failed");
  if (conflict) { remote.manual.pelican.timeoutMs = 200000; remote.revision++; }
  session.fields.timeoutMs = 123000; session.ui.changed(); await session.timers.advance(600);
  await session.ui.retry(); await session.timers.advance(0);
  if (conflict) {
    assert.equal(session.status.state, "conflict"); assert.equal(writes.length, 1);
    session.ui.resolveConflict("local"); await session.timers.advance(0);
  }
  assert.equal(writes.length, 2); assert.equal(writes[1].patch.manual.pelican.timeoutMs, 123000);
  assert.equal(writes[1].expectedRevision, conflict ? 1 : 0);
  assert.equal(session.status.state, "saved"); assert.equal(session.ui.snapshot().progressNotice.enabled, true); session.ui.dispose();
});

test("invalid manual settings still call for correction instead of retrying unchanged", async () => {
  const session = setup(async () => { throw Object.assign(new Error("参数无效"), { status: 400 }); });
  session.fields.timeoutMs = 123000; session.ui.changed(); await session.timers.advance(600);
  assert.equal(session.status.state, "failed");
  assert.match(session.status.message, /参数无效.*修改后/);
  assert.doesNotMatch(session.status.message, /重试保存/);
  session.ui.dispose();
});

test('switching between invalid drafts updates the correction without sending or flushing a pending edit', async () => {
  const writes = [], session = setup((_path, options) => {
    const body = JSON.parse(options.body); writes.push(body); return { revision: writes.length, changed: body.patch };
  });
  session.fields.timeoutMs = '-1'; session.ui.changed(); await session.timers.advance(600);
  session.ui.switchKind('candy'); session.fields.maxTokens = ''; session.ui.changed(); await session.timers.advance(600);
  assert.match(session.status.message, /糖果.*输出上限/);
  session.ui.switchKind('pelican'); assert.match(session.status.message, /动画.*超时/);
  assert.equal(session.ui.snapshot().correctionKind, 'pelican');
  session.fields.timeoutMs = 1001; session.ui.changed(); session.ui.switchKind('candy');
  assert.match(session.status.message, /糖果.*输出上限/);
  assert.equal(session.ui.snapshot().correctionKind, 'candy');
  await session.timers.advance(599); assert.equal(writes.length, 0);
  await session.timers.advance(1); assert.equal(writes.length, 1);
  assert.equal(writes[0].patch.manual.pelican.timeoutMs, 1001);
  session.fields.maxTokens = 0; session.ui.changed(); await session.timers.advance(600);
  assert.equal(session.status.state, 'saved'); assert.equal(session.ui.snapshot().needsCorrection, false);
  assert.equal(writes.length, 2); session.ui.dispose();
});

for (const [label, response] of [
  ['missing revision', {}], ['string revision', { revision: '1' }], ['old revision', { revision: 0 }],
  ['unexpected revision', { revision: 4 }], ['invalid change list', { revision: 1, changed: [] }],
  ['nested revision', { revision: 1, changed: { revision: 3 } }],
  ['partial group', { revision: 1, changed: { manual: { pelican: { prompt: 'partial' } } } }],
  ['different draft', { revision: 1, changed: { manual: { pelican: parameterDefaults('pelican', 'other') } } }],
  ['different group', { revision: 1, changed: { progressNotice: { enabled: false } } }],
]) test(`an unconfirmed save (${label}) preserves the draft until a read confirms it`, async () => {
  const remote = initial(), writes = []; let online = false, reads = 0;
  const session = setup((path, options) => {
    if (path === 'api/settings') { reads++; if (!online) throw new Error('暂时无法核对'); return { settings: remote }; }
    const body = JSON.parse(options.body); writes.push(body);
    remote.manual.pelican = body.patch.manual.pelican; remote.revision++;
    return response;
  });
  session.fields.prompt = 'local'; session.ui.changed(); await session.timers.advance(600);
  assert.equal(session.status.state, 'failed'); assert.equal(reads, 1); assert.equal(writes.length, 1);
  const snapshot = session.ui.snapshot(); assert.equal(snapshot.revision, 0); assert.equal(snapshot.manual.pelican.prompt, 'animate');
  assert.equal(snapshot.progressNotice.enabled, true); assert.equal(session.ui.checkpoint().drafts[0].value.prompt, 'local');
  online = true; await session.ui.retry(); await session.timers.advance(0);
  assert.equal(session.status.state, 'saved'); assert.equal(reads, 2); assert.equal(writes.length, 1);
  assert.equal(session.ui.snapshot().revision, 1); assert.deepEqual(session.ui.snapshot().dirty, []); session.ui.dispose();
});

for (const changed of [{ retention: { days: 9 } }, {}]) test(`unconfirmed retention ${JSON.stringify(changed)} cannot confirm or replay the cleanup`, async () => {
  const remote = initial(); let confirmed = 0, writes = 0, reads = 0;
  const session = setup(path => {
    if (path === 'api/settings') { reads++; return { settings: remote }; }
    writes++; remote.revision++; remote.retention = { days: 9 };
    return { revision: 1, changed };
  });
  const result = await session.ui.savePatch({ retention: { days: 3 } }, { onConfirmed: () => { confirmed++; } });
  assert.equal(result.state, 'failed'); assert.equal(confirmed, 0); assert.equal(writes, 1); assert.equal(reads, 1);
  assert.equal(session.ui.snapshot().retention.days, 9); session.ui.dispose();
});

for (const timeoutMs of [1001, -1]) test(`a mismatched preset acknowledgement (${timeoutMs}) is checked before applying`, async () => {
  const remote = initial(); let writes = 0, reads = 0;
  const session = setup((path, options) => {
    if (path === 'api/settings') { reads++; return { settings: remote }; }
    const { patch } = JSON.parse(options.body); writes++;
    const preset = { ...patch.presetUpsert, id: 'saved' };
    remote.presets = [preset]; remote.revision++;
    return { revision: 1, changed: {}, preset: { ...preset, parameters: { ...preset.parameters, timeoutMs } } };
  });
  const result = await session.ui.savePatch({ presetUpsert: { name: '方案', kind: 'pelican', parameters: remote.manual.pelican } });
  assert.equal(result.state, 'saved'); assert.equal(reads, 1); assert.equal(writes, 1);
  assert.equal(session.ui.snapshot().presets[0].parameters.timeoutMs, 600000); session.ui.dispose();
});

test("an invalid animation draft does not stall valid candy and fingerprint edits", async () => {
  const remote = initial(), writes = [];
  const session = setup(async (path, options) => {
    assert.equal(path, "api/settings/save");
    const body = JSON.parse(options.body); writes.push(body);
    Object.assign(remote.manual, body.patch.manual);
    return { revision: ++remote.revision, changed: body.patch };
  });
  session.fields.timeoutMs = "1.0001"; session.fields.prompt = "unsaved boat"; session.ui.changed();
  session.ui.switchKind("candy"); session.fields.timeoutMs = 333000; session.ui.changed();
  session.ui.switchKind("fingerprint"); session.fields.strict = true; session.ui.changed();
  await session.timers.advance(600);
  assert.deepEqual(writes.map(body => [body.expectedRevision, Object.keys(body.patch.manual)]), [[0, ["candy"]], [1, ["fingerprint"]]]);
  assert.deepEqual(session.ui.snapshot().dirty, ["pelican"]);
  assert.equal(session.status.state, "failed"); assert.match(session.status.message, /动画.*超时.*秒/);
  assert.doesNotMatch(session.status.message, /毫秒/);
  session.ui.switchKind("pelican"); assert.equal(session.fields.timeoutMs, "1.0001");
  session.fields.timeoutMs = 1001; session.ui.changed(); await session.timers.advance(600);
  assert.equal(writes.length, 3); assert.equal(writes[2].expectedRevision, 2);
  assert.equal(remote.manual.pelican.timeoutMs, 1001); assert.equal(remote.manual.pelican.prompt, "unsaved boat");
  assert.equal(session.status.state, "saved"); assert.deepEqual(session.ui.checkpoint().drafts, []); session.ui.dispose();
});

for (const [field, invalid, corrected] of [["timeoutMs", "-1", 1001], ["maxTokens", "", 99], ["concurrency", 0.5, 4], ["prompt", "  ", "new prompt"]]) {
  test(`restoring an unfinished ${field} keeps the other fields and waits for correction`, async () => {
    const writes = [], source = setup(() => assert.fail("no writes before reload"));
    source.fields.prompt = "unsaved boat"; source.fields.maxTokens = 510; source.fields[field] = invalid; source.ui.changed();
    const checkpoint = JSON.parse(JSON.stringify(source.ui.checkpoint())); source.ui.dispose();
    const restored = setup(async (path, options) => {
      assert.equal(path, "api/settings/save");
      const { patch } = JSON.parse(options.body); writes.push(patch);
      return { revision: 1, changed: patch };
    });
    restored.ui.restoreCheckpoint(checkpoint); await restored.timers.advance(600);
    assert.deepEqual(restored.fields, checkpoint.drafts[0].value);
    assert.equal(restored.status.state, "failed"); assert.match(restored.status.message, /动画/);
    assert.throws(() => restored.ui.capture()); assert.equal(writes.length, 0);
    restored.fields[field] = corrected; restored.ui.changed(); await restored.timers.advance(600);
    assert.deepEqual(writes, [{ manual: { pelican: { ...checkpoint.drafts[0].value, [field]: corrected } } }]);
    assert.deepEqual(restored.ui.checkpoint().drafts, []); restored.ui.dispose();
  });
}

test("a legacy null timeout restores as an empty input without silently adopting the default", async () => {
  const session = setup(() => assert.fail("unconfirmed draft must never be posted"));
  const base = initial().manual.pelican;
  session.ui.restoreCheckpoint({ version: 1, drafts: [{ kind: "pelican", base, value: { ...base, timeoutMs: null, prompt: "unsaved boat" } }] });
  assert.equal(session.fields.timeoutMs, ""); assert.equal(session.fields.prompt, "unsaved boat");
  assert.equal(session.status.state, "failed"); assert.throws(() => session.ui.capture()); session.ui.dispose();
});

for (const [field, invalid, expected] of [["timeoutMs", "2".repeat(129), ""], ["maxTokens", "1e-324", "1e-324"], ["concurrency", "1.0000000000000001", "1.0000000000000001"]]) {
  test(`unrepresentable ${field} input keeps the checkpoint pending and the prompt intact`, async () => {
    const writes = [], session = setup((path, options) => { writes.push(options.body); return { revision: 1 }; });
    const base = initial().manual.pelican;
    session.ui.restoreCheckpoint({ version: 1, drafts: [{ kind: "pelican", base, value: { ...base, [field]: invalid, prompt: "pending boat" } }] });
    await session.timers.advance(600);
    assert.equal(session.fields[field], expected); assert.equal(session.fields.prompt, "pending boat");
    assert.equal(session.ui.snapshot().needsCorrection, true); assert.equal(writes.length, 0); session.ui.dispose();
  });
}

test("an incomplete checkpoint group cannot replace missing fields with defaults and submit them", async () => {
  const writes = [], session = setup((path, options) => { writes.push(options.body); return { revision: 1 }; });
  const remote = initial(); remote.manual.pelican.timeoutMs = 1001; session.ui.load(remote, { memory: true });
  const base = structuredClone(remote.manual.pelican);
  session.ui.restoreCheckpoint({ version: 1, drafts: [{ kind: "pelican", base, value: { prompt: "truncated" } }] });
  await session.timers.advance(600);
  assert.equal(writes.length, 0); assert.deepEqual(session.fields, base); session.ui.dispose();
});

test("a manual group above the keepalive budget saves normally without losing efforts or blocking another mode", async () => {
  const writes = [], session = setup(async (path, options) => {
    const { patch } = JSON.parse(options.body); writes.push(patch);
    return { revision: writes.length, changed: patch };
  });
  const efforts = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`fixture/${index}/${"舟".repeat(80)}`, "high"]));
  session.fields.effortByModel = efforts; session.fields.prompt = "舟".repeat(6000); session.ui.changed();
  assert.ok(Buffer.byteLength(JSON.stringify(session.fields)) > 65536);
  session.ui.switchKind("candy"); session.fields.concurrency = 7; session.ui.changed(); await session.timers.advance(600);
  assert.deepEqual(writes.map(patch => Object.keys(patch.manual)), [["pelican"], ["candy"]]);
  assert.equal(session.status.state, 'saved'); assert.equal(session.ui.snapshot().needsCorrection, false);
  session.ui.switchKind("pelican"); assert.deepEqual(session.fields.effortByModel, efforts);
  assert.equal(writes.length, 2); assert.deepEqual(writes[0].manual.pelican.effortByModel, efforts); session.ui.dispose();
});

for (const pending of [true, false]) test(`a second pagehide before draft recovery preserves the previous large checkpoint (bootstrap pending=${pending})`, async context => {
  const key = 'magpie-model-lab:settings-draft:v1', base = initial().manual.pelican;
  const effortByModel = Object.fromEntries(Array.from({ length: 250 }, (_, index) => [`fixture/${index}/${'舟'.repeat(90)}`, 'high']));
  const value = { ...base, prompt: '大草稿', effortByModel };
  const checkpoint = JSON.stringify({ version: 1, drafts: [{ kind: 'pelican', base, value }] });
  assert.ok(Buffer.byteLength(checkpoint) > 65536);
  const entries = new Map([[key, checkpoint]]), calls = [];
  const sessionStorage = { getItem: name => entries.get(name) ?? null, setItem: (name, text) => entries.set(name, text), removeItem: name => entries.delete(name) };
  const bootstrap = { models: [], runs: [], defaultPrompt: 'animate', settings: initial(), settingsCapabilities: { memory: false } };
  const interim = await uiHarness({ sessionStorage, bootstrap, request: pending ? path => { calls.push(path); return new Promise(() => {}); } : undefined });
  if (pending) await waitFor(() => calls.includes('api/bootstrap'));
  else {
    await waitFor(() => interim.elements.get('startup-status').hidden);
    context.after(() => interim.closeStream());
  }
  interim.dispatch('pagehide', { persisted: false });
  assert.equal(entries.get(key) === checkpoint, true);
  const writes = [];
  const recovered = await uiHarness({ sessionStorage, bootstrap: { ...bootstrap, settingsCapabilities: { memory: true } }, settings(path, options) {
    const { patch } = JSON.parse(options.body);
    writes.push({ patch, keepalive: options.keepalive });
    return { revision: 1, changed: patch };
  } });
  context.after(() => recovered.closeStream());
  await waitFor(() => !entries.has(key) && recovered.elements.get('startup-status').hidden);
  assert.deepEqual(writes, [{ patch: { manual: { pelican: value } }, keepalive: undefined }]);
});

for (const persisted of [true, false]) for (const size of [65535, 65536, 65537]) {
  test(`pagehide respects ${size} UTF-8 bytes and restores unsent edits (persisted=${persisted})`, async () => {
    const writes = [];
    const save = async (path, options) => {
      writes.push(options);
      return { revision: 1, changed: JSON.parse(options.body).patch };
    };
    const session = setup(save);
    session.fields.effortByModel = Object.fromEntries(Array.from({ length: 220 }, (_, index) => [`fixture/${index}/${'舟'.repeat(80)}`, 'high']));
    session.fields.prompt = '汉';
    const request = { expectedRevision: 0, patch: { manual: { pelican: session.fields } } };
    session.fields.prompt += 'a'.repeat(size - Buffer.byteLength(JSON.stringify(request)));
    session.ui.changed();
    let checkpoint;
    await session.ui.pagehide({ persisted, saveCheckpoint: value => { checkpoint = value; } });
    await session.timers.advance(0);
    if (size <= 65536) {
      assert.equal(writes.length, 1);
      assert.equal(writes[0].keepalive, true);
      assert.equal(session.status.state, 'saved');
    } else {
      assert.equal(writes.length, 0);
      assert.equal(session.status.state, 'pending');
      assert.deepEqual(session.ui.snapshot().dirty, ['pelican']);
      const restored = persisted ? session : setup(save);
      if (persisted) restored.ui.pageshow({ persisted });
      else restored.ui.restoreCheckpoint(checkpoint);
      await restored.timers.advance(0);
      assert.equal(restored.status.state, 'saved');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].keepalive, undefined);
      restored.ui.dispose();
    }
    assert.equal(Buffer.byteLength(writes[0].body), size);
    assert.deepEqual(JSON.parse(writes[0].body), request);
    session.ui.dispose();
  });
}

test("an unfinished draft recovered over a newer revision still requires a conflict choice", async () => {
  const remote = initial(), base = structuredClone(remote.manual.pelican);
  remote.revision = 1; remote.manual.pelican.timeoutMs = 120000;
  const session = setup(async path => { assert.equal(path, "api/settings"); return { settings: remote }; });
  session.ui.load(remote, { memory: true });
  session.ui.restoreCheckpoint({ version: 1, drafts: [{ kind: "pelican", base, value: { ...base, timeoutMs: "-1", prompt: "unsaved boat" } }] });
  assert.equal(session.status.state, "conflict"); assert.equal(session.fields.prompt, "unsaved boat");
  await session.ui.resolveConflict("server");
  assert.equal(session.status.state, "saved"); assert.deepEqual(session.fields, remote.manual.pelican); session.ui.dispose();
});

for (const rejected of [true, false]) test(`an idle notification overtaken by correction is rechecked (rejected=${rejected})`, async () => {
  const pending = Promise.withResolvers(), remote = initial(); let reads = 0;
  remote.revision = 1; remote.manual.pelican.maxTokens = 3333;
  const session = setup(() => ++reads === 1 ? pending.promise : { settings: remote });
  const original = session.fields.maxTokens, seen = session.ui.invalidate(1);
  session.fields.maxTokens = ''; session.ui.changed(); await session.timers.advance(600);
  if (rejected) pending.reject(Error('offline')); else pending.resolve({ settings: remote });
  await seen;
  assert.equal(session.ui.snapshot().needsCorrection, true); assert.equal(session.ui.snapshot().revision, 0);
  session.fields.maxTokens = original; session.ui.changed(); await session.timers.advance(600);
  assert.equal(reads, 2); assert.equal(session.fields.maxTokens, 3333);
  assert.equal(session.status.state, 'saved'); session.ui.dispose();
});

for (const preview of ['retentionPreview', 'configPreview']) test(`${preview} shares a pending idle settings read`, async () => {
  const pending = Promise.withResolvers(); let reads = 0;
  const session = setup(() => {
    if (++reads > 1) throw Error('duplicate');
    return pending.promise;
  });
  const seen = session.ui.invalidate(1), result = session.ui.flush({ [preview]: true });
  pending.resolve({ settings: { ...initial(), revision: 1 } }); await seen;
  assert.equal((await result).state, 'saved'); assert.equal(reads, 1);
  assert.equal(session.ui.snapshot().revision, 1); session.ui.dispose();
});

test('a failed shared preview read does not strand a newer settings revision', async () => {
  const pending = Promise.withResolvers(), calls = [];
  const session = setup(path => {
    calls.push(path);
    return calls.length === 1 ? pending.promise : { settings: { ...initial(), revision: 2 } };
  });
  const first = session.ui.invalidate(1), preview = session.ui.flush({ retentionPreview: true });
  await session.ui.invalidate(2);
  pending.reject(Error('stale'));
  await first; await session.timers.advance(0); await preview;
  assert.deepEqual(calls, ['api/settings', 'api/settings']);
  assert.equal(session.ui.snapshot().revision, 2);
  assert.equal(session.status.state, 'saved'); session.ui.dispose();
});

test('an obsolete failed notification cannot replace a newer sync or render after dispose', async () => {
  const pending = Promise.withResolvers(), closing = Promise.withResolvers(); let reads = 0;
  const session = setup(() => [pending.promise, { settings: { ...initial(), revision: 2 } }, closing.promise][reads++]);
  const first = session.ui.invalidate(1); await session.ui.invalidate(2);
  pending.reject(Error('stale')); await first;
  assert.equal(session.ui.snapshot().state, 'saved');
  const last = session.ui.invalidate(3); session.ui.dispose();
  closing.resolve({ settings: { ...initial(), revision: 3 } }); await last;
  assert.equal(session.ui.snapshot().revision, 2);
});

test("a settings notification does not mask a draft that needs correction", async () => {
  const session = setup(() => assert.fail("invalid draft must stay local"));
  session.fields.timeoutMs = "-1"; session.ui.changed(); await session.timers.advance(600);
  await session.ui.invalidate();
  assert.equal(session.ui.snapshot().needsCorrection, true); assert.equal(session.status.state, "failed");
  assert.match(session.status.message, /动画.*超时/); assert.equal(session.fields.timeoutMs, "-1"); session.ui.dispose();
});

for (const changedKind of ['pelican', 'candy']) test(`a reverted correction rechecks a deferred ${changedKind} change before claiming equality`, async () => {
  const remote = initial(), pending = Promise.withResolvers(), calls = [];
  const session = setup(async path => { calls.push(path); return pending.promise; });
  const original = session.fields.maxTokens;
  session.fields.maxTokens = ''; session.ui.changed(); await session.timers.advance(600);
  remote.revision++; remote.manual[changedKind].maxTokens = 3333;
  await session.ui.invalidate(remote.revision);
  assert.equal(session.ui.snapshot().needsCorrection, true);
  session.fields.maxTokens = original; session.ui.changed(); await session.timers.advance(600);
  assert.deepEqual(calls, ['api/settings']); assert.equal(session.status.state, 'pending');
  pending.resolve({ settings: remote }); await session.timers.advance(0);
  assert.equal(session.ui.snapshot().revision, remote.revision);
  assert.equal(session.fields.maxTokens, remote.manual.pelican.maxTokens);
  session.ui.switchKind('candy'); assert.equal(session.fields.maxTokens, remote.manual.candy.maxTokens);
  assert.equal(session.status.state, 'saved'); session.ui.dispose();
});

test('a deferred notification rechecks a later revision and never rebases a stale retention preview', async () => {
  const pending = Promise.withResolvers(), calls = [], remote = initial();
  const session = setup(async path => {
    calls.push(path);
    if (path === 'api/settings/save') return { revision: 3, changed: { retention: { days: 14 } } };
    if (calls.length === 1) return pending.promise;
    return { settings: { ...remote, revision: 2 } };
  });
  const original = session.fields.maxTokens;
  session.fields.maxTokens = ''; session.ui.changed(); await session.timers.advance(600);
  await session.ui.invalidate(1);
  session.fields.maxTokens = original; session.ui.changed(); await session.timers.advance(600);
  const submitted = session.ui.savePatch({ retention: { days: 14 } }, { previewRevision: 0 });
  await session.ui.invalidate(2);
  pending.resolve({ settings: { ...remote, revision: 1 } }); await session.timers.advance(0);
  const result = await submitted;
  assert.equal(result.state, 'failed'); assert.match(result.message, /重新预览/);
  assert.deepEqual(calls, ['api/settings', 'api/settings']);
  assert.equal(session.ui.snapshot().revision, 2); assert.equal(session.ui.snapshot().retention.days, 7);
  assert.equal(session.status.state, 'saved'); session.ui.dispose();
});

test('a deferred notification read fails visibly, and retry cannot discard a newer same-mode draft', async () => {
  const remote = initial(), calls = [];
  const session = setup(async path => {
    calls.push(path);
    if (calls.length === 1) throw Error('offline');
    return { settings: remote };
  });
  const original = session.fields.maxTokens;
  session.fields.maxTokens = ''; session.ui.changed(); await session.timers.advance(600);
  remote.revision++; remote.manual.pelican.maxTokens = 3333;
  await session.ui.invalidate(remote.revision);
  session.fields.maxTokens = original; session.ui.changed(); await session.timers.advance(600);
  assert.equal(session.status.state, 'failed'); assert.match(session.status.message, /offline/);
  session.fields.maxTokens = 5678; session.ui.changed(); await session.ui.retry();
  assert.equal(session.status.state, 'conflict'); assert.equal(session.fields.maxTokens, 5678);
  assert.deepEqual(calls, ['api/settings', 'api/settings']); session.ui.dispose();
});

for (const moved of [false, true]) test(`effort autosave preserves the live control and the user's chosen focus (moved=${moved})`, async context => {
  const model = { id: 'fixture/one', name: 'One', provider: 'fixture', efforts: ['low', 'high'] };
  const ui = await uiHarness({ bootstrap: { models: [model], runs: [], defaultPrompt: 'animate', settings: initial(), settingsCapabilities: { memory: true } },
    settings: (path, options) => ({ revision: 1, changed: JSON.parse(options.body).patch }) });
  context.after(() => ui.closeStream());
  const input = await waitFor(() => ui.elements.get('model-list').querySelector('input'));
  input.checked = true; await input.fire('change');
  const effort = ui.elements.get('selected-models').querySelector('select');
  effort.focus(); effort.value = 'low'; await effort.fire('change');
  if (moved) input.focus();
  for (const timer of [...ui.timers.keys()]) ui.runTimer(timer);
  await waitFor(() => ui.elements.get('settings-save-status').textContent === '参数已保存到本地');
  assert.ok(effort.isConnected); assert.ok(ui.document.activeElement === (moved ? input : effort));
});

test("failed notification reads without local edits still offer retry", async () => {
  let reads = 0;
  const session = setup(async path => {
    assert.equal(path, "api/settings");
    if (++reads === 1) throw new Error("read interrupted");
    return { settings: { ...initial(), revision: 2 } };
  });
  await session.ui.invalidate();
  assert.equal(session.status.state, "failed"); assert.equal(session.ui.snapshot().needsCorrection, false);
  await session.ui.retry(); assert.equal(reads, 2); assert.equal(session.ui.snapshot().revision, 2);
  assert.equal(session.status.state, "saved"); session.ui.dispose();
});

test("a lost write followed by invalid input names the blocked mode and requires an explicit retry", async () => {
  const remote = initial(), first = Promise.withResolvers(), writes = [];
  const session = setup(async (path, options) => {
    if (path === "api/settings") return { settings: remote };
    const body = JSON.parse(options.body); writes.push(body);
    if (writes.length === 1) return first.promise;
    Object.assign(remote.manual, body.patch.manual);
    return { revision: ++remote.revision, changed: body.patch };
  });
  session.fields.timeoutMs = 555000; session.ui.changed(); await session.timers.advance(600);
  session.fields.timeoutMs = "-1"; session.ui.changed(); session.ui.switchKind("candy");
  session.fields.timeoutMs = 333000; session.ui.changed(); first.reject(new Error("lost reply"));
  await session.timers.advance(600);
  for (const attempt of ["first", "retry"]) {
    if (attempt === "retry") await session.ui.retry();
    assert.equal(session.status.state, "failed"); assert.equal(session.ui.snapshot().needsCorrection, false);
    assert.match(session.status.message, /动画.*超时.*未确认.*重试/); assert.equal(writes.length, 1);
  }
  session.ui.switchKind("pelican"); session.fields.timeoutMs = 1001; session.ui.changed();
  await session.timers.advance(600); assert.equal(writes.length, 1);
  await session.ui.retry(); await session.timers.advance(0);
  assert.deepEqual(writes.map(item => item.expectedRevision), [0, 0, 1]);
  assert.equal(remote.manual.pelican.timeoutMs, 1001); assert.equal(remote.manual.candy.timeoutMs, 333000);
  assert.equal(session.status.state, "saved"); session.ui.dispose();
});

for (const issue of ["other mode", "preset collection", "preset entry", "retention", "progress notice"]) test(`an invalid ${issue} cannot partially replace a server conflict snapshot`, async () => {
  const remote = initial();
  const session = setup(async path => { assert.equal(path, "api/settings"); return { settings: structuredClone(remote) }; });
  session.fields.timeoutMs = 123000; session.ui.changed();
  remote.revision = 1; remote.manual.pelican.timeoutMs = 111000;
  await session.ui.refresh(); await session.timers.advance(600);
  const checkpoint = session.ui.checkpoint(), prior = session.ui.snapshot();
  assert.equal(prior.state, "conflict");
  remote.revision++; remote.manual.pelican.timeoutMs = 222000; remote.retention.days = 4;
  if (issue === "other mode") remote.manual.candy.timeoutMs = -1000;
  else if (issue === "retention") remote.retention = null;
  else if (issue === "progress notice") remote.progressNotice = { enabled: "false" };
  else remote.presets = issue === "preset collection" ? {} : [null];
  await session.ui.resolveConflict("server");
  const after = session.ui.snapshot();
  assert.equal(after.state, "conflict"); assert.equal(after.checkingConflict, false);
  assert.deepEqual(session.ui.checkpoint(), checkpoint); assert.equal(session.fields.timeoutMs, 123000);
  for (const key of ["manual", "revision", "retention", "presets", "progressNotice"]) assert.deepEqual(after[key], prior[key]);
  remote.manual.candy.timeoutMs = 500000; remote.presets = []; remote.retention = { days: 4 }; remote.progressNotice = { enabled: false };
  await session.ui.resolveConflict("server"); assert.equal(session.status.state, "saved");
  assert.equal(session.fields.timeoutMs, 222000); session.ui.dispose();
});

test("pagehide drains a debounce with keepalive and leaves the request un-aborted", async () => {
  const jobs = [], s = setup((_path, options) => new Promise(resolve => jobs.push({ body: JSON.parse(options.body), options, resolve })));
  s.fields.timeoutMs = 1800000; s.ui.changed();
  const hiding = s.ui.pagehide({ persisted: false });
  await s.timers.advance(0);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].options.keepalive, true);
  assert.equal(jobs[0].options.signal.aborted, false);
  jobs[0].resolve({ revision: 1, changed: { manual: jobs[0].body.patch.manual } });
  await s.timers.advance(0); await hiding;
  assert.equal(s.status.state, "saved");
});

test("pagehide and persisted pageshow retain an in-flight save and resume newer drafts", async () => {
  const jobs = [], s = setup((_path, options) => new Promise(resolve => jobs.push({ body: JSON.parse(options.body), options, resolve })));
  s.fields.timeoutMs = 1800000; s.ui.changed(); await s.timers.advance(600);
  const hiding = s.ui.pagehide({ persisted: true }); await s.timers.advance(0);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].options.signal.aborted, false);
  s.fields.maxTokens = 0; s.ui.changed(); s.ui.pageshow({ persisted: true });
  jobs[0].resolve({ revision: 1, changed: { manual: jobs[0].body.patch.manual } }); await s.timers.advance(0);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1].body.patch.manual.pelican.maxTokens, 0);
  jobs[1].resolve({ revision: 2, changed: { manual: jobs[1].body.patch.manual } }); await s.timers.advance(0); await hiding;
  assert.equal(s.status.state, "saved");
});

test("a non-persisted pagehide can dispose only after its request settles", async () => {
  const jobs = [], s = setup((_path, options) => new Promise(resolve => jobs.push({ body: JSON.parse(options.body), options, resolve })));
  s.fields.timeoutMs = 1800000; s.ui.changed();
  const completion = s.ui.pagehide({ persisted: false }); await s.timers.advance(0);
  assert.equal(jobs.length, 1); assert.equal(jobs[0].options.signal.aborted, false);
  jobs[0].resolve({ revision: 1, changed: { manual: jobs[0].body.patch.manual } }); await s.timers.advance(0); await completion;
  s.ui.dispose(); s.fields.maxTokens = 0; s.ui.changed(); await s.timers.advance(600);
  assert.equal(jobs.length, 1);
});

test("checkpoint restoration keeps an unsaved draft and detects a same-group change", async () => {
  const source = setup(async () => { throw new Error("source must not send"); });
  source.fields.timeoutMs = 1800000; source.ui.changed();
  const checkpoint = source.ui.checkpoint();
  assert.equal(checkpoint.drafts[0].value.timeoutMs, 1800000);
  let request; const restored = setup(async (path, options) => { request = { path, body: options.body && JSON.parse(options.body) }; return { revision: 1, changed: { manual: request.body.patch.manual } }; });
  restored.ui.restoreCheckpoint(checkpoint); await restored.timers.advance(0);
  assert.equal(request.body.patch.manual.pelican.timeoutMs, 1800000);
  restored.ui.dispose();

  const conflict = setup(async () => { throw new Error("conflict must not auto-save"); });
  conflict.fields.timeoutMs = 1800000; conflict.ui.changed();
  const conflictedCheckpoint = conflict.ui.checkpoint();
  const server = initial(); server.revision = 1; server.manual.pelican.timeoutMs = 300000;
  const recovered = setup(async () => { throw new Error("conflicting draft must wait for a choice"); });
  recovered.ui.load(server, { memory: true }); recovered.ui.restoreCheckpoint(conflictedCheckpoint);
  assert.equal(recovered.status.state, "conflict");
  assert.equal(recovered.ui.capture("pelican").timeoutMs, 1800000);
  recovered.ui.dispose();
});

test('an acknowledged group save reports success while a newer manual draft remains pending', async () => {
  const jobs = [], s = setup((_path, options) => new Promise(resolve => jobs.push({ body: JSON.parse(options.body), resolve })));
  const saved = s.ui.savePatch({ progressNotice: { enabled: false } }); await s.timers.advance(0);
  s.fields.timeoutMs = 0; s.ui.changed();
  jobs[0].resolve({ revision: 1, changed: { progressNotice: { enabled: false } } }); await s.timers.advance(0);
  assert.equal((await saved).state, 'saved'); assert.equal(s.status.state, 'pending');
  assert.equal(s.ui.snapshot().progressNotice.enabled, false); assert.equal(s.ui.capture().timeoutMs, 0);
  jobs[1].resolve({ revision: 2, changed: { manual: jobs[1].body.patch.manual } }); await s.timers.advance(0);
  assert.equal(s.status.state, 'saved'); s.ui.dispose();
});

test('a group command queued behind a manual save waits for its own acknowledgment', async () => {
  const jobs = [], s = setup((_path, options) => new Promise(resolve => jobs.push({ body: JSON.parse(options.body), resolve })));
  s.fields.timeoutMs = 0; s.ui.changed(); await s.timers.advance(600); let feedback;
  const saved = s.ui.savePatch({ progressNotice: { enabled: false } }).then(value => { feedback = value; }); await s.timers.advance(0);
  assert.equal(jobs.length, 1); jobs[0].resolve({ revision: 1, changed: { manual: jobs[0].body.patch.manual } }); await s.timers.advance(0);
  assert.equal(jobs.length, 2); assert.equal(feedback, undefined); assert.equal(s.ui.snapshot().progressNotice.enabled, true);
  jobs[1].resolve({ revision: 2, changed: { progressNotice: { enabled: false } } }); await s.timers.advance(0); await saved;
  assert.equal(feedback.state, 'saved'); assert.equal(s.ui.snapshot().progressNotice.enabled, false); s.ui.dispose();
});
test("each mode restores its own timeout and concurrency without a save on initialization", async () => {
  const jobs = []; const s = setup(async (_path, options) => { jobs.push(JSON.parse(options.body)); return { revision: jobs.length, changed: jobs.at(-1).patch }; });
  assert.equal(jobs.length, 0); s.fields.timeoutMs = 1800000; s.ui.changed(); s.ui.switchKind("candy");
  s.fields.timeoutMs = 0; s.fields.concurrency = 0; s.ui.changed(); s.ui.switchKind("fingerprint");
  assert.equal(s.fields.timeoutMs, 600000); assert.equal(s.fields.concurrency, 3); s.ui.switchKind("pelican"); assert.equal(s.fields.timeoutMs, 1800000);
  s.ui.switchKind("candy"); assert.equal(s.fields.timeoutMs, 0); assert.equal(s.fields.concurrency, 0); s.ui.dispose();
});
test("different-group CAS retries once while same-group CAS keeps the local draft", async () => {
  for (const same of [false, true]) {
    let writes = 0; const remote = initial(); remote.revision = 1; if (same) remote.manual.pelican.timeoutMs = 300000;
    const s = setup(async (path, options) => {
      if (path === "api/settings") return { settings: remote };
      if (++writes === 1) throw Object.assign(new Error("conflict"), { status: 409 });
      return { revision: 2, changed: JSON.parse(options.body).patch };
    });
    s.fields.timeoutMs = 1800000; s.ui.changed(); await s.timers.advance(600);
    assert.equal(writes, same ? 1 : 2); assert.equal(s.status.state, same ? "conflict" : "saved"); assert.equal(s.ui.capture("pelican").timeoutMs, 1800000); s.ui.dispose();
  }
});
test("retry and invalidation cannot silently resolve a same-group conflict", async () => {
  let writes = 0; const remote = initial(); remote.revision = 1; remote.manual.pelican.timeoutMs = 300000;
  const s = setup(async path => { if (path === "api/settings") return { settings: remote }; writes++; throw Object.assign(new Error("conflict"), { status: 409 }); });
  s.fields.timeoutMs = 1800000; s.ui.changed(); await s.timers.advance(600); assert.equal(s.status.state, "conflict");
  await s.ui.invalidate(); assert.equal(s.status.state, "conflict"); await s.ui.retry(); await s.timers.advance(0);
  assert.equal(s.status.state, "conflict"); assert.equal(writes, 1); assert.equal(s.ui.capture().timeoutMs, 1800000);
  await s.ui.resolveConflict("server"); assert.equal(s.ui.capture().timeoutMs, 300000); s.ui.dispose();
});
test("ignored abort is bounded at 10 seconds and failed reconciliation stops automatic looping", async () => {
  let reads = 0, writes = 0; const s = setup(path => { path === "api/settings" ? reads++ : writes++; return new Promise(() => {}); });
  s.fields.timeoutMs = 0; s.ui.changed(); await s.timers.advance(600); await s.timers.advance(5000); assert.equal(s.status.state, "pending");
  await s.timers.advance(5000); assert.equal(reads, 1); await s.timers.advance(5000); assert.equal(s.status.state, "failed");
  s.fields.maxTokens = 0; s.ui.changed(); await s.timers.advance(20000); assert.equal(writes, 1); assert.equal(s.ui.capture("pelican").maxTokens, 0); s.ui.dispose();
});
test("generation freezes the current snapshot and proceeds while a settings save hangs", async () => {
  const boot = { models: [{ id: "fixture/one", name: "One", provider: "fixture", efforts: [] }], runs: [], version: "test", defaultPrompt: "animate", settings: initial(), settingsCapabilities: { memory: true }, candyAvailable: true };
  let submitted;
  const ui = await uiHarness({ bootstrap: boot, settings: async () => new Promise(() => {}), create: async body => { submitted = body; return { runs: [{ id: "run", batchId: "run", kind: "pelican", status: "queued", createdAt: new Date().toISOString(), model: "fixture/one" }] }; }, detail: () => ({}) });
  await waitFor(() => ui.elements.get("generate").disabled === false);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0]; pick.checked = true; await pick.fire("change");
  ui.elements.get("generation-timeout").value = "1800"; await ui.elements.get("generation-timeout").fire("input");
  await ui.elements.get("generate").fire("click"); assert.equal(submitted.timeoutMs, 1800000); assert.equal(submitted.prompt, "animate");
});
