import test from "node:test";
import assert from "node:assert/strict";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor, FIXTURE_HTML } from "./helpers.mjs";

const favorite = { id: "f-one", modelId: "fixture/one", modelName: "Fixture · Supplier", provider: "fixture", providerName: "Supplier", available: true,
  lastRunAt: "2026-11-14T01:00:00Z", effort: "", maxTokens: 64000, prompt: "animate", concurrency: { candy: 3, pelican: 2 }, compareKeys: { candy: "same" } };
const model = { id: favorite.modelId, name: favorite.modelName, provider: favorite.provider, providerName: favorite.providerName, efforts: ["low"] };
const plan = { id: "p-one", revision: 1, favoriteIds: [favorite.id], kinds: ["candy"], enabled: true, name: "糖果", mode: "times", times: ["09:00", "12:00", "18:00"],
  days: [0, 1, 2, 3, 4, 5, 6], timeZone: "Asia/Shanghai", intervalMinutes: 60, start: "09:00", end: "18:00", allDay: false,
  today: { date: "2026-11-14", timeZone: "Asia/Shanghai", slots: ["09:00", "12:00", "18:00"].map(time => ({ key: `p-one:1:2026-11-14:${time}`, label: time, state: "waiting", time, at: `2026-11-14T${time}:00Z` })) } };
const run = { id: "run-one", batchId: "batch-one", kind: "candy", model: model.id, modelName: model.name, provider: model.provider, providerName: model.providerName,
  favoriteId: favorite.id, compareKey: "same", source: "automatic", plans: [{ id: plan.id, revision: 1, triggerKey: plan.today.slots[0].key }], createdAt: "2026-11-14T01:00:00Z", status: "running", reasoningChars: 8, contentChars: 4 };
const boot = { models: [model], runs: [run], defaultPrompt: "animate", favoritesAvailable: true, candyAvailable: true, fingerprintAvailable: true,
  favorites: { schema: 2, favorites: [favorite], plans: [plan], enabled: true, concurrency: 3, maxDailySlots: 24 } };
const find = (ui, root, text) => ui.descendants(root).find(e => e.textContent === text);
const buttons = (ui, root) => ui.descendants(root, "button");
const drawer = ui => ui.elements.get("drawer-content");
const footer = ui => ui.elements.get("drawer-footer");
const field = (ui, label) => ui.descendants(drawer(ui), "label").find(row => row.children[0]?.textContent === label)?.children[1];
async function open(ui) { await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length); await ui.elements.get("favorites-tab").fire("click"); }

test('an existing plan defaults to standard direct API and built-in simulation can be selected independently', async () => {
  const calls = [], direct = { ...model, nativeEndpoints: ['responses'] };
  const state = { ...boot.favorites, favorites: [{ ...favorite, routes: { gateway: true, apis: ['responses'], clients: ['codex'] } }] };
  const ui = await uiHarness({ bootstrap: { ...boot, models: [direct], favorites: state, requestPlanVersion: 1 }, favorites: (path, body) => { calls.push([path, body]); return state; } });
  await open(ui);
  await buttons(ui, ui.elements.get('favorite-candy-grid')).find(element => element.getAttribute('aria-label') === '设置 Fixture 的糖果计划').fire('click');
  const client = field(ui, '客户端环境');
  assert.equal(client.value, 'standard');
  assert.equal(client.children.some(option => option.value === ''), false);
  assert.equal(client.children.find(option => option.value === 'codex').disabled, false);
  assert.equal(client.children.find(option => option.value === 'claude').disabled, true);
  assert.ok(ui.descendants(drawer(ui)).some(element => /下次预计使用直连/.test(element.textContent)));
  client.value = 'codex'; await client.fire('change');
  await buttons(ui, footer(ui)).find(element => element.textContent === '保存计划').fire('click');
  assert.equal(calls.find(([path]) => path === 'api/schedules/save')[1].parameters.clientMode, 'codex');
});

