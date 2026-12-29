import test from "node:test";
import assert from "node:assert/strict";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";
import { summary } from "../lib/result.mjs";
import { abnormalRetest } from "../lib/retest.mjs";
import { legacyReasoningTask } from './legacy-task-fixtures.mjs';
import { createResultInsights } from '../ui/result-insights.mjs';

const record = (id, fields = {}) => ({ id, batchId: "batch", kind: "candy", model: "fixture/one", modelName: "one", provider: "fixture", providerName: "Fixture",
  createdAt: "2026-11-20T01:00:00Z", status: "completed", effort: "", maxTokens: 1200, concurrency: 3, prompt: "原题面 A", content: "最终答案：21",
  candy: { version: "shape-choice-v1", expected: 21, answer: 21, verdict: "match" }, ...fields });
const boot = runs => ({ runs: runs.map(summary), models: ["one", "two"].map(name => ({ id: `fixture/${name}`, name, provider: "fixture", efforts: [] })),
  candyAvailable: true, retestAvailable: true, defaultPrompt: "默认题面", historyTimeZone: "UTC" });
const elementsWith = (ui, host, name) => ui.descendants(host).filter(element => element.className.split(/\s+/).includes(name));
const controls = (ui, host) => ui.descendants(host, "button");
const openCard = async (ui, id, host = "candy-results") => {
  const card = await waitFor(() => ui.descendants(ui.elements.get(host), "article").find(element => element.dataset.runId === id));
  await controls(ui, card).find(button => button.textContent === "查看详情").fire("click");
  return card;
};

test('trend and alerts scan unrelated history once per update without sharing stale matches', async context => {
  const ui = await uiHarness({ bootstrap: boot([]) }); context.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length);
  const insights = createResultInsights(ui.document), anchor = record('anchor');
  let reads = 0;
  const records = [anchor, ...Array.from({ length: 500 }, () => ({ get model() { reads++; return 'fixture/other'; } }))];
  insights.update(anchor, records);
  assert.equal(reads, 500);
  records.push(record('other', { candy: { ...anchor.candy, verdict: 'mismatch' } }));
  insights.update(anchor, records);
  assert.equal(reads, 1000);
  assert.match(elementsWith(ui, insights.root, 'trend-rate')[0].textContent, /^50/);
});

test('same-condition alerts expose the three source records only in result details', async () => {
  const sources = [1, 2, 3].map(i => record('auth-' + i, { createdAt: `2026-11-22T0${i}:00:00Z`, startedAt: `2026-11-22T0${i}:00:00Z`, status: 'error', failureKind: 'auth', upstreamStatus: 401, physicalRequests: [{ state: 'started' }] }));
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => ({ ...sources.find(run => run.id === id), ...summary(sources.find(run => run.id === id)) }), search: '?view=candy' });
  await openCard(ui, 'auth-3'); const warning = elementsWith(ui, ui.elements.get('drawer-content'), 'condition-alert')[0]; assert.ok(warning); assert.equal(warning.hidden, false); assert.equal(controls(ui, warning).length, 3);
});

for (const overlap of [false, true]) test(`simultaneous alerts link every source exactly once (${overlap ? "shared mismatches" : "separate timeouts"})`, async context => {
  const ui = await uiHarness({ bootstrap: boot([]) }); context.after(() => ui.closeStream());
  const opened = [], insights = createResultInsights(ui.document, { onSource: id => opened.push(id) });
  const count = overlap ? 15 : 18;
  const records = Array.from({ length: count }, (_, index) => {
    const createdAt = new Date(Date.UTC(2026, 10, 22, 0, index)).toISOString();
    const failure = index < count - 3 ? {} : overlap
      ? { candy: { version: "shape-choice-v1", expected: 21, answer: 20, verdict: "mismatch" } }
      : { status: "error", failureKind: "timeout", upstreamStatus: 504 };
    return record(`source-${index}`, { createdAt, startedAt: createdAt, elapsedMs: index < 10 ? 20000 : 65000,
      physicalRequests: [{ state: "started" }], ...failure });
  });
  const warning = elementsWith(ui, insights.root, "condition-alert")[0];
  insights.update(records.at(-1), records);
  assert.match(warning.textContent, /连续 3 次.*最近 5 次耗时中位数/);
  for (const button of controls(ui, warning)) await button.fire("click");
  assert.deepEqual(opened, records.map(item => item.id).reverse());
  assert.match(warning.textContent, overlap ? /共同依据/ : /连续异常依据/);
  assert.match(warning.textContent, /耗时变慢依据/);
  const focused = controls(ui, warning)[0]; focused.focus();
  insights.update(records.at(-1), records.slice(1));
  assert.equal(controls(ui, warning).length, 3);
  assert.doesNotMatch(warning.textContent, /耗时变慢依据|共同依据/);
  assert.equal(ui.document.activeElement, controls(ui, warning)[0]);
  insights.update(records.at(-2), records.slice(1, -1));
  assert.equal(warning.hidden, true); assert.equal(controls(ui, warning).length, 0);
  assert.equal(ui.document.activeElement, elementsWith(ui, insights.root, "result-trend")[0].children[0]);
});

