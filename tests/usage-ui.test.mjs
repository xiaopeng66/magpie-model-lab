import test from "node:test";
import assert from "node:assert/strict";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";

const model = { id: "fixture/one", name: "Fixture", provider: "fixture", providerName: "Supplier", efforts: [] };
const runs = ["pelican", "fingerprint", "candy"].map((kind, index) => ({ id: "run-" + index, batchId: "batch-" + index, kind, model: model.id, modelName: model.name,
  createdAt: "2026-11-14T01:00:00Z", status: "running", contentChars: 12, reasoningChars: 34,
  fingerprint: kind === "fingerprint" ? { completed: 0, valid: 0, samples: [125, 80, 0].map(count => ({ state: count ? "streaming" : "queued", count, expectedCount: 300 })) } : undefined }));
const boot = { models: [model], runs, defaultPrompt: "animate", dataDir: "test", fingerprintAvailable: true, candyAvailable: true, favoritesAvailable: true,
  favorites: { favorites: [], plans: [], enabled: false, concurrency: 3 } };
const area = { pelican: "results", fingerprint: "fingerprint-results", candy: "candy-results" };
const row = (ui, container) => ui.descendants(ui.elements.get(container)).find(item => item.className === "usage-strip");
const values = (ui, root) => {
  const unit = ui.descendants(root).find(item => item.className === "usage-unit" && !item.hidden);
  return ui.descendants(root).filter(item => item.className === "usage-value").map(item => unit && /^≥?[\d,.]/.test(item.textContent) && !item.textContent.endsWith(" 字") ? `${item.textContent} ${unit.textContent}` : item.textContent);
};

test('a token number and its unit share a single wrapping group, independent of character counts', async () => {
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [{ ...runs[0], tokens: { reasoning: 0, output: null } }] } });
  const strip = await waitFor(() => row(ui, 'results'));
  const unit = ui.descendants(strip).find(item => item.className === 'usage-unit' && !item.hidden);
  assert.equal(unit.parent.className, 'usage-number');
  assert.equal(unit.parent.children[0].textContent, '0');
  assert.deepEqual(values(ui, strip), ['0 Token', '12 字']);
});

test("three test cards show both progress channels and retain reported tokens in history", async () => {
  const details = new Map(runs.map(run => [run.id, run]));
  const ui = await uiHarness({ bootstrap: boot, detail: id => ({ ...details.get(id) }) });
  await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "article").length);
  for (const run of runs) {
    const strip = row(ui, area[run.kind]); assert.ok(strip, `${run.kind} must show usage outside collapsed details`);
    assert.deepEqual(values(ui, strip), ["34 字", "12 字"]);
    const ended = { ...run, status: "cancelled", tokens: { reasoning: 0, output: 120, total: 160, partial: [] } }; details.set(run.id, ended);
    ui.event("run", { run: ended });
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  for (const run of runs) {
    assert.deepEqual(values(ui, row(ui, area[run.kind])), ["0 Token", "120 Token"]);
    const history = ui.descendants(ui.elements.get("history-list"), "button").find(item => item.className === "history-row" && item.parent.dataset.batchId === run.batchId);
    assert.ok(history); await history.fire("click");
    assert.deepEqual(values(ui, row(ui, "history-results")), ["0 Token", "120 Token"]);
  }
});

test("fingerprint card exposes each sample count without hovering and updates it in place", async () => {
  const ui = await uiHarness({ bootstrap: boot });
  await waitFor(() => ui.descendants(ui.elements.get("fingerprint-results"), "article").length);
  const dots = ui.descendants(ui.elements.get("fingerprint-results")).filter(item => item.className === "sample-dot");
  assert.deepEqual(dots.map(dot => dot.textContent), ["125/300", "80/300", "0/300"]);
  ui.event("run", { run: { ...runs[1], fingerprint: { ...runs[1].fingerprint, samples: [{ state: "complete", count: 300, expectedCount: 300 }, ...runs[1].fingerprint.samples.slice(1)] } } });
  await waitFor(() => dots[0].textContent === "300/300");
  assert.equal(dots[0].dataset.state, "complete");
});