test('automatic plans disable interface matching when the selected target cannot simulate a client', async () => {
  const scenarios = [
    { name: 'auto uses the account Chat endpoint without native endpoint markers', model: { ...model }, routes: { gateway: true, apis: ['chat_completions'], clients: [] }, api: 'auto', maxTokens: 64000, disabled: true, codexDisabled: true, claudeDisabled: true, apiHelp: /直连接口选择 Chat Completions/ },
    { name: 'account Gemini endpoint overrides a stale Chat label', model: { ...model, nativeEndpoints: ['chat_completions'] }, routes: { gateway: true, apis: ['gemini'], clients: ['antigravity'] }, api: 'auto', maxTokens: 0, disabled: false, codexDisabled: true, claudeDisabled: true, apiHelp: /直连接口选择 Gemini/, expected: /Gemini.*直连.*Antigravity/ },
    { name: 'gateway Responses', model: { ...model, nativeEndpoints: ['responses'] }, routes: { gateway: true, reason: 'unverified' }, api: 'responses', maxTokens: 64000, disabled: true, codexDisabled: true, claudeDisabled: true },
    { name: 'direct Chat Completions', model: { ...model, nativeEndpoints: ['chat_completions'] }, routes: { gateway: true, apis: ['chat_completions'], clients: [] }, api: 'chat_completions', maxTokens: 64000, disabled: true, codexDisabled: true, claudeDisabled: true },
    { name: 'direct Messages at zero uses its default output limit', model: { ...model, nativeEndpoints: ['messages'] }, routes: { gateway: true, apis: ['messages'], clients: ['claude'] }, api: 'messages', maxTokens: 0, disabled: false, codexDisabled: true, claudeDisabled: false, apiHelp: /Messages.*64000/, expected: /Messages.*直连.*Claude Code/ },
    { name: 'direct Messages with a positive output limit', model: { ...model, nativeEndpoints: ['messages'] }, routes: { gateway: true, apis: ['messages'], clients: ['claude'] }, api: 'messages', maxTokens: 64000, disabled: false, codexDisabled: true, claudeDisabled: false, expected: /Messages.*直连.*Claude Code/ },
    { name: 'direct Responses', model: { ...model, nativeEndpoints: ['responses'] }, routes: { gateway: true, apis: ['responses'], clients: ['codex'] }, api: 'responses', maxTokens: 64000, disabled: false, codexDisabled: false, claudeDisabled: true, expected: /Responses.*直连.*Codex/ },
    { name: 'manual Responses without native endpoint markers', model: { ...model }, routes: { gateway: true, apis: ['responses'], clients: ['codex'] }, api: 'responses', maxTokens: 64000, disabled: false, codexDisabled: false, claudeDisabled: true, expected: /Responses.*直连.*Codex/ },
  ];
  for (const scenario of scenarios) {
    const calls = [], target = { ...favorite, maxTokens: scenario.maxTokens, generationApis: { candy: scenario.api }, routes: scenario.routes,
      ...(scenario.disabled ? { clientModes: { candy: 'match' } } : {}) };
    const state = { ...boot.favorites, favorites: [target] };
    const ui = await uiHarness({ bootstrap: { ...boot, models: [scenario.model], favorites: state, requestPlanVersion: 1 }, favorites: (path, body) => { calls.push([path, body]); return state; } });
    await open(ui);
    await buttons(ui, ui.elements.get('favorite-candy-grid')).find(element => element.getAttribute('aria-label') === '设置 Fixture 的糖果计划').fire('click');
    const client = field(ui, '客户端环境'), match = client.children.find(option => option.value === 'match');
    assert.equal(match.disabled, scenario.disabled, scenario.name);
    assert.equal(client.children.find(option => option.value === 'codex').disabled, scenario.codexDisabled, scenario.name);
    assert.equal(client.children.find(option => option.value === 'claude').disabled, scenario.claudeDisabled, scenario.name);
    if (scenario.apiHelp) assert.match(ui.descendants(drawer(ui)).find(element => String(element.className || '').split(/\s+/).includes('api-selection-help')).textContent, scenario.apiHelp, scenario.name);
    if (scenario.disabled) {
      const help = ui.descendants(drawer(ui)).find(element => element.textContent.includes('仅影响糖果计划'));
      assert.match(help.textContent, /当前无法按所选客户端运行/);
      assert.match(help.textContent, /到点时运行前核对仍不通过，本时段不会发送请求/);
      assert.match(help.textContent, /记为“请求失败”并显示原因/);
      assert.equal(buttons(ui, footer(ui)).find(element => element.textContent === '保存计划').disabled, true, scenario.name);
      const reset = buttons(ui, drawer(ui)).find(element => element.textContent === '改为标准 API');
      assert.equal(reset.hidden, false, scenario.name);
      await reset.fire('click');
      assert.equal(client.value, 'standard', scenario.name);
      assert.equal(buttons(ui, footer(ui)).find(element => element.textContent === '保存计划').disabled, false, scenario.name);
      assert.equal(calls.some(([path]) => path === 'api/schedules/save'), false, scenario.name);
    } else {
      client.value = 'match'; await client.fire('change');
      assert.match(ui.descendants(drawer(ui)).map(element => element.textContent).join(' '), scenario.expected);
      await buttons(ui, footer(ui)).find(element => element.textContent === '保存计划').fire('click');
      assert.equal(calls.find(([path]) => path === 'api/schedules/save')[1].parameters.clientMode, 'match', scenario.name);
    }
  }
});