test('experiment details show separate submitted, executed and gradable denominators', async () => {
  const task = legacyReasoningTask(), sources = [record('match', { task, prompt: task.prompt, experimentId: 'experiment', physicalRequests: [{ state: 'started' }], grade: { verdict: 'match', expected: 42, answer: 42 } }), record('failed', { task, prompt: task.prompt, experimentId: 'experiment', physicalRequests: [{ state: 'started' }], status: 'error', failureKind: 'timeout', grade: { verdict: 'incomplete', expected: 42, answer: null } })];
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => ({ ...sources.find(run => run.id === id), ...summary(sources.find(run => run.id === id)) }), search: '?view=candy' }); await openCard(ui, 'match');
  const detail = elementsWith(ui, ui.elements.get('drawer-content'), 'experiment-statistics')[0]; assert.ok(detail); assert.ok(ui.descendants(detail).some(node => node.textContent.includes('提交 2') && node.textContent.includes('实际执行 2'))); assert.ok(ui.descendants(detail).some(node => node.textContent.includes('1/1') && node.textContent.includes('1/2')));
});

test('experiment details distinguish the full batch plan from retained matching records after cleanup', async () => {
  const fields = { experimentId: 'experiment', experiment: { repeatCount: 13, plannedRequests: 26 }, elapsedMs: 1000, physicalRequests: [{ state: 'started' }] };
  const sources = [record('kept', fields), record('removed', fields), record('different', { ...fields, maxTokens: 600 })];
  const ui = await uiHarness({ bootstrap: boot(sources), detail: () => ({ ...sources[0], ...summary(sources[0]) }), search: '?view=candy' });
  await openCard(ui, 'kept');
  const detail = elementsWith(ui, ui.elements.get('drawer-content'), 'experiment-statistics')[0];
  detail.open = true;
  assert.match(detail.textContent, /仅统计本实验当前保留的同条件记录/);
  assert.match(detail.textContent, /提交 2/);
  ui.event('removed', { ids: ['removed'] });
  await waitFor(() => detail.textContent.includes('提交 1'));
  assert.equal(detail.open, true);
  assert.match(detail.textContent, /整批原计划 13 轮，最多 26 次物理请求/);
  assert.doesNotMatch(detail.textContent, /本次共|提交 2/);
  assert.ok(ui.descendants(detail).some(item => item.textContent === '中位数 1.0 s'));
});

test('incomplete conditions show just the selected record and never reuse a stale or invalid experiment plan', async () => {
  const ui = await uiHarness({ bootstrap: boot([]) });
  const insights = createResultInsights(ui.document);
  const source = record('legacy', { experimentId: 'experiment', maxTokens: null, status: 'cancelled' });
  const records = [source, { ...source, id: 'other' }];
  const detail = elementsWith(ui, insights.root, 'experiment-statistics')[0];
  insights.update({ ...source, experiment: { repeatCount: 2, plannedRequests: 2 } }, records);
  assert.match(detail.textContent, /原条件不完整，仅统计当前记录/);
  assert.match(detail.textContent, /提交 1/);
  assert.match(detail.textContent, /命中\/已执行：无可用样本/);
  assert.match(detail.textContent, /整批原计划 2 轮/);
  for (const experiment of [undefined, {}, { repeatCount: 1 }, { repeatCount: 0, plannedRequests: 1 }, { repeatCount: 1, plannedRequests: 1.5 }]) {
    insights.update({ ...source, experiment }, records);
    assert.doesNotMatch(detail.textContent, /原计划|本次共|undefined|null|NaN/);
  }
});

