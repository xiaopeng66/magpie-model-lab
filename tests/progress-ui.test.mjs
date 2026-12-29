import test from "node:test";
import assert from "node:assert/strict";
import { newProgress, advanceProgress } from "../lib/progress.mjs";
import { parameterDefaults } from "../lib/test-parameters.mjs";
import { describeProgress, mergeProgress, createRuntimeClock } from "../ui/run-progress.mjs";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";

const progress = (event = "start", at = "2026-11-22T01:00:00Z") => advanceProgress(newProgress(), event, { at });
const run = extra => ({ id: "one", batchId: "one", model: "fixture/one", kind: "candy", status: "running", createdAt: "2026-11-22T01:00:00Z", timeoutMs: 600000, progress: progress(), ...extra });
const timing = (revision, elapsedMs, silenceMs = elapsedMs, remainingMs = 600000 - elapsedMs) => ({ progressRevision: revision, elapsedMs, silenceMs, remainingMs });

async function progressSettings(context, { enabled = true, save } = {}) {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(kind => [kind, parameterDefaults(kind, "test")])), retention: { days: 30 }, progressNotice: { enabled }, presets: [] };
  const writes = [];
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: "test", settings: state, retentionDays: 30, settingsCapabilities: { memory: true, retention: true, progressNotice: true } },
    settings: async (_path, options) => {
      if (!options.body) return { settings: state };
      const { patch } = JSON.parse(options.body); writes.push(patch);
      await save?.();
      state.progressNotice = patch.progressNotice;
      return { revision: ++state.revision, changed: patch };
    } });
  context.after(() => ui.closeStream());
  const opener = ui.elements.get("local-settings");
  await waitFor(() => !opener.hidden);
  const open = async () => {
    await opener.fire("click");
    return ui.descendants(ui.elements.get("drawer-content"), "input").find(field => field.getAttribute("aria-label") === "长时间无响应时提醒");
  };
  return { ui, state, writes, open, checkbox: await open() };
}

test("progress notice follows a remote change in an open drawer without saving it again", async context => {
  const { ui, state, writes, checkbox } = await progressSettings(context);
  assert.equal(checkbox.checked, true);
  state.progressNotice.enabled = false; state.retention.days = 90;
  ui.event("settings_changed", { revision: ++state.revision });
  await waitFor(() => ui.elements.get("retention-note").textContent === "保留 90 天");
  assert.equal(checkbox.checked, false); assert.equal(writes.length, 0);
});

test("progress notice in a reopened drawer reflects a late save from the previous drawer", async context => {
  let complete;
  const { ui, writes, open, checkbox } = await progressSettings(context, { save: () => new Promise(resolve => { complete = resolve; }) });
  checkbox.checked = false; const pending = checkbox.fire("change"); await waitFor(() => complete);
  await ui.elements.get("drawer-close").fire("click");
  const reopened = await open();
  complete(); await pending;
  assert.deepEqual(writes, [{ progressNotice: { enabled: false } }]);
  assert.equal(reopened.checked, false); assert.equal(reopened.disabled, false);
});

test("progress notice shows the effective value after a rejected change", async context => {
  const { ui, writes, checkbox } = await progressSettings(context, { enabled: false, save() { throw Object.assign(new Error("暂时无法写入。"), { status: 503 }); } });
  checkbox.checked = true; await checkbox.fire("change");
  assert.deepEqual(writes, [{ progressNotice: { enabled: true } }]);
  assert.equal(checkbox.checked, false); assert.equal(checkbox.disabled, false);
  const messages = ui.descendants(ui.elements.get("drawer-content")).filter(field => field.getAttribute("role") === "status" && field.getClientRects().length).map(field => field.textContent).join(" ");
  assert.match(messages, /暂时无法写入|未保存/); assert.doesNotMatch(messages, /已保存/);
  assert.equal(messages.match(/暂时无法写入/g)?.length, 1); assert.doesNotMatch(messages, /。；/);
  assert.match(messages, /关闭/);
  const retry = ui.descendants(ui.elements.get("drawer-content"), "button").find(field => field.textContent === "重试保存");
  assert.equal(retry.hidden, true); assert.equal(ui.elements.get("settings-retry").hidden, true);
  const timeout = ui.elements.get("generation-timeout");
  timeout.value = "123"; await timeout.fire("input");
  assert.equal(retry.hidden, false); assert.equal(ui.elements.get("settings-retry").hidden, false);
  timeout.value = "600"; await timeout.fire("input");
  assert.equal(retry.hidden, true); assert.equal(ui.elements.get("settings-retry").hidden, true);
});

test('a requeue received first in the detail response also updates the history row', async t => {
  const queued = run({ status: 'queued', progress: { ...newProgress(), revision: 2 } });
  const ui = await uiHarness({ bootstrap: { models: [], runs: [run()], defaultPrompt: 'animate', candyAvailable: true }, detail: () => queued });
  t.after(() => ui.closeStream());
  const control = await waitFor(() => ui.descendants(ui.elements.get('candy-results'), 'button').find(e => e.textContent === '查看详情'));
  await control.fire('click');
  await waitFor(() => ui.descendants(ui.elements.get('drawer-content')).some(item => item.textContent.includes('尚未开始计时')));
  ui.flushFrames();
  const row = ui.descendants(ui.elements.get('history-list')).find(item => item.className === 'history-row');
  assert.match(row.title, /排队中/);
  await ui.elements.get('drawer-close').fire('click');
});