test("animation positioning resumes after a hidden frame and resets on return from every test page", async () => {
  const animationPlan = { ...plan, kinds: ["pelican"] };
  const latest = { ...run, kind: "pelican", plans: [{ id: plan.id, triggerKey: plan.today.slots[1].key }] };
  const state = { ...boot.favorites, plans: [animationPlan] };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [latest], favorites: state }, favorites: () => state, now: () => Date.parse("2026-11-14T15:00:00Z") });
  await open(ui); await ui.elements.get("favorite-pelican").fire("click");
  const lane = ui.descendants(ui.elements.get("favorite-results")).find(element => element.className === "animation-lane");
  lane.children.forEach((cell, index) => { cell.getBoundingClientRect = () => ({ left: index * 210 - lane.scrollLeft }); });
  await ui.elements.get("history-tab").fire("click"); ui.flushFrames();
  assert.equal(lane.scrollLeft, 0);
  await ui.elements.get("favorites-tab").fire("click"); ui.flushFrames();
  assert.equal(lane.scrollLeft, 210, "A skipped hidden-page frame must not mark the latest animation as already positioned");
  for (const view of ["current", "fingerprint", "candy", "history"]) {
    lane.scrollLeft = 330;
    await ui.elements.get(`${view}-tab`).fire("click"); await ui.elements.get("favorites-tab").fire("click"); ui.flushFrames();
    assert.equal(lane.scrollLeft, 210, `Returning from ${view} must reposition the nearest elapsed slot`);
  }
  lane.scrollLeft = 330;
  await ui.elements.get("favorites-tab").fire("click"); ui.flushFrames();
  assert.equal(lane.scrollLeft, 330, "Clicking the already active page must preserve manual scrolling");
});

test("automatic plan summaries are read-only and each model opens settings from its header", async () => {
  const two = { ...favorite, id: "f-two", modelId: "fixture/two", modelName: "Second" };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [], favorites: { ...boot.favorites, favorites: [favorite, two] } } }); await open(ui);
  const grid = ui.elements.get("favorite-candy-grid"), cards = ui.descendants(grid, "article");
  const summaries = cards.map(card => ui.descendants(card).find(item => item.className === "card-plan-summary"));
  assert.ok(summaries.every(item => item?.tagName === "SPAN"));
  assert.deepEqual(summaries.map(item => item.textContent), ["09:00 · 12:00 · 18:00 · 自动匹配模型", "暂无计划 · 自动匹配模型"]);
  assert.ok(summaries.every(item => !item.handlers.click));
  for (const card of cards) {
    assert.ok(ui.descendants(card).find(item => item.className === "candy-bars"));
    assert.ok(ui.descendants(card).find(item => item.className === "favorite-card-foot"));
    const settings = buttons(ui, card).filter(item => item.attributes["aria-label"]?.startsWith("设置 "));
    assert.equal(settings.length, 1); await settings[0].fire("click");
    assert.equal(ui.elements.get("drawer-title").textContent, "糖果计划"); await ui.elements.get("drawer-close").fire("click");
  }
});

test("automatic candy shows generating before any verdict and exactly the planned slots", async () => {
  const ui = await uiHarness({ bootstrap: boot, detail: () => ({ ...run, content: "thinking" }) }); await open(ui);
  const grid = ui.elements.get("favorite-candy-grid");
  assert.equal(ui.elements.get("favorites-tab").textContent, "自动测试");
  assert.equal(ui.elements.get("favorites-tab").getAttribute("aria-selected"), "true");
  assert.ok(find(ui, grid, "生成中")); assert.equal(find(ui, grid, "结果已过期或参数已变更"), undefined);
  const slots = buttons(ui, grid).filter(e => e.className === "candy-bar");
  assert.equal(slots.length, 3); assert.equal(slots[0].dataset.verdict, "running");
  assert.equal(slots[1].dataset.verdict, "waiting"); assert.equal(find(ui, grid, "1 次未判定"), undefined);
  assert.equal(ui.elements.get("generate").hidden, true);
  assert.equal(ui.elements.has("favorite-run"), false); assert.equal(ui.elements.has("favorite-fingerprint"), false);
  assert.equal(ui.descendants(grid, "input").length, 0);
  await slots[0].fire("click"); assert.ok(find(ui, drawer(ui), "生成中"));
});