test("candy stream refreshes both counts and usage-only metadata without rebuilding the card", async () => {
  const ui = await uiHarness({ bootstrap: boot });
  await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "article").length);
  const card = ui.descendants(ui.elements.get("candy-results"), "article")[0], strip = row(ui, "candy-results"); assert.ok(strip);
  const progress = ui.descendants(card).find(item => item.className === "progress-line");
  assert.ok(progress, "Candy generation uses the same progress indicator as animation generation");
  assert.equal(progress.hidden, false); assert.equal(progress.parent.hidden, false);
  for (let i = 1; i <= 50; i++) ui.event("delta", { id: runs[2].id, content: "a", reasoning: "b", contentChars: 12 + i, reasoningChars: 34 + i });
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(ui.pendingFrames(), 1); ui.flushFrames();
  assert.deepEqual(values(ui, strip), ["84 字", "62 字"]);
  ui.event("delta", { id: runs[2].id, usageRevision: 1, tokens: { reasoning: 25, output: 60, total: 100, partial: [] }, usage: { completion_tokens: 60 } });
  await new Promise(resolve => setTimeout(resolve, 20)); ui.flushFrames();
  assert.deepEqual(values(ui, strip), ["25 Token", "60 Token"]); assert.equal(ui.descendants(ui.elements.get("candy-results"), "article")[0], card);
  assert.equal(ui.descendants(card).find(item => item.className === "progress-line"), progress, "Streaming updates must not restart the loading animation");
});

test("candy queue and generation indicators clear for completed and failed results in current and history views", async () => {
  for (const status of ["completed", "error"]) {
    const run = { ...runs[2], status: "queued" };
    const ui = await uiHarness({ bootstrap: { ...boot, runs: [run] } });
    await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "article").length);
    const card = ui.descendants(ui.elements.get("candy-results"), "article")[0];
    const answer = ui.descendants(card).find(item => item.className === "candy-answer");
    const progress = ui.descendants(card).find(item => item.className === "progress-line");
    assert.ok(progress); assert.equal(progress.hidden, true); assert.equal(answer.hidden, true);
    assert.equal(progress.parent.hidden, false);
    assert.ok(ui.descendants(progress.parent).some(item => item.textContent === "排队中"));
    ui.event("run", { run: { ...run, status: "running" } });
    await waitFor(() => progress.hidden === false);
    assert.ok(ui.descendants(progress.parent).some(item => item.textContent === "生成中"));
    ui.event("run", { run: { ...run, status, candy: status === "completed" ? { answer: 21, verdict: "match" } : undefined } });
    await waitFor(() => progress.parent.hidden === true);
    assert.equal(answer.hidden, false); assert.equal(answer.textContent, status === "completed" ? "21" : "—");
    const history = ui.descendants(ui.elements.get("history-list"), "button").find(item => item.className === "history-row");
    await history.fire("click");
    const historyProgress = ui.descendants(ui.elements.get("history-results")).find(item => item.className === "progress-line");
    assert.equal(historyProgress.parent.hidden, true);
    assert.ok(ui.descendants(ui.elements.get("history-results")).some(item => item.textContent === (status === "completed" ? "答案匹配" : "请求失败")));
  }
});

test("favorite candy progress updates in place while the record drawer uses the same usage row", async () => {
  const favorite = { id: "fav", modelId: model.id, modelName: model.name, provider: model.provider, available: true, compareKeys: { candy: "same" } };
  const run = { ...runs[2], favoriteId: "fav", compareKey: "same", plans: [{ id: "plan", triggerKey: "slot" }] };
  const plan = { id: "plan", revision: 1, favoriteIds: ["fav"], kinds: ["candy"], times: ["09:00"], mode: "times", days: [1], timeZone: "UTC", enabled: true,
    today: { date: "2026-11-14", slots: [{ key: "slot", label: "09:00", state: "started" }] } };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [run], favorites: { ...boot.favorites, favorites: [favorite], plans: [plan] } }, detail: () => ({ ...run, content: "答案", tokens: { reasoning: 40, output: 60, total: 100, partial: [] } }) });
  await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "article").length); await ui.elements.get("favorites-tab").fire("click");
  const container = "favorite-candy-grid", strip = row(ui, container); assert.ok(strip);
  const bar = ui.descendants(ui.elements.get(container), "button").find(item => item.className === "candy-bar"); bar.focus();
  ui.event("delta", { id: run.id, reasoning: "more", reasoningChars: 38, contentChars: 12 });
  await new Promise(resolve => setTimeout(resolve, 20)); ui.flushFrames();
  assert.deepEqual(values(ui, strip), ["38 字", "12 字"]);
  assert.equal(ui.descendants(ui.elements.get(container), "button").find(item => item.className === "candy-bar"), bar); assert.ok(bar.focused);
  await bar.fire("click"); assert.deepEqual(values(ui, row(ui, "drawer-content")), ["40 Token", "60 Token"]);
});