test('a newer requeue clears the running badge and late snapshots cannot undo it', async t => {
  const initial = run({ runtimeTiming: timing(1, 1000) });
  const queued = run({ status: 'queued', progress: { ...newProgress(), revision: 2 } });
  const ui = await uiHarness({ bootstrap: { models: [], runs: [initial], defaultPrompt: 'animate', candyAvailable: true }, detail: () => initial });
  t.after(() => ui.closeStream());
  const state = () => ui.descendants(ui.elements.get('candy-results'), 'article')[0]?.dataset.state;
  await waitFor(() => state() === 'running');
  ui.event('run', { run: queued });
  await waitFor(() => state() === 'queued', 1000);
  ui.event('run', { run: initial });
  const open = ui.descendants(ui.elements.get('candy-results'), 'button').find(e => e.textContent === '查看详情');
  await open.fire('click'); ui.flushFrames();
  assert.equal(state(), 'queued');
  assert.ok(ui.descendants(ui.elements.get('drawer-content')).some(item => item.textContent.includes('尚未开始计时')));
  ui.event('run', { run: run({ progress: { ...progress(), revision: 3 }, runtimeTiming: timing(3, 0) }) });
  await waitFor(() => state() === 'running');
  ui.event('run', { run: queued });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(state(), 'running');
  await ui.elements.get('drawer-close').fire('click');
});

test("120 seconds without valid model data only adds a notice and respects queue, terminal and disabled states", () => {
  const current = run({ timeoutMs: 0 });
  assert.equal(describeProgress(current, { timings: timing(1, 119999, 119999, null) }).stalled, false);
  const shown = describeProgress(current, { timings: timing(1, 120000, 120000, null) }); assert.equal(shown.stalled, true); assert.equal(shown.remainingMs, null); assert.equal(current.status, "running");
  assert.equal(describeProgress(current, { timings: timing(1, 120000), noticesEnabled: false }).stalled, false);
  assert.equal(describeProgress(run({ status: "queued", progress: newProgress() }), { timings: timing(0, 120000) }).elapsedMs, null);
  assert.equal(describeProgress(run({ status: "completed", progress: progress("end"), elapsedMs: 120000 }), { timings: timing(1, 120000) }).stalled, false);
  assert.equal(describeProgress(current, {}).synchronized, false);
  assert.match(describeProgress(run(), { timings: timing(1, 700000, 1, 0) }).limitLabel, /等待服务端/);
});
test('the fingerprint card distinguishes ongoing samples from the interval after the final sample and before the result', async context => {
  const samples = Array.from({ length: 3 }, () => ({ progress: progress('end'), state: 'complete' }));
  const current = run({ kind: 'fingerprint', fingerprint: { completed: 3, valid: 3, samples } });
  const ui = await uiHarness({ bootstrap: { models: [], runs: [current], defaultPrompt: 'test', fingerprintAvailable: true }, search: '?view=fingerprint' });
  context.after(() => ui.closeStream());
  const results = ui.elements.get('fingerprint-results');
  const prediction = await waitFor(() => results.querySelector('.fingerprint-prediction'));
  assert.equal(prediction.textContent, '正在汇总');
  assert.equal(results.querySelector('.badge').textContent, '汇总中');
  ui.event('run', { run: { ...current, status: 'completed', revision: 2, fingerprint: { ...current.fingerprint, decision: 'scored', prediction: 'Result' } } });
  await waitFor(() => prediction.textContent === 'Result');
  assert.equal(results.querySelector('.badge').textContent, '已完成');
});