test("failed candy cards and detail explain the timeout and preserve the original-condition retest entry", async () => {
  const source = record("timeout", { status: "error", error: "生成超时，已终止上游请求", candy: { version: "shape-choice-v1", expected: 21, verdict: "incomplete", answer: null } });
  const ui = await uiHarness({ bootstrap: boot([source]), detail: () => ({ ...source, ...summary(source) }), search: "?view=candy" });
  const card = await openCard(ui, source.id);
  assert.ok(ui.descendants(card).some(element => /超时/.test(element.textContent)), "The card must distinguish timeout from a generic error");
  const diagnosis = elementsWith(ui, ui.elements.get("drawer-content"), "result-diagnosis")[0];
  assert.ok(diagnosis, "Result detail needs a specific cause and a recovery explanation");
  assert.equal(diagnosis.hidden, false); assert.equal(diagnosis.dataset.cause, "timeout");
  assert.ok(elementsWith(ui, diagnosis, "diagnosis-advice")[0].textContent.length > 5);
  assert.ok(controls(ui, ui.elements.get("drawer-footer")).some(button => button.textContent === "复测此条"));
  assert.ok(ui.descendants(ui.elements.get("drawer-content")).some(element => element.textContent === source.error), "The original error remains available");
});

test('trend rows identify their date and preserve grouped token counts across narrow line breaks', async context => {
  const ui = await uiHarness({ bootstrap: boot([]) }); context.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length);
  const insights = createResultInsights(ui.document, { timeZone: 'UTC' });
  const recent = record('recent', { tokens: { total: 1234567890 } });
  const earlier = record('earlier', { createdAt: '2026-11-19T01:00:00Z', tokens: { total: 900, partial: ['total'] } });
  insights.update(recent, [recent, earlier]);
  const table = elementsWith(ui, insights.root, 'trend-table')[0];
  const rows = ui.descendants(table, 'tbody')[0].children;
  assert.deepEqual(rows.map(row => [row.children[0].textContent, row.children[3].textContent]), [
    ['11/19 01:00', '—'], ['11/20 01:00', '1,234,567,890']
  ]);
  assert.equal(ui.descendants(rows[0], 'wbr').length, 0);
  assert.equal(ui.descendants(rows[1].children[3], 'wbr').length, 3);
  for (const row of rows) assert.equal(row.children[0].getAttribute('role'), 'rowheader');
});

test('keyboard focus identifies matching-prefix candidates and follows updates without a stale label', async context => {
  const ui = await uiHarness({ bootstrap: boot([]) }); context.after(() => ui.closeStream());
  const opened = [], insights = createResultInsights(ui.document, { timeZone: 'UTC', onSource: id => opened.push(id) });
  const prefix = 'ModelSuite2026-'.repeat(5);
  const candidate = (id, minute, suffix) => summary(record(id, { kind: 'fingerprint', api: 'chat_completions', strict: true,
    createdAt: `2026-11-20T01:${minute}:00Z`, candy: undefined, prompt: undefined, serviceTier: 'default', account: '',
    bank: { sha256: 'a'.repeat(64), sdkVersion: '0.2.0' }, challenges: [1, 2, 3].map(index => ({ prompt: `原题 ${index}`, expected_count: 280 })),
    analysis: { decision: 'scored', results: [{ display_name: prefix + suffix }] } }));
  const first = candidate('earlier', '14', '甲'), second = candidate('latest', '15', '乙');
  insights.update(second, [second, first]);
  const trend = elementsWith(ui, insights.root, 'result-trend')[0]; trend.open = true;
  const [earlier, latest] = elementsWith(ui, trend, 'trend-point');
  const visibleDetail = () => ui.descendants(trend, 'p').find(item => !item.hidden && item.textContent.includes('11/20 01:'))?.textContent;
  assert.equal(visibleDetail(), undefined);
  earlier.focus(); await earlier.fire('focus');
  assert.ok(visibleDetail()?.includes('11/20 01:14') && visibleDetail().includes(prefix + '甲'));
  await earlier.fire('blur');
  assert.equal(visibleDetail(), undefined);
  latest.focus(); await latest.fire('focus');
  assert.ok(visibleDetail()?.includes('11/20 01:15') && visibleDetail().includes(prefix + '乙'));
  const revised = candidate('latest', '15', '丙');
  insights.update(revised, [first, revised]);
  assert.equal(ui.document.activeElement, latest);
  assert.ok(visibleDetail()?.includes(prefix + '丙'));
  assert.doesNotMatch(visibleDetail(), /乙/);
  await latest.fire('click'); assert.deepEqual(opened, ['latest']);
  insights.update(first, [first]);
  assert.equal(ui.document.activeElement, trend.children[0]);
  assert.equal(visibleDetail(), undefined);
});