test('a delayed detail snapshot and old deltas cannot undo a shorter corrected answer', async () => {
  const pending = Promise.withResolvers();
  const ui = await uiHarness({ bootstrap: boot, detail: () => pending.promise });
  await waitFor(() => ui.descendants(ui.elements.get('candy-results'), 'article').length);
  await ui.descendants(ui.elements.get('candy-results'), 'button').find(button => button.attributes['aria-label'] === '糖果详情').fire('click');
  const id = runs[2].id;
  ui.event('delta', { id, replace: { content: '最终答案：21', reasoning: '新' }, outputRevision: 1, contentChars: 7, reasoningChars: 1 });
  const source = () => ui.descendants(ui.elements.get('drawer-content')).some(item => item.textContent === '最终答案：21');
  await waitFor(() => { ui.flushFrames(); return source(); });
  pending.resolve({ ...runs[2], content: 'old answer 20', reasoning: 'old thinking' });
  ui.event('delta', { id, content: 'wrong', contentChars: 17 });
  await new Promise(resolve => setTimeout(resolve, 20)); ui.flushFrames();
  assert.ok(source());
  assert.deepEqual(values(ui, row(ui, 'candy-results')), ['1 字', '7 字']);
});

const activeCandy = { ...runs[2], contentChars: 7, reasoningChars: 5 };
const originalCandy = { ...activeCandy, content: '最终答案：20', reasoning: 'draft' };

async function openStreamDetail(run, detail, writeClipboard) {
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [run] }, detail, writeClipboard });
  await waitFor(() => row(ui, area[run.kind]));
  await ui.elements.get(area[run.kind]).querySelector('.detail-button').fire('click');
  const source = ui.elements.get('drawer-content').querySelector('pre');
  const diagnostic = ui.elements.get('drawer-tools').querySelectorAll('button').find(button => button.textContent === '复制请求诊断');
  const loaded = () => !diagnostic.disabled;
  const emit = async value => {
    ui.event('delta', { id: run.id, ...value });
    await waitFor(() => ui.pendingFrames()); ui.flushFrames();
  };
  return { ui, emit, source, diagnostic, loaded };
}

async function pendingCandyDetail(detail) {
  const { ui, emit, source, loaded } = await openStreamDetail(activeCandy, detail);
  const read = async () => {
    await waitFor(loaded);
    const output = source.textContent;
    await ui.elements.get('drawer-content').querySelectorAll('button').find(button => button.textContent === '思考').fire('click');
    return { content: output, reasoning: source.textContent, counts: values(ui, row(ui, 'candy-results')) };
  };
  return { ui, emit, read, loaded };
}

async function streamCopy(context, { run = activeCandy, detail = () => originalCandy, writeClipboard } = {}) {
  const opened = await openStreamDetail(run, detail, writeClipboard), { ui } = opened;
  context.after(() => ui.closeStream());
  const body = ui.elements.get('drawer-content');
  const action = label => body.querySelectorAll('button').find(button => button.textContent === label).fire('click');
  const fallback = body.querySelectorAll('textarea').find(field => field.getAttribute('aria-label') === '请手动复制');
  if (run.kind === 'pelican') await action('原始输出');
  const copy = ui.elements.get('drawer-tools').querySelectorAll('button').find(button => ['复制回答', '复制输出'].includes(button.textContent));
  return { ...opened, copy, fallback, action };
}

for (const kind of ['candy', 'pelican', 'fingerprint']) test(`detail groups ${kind} parameter units without changing copy text or retaining another tab`, async context => {
  const run = { ...runs.find(item => item.kind === kind), maxTokens: 4096, timeoutMs: 600000, concurrency: 3, contentChars: 7 };
  const prompt = 'line 1\nline 2 · 超时 1 秒', answer = '最终答案：20';
  const { ui, source, loaded } = await openStreamDetail(run, () => ({ ...run, content: answer, prompt }));
  context.after(() => ui.closeStream()); await waitFor(loaded);
  const drawer = ui.elements.get('drawer-content');
  const switchTo = label => drawer.querySelectorAll('button').find(control => control.textContent === label).fire('click');
  if (kind === 'candy') await switchTo('参数');
  const target = kind === 'candy' ? source : drawer.querySelector('.detail-evidence');
  const groups = target.querySelectorAll('.detail-parameter-group').map(control => control.textContent);
  const expected = ['fixture/one', ' · 默认档位', ' · 4096 Token', ' · 超时 600 秒', ' · 并行 3'];
  assert.deepEqual(groups.slice(0, 5), expected);
  if (kind !== 'candy') return;
  assert.equal(source.textContent, `${expected.join('')}\n题目 —\n\n${prompt}`);
  const copy = ui.elements.get('drawer-tools').querySelectorAll('button').find(control => control.textContent === '复制参数');
  await copy.fire('click'); assert.equal(ui.copied[0], source.textContent);
  await switchTo('完整回答'); assert.equal(source.textContent, answer);
  assert.equal(source.querySelectorAll('.detail-parameter-group').length, 0);
  await switchTo('参数'); assert.equal(source.textContent, ui.copied[0]);
});

