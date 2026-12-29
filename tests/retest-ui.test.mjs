import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";

const batchId = randomUUID();
const record = (model, status, verdict = "match") => ({ id: randomUUID(), batchId, model: `fixture/${model}`, modelName: model, provider: "fixture", providerName: "Fixture",
  kind: "candy", createdAt: "2026-11-20T01:00:00Z", status, prompt: "历史糖果题面", effort: "high", maxTokens: 345, concurrency: 3,
  candy: { version: "shape-choice-v1", expected: 21, answer: verdict === "mismatch" ? 20 : 21, verdict } });
const boot = runs => ({ models: runs.map(run => ({ id: run.model, name: run.modelName, provider: "fixture", efforts: ["low", "high"] })), runs,
  defaultPrompt: "默认题面", candyAvailable: true, retestAvailable: true, historyTimeZone: "UTC" });
const control = (ui, id, label) => ui.descendants(ui.elements.get(id), "button").find(item => item.textContent === label);
const preview = sources => ({ items: sources.map(run => ({ id: run.id, run, kind: run.kind, available: run.status !== "running", reason: run.status === "running" ? "原测试尚未结束" : "",
  abnormal: ["error", "invalid", "truncated", "interrupted"].includes(run.status), conditions: { kind: run.kind, prompt: run.prompt, effort: run.effort, maxTokens: run.maxTokens, concurrency: run.concurrency } })) });

test("manual retest selects originals, skips cancelled defaults and can choose only anomalies", async () => {
  const sources = [record("one", "completed", "mismatch"), record("two", "error"), record("three", "cancelled"), record("four", "running")];
  const calls = []; let release;
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => sources.find(run => run.id === id), search: "?view=candy", retests: async (path, body) => {
    calls.push({ path, body });
    if (path.endsWith("preview")) return preview(sources);
    await new Promise(resolve => { release = resolve; });
    return { batchId: "new-batch", runs: [{ ...sources[1], id: "new-run", batchId: "new-batch", source: "manual", status: "queued", retest: { sourceRunId: sources[1].id, sourceTime: sources[1].createdAt } }] };
  } });
  await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "article").length === 4);
  const host = ui.elements.get("candy-batch-actions"); assert.ok(host, "Manual batches need an original-condition retest entry");
  const opener = control(ui, "candy-batch-actions", "原条件复测"); assert.ok(opener);
  ui.elements.get("prompt").value = "尚未提交的草稿"; ui.elements.get("max-tokens").value = "987";
  await opener.fire("click");
  const inputs = ui.descendants(ui.elements.get("drawer-content"), "input").filter(item => item.type === "checkbox");
  assert.deepEqual(inputs.map(input => input.checked), [true, true, false, false]); assert.equal(inputs[3].disabled, true);
  assert.equal(calls.length, 1, "Opening the drawer must only preview");
  assert.equal(ui.descendants(ui.elements.get("drawer-content"), "textarea").length, 0, "Original conditions stay read-only");
  await control(ui, "drawer-content", "全部可复测").fire("click");
  assert.deepEqual(inputs.map(input => input.checked), [true, true, true, false], "An explicit all selection can include eligible cancelled records");
  await control(ui, "drawer-content", "仅选异常").fire("click");
  assert.deepEqual(inputs.map(input => input.checked), [false, true, false, false]);
  const start = ui.descendants(ui.elements.get("drawer-footer"), "button").find(item => item.textContent.startsWith("开始复测"));
  const first = start.fire("click"); await waitFor(() => release); await start.fire("click");
  assert.equal(calls.length, 2); assert.deepEqual(calls[1].body.runIds, [sources[1].id]); assert.ok(calls[1].body.operationId);
  release(); await first;
  assert.equal(ui.elements.get("favorite-drawer").hidden, true); assert.equal(ui.elements.get("candy-panel").hidden, false);
  assert.equal(ui.elements.get("prompt").value, "尚未提交的草稿"); assert.equal(ui.elements.get("max-tokens").value, "987");
  assert.ok(ui.descendants(ui.elements.get("candy-results"), "article").some(card => card.dataset.runId === "new-run"));
});