test("each sample has its own timer, queued samples have no elapsed time or timeout budget", () => {
  const p = progress(), queued = newProgress(), ended = progress("end");
  const current = run({ kind: "fingerprint", fingerprint: { samples: [{ progress: p, state: "waiting" }, { progress: queued, state: "queued" }, { progress: ended, state: "complete", elapsedMs: 1000 }] } });
  const shown = describeProgress(current, { timings: [timing(p.revision, 120000), null, null] });
  assert.equal(shown.samples[0].stalled, true); assert.equal(shown.samples[1].elapsedMs, null); assert.equal(shown.samples[1].remainingMs, null); assert.equal(shown.samples[2].elapsedMs, 1000);
  assert.deepEqual(shown.counts, { ended: 1, inFlight: 1, queued: 1 });
});
test('a finished sample in a running fingerprint shows its state only once, with or without a duration', async context => {
  const samples = [{ progress: progress('end'), state: 'complete', elapsedMs: 1100 }, { progress: progress('end'), state: 'complete' }, { progress: newProgress(), state: 'queued' }];
  const current = run({ kind: 'fingerprint', fingerprint: { samples } });
  const ui = await uiHarness({ bootstrap: { models: [], runs: [current], defaultPrompt: 'test', fingerprintAvailable: true }, detail: () => ({ ...current, samples }), search: '?view=fingerprint' });
  context.after(() => ui.closeStream());
  const control = await waitFor(() => ui.descendants(ui.elements.get('fingerprint-results'), 'button').find(button => button.textContent === '查看详情'));
  await control.fire('click');
  const rows = ui.elements.get('drawer-content').querySelectorAll('.phase-progress-sample');
  assert.deepEqual(rows.map(row => row.textContent), ['采样 1 · 已结束 · 已用 1.1 秒', '采样 2 · 已结束', '采样 3 · 排队中 · 尚未开始计时']);
});
test("local monotonic timing cannot move elapsed backwards or let old revisions reset silence", () => {
  let mono = 100; const clock = createRuntimeClock({ now: () => mono }), current = run();
  clock.observe(current, timing(1, 1000, 100)); mono += 120000; assert.equal(clock.read(current).elapsedMs, 121000);
  clock.observe(current, timing(1, 1000, 100)); assert.equal(clock.read(current).silenceMs, 120100);
  current.progress = advanceProgress(current.progress, "output", { at: "2020-01-01T00:00:00Z" }); clock.observe(current, timing(current.progress.revision, 500, 0));
  assert.equal(clock.read(current).elapsedMs, 121000); assert.equal(clock.read(current).silenceMs, 0);
  clock.observe(current, timing(1, 999999, 0)); assert.equal(clock.read(current).silenceMs, 0);
  assert.equal(mergeProgress(current.progress, progress()).phase, "output");
});
for (const kind of ['candy', 'fingerprint']) test(`detail duration follows the whole ${kind} run across clock changes`, async context => {
  const startedAt = '2026-11-22T01:00:00Z';
  let wall = Date.parse(startedAt) - 86400000, mono = 10;
  const samples = [{ progress: progress('end'), state: 'complete' }, { progress: progress(), state: 'waiting' }, { progress: newProgress(), state: 'queued' }];
  const current = run({ kind, startedAt, ...(kind === 'fingerprint'
    ? { fingerprint: { samples }, runtimeTiming: [null, timing(1, 500), null], runtimeElapsedMs: 3500 }
    : { runtimeTiming: timing(1, 3500) }) });
  const ui = await uiHarness({ bootstrap: { models: [], runs: [current], defaultPrompt: 'test', candyAvailable: true, fingerprintAvailable: true },
    detail: () => current, search: `?view=${kind}`, now: () => wall, monotonicNow: () => mono });
  context.after(() => ui.closeStream());
  const control = await waitFor(() => ui.descendants(ui.elements.get(`${kind}-results`), 'button').find(button => button.textContent === '查看详情'));
  await control.fire('click');
  const elapsed = ui.elements.get('drawer-content').querySelector('.stat-value');
  assert.equal(elapsed.textContent, '3.5 s');
  mono += 1000; wall += 172800000; ui.tickIntervals();
  assert.equal(elapsed.textContent, '4.5 s');
  await ui.elements.get('drawer-close').fire('click');
});
test("the shared drawer shows concise live progress and disposes its visible timer on close", async () => {
  let mono = 100; const current = run({ runtimeTiming: timing(1, 119000) });
  const ui = await uiHarness({ bootstrap: { models: [], runs: [current], defaultPrompt: "animate", candyAvailable: true }, detail: () => current, monotonicNow: () => mono });
  const control = await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "button").find(e => e.textContent === "查看详情"));
  await control.fire("click"); const notice = ui.descendants(ui.elements.get("drawer-content")).find(e => e.className === "phase-progress-notice");
  assert.ok(notice); assert.equal(notice.hidden, true); assert.equal(ui.timers.size, 1);
  mono += 1000; ui.runTimer([...ui.timers.keys()][0]); assert.equal(notice.hidden, false); assert.match(notice.textContent, /120 秒/);
  await ui.elements.get("drawer-close").fire("click"); assert.equal(ui.timers.size, 0);
});
test("a late detail response cannot replace newer progress while its valid body is retained", async () => {
  let release; const old = run({ runtimeTiming: timing(1, 10), content: "21" }), newest = advanceProgress(old.progress, "output", { at: "2026-11-22T01:00:01Z" });
  const ui = await uiHarness({ bootstrap: { models: [], runs: [old], defaultPrompt: "animate", candyAvailable: true }, detail: () => new Promise(resolve => { release = () => resolve(old); }), monotonicNow: () => 10 });
  const control = await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "button").find(e => e.textContent === "查看详情"));
  const loading = control.fire("click"); await waitFor(() => release); ui.event("delta", { id: old.id, progress: newest, runtimeTiming: timing(newest.revision, 1000, 0), contentChars: 2 });
  await new Promise(resolve => setTimeout(resolve, 10)); release(); await loading; ui.flushFrames();
  const labels = ui.descendants(ui.elements.get("drawer-content")).map(e => e.textContent); assert.ok(labels.some(value => value.includes("返回正文"))); assert.ok(labels.includes("21"));
  await ui.elements.get("drawer-close").fire("click");
});