for (const kind of ['candy', 'pelican']) test(`stream copy resets ${kind} success only when the displayed output changes`, async context => {
  const run = { ...activeCandy, kind };
  const { ui, copy, emit, loaded } = await streamCopy(context, { run, detail: () => ({ ...originalCandy, kind }) });
  await waitFor(loaded);
  await copy.fire('click'); assert.equal(copy.textContent, '已复制');
  await emit({ reasoning: '!', reasoningChars: 6 }); assert.equal(copy.textContent, '已复制');
  await emit({ content: '!', contentChars: 8 });
  assert.equal(copy.textContent, kind === 'candy' ? '复制回答' : '复制输出');
  assert.equal(copy.disabled, false); await copy.fire('click');
  assert.deepEqual(ui.copied, ['最终答案：20', '最终答案：20!']);
});

test('stream copy clears a stale manual reasoning fallback without clearing an independent diagnostic', async context => {
  const { ui, emit, loaded, action, copy, diagnostic, fallback } = await streamCopy(context, { writeClipboard: async () => { throw Error('denied'); } });
  await waitFor(loaded); await action('思考');
  copy.focus(); await copy.fire('click'); assert.equal(fallback.value, 'draft');
  await emit({ replace: { reasoning: 'fixed' }, reasoningChars: 5, outputRevision: 1 });
  assert.equal(fallback.hidden, true); assert.equal(fallback.value, '');
  assert.ok(ui.document.activeElement === ui.elements.get('drawer-title'));
  diagnostic.focus(); await diagnostic.fire('click');
  await emit({ reasoning: '!', reasoningChars: 6, outputRevision: 1 });
  assert.ok(ui.document.activeElement === fallback); assert.equal(fallback.hidden, false);
  assert.equal(JSON.parse(fallback.value).schema, 'model-lab-request-diagnostic-v1');
});

for (const outcome of ['success', 'denial', 'newer copy']) test(`stream copy ignores a late clipboard result after a correction: ${outcome}`, async context => {
  const pending = Promise.withResolvers();
  const { ui, emit, loaded, copy, fallback } = await streamCopy(context, { writeClipboard: value => value === '最终答案：20' ? pending.promise : Promise.resolve() });
  await waitFor(loaded); copy.focus(); const first = copy.fire('click');
  await emit({ replace: { content: '最终答案：21' }, contentChars: 7, outputRevision: 1 });
  if (outcome === 'newer copy') await copy.fire('click');
  if (outcome === 'success') pending.resolve(); else pending.reject(Error('denied'));
  await first;
  assert.equal(copy.textContent, outcome === 'newer copy' ? '已复制' : '复制回答');
  assert.equal(fallback.hidden, true); assert.equal(fallback.value, ''); assert.ok(ui.document.activeElement === copy);
});

function checkGapNotice(ui, visible) {
  const message = ui.descendants(ui.elements.get('drawer-content')).find(field => field.getAttribute('role') === 'status' && /输出不完整/.test(field.textContent));
  if (visible) {
    assert.ok(message?.getClientRects().length, 'a partial stream needs a visible warning');
    assert.match(message.textContent, /暂不可复制/);
  } else assert.ok(!message?.getClientRects().length);
}

for (const kind of ['candy', 'pelican']) test(`stream copy labels an incomplete ${kind} output without modifying its text`, async context => {
  const run = { ...activeCandy, kind };
  const { ui, emit, loaded, copy, source } = await streamCopy(context, { run, detail: () => ({ ...originalCandy, kind }) });
  await waitFor(loaded); checkGapNotice(ui, false);
  await emit({ content: '!', contentChars: 12 });
  assert.equal(source.textContent, '最终答案：20!'); assert.equal(copy.disabled, true); checkGapNotice(ui, true);
  await emit({ replace: { content: 'done' }, outputRevision: 1, contentChars: 4 });
  assert.equal(source.textContent, 'done'); assert.equal(copy.disabled, false); checkGapNotice(ui, false);
});