test("retest conditions keep each label with its value and preserve the original wording", async () => {
  const sources = [record("one", "completed"), record("two", "completed")];
  const data = preview(sources);
  Object.assign(data.items[1].conditions, { effort: "", maxTokens: 0, timeoutMs: 0, concurrency: 0 });
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => sources.find(run => run.id === id), search: "?view=candy", retests: () => data });
  const opener = await waitFor(() => control(ui, "candy-batch-actions", "原条件复测"));
  await opener.fire("click");
  const rows = ui.elements.get("drawer-content").querySelectorAll(".retest-record");
  const expected = [["思考 high", "输出上限 345 Token", "超时 600 秒", "并行 3"], ["思考 默认", "输出上限按上游默认", "不设超时", "不设并行上限"]];
  assert.equal(rows.length, expected.length);
  for (const [index, row] of rows.entries()) {
    const [client, settings] = row.querySelectorAll(".retest-condition-line");
    assert.equal(settings.textContent, expected[index].join(" · "));
    assert.deepEqual([...settings.children].map(group => group.textContent.replace(/^ · /, "")), expected[index]);
    assert.equal(client.children.length, 2);
  }
});

test("automatic history retest entry targets only the selected model and time", async () => {
  const sources = [record("one", "completed"), record("one", "completed")];
  sources.forEach((run, index) => { run.source = "automatic"; run.batchId = randomUUID(); run.scheduledAt = `2026-11-20T0${index + 1}:00:00Z`; });
  const calls = [];
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => sources.find(run => run.id === id), search: "?view=history", retests: async (path, body) => { calls.push({ path, body }); return preview(sources.filter(run => body.runIds.includes(run.id))); } });
  const row = await waitFor(() => ui.descendants(ui.elements.get("history-list"), "button").find(item => item.className === "history-row"));
  await row.fire("click");
  const bar = ui.descendants(ui.elements.get("history-results"), "button").find(item => item.title.includes("02:00")); await bar.fire("click");
  const detail = ui.descendants(ui.elements.get("history-results"), "button").find(item => item.textContent === "查看详情"); await detail.fire("click");
  const retest = control(ui, "drawer-footer", "复测此条"); assert.ok(retest, "Selected automatic results need a single-record retest entry");
  await retest.fire("click"); assert.deepEqual(calls[0].body.runIds, [sources[1].id]);
});

test("a retest response arriving after the drawer closes preserves the user's current page", async () => {
  const source = record("one", "completed"); let release;
  const ui = await uiHarness({ bootstrap: boot([source]), detail: () => source, search: "?view=candy", retests: async path => {
    if (path.endsWith("preview")) return preview([source]);
    await new Promise(resolve => { release = resolve; });
    return { batchId: "late-batch", runs: [{ ...source, id: "late-run", batchId: "late-batch", source: "manual", status: "queued",
      retest: { sourceRunId: source.id, sourceTime: source.createdAt } }] };
  } });
  await waitFor(() => control(ui, "candy-batch-actions", "原条件复测"));
  await control(ui, "candy-batch-actions", "原条件复测").fire("click");
  const start = ui.descendants(ui.elements.get("drawer-footer"), "button").find(item => item.textContent.startsWith("开始复测"));
  const completion = start.fire("click"); await waitFor(() => release);
  await ui.elements.get("drawer-close").fire("click");
  await ui.elements.get("history-tab").fire("click");
  release(); await completion;
  assert.equal(ui.elements.get("favorite-drawer").hidden, true);
  assert.equal(ui.elements.get("history-panel").hidden, false);
  assert.equal(ui.elements.get("candy-panel").hidden, true);
  assert.ok(ui.descendants(ui.elements.get("history-list"), "div").some(row => row.dataset.batchId === "late-batch"));
});