test("candy success rate excludes in-flight work and opens the matching slot record", async () => {
  const records = [21, 29, null].map((answer, i) => ({ ...run, id: `r${i}`, plans: [{ id: plan.id, triggerKey: plan.today.slots[i].key }],
    status: i === 2 ? "running" : "completed", candy: { answer, verdict: answer === 21 ? "match" : "mismatch" } }));
  const opened = [];
  const ui = await uiHarness({ bootstrap: { ...boot, runs: records }, detail: id => { opened.push(id); return { ...records.find(r => r.id === id), content: "最终答案：29" }; } }); await open(ui);
  const grid = ui.elements.get("favorite-candy-grid"), slots = buttons(ui, grid).filter(e => e.className === "candy-bar");
  assert.ok(find(ui, grid, "50%")); assert.ok(find(ui, grid, "生成中"));
  assert.deepEqual(slots.map(e => e.dataset.verdict), ["match", "mismatch", "running"]);
  await slots[1].fire("click"); assert.equal(opened.at(-1), "r1"); assert.ok(find(ui, drawer(ui), "最终答案：29"));
});

test('only a confirmed account mismatch is excluded from automatic and daily candy results, without losing the answer', async context => {
  const records = ['mismatch', 'unavailable', 'verified'].map((verification, index) => ({ ...run, id: `answer-${index}`,
    plans: [{ id: plan.id, triggerKey: plan.today.slots[index].key }], routing: { verification },
    status: 'completed', scheduledAt: plan.today.slots[index].at, grade: { answer: index === 2 ? 29 : 21, verdict: index === 2 ? 'mismatch' : 'match' } }));
  const ui = await uiHarness({ bootstrap: { ...boot, runs: records, historyTimeZone: 'UTC', batchExport: true },
    detail: identifier => ({ ...records.find(record => record.id === identifier), content: '最终答案：21' }), exportBatch: () => ({ runs: records }) });
  context.after(() => ui.closeStream()); await open(ui);
  const check = grid => {
    assert.equal(grid.querySelector('.candy-ratio').textContent, '50%');
    assert.match(grid.querySelector('.exception-summary').textContent, /账号不符 1/);
    const slots = grid.querySelectorAll('.candy-bar');
    assert.deepEqual(slots.map(slot => slot.dataset.verdict), ['review', 'match', 'mismatch']);
    assert.match(slots[0].getAttribute('aria-label'), /账号不符.*不计入/);
    return slots[0];
  };
  await check(ui.elements.get('favorite-candy-grid')).fire('click');
  await waitFor(() => drawer(ui).textContent.includes('最终答案：21'));
  assert.match(drawer(ui).textContent, /账号不符.*不计入/);
  await ui.elements.get('drawer-close').fire('click'); await ui.elements.get('history-tab').fire('click');
  await ui.elements.get('history-list').querySelector('.history-row').fire('click');
  const results = ui.elements.get('history-results');
  await check(results).fire('click');
  assert.equal(results.querySelector('.candy-zone').dataset.verdict, 'review');
  assert.equal(results.querySelector('.candy-answer').textContent, '21');
  await ui.elements.get('history-list').querySelector('.history-actions').querySelector('button').fire('click');
  assert.match(drawer(ui).textContent, /账号不符.*不计入/);
});

for (const scenario of ['before-run', 'with-run', 'only-before-run']) test(`candy plan summaries count an admission failure once (${scenario})`, async () => {
  const slots = structuredClone(plan.today.slots.slice(0, scenario === 'only-before-run' ? 1 : 2));
  slots[0].state = 'error'; slots[0].reason = '所选接口没有可用通道';
  const records = [];
  if (scenario === 'with-run') {
    slots[0].runId = 'failed-run';
    records.push({ ...run, id: slots[0].runId, status: 'error', error: slots[0].reason });
  }
  if (slots[1]) {
    slots[1].state = 'started'; slots[1].runId = 'successful-run';
    records.push({ ...run, id: slots[1].runId, status: 'completed', candy: { answer: 21, verdict: 'match' },
      plans: [{ id: plan.id, triggerKey: slots[1].key }] });
  }
  const state = { ...boot.favorites, plans: [{ ...plan, today: { ...plan.today, slots } }] };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: records, favorites: state } }); await open(ui);
  const grid = ui.elements.get('favorite-candy-grid');
  const exceptions = ui.descendants(grid).find(element => element.className === 'exception-summary');
  assert.equal(exceptions.textContent, '请求失败 1 · 中断 0');
  assert.equal(exceptions.dataset.empty, 'false');
  assert.ok(find(ui, grid, `已结束 ${slots.length} / ${slots.length}`));
  const bars = buttons(ui, grid).filter(element => element.className === 'candy-bar');
  assert.equal(bars[0].dataset.verdict, scenario === 'with-run' ? 'incomplete' : 'error');
  assert.match(bars[0].title, /请求失败.*所选接口没有可用通道/);
  if (slots[1]) {
    assert.ok(find(ui, grid, '100%'));
    assert.ok(find(ui, grid, '1 / 1 个可判定结果'));
  } else {
    assert.ok(find(ui, grid, '暂无可判定结果'));
    assert.equal(find(ui, grid, '等待测试'), undefined);
  }
});