test('stream copy waits for the missing prefix on read failure and retry but keeps parameters available', async context => {
  const pending = Promise.withResolvers(); let reads = 0;
  const { ui, emit, loaded, copy, action, diagnostic, source } = await streamCopy(context, { detail: () => ++reads === 1 ? pending.promise : originalCandy });
  await emit({ content: '!', contentChars: 8 }); assert.equal(source.textContent, '!');
  assert.equal(copy.disabled, true); checkGapNotice(ui, true); await copy.fire('click');
  pending.reject(Error('detail unavailable'));
  await waitFor(() => ui.elements.get('drawer-content').textContent.includes('detail unavailable'));
  assert.equal(copy.disabled, true); assert.equal(diagnostic.disabled, true);
  await copy.fire('click'); assert.deepEqual(ui.copied, []);
  await action('参数'); checkGapNotice(ui, false); await copy.fire('click'); assert.match(ui.copied[0], /fixture\/one/);
  await action('完整回答'); assert.equal(copy.disabled, true); checkGapNotice(ui, true);
  await action('重试读取'); await waitFor(loaded); await copy.fire('click');
  assert.equal(ui.copied[1], '最终答案：20!'); checkGapNotice(ui, false);
});

test('stream copy waits for a fresh snapshot after reconnect even when the output length is unchanged', async context => {
  const pending = Promise.withResolvers(); let reads = 0;
  const { ui, loaded, copy } = await streamCopy(context, { detail: () => ++reads === 1 ? originalCandy : pending.promise });
  await waitFor(loaded); copy.focus(); await copy.fire('click');
  ui.event('hello', { runs: [activeCandy] }); await waitFor(() => reads === 2);
  assert.equal(copy.disabled, true); assert.equal(copy.textContent, '复制回答');
  assert.ok(ui.document.activeElement === ui.elements.get('drawer-title'));
  pending.resolve({ ...originalCandy, content: '最终答案：21' }); await waitFor(loaded);
  await copy.fire('click'); assert.deepEqual(ui.copied, ['最终答案：20', '最终答案：21']);
});

test('stream copy accepts complete live output, blocks a gap only on that channel and recovers on replacement', async context => {
  const pending = Promise.withResolvers();
  const { ui, emit, loaded, copy, action } = await streamCopy(context, { detail: () => pending.promise });
  await emit({ replace: { content: '21' }, contentChars: 2, outputRevision: 1 });
  await copy.fire('click'); assert.deepEqual(ui.copied, ['21']);
  pending.resolve(originalCandy); await waitFor(loaded);
  await emit({ content: '!', contentChars: 6, outputRevision: 1 });
  assert.equal(copy.disabled, true); assert.equal(copy.textContent, '复制回答');
  checkGapNotice(ui, true); await action('思考'); checkGapNotice(ui, false); await copy.fire('click'); assert.equal(ui.copied[1], 'draft');
  await emit({ reasoning: '!', reasoningChars: 9, outputRevision: 1 }); checkGapNotice(ui, true);
  await action('完整回答'); await emit({ replace: { content: 'new' }, contentChars: 3, outputRevision: 2 });
  checkGapNotice(ui, false); await copy.fire('click'); assert.equal(ui.copied[2], 'new');
});

test('stream copy isolates the old connection prefix while a fresh channel and a gapped suffix arrive', async context => {
  const pending = Promise.withResolvers(); let reads = 0;
  const { ui, emit, loaded, copy, source, action } = await streamCopy(context, { detail: () => ++reads === 1 ? originalCandy : pending.promise });
  await waitFor(loaded); ui.event('hello', { runs: [activeCandy] }); await waitFor(() => reads === 2);
  await emit({ replace: { reasoning: 'new' }, reasoningChars: 3, outputRevision: 1 });
  await action('思考'); await copy.fire('click'); assert.deepEqual(ui.copied, ['new']);
  await action('完整回答'); await emit({ content: '!', contentChars: 9, outputRevision: 1 });
  assert.doesNotMatch(source.textContent, /最终答案：20/); assert.match(source.textContent, /更新|同步/); checkGapNotice(ui, false);
  pending.resolve({ ...originalCandy, content: '最终答案：21' }); await waitFor(loaded);
  assert.equal(source.textContent, '最终答案：21!'); assert.equal(copy.disabled, true); checkGapNotice(ui, true);
  await copy.fire('click'); assert.deepEqual(ui.copied, ['new']);
});