test("Escape can close a pending retest without releasing the creation lock", async () => {
  const source = record("one", "completed"); let release;
  const ui = await uiHarness({ bootstrap: boot([source]), detail: () => source, search: "?view=candy", retests: async path => {
    if (path.endsWith("preview")) return preview([source]);
    await new Promise(resolve => { release = resolve; });
    return { batchId: "pending-batch", runs: [{ ...source, id: "pending-run", batchId: "pending-batch", source: "manual", status: "queued" }] };
  } });
  const opener = await waitFor(() => control(ui, "candy-batch-actions", "原条件复测"));
  await opener.fire("click");
  const start = ui.descendants(ui.elements.get("drawer-footer"), "button").find(item => item.textContent.startsWith("开始复测"));
  start.focus();
  const completion = start.fire("click"); await waitFor(() => release);
  const drawer = ui.elements.get("favorite-drawer");
  assert.ok(ui.document.activeElement === ui.elements.get("drawer-title"), "Before disabling Start, move focus to the drawer title");
  await drawer.fire("keydown", { key: "Escape" });
  assert.equal(drawer.hidden, true);
  assert.equal(opener.disabled, true, "An entry that cannot accept a click must not look available");
  const target = ui.document.activeElement;
  release(); await completion;
  assert.equal(opener.disabled, false);
  assert.ok(ui.document.activeElement === target);
});

async function failingSubmission(focusStart = true) {
  const source = record("one", "completed"); let release;
  const ui = await uiHarness({ bootstrap: boot([source]), detail: () => source, search: "?view=candy", retests: async path => {
    if (path.endsWith("preview")) return preview([source]);
    await new Promise(resolve => { release = resolve; });
    throw new Error("复测创建失败");
  } });
  const opener = await waitFor(() => control(ui, "candy-batch-actions", "原条件复测"));
  await opener.fire("click");
  const start = control(ui, "drawer-footer", "开始复测（1 条）");
  if (focusStart) start.focus();
  const completion = start.fire("click"); await waitFor(() => release);
  return { ui, start, fail: () => { release(); return completion; } };
}

test('an incomplete retest receipt keeps the same selection and operation until explicit retry', async () => {
  const sources = [record('one', 'completed'), record('two', 'completed')], requests = [];
  const created = sources.map(source => ({ ...source, id: randomUUID(), roundId: 'round', batchId: 'sub-batch',
    retest: { sourceRunId: source.id, sourceTime: source.createdAt }, status: 'queued' }));
  const invalid = [{ runs: created }, { batchId: 'round', runs: [] }, { batchId: 'round', runs: created.slice(1) },
    { batchId: 'round', runs: [created[0], created[0]] }, { batchId: 'other', runs: created },
    { batchId: 'round', runs: [created[0], { ...created[1], retest: created[0].retest }] }];
  const ui = await uiHarness({ bootstrap: boot(sources), search: '?view=candy', retests: async (path, body) => {
    if (path.endsWith('preview')) return preview(sources);
    requests.push(body);
    return invalid[requests.length - 1] || { batchId: 'round', runs: created };
  } });
  const opener = await waitFor(() => control(ui, 'candy-batch-actions', '原条件复测'));
  await opener.fire('click');
  const start = control(ui, 'drawer-footer', '开始复测（2 条）'); start.focus();
  for (const index of invalid.keys()) {
    await start.fire('click');
    assert.equal(ui.elements.get('favorite-drawer').hidden, false);
    assert.match(ui.elements.get('drawer-status').textContent, /未确认/);
    assert.equal(requests.length, index + 1); assert.ok(ui.document.activeElement === start);
  }
  await start.fire('click');
  assert.equal(requests.length, invalid.length + 1);
  assert.equal(new Set(requests.map(body => body.operationId)).size, 1);
  assert.equal(ui.elements.get('favorite-drawer').hidden, true);
  assert.deepEqual(ui.descendants(ui.elements.get('candy-results'), 'article').map(card => card.dataset.runId), created.map(run => run.id));
});

test("a failed retest restores Start when the user stayed on the pending focus target", async () => {
  const { ui, start, fail } = await failingSubmission();
  assert.equal(start.disabled, true);
  await fail();
  assert.equal(ui.elements.get("drawer-status").textContent, "复测创建失败");
  assert.equal(start.disabled, false);
  assert.ok(ui.document.activeElement === start);
});