test('keyboard focus near the drawer edge reveals the trend caption but never pushes the point out or shifts a mouse target', async context => {
  const ui = await uiHarness({ bootstrap: boot([]) }); context.after(() => ui.closeStream());
  const insights = createResultInsights(ui.document, { onSource: () => {} });
  const drawer = ui.elements.get('drawer-content'); drawer.append(insights.root);
  const current = summary(record('current'));
  insights.update(current, [current]);
  const trend = elementsWith(ui, insights.root, 'result-trend')[0]; trend.open = true;
  const point = elementsWith(ui, trend, 'trend-point')[0], caption = elementsWith(ui, trend, 'trend-point-detail')[0];
  drawer.rect = { top: 140, bottom: 450 }; point.rect = { top: 420, bottom: 446 }; caption.rect = { bottom: 503 };
  point.matches = () => false;
  point.focus(); await point.fire('focus');
  assert.equal(drawer.scrollTop, 0);
  await point.fire('blur');
  point.matches = selector => selector === ':focus-visible';
  await point.fire('focus');
  assert.ok(drawer.scrollTop >= 53 && drawer.scrollTop <= 61);
  await point.fire('blur'); drawer.scrollTop = 0; caption.rect.bottom = 940;
  await point.fire('focus');
  assert.ok(drawer.scrollTop > 0 && drawer.scrollTop < 280);
  await point.fire('blur'); drawer.scrollTop = 20; caption.rect.bottom = 430;
  await point.fire('focus');
  assert.equal(drawer.scrollTop, 20);
});

test("the collapsed detail trend only includes matching conditions and can open a specific original history record", async () => {
  const sources = [record("current", { createdAt: "2026-11-20T03:00:00Z", elapsedMs: 1000, usage: { total_tokens: 100 } }),
    record("previous", { batchId: "old-batch", createdAt: "2026-11-20T02:00:00Z", elapsedMs: 2000, usage: { total_tokens: 200 } }),
    record("wrong", { batchId: "wrong-batch", createdAt: "2026-11-20T01:00:00Z", elapsedMs: 3000, usage: { total_tokens: 300 },
      candy: { version: "shape-choice-v1", expected: 21, verdict: "mismatch", answer: 20 } }),
    record("different", { batchId: "different-batch", createdAt: "2026-11-20T00:00:00Z", maxTokens: 0 })];
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => { const run = sources.find(item => item.id === id); return { ...run, ...summary(run) }; }, search: "?view=candy" });
  await openCard(ui, "current");
  const trend = elementsWith(ui, ui.elements.get("drawer-content"), "result-trend")[0];
  assert.ok(trend, "Same-model recent evidence needs a disclosure in the result detail");
  assert.equal(trend.open, false); trend.open = true;
  assert.equal(elementsWith(ui, trend, "trend-rate")[0].textContent, "67%");
  assert.match(elementsWith(ui, trend, "trend-note")[0].textContent, /可判定 3 条（含不匹配）/,
    "A parsed wrong answer belongs to the numerical denominator; make that distinction explicit");
  const points = elementsWith(ui, trend, "trend-point");
  assert.deepEqual(points.map(point => point.dataset.runId), ["wrong", "previous", "current"]);
  ui.event("removed", { ids: ["wrong"] });
  await waitFor(() => elementsWith(ui, trend, "trend-rate")[0].textContent === "100%");
  assert.equal(trend.open, true, "Refreshing evidence must preserve the user's disclosure state");
  const previous = elementsWith(ui, trend, "trend-point").find(point => point.dataset.runId === "previous");
  ui.elements.get('history-search').value = 'text that hides the source';
  await previous.fire("click");
  assert.equal(ui.elements.get("history-tab").getAttribute("aria-selected"), "true");
  assert.equal(ui.elements.get("history-filter").value, "candy"); assert.equal(ui.elements.get("history-source").value, "manual");
  assert.equal(ui.elements.get('history-search').value, '');
  assert.ok(ui.descendants(ui.elements.get('history-list')).some(element => element.className === 'history-item'));
  assert.equal(ui.elements.get("favorite-drawer").hidden, true);
});