test('an automatic plan offers standard API only when that plan has a usable route', async () => {
  const target = { ...favorite, account: { mode: 'pinned', id: 'direct-only' },
    routes: { gateway: false, apis: ['responses'], clients: ['codex'] },
    generationApis: { candy: 'chat_completions' }, clientModes: { candy: 'codex' } };
  const state = { ...boot.favorites, favorites: [target] };
  const ui = await uiHarness({ bootstrap: { ...boot, favorites: state, requestPlanVersion: 1 } }); await open(ui);
  await buttons(ui, ui.elements.get('favorite-candy-grid')).find(element => element.getAttribute('aria-label')?.startsWith('设置 ')).fire('click');
  const reset = buttons(ui, drawer(ui)).find(element => element.textContent === '改为标准 API');
  assert.equal(reset.hidden, true);
  assert.match(drawer(ui).textContent, /所选接口没有可用通道/);
  assert.doesNotMatch(drawer(ui).textContent, /请选择标准 API/);
  const requestApi = field(ui, '请求接口');
  requestApi.value = 'responses'; await requestApi.fire('change');
  assert.equal(reset.hidden, true);
  assert.match(drawer(ui).textContent, /下次预计使用直连 · Responses · Codex/);
});

test("resolved old results beat empty current-revision records in candy and animation views", async () => {
  const completed = { ...run, status: "completed", candy: { answer: 21, verdict: "match" } };
  const changed = { ...plan, revision: 2, today: { ...plan.today, slots: plan.today.slots.map((slot, i) => ({ ...slot,
    key: slot.key.replace(":1:", ":2:"), ...(i === 0 ? { runId: completed.id, state: "started" } : {}) })) } };
  const empty = { ...run, id: "empty-attempt", status: "cancelled", plans: [{ id: plan.id, revision: 2, triggerKey: changed.today.slots[0].key }] };
  const animation = { ...completed, id: "saved-animation", kind: "pelican", hasHTML: true };
  const animationPlan = { ...changed, id: "animation-plan", kinds: ["pelican"], today: { ...changed.today,
    slots: changed.today.slots.map((slot, i) => ({ ...slot, key: `animation-${i}`, ...(i === 0 ? { runId: animation.id } : {}) })) } };
  const opened = [];
  const state = { ...boot.favorites, plans: [changed, animationPlan] };
  const ui = await uiHarness({ bootstrap: { ...boot, favorites: state, runs: [completed, empty, animation] }, favorites: () => state,
    detail: id => { opened.push(id); return id === animation.id ? { ...animation, html: FIXTURE_HTML, previewUrl: "preview/saved-animation" } : { ...completed, content: "最终答案：21" }; } });
  await open(ui);
  const grid = ui.elements.get("favorite-candy-grid"), slots = buttons(ui, grid).filter(item => item.className === "candy-bar");
  assert.equal(slots[0].dataset.verdict, "match"); assert.ok(find(ui, grid, "100%"));
  await slots[0].fire("click"); assert.equal(opened.at(-1), completed.id);
  await ui.elements.get("drawer-close").fire("click"); await ui.elements.get("favorite-pelican").fire("click");
  const gallery = ui.elements.get("favorite-results");
  await waitFor(() => ui.descendants(gallery, "iframe").length === 1);
  assert.ok(opened.includes(animation.id));
  assert.match(ui.descendants(gallery, "iframe")[0].src, /preview\/saved-animation/);
});

test("completion and cleanup immediately refresh the resolved result for a revised slot", async () => {
  const older = { ...run, status: "completed", candy: { answer: 29, verdict: "mismatch" } };
  const newer = { ...run, id: "newer-attempt", plans: [{ id: plan.id, revision: 2, triggerKey: "old-revision-slot" }] };
  const changed = { ...plan, revision: 3, today: { ...plan.today, slots: plan.today.slots.map((slot, i) => ({ ...slot,
    key: slot.key.replace(":1:", ":3:"), ...(i === 0 ? { runId: older.id, state: "started" } : {}) })) } };
  const state = { ...boot.favorites, plans: [changed] };
  const ui = await uiHarness({ bootstrap: { ...boot, favorites: state, runs: [older, newer] }, favorites: () => state }); await open(ui);
  const grid = ui.elements.get("favorite-candy-grid");
  assert.ok(find(ui, grid, "0%"));
  changed.today.slots[0].runId = newer.id;
  ui.event("run", { run: { ...newer, status: "completed", candy: { answer: 21, verdict: "match" } } });
  await waitFor(() => find(ui, grid, "100%"));
  changed.today.slots[0].runId = older.id;
  ui.event("removed", { ids: [newer.id] });
  await waitFor(() => find(ui, grid, "0%"));
  assert.equal(buttons(ui, grid).filter(item => item.className === "candy-bar")[0].dataset.verdict, "mismatch");
});