test("a failed retest leaves focus on Cancel after the user moved there", async () => {
  const { ui, fail } = await failingSubmission();
  const cancel = control(ui, "drawer-footer", "取消");
  cancel.focus(); await fail();
  assert.ok(ui.document.activeElement === cancel);
});

test("a retest submitted without focusing Start does not claim focus on failure", async () => {
  const { ui, fail } = await failingSubmission(false);
  await fail();
  assert.ok(ui.document.activeElement === ui.elements.get("drawer-title"));
});

test("a late failed retest does not change another drawer's title focus or status", async () => {
  const { ui, fail } = await failingSubmission();
  await control(ui, "drawer-footer", "取消").fire("click");
  await control(ui, "candy-results", "查看详情").fire("click");
  await fail();
  assert.match(ui.elements.get('notice').textContent, /未确认.*复测创建失败/);
  assert.equal(ui.elements.get("favorite-drawer").hidden, false);
  assert.equal(ui.elements.get("drawer-status").hidden, true);
  assert.ok(ui.document.activeElement === ui.elements.get("drawer-title"));
});

test("a different result's retest button recovers when a pending creation finishes", async () => {
  const sources = [record("one", "completed"), record("two", "completed")]; let release;
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => sources.find(run => run.id === id), search: "?view=candy", retests: async path => {
    if (path.endsWith("preview")) return preview(sources);
    await new Promise(resolve => { release = resolve; });
    return { batchId: "pending-batch", runs: [{ ...sources[0], id: "pending-run", batchId: "pending-batch", source: "manual", status: "queued" }] };
  } });
  await waitFor(() => control(ui, "candy-batch-actions", "原条件复测"));
  await control(ui, "candy-batch-actions", "原条件复测").fire("click");
  const start = ui.descendants(ui.elements.get("drawer-footer"), "button").find(item => item.textContent.startsWith("开始复测"));
  const completion = start.fire("click"); await waitFor(() => release);
  await ui.elements.get("drawer-close").fire("click");
  const other = ui.descendants(ui.elements.get("candy-results"), "article").find(card => card.dataset.runId === sources[1].id);
  await ui.descendants(other, "button").find(button => button.textContent === "查看详情").fire("click");
  const retest = control(ui, "drawer-footer", "复测此条"); assert.equal(retest.disabled, true);
  release(); await completion;
  assert.equal(ui.elements.get("favorite-drawer").hidden, false);
  assert.equal(retest.disabled, false, "A completed record must become available again without reopening its details");
});

test('a partially cleaned retest follows a remaining original and only then hides its link', async () => {
  const originals = [record('one', 'completed'), record('two', 'completed')];
  const copies = originals.map(source => ({ ...source, id: randomUUID(), batchId: 'new', createdAt: '2026-11-20T03:00:00Z',
    retest: { sourceRunId: source.id, sourceTime: source.createdAt } }));
  const runs = [...copies, ...originals];
  const ui = await uiHarness({ bootstrap: boot(runs), detail: id => runs.find(run => run.id === id), search: '?view=candy' });
  const source = await waitFor(() => control(ui, 'candy-batch-source', '查看原记录'));
  ui.event('removed', { ids: [originals[0].id] });
  await waitFor(() => !ui.descendants(ui.elements.get('candy-recent'), 'article').some(card => card.dataset.runId === originals[0].id));
  assert.equal(source.hidden, false);
  await source.fire('click');
  assert.equal(ui.document.activeElement.dataset.runId, originals[1].id);
  await ui.elements.get('candy-tab').fire('click'); source.focus();
  ui.event('removed', { ids: [originals[1].id] });
  await waitFor(() => source.hidden);
  assert.match(ui.document.activeElement.textContent, /原记录已清理/);
});