for (const width of [390, 721, 760, 761]) test(`history row positioning leaves the focused trend source in place at width ${width}`, async context => {
  const sources = [record('current', { createdAt: '2026-11-20T03:00:00Z' }), record('previous', { batchId: 'old-batch' })];
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => sources.find(run => run.id === id), search: '?view=candy', viewport: { width, height: 520 } });
  context.after(() => ui.closeStream());
  await openCard(ui, 'current');
  const previous = elementsWith(ui, ui.elements.get('drawer-content'), 'trend-point').find(point => point.dataset.runId === 'previous');
  const list = ui.elements.get('history-scroll');
  list.rect = { top: 30, bottom: 160 };
  ui.elements.get('history-detail').rect = { top: 480 };
  const create = ui.document.createElement;
  ui.document.createElement = tag => {
    const element = create(tag);
    if (element.tagName === 'ARTICLE') element.rect = { top: 484, bottom: 786 };
    return element;
  };
  ui.elements.get('history-preview-scroll').rect = { top: 420 };
  await previous.fire('click');
  assert.equal(ui.document.activeElement.dataset.runId, 'previous');
  const selected = elementsWith(ui, ui.elements.get('history-list'), 'history-item').find(row => row.dataset.batchId === 'old-batch');
  selected.rect = { top: 700, bottom: 780 };
  const pagePosition = ui.window.scrollY;
  assert.equal(pagePosition, width <= 760 ? 472 : 0);
  assert.equal(ui.elements.get('history-preview-scroll').scrollTop, width <= 760 ? 0 : 52);
  ui.flushFrames();
  assert.ok(list.scrollTop > 0);
  assert.equal(ui.window.scrollY, pagePosition, 'The delayed list reveal must not undo the source jump');
});

test("choosing a failure category only submits those eligible original records after explicit start", async () => {
  const sources = [record("timeout", { status: "error", error: "生成超时" }), record("limited", { status: "error", error: "生成失败（HTTP 429）：Too many requests" }),
    record("ok"), record("unavailable", { status: "error", error: "生成超时" })];
  const requests = [];
  const ui = await uiHarness({ bootstrap: boot(sources), detail: id => sources.find(run => run.id === id), search: "?view=candy", retests: async (path, body) => {
    requests.push({ path, body });
    if (path.endsWith("preview")) return { items: sources.map(run => ({ id: run.id, kind: run.kind, run: summary(run), abnormal: abnormalRetest(run),
      available: run.id !== "unavailable", reason: run.id === "unavailable" ? "原模型不可用" : "", conditions: { kind: run.kind, prompt: run.prompt, maxTokens: run.maxTokens, concurrency: run.concurrency, effort: run.effort } })) };
    return { batchId: "new-batch", runs: [summary(record("new", { batchId: "new-batch", status: "queued" }))] };
  } });
  const opener = await waitFor(() => controls(ui, ui.elements.get("candy-batch-actions")).find(button => button.textContent === "原条件复测"));
  await opener.fire("click");
  const choices = elementsWith(ui, ui.elements.get("drawer-content"), "retest-causes")[0];
  assert.ok(choices, "Retest needs selection by the actual failure cause");
  const timeout = controls(ui, choices).find(button => button.dataset.cause === "timeout");
  assert.ok(timeout); await timeout.fire("click");
  const checkboxes = ui.descendants(ui.elements.get("drawer-content"), "input");
  assert.deepEqual(checkboxes.map(input => input.checked), [true, false, false, false]);
  assert.equal(requests.length, 1, "Selecting a cause must not trigger generation");
  const start = controls(ui, ui.elements.get("drawer-footer")).find(button => button.textContent.startsWith("开始复测"));
  await start.fire("click"); assert.deepEqual(requests[1].body.runIds, ["timeout"]);
});

test("animation preview diagnosis remains visible while switching to the saved source or output", async () => {
  const source = record("animation", { kind: "pelican", candy: undefined, html: "<!doctype html><html><body>saved animation</body></html>" });
  const ui = await uiHarness({ bootstrap: boot([source]), detail: () => ({ ...source, ...summary(source), previewUrl: "preview/animation?key=fixture" }) });
  const card = await waitFor(() => ui.descendants(ui.elements.get("results"), "article").find(element => element.dataset.runId === source.id));
  const opener = controls(ui, card).find(button => button.getAttribute("aria-label") === "源码与详情");
  await opener.fire("click");
  const panel = ui.elements.get("drawer-content"), frame = await waitFor(() => ui.descendants(panel, "iframe")[0]);
  ui.message({ source: frame.contentWindow, data: { type: "pelican-preview", id: source.id, kind: "error", message: "fixture script failed" } });
  const diagnosis = elementsWith(ui, panel, "result-diagnosis")[0];
  assert.equal(diagnosis.hidden, false); assert.equal(diagnosis.dataset.cause, "preview");
  for (const name of ["HTML 源码", "原始输出", "动画预览"]) {
    await controls(ui, panel).find(button => button.textContent === name).fire("click");
    assert.equal(diagnosis.hidden, false, "Opening saved evidence must not hide the observed preview failure");
    assert.equal(diagnosis.dataset.cause, "preview");
  }
  assert.equal(source.status, "completed", "Preview diagnosis must preserve the generation outcome");
});