test("one model plan editor saves only that model and rejects an interval above 24 daily slots", async () => {
  const calls = [], state = structuredClone(boot.favorites);
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [] }, favorites: (path, body) => { calls.push([path, body]); return path.endsWith("save") ? { plan: body } : state; } }); await open(ui);
  const grid = ui.elements.get("favorite-candy-grid");
  await buttons(ui, grid).find(e => e.attributes["aria-label"] === "设置 Fixture 的糖果计划").fire("click");
  assert.ok(find(ui, drawer(ui), "Supplier")); assert.equal(field(ui, "目标模型"), undefined);
  field(ui, "执行方式").value = "interval"; await field(ui, "执行方式").fire("change");
  field(ui, "间隔 · 分钟").value = "20"; await field(ui, "间隔 · 分钟").fire("input");
  const save = buttons(ui, footer(ui)).find(e => e.textContent === "保存计划");
  assert.equal(save.disabled, true); assert.ok(ui.descendants(drawer(ui)).some(e => /27.*24/.test(e.textContent)));
  field(ui, "间隔 · 分钟").value = "30"; await field(ui, "间隔 · 分钟").fire("input"); assert.equal(save.disabled, false);
  await save.fire("click"); const sent = calls.find(([path]) => path === "api/schedules/save")[1];
  assert.deepEqual(sent.favoriteIds, [favorite.id]); assert.deepEqual(sent.kinds, ["candy"]); assert.equal(sent.intervalMinutes, 30);
});

test("animation gallery groups every daily time in the same model row and preserves row scroll containers", async () => {
  const two = { ...favorite, id: "f-two", modelId: "fixture/two", modelName: "Second" };
  const plans = [favorite, two].map((f, i) => ({ ...plan, id: "p" + i, kinds: ["pelican"], favoriteIds: [f.id], today: { ...plan.today,
    slots: plan.today.slots.map((slot, n) => ({ ...slot, key: `${i}:${n}` })) } }));
  const records = [favorite, two].flatMap((f, i) => [0, 1].map(n => ({ ...run, id: `anim-${i}-${n}`, kind: "pelican", favoriteId: f.id, modelName: f.modelName,
    status: "completed", hasHTML: true, plans: [{ id: plans[i].id, triggerKey: `${i}:${n}` }] })));
  const state = { ...boot.favorites, favorites: [favorite, two], plans };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: records, favorites: state }, favorites: () => state,
    intersection: true, detail: id => ({ ...records.find(r => r.id === id), html: FIXTURE_HTML, previewUrl: "preview/saved" }) });
  await open(ui); await ui.elements.get("favorite-pelican").fire("click");
  const rows = ui.descendants(ui.elements.get("favorite-results")).filter(e => e.className === "animation-row");
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(ui.descendants(row).filter(e => e.className === "animation-slot").length, 3);
    assert.equal(ui.descendants(row).filter(e => e.className === "preview-zone").length, 2);
  }
  const lane = ui.descendants(rows[0]).find(e => e.className === "animation-lane"); lane.scrollLeft = 180;
  ui.event("run", { run: { ...records[0], usageRevision: 2, tokens: { reasoning: 0, output: 100 } } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(ui.descendants(ui.elements.get("favorite-results")).find(e => e.className === "animation-lane") === lane, "stream updates must preserve the lane"); assert.equal(lane.scrollLeft, 180);
  state.favorites = state.favorites.map(f => ({ ...f, lastRunAt: "2026-11-14T06:00:00Z" })); ui.event("favorites", {});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(ui.descendants(ui.elements.get("favorite-results")).find(e => e.className === "animation-lane") === lane, "last-run metadata must preserve the lane"); assert.equal(lane.scrollLeft, 180);
});