test("a saved automatic candy source link restores the selected model and time on reload", async () => {
  const sources = [record("one", "completed"), record("one", "completed"), record("two", "completed")];
  sources.forEach((run, index) => { run.source = "automatic"; run.batchId = randomUUID(); run.scheduledAt = `2026-11-20T0${index ? 2 : 1}:00:00Z`; });
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => sources.find(run => run.id === id), search: `?view=history&history=${sources[1].id}` });
  await waitFor(() => ui.elements.get("history-panel").hidden === false && ui.elements.get("history-detail").hidden === false);
  const selected = ui.descendants(ui.elements.get("history-results"), "button").filter(item => item.className === "candy-bar" && item.getAttribute("aria-pressed") === "true");
  assert.equal(selected.length, 1);
  assert.match(selected[0].title, /^one · 02:00/);
  assert.deepEqual(ui.descendants(ui.elements.get("history-results"), "article").filter(card => card.dataset.runId).map(card => card.dataset.runId), [sources[1].id]);
});

test("following an automatic candy source selects its exact model and original time", async () => {
  const sources = [record("one", "completed"), record("one", "completed"), record("two", "completed")];
  sources.forEach((run, index) => { run.source = "automatic"; run.batchId = randomUUID(); run.scheduledAt = `2026-11-20T0${index ? 2 : 1}:00:00Z`; });
  const retested = { ...record("one", "completed"), createdAt: "2026-11-20T03:00:00Z", source: "manual",
    retest: { sourceRunId: sources[1].id, sourceTime: sources[1].scheduledAt, sourceMode: "automatic" } };
  const runs = [...sources, retested];
  const ui = await uiHarness({ bootstrap: boot(runs), detail: id => runs.find(run => run.id === id), search: "?view=candy" });
  const source = await waitFor(() => control(ui, "candy-batch-source", "查看原记录"));
  await source.fire("click");
  assert.equal(ui.elements.get("history-panel").hidden, false);
  assert.equal(ui.elements.get("history-filter").value, "candy");
  assert.equal(ui.elements.get("history-source").value, "automatic");
  const selected = ui.descendants(ui.elements.get("history-results"), "button").filter(item => item.className === "candy-bar" && item.getAttribute("aria-pressed") === "true");
  assert.equal(selected.length, 1); assert.match(selected[0].title, /^one · 02:00/);
  const cards = ui.descendants(ui.elements.get("history-results"), "article").filter(item => item.dataset.runId);
  assert.deepEqual(cards.map(card => card.dataset.runId), [sources[1].id]);
  assert.equal(ui.document.activeElement, cards[0]);
});

test("following an older automatic animation source reveals its slot and focuses the card", async () => {
  const sources = [record("one", "completed"), record("one", "completed")];
  sources.forEach((run, index) => { run.kind = "pelican"; run.source = "automatic"; run.batchId = randomUUID(); run.scheduledAt = `2026-11-20T0${index + 1}:00:00Z`; });
  const retested = { ...record("one", "completed"), kind: "pelican", createdAt: "2026-11-20T03:00:00Z", source: "manual",
    retest: { sourceRunId: sources[0].id, sourceTime: sources[0].scheduledAt, sourceMode: "automatic" } };
  const runs = [...sources, retested];
  const ui = await uiHarness({ bootstrap: boot(runs), detail: id => runs.find(run => run.id === id), search: "?view=history" });
  const daily = await waitFor(() => ui.descendants(ui.elements.get("history-list"), "button").find(item => item.className === "history-row" && item.getAttribute("aria-label").includes("每日")));
  await daily.fire("click");
  const original = ui.descendants(ui.elements.get("history-results"), "article").find(card => card.dataset.runId === sources[0].id);
  const slot = original.parentElement.parentElement, lane = slot.parentElement;
  slot.rect = { left: 420, top: 0 }; lane.rect = { left: 20, top: 0 }; lane.scrollLeft = 0;
  await ui.elements.get("current-tab").fire("click");
  const source = await waitFor(() => control(ui, "current-batch-source", "查看原记录"));
  await source.fire("click");
  assert.equal(lane.scrollLeft, 392);
  assert.equal(ui.document.activeElement, original);
  assert.equal(ui.elements.get("history-source").value, "automatic");
});