for (const field of ['reasoning', 'content']) for (const suffix of ['', '!']) test(`a ${field}-only correction preserves the other channel's delayed prefix ${suffix ? 'with' : 'without'} a streamed suffix`, async () => {
  const pending = Promise.withResolvers();
  const { emit, read } = await pendingCandyDetail(() => pending.promise);
  const other = field === 'content' ? 'reasoning' : 'content';
  const expected = { [field]: 'new', [other]: originalCandy[other] + suffix };
  await emit({ replace: { [field]: 'new' }, outputRevision: 1, [`${other}Chars`]: originalCandy[other].length, [`${field}Chars`]: 3 });
  if (suffix) await emit({ [other]: suffix, outputRevision: 1, [`${other}Chars`]: expected[other].length });
  await emit({ content: 'stale', reasoning: 'stale', contentChars: 12, reasoningChars: 10 });
  pending.resolve(originalCandy);
  assert.deepEqual(await read(), { ...expected, counts: [`${expected.reasoning.length} 字`, `${expected.content.length} 字`] });
});

test('a newer full detail supersedes earlier corrections and rejects their late deltas', async () => {
  const pending = Promise.withResolvers();
  const { emit, read, loaded } = await pendingCandyDetail(() => pending.promise);
  await emit({ replace: { reasoning: 'draft revision' }, outputRevision: 1, reasoningChars: 14 });
  pending.resolve({ ...activeCandy, outputRevision: 2, content: '21', reasoning: 'done' });
  await waitFor(loaded);
  await emit({ content: 'stale', reasoning: 'stale', contentChars: 12, reasoningChars: 19, outputRevision: 1 });
  assert.deepEqual(await read(), { content: '21', reasoning: 'done', counts: ['4 字', '2 字'] });
});

test('a reconnect during a pending detail reloads both channels even when the summary lengths are unchanged', async () => {
  const pending = Promise.withResolvers(); let requests = 0;
  const latest = { ...activeCandy, content: '最终答案：21', reasoning: 'fixed', outputRevision: 2 };
  const { ui, emit, read } = await pendingCandyDetail(() => ++requests === 1 ? pending.promise : latest);
  ui.event('hello', { runs: [activeCandy] });
  await waitFor(() => requests === 2);
  pending.resolve(originalCandy);
  await emit({ outputRevision: 2, contentChars: 7, reasoningChars: 5 });
  assert.deepEqual(await read(), { content: latest.content, reasoning: latest.reasoning, counts: ['5 字', '7 字'] });
  assert.equal(requests, 2);
});

test("a delayed detail snapshot cannot replace more recent usage-only updates", async () => {
  let release;
  const ui = await uiHarness({ bootstrap: boot, detail: () => new Promise(resolve => { release = resolve; }) });
  await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "article").length);
  await ui.descendants(ui.elements.get("candy-results"), "button").find(button => button.attributes["aria-label"] === "糖果详情").fire("click");
  await waitFor(() => release);
  ui.event("delta", { id: runs[2].id, usageRevision: 2, tokens: { reasoning: 20, output: 60, total: 100, partial: [] }, usage: { completion_tokens: 60 } });
  await new Promise(resolve => setTimeout(resolve, 20)); ui.flushFrames();
  release({ ...runs[2], content: "", usageRevision: 1, tokens: { reasoning: 10, output: 30, total: 70, partial: [] }, usage: { completion_tokens: 30 } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(values(ui, row(ui, "candy-results")), ["20 Token", "60 Token"]);
});

test("missing token counts stay distinct from zero and partial fingerprint totals are marked", async () => {
  const partial = { ...runs[1], tokens: { reasoning: 0, output: 400, total: 420, partial: ["reasoning", "output", "total"] } };
  const unknown = { ...runs[2], status: "cancelled", reasoningChars: 0, contentChars: 0 };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [partial, unknown] } });
  await waitFor(() => row(ui, "candy-results"));
  assert.deepEqual(values(ui, row(ui, "candy-results")), ["—", "—"]);
  assert.deepEqual(values(ui, row(ui, "fingerprint-results")), ["≥0 Token", "≥400 Token"]);
  const output = row(ui, "fingerprint-results").children[1];
  assert.match(output.title, /仅汇总已返回/); assert.match(output.title, /可能包含思考/);
});