test("zero token and concurrency settings submit in all three normal modes and invalid input is rejected", async () => {
  const sent = []; const ui = await uiHarness({ bootstrap: { ...boot, runs: [] }, create: body => { sent.push(body); return { runs: [{ ...run, id: "new-" + sent.length, batchId: "batch-" + sent.length, kind: body.kind || "pelican" }] }; } });
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  const input = ui.descendants(ui.elements.get("model-list"), "input")[0]; input.checked = true; await input.fire("change");
  assert.equal(ui.elements.get("max-tokens").value, "64000"); ui.elements.get("max-tokens").value = "0";
  for (const tab of ["current", "candy", "fingerprint"]) { await ui.elements.get(tab + "-tab").fire("click"); ui.elements.get("concurrency").value = "0"; await ui.elements.get("generate").fire("click"); }
  assert.equal(sent.length, 3); assert.ok(sent.every(body => body.maxTokens === 0 && body.concurrency === 0));
  await ui.elements.get("current-tab").fire("click"); assert.equal(ui.elements.get("concurrency").value, "0");
  ui.elements.get("max-tokens").value = "-1"; await ui.elements.get("generate").fire("click"); assert.equal(sent.length, 3);
  ui.elements.get("max-tokens").value = "0";
  for (const value of ["-1", "1.5", ""]) { ui.elements.get("concurrency").value = value; await ui.elements.get("generate").fire("click"); }
  assert.equal(sent.length, 3);
});

test("automatic concurrency is directly visible and saves zero without a disclosure", async () => {
  const calls = [], state = structuredClone(boot.favorites);
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [] }, favorites: (path, body) => { calls.push([path, body]); return state; } }); await open(ui);
  await ui.elements.get("favorite-manage").fire("click");
  const limit = field(ui, "自动请求并行数");
  assert.ok(limit.getClientRects().length > 0, "The concurrency input must be visible as soon as management opens");
  limit.value = "0";
  await limit.fire("input");
  await buttons(ui, footer(ui)).find(control => control.textContent === "保存设置").fire("click");
  const request = calls.find(([path]) => path === "api/favorites/manage")?.[1];
  assert.deepEqual({ edits: request.edits, removeIds: request.removeIds, concurrency: request.concurrency }, { edits: [], removeIds: [], concurrency: 0 });
  assert.deepEqual(request.expected, { concurrency: boot.favorites.concurrency, favorites: [] });
});

test("animation timeline starts at the latest result and follows new work without resetting ordinary manual scrolling", async () => {
  let now = Date.parse("2026-11-14T15:00:00Z");
  const animationPlan = { ...plan, kinds: ["pelican"] };
  const older = { ...run, kind: "pelican", status: "completed", hasHTML: true };
  const latest = { ...older, id: "animation-noon", status: "running", hasHTML: false, plans: [{ id: plan.id, triggerKey: plan.today.slots[1].key }] };
  const state = { ...boot.favorites, plans: [animationPlan] };
  const setup = async (records, search = "") => {
    const ui = await uiHarness({ bootstrap: { ...boot, favorites: state, runs: records }, favorites: () => state, intersection: true, search, now: () => now });
    if (!search) { await open(ui); await ui.elements.get("favorite-pelican").fire("click"); }
    else await waitFor(() => !ui.elements.get("favorites-panel").hidden && !ui.elements.get("favorite-results").hidden);
    const lane = ui.descendants(ui.elements.get("favorite-results")).find(element => element.className === "animation-lane");
    lane.clientWidth = 600;
    lane.getBoundingClientRect = () => ({ left: 50, width: 600 });
    lane.children.forEach((cell, index) => { cell.getBoundingClientRect = () => ({ left: 52 + index * 210 - lane.scrollLeft, width: 200 }); });
    ui.flushFrames();
    return { ui, lane };
  };
  const { ui, lane } = await setup([older, latest]);
  assert.deepEqual(ui.descendants(lane).filter(element => element.className === "animation-time").map(element => element.textContent), ["18:00", "12:00", "09:00"]);
  assert.equal(lane.scrollLeft, 210, "Skip future placeholders and align the nearest elapsed slot to the left");
  lane.scrollLeft = 330;
  ui.event("run", { run: { ...latest, tokens: { output: 100 } } });
  await new Promise(resolve => setTimeout(resolve, 20)); ui.flushFrames();
  assert.equal(lane.scrollLeft, 330, "Streaming updates must not fight manual scrolling");
  now = Date.parse("2026-11-14T18:00:00Z");
  const newest = { ...latest, id: "animation-evening", plans: [{ id: plan.id, triggerKey: plan.today.slots[2].key }] };
  ui.event("run", { run: newest });
  await waitFor(() => ui.descendants(lane).some(element => element.dataset.runId === newest.id)); ui.flushFrames();
  assert.equal(lane.scrollLeft, 0, "New work must be brought into view automatically");
  lane.scrollLeft = 330;
  assert.equal(new URLSearchParams(ui.location.search).get("automatic"), "pelican");
  const reloaded = await setup([older, latest, newest], ui.location.search);
  assert.equal(reloaded.lane.scrollLeft, 0, "A reload must forget manual horizontal scroll position");
});

for (const status of ["error", "cancelled", "interrupted", "invalid", "truncated", "queued"]) test(`animation gallery selects the nearest elapsed ${status} result ahead of older HTML`, async () => {
  const animationPlan = { ...plan, kinds: ["pelican"] };
  const older = { ...run, kind: "pelican", status: "completed", hasHTML: true };
  const latest = { ...older, id: "latest-attempt", status, hasHTML: false, plans: [{ id: plan.id, triggerKey: plan.today.slots[1].key }] };
  const state = { ...boot.favorites, plans: [animationPlan] };
  const ui = await uiHarness({ bootstrap: { ...boot, favorites: state, runs: [older, latest] }, favorites: () => state, intersection: true,
    now: () => Date.parse("2026-11-14T15:00:00Z"), search: "?view=favorites&automatic=pelican" });
  await waitFor(() => !ui.elements.get("favorite-results").hidden);
  const lane = ui.descendants(ui.elements.get("favorite-results")).find(element => element.className === "animation-lane");
  lane.children.forEach((cell, index) => { cell.getBoundingClientRect = () => ({ left: index * 210 - lane.scrollLeft }); });
  ui.flushFrames();
  assert.equal(lane.scrollLeft, 210);
  assert.ok(ui.descendants(lane.children[1]).some(element => element.dataset.runId === latest.id));
  assert.ok(ui.descendants(lane.children[1]).some(element => element.dataset.state === status));
  lane.scrollLeft = 330;
  ui.event("favorites", {});
  await new Promise(resolve => setTimeout(resolve, 20)); ui.flushFrames();
  assert.equal(lane.scrollLeft, 330, "Refreshing schedule metadata must preserve manual scrolling");
});

test("animation gallery follows elapsed placeholders and skips future slots without requiring a successful run", async () => {
  let now = Date.parse("2026-11-14T08:00:00Z");
  const animationPlan = { ...plan, kinds: ["pelican"] }, state = { ...boot.favorites, plans: [animationPlan] };
  const ui = await uiHarness({ bootstrap: { ...boot, favorites: state, runs: [] }, favorites: () => state, now: () => now });
  await open(ui); await ui.elements.get("favorite-pelican").fire("click");
  const lane = ui.descendants(ui.elements.get("favorite-results")).find(element => element.className === "animation-lane");
  lane.children.forEach((cell, index) => { cell.getBoundingClientRect = () => ({ left: index * 210 - lane.scrollLeft }); });
  ui.flushFrames();
  assert.equal(lane.scrollLeft, 420, "Before the first slot, show the first upcoming time");
  now = Date.parse("2026-11-14T12:00:00Z");
  ui.event("favorites", {});
  await waitFor(() => ui.pendingFrames() > 0); ui.flushFrames();
  assert.equal(lane.scrollLeft, 210, "An elapsed empty slot must replace the previous time as the default target");
});

test("an open automatic candy record updates answer and copy text when generation finishes", async () => {
  let detail = { ...run, content: "", candy: { answer: null, verdict: "incomplete" } };
  const ui = await uiHarness({ bootstrap: boot, detail: () => structuredClone(detail) }); await open(ui);
  await buttons(ui, ui.elements.get("favorite-candy-grid")).find(e => e.className === "candy-bar").fire("click");
  assert.ok(buttons(ui, drawer(ui)).some(e => e.textContent === "完整回答"));
  const copy = buttons(ui, ui.elements.get("drawer-tools")).find(e => e.textContent === "复制回答"); copy.focus();
  detail = { ...run, status: "completed", content: "最终答案：21", reasoning: "核对每种形状", prompt: "测试题", candy: { answer: 21, verdict: "match" } };
  ui.event("run", { run: detail }); await waitFor(() => find(ui, drawer(ui), "最终答案：21"));
  assert.ok(find(ui, drawer(ui), "21")); assert.ok(copy.focused); await copy.fire("click"); assert.equal(ui.copied.at(-1), "最终答案：21");
  await buttons(ui, drawer(ui)).find(e => e.textContent === "思考").fire("click");
  assert.ok(find(ui, drawer(ui), "核对每种形状"));
  await copy.fire("click"); assert.equal(ui.copied.at(-1), "核对每种形状");
  await buttons(ui, drawer(ui)).find(e => e.textContent === "参数").fire("click");
  assert.ok(ui.descendants(drawer(ui), "pre").some(e => e.textContent.includes("测试题")));
});
