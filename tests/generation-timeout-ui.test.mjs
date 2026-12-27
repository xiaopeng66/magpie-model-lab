import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parameterDefaults } from "../lib/test-parameters.mjs";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";

const model = { id: "fixture/one", name: "Fixture", provider: "fixture", providerName: "Fixture", efforts: [] };
const favorite = { id: randomUUID(), modelId: model.id, modelName: model.name, provider: model.provider, effort: "", maxTokens: 64000,
  timeoutMs: 1200000, prompt: "animate", available: true, compareKeys: {}, concurrency: { candy: 3, pelican: 2 } };
const boot = () => ({ models: [model], runs: [], defaultPrompt: "animate", dataDir: "fixture", version: "test", candyAvailable: true,
  fingerprintAvailable: true, fingerprint: { state: "ready", meta: {} }, favoritesAvailable: true,
  favorites: { favorites: [favorite], plans: [], enabled: true, concurrency: 3 } });
async function select(ui) {
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length === 1);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0]; pick.checked = true; await pick.fire("change");
}

test("generation timeout field sits beside token settings and sends seconds as milliseconds in all modes", async () => {
  const requests = [], ui = await uiHarness({ bootstrap: boot(), create: body => {
    requests.push(body); const id = randomUUID(); return { runs: [{ id, batchId: id, model: model.id, kind: body.kind || "pelican", createdAt: new Date().toISOString(), status: "queued" }] };
  } });
  await select(ui);
  const timeout = ui.elements.get("generation-timeout"); assert.ok(timeout, "Generation timeout control is missing");
  assert.equal(timeout.value, "600");
  const html = await readFile(new URL("../ui/index.html", import.meta.url), "utf8");
  assert.ok(html.indexOf('id="generation-timeout"') > html.indexOf('id="max-tokens"'));
  assert.ok(html.indexOf('id="generation-timeout"') < html.indexOf('id="concurrency"'));
  for (const [tab, value] of [["current-tab", "1200"], ["candy-tab", "0"], ["fingerprint-tab", "1800"]]) {
    await ui.elements.get(tab).fire("click"); timeout.value = value; await timeout.fire("input"); await ui.elements.get("generate").fire("click");
  }
  assert.deepEqual(requests.map(body => body.timeoutMs), [1200000, 0, 1800000]);
});

for (const raw of ["-1", "1.0001", "", "1e-324", "1.0000000000000001", "2147483.6470000001"]) test(`invalid timeout ${raw || "blank"} remains editable in seconds after changing tabs`, async context => {
  const manual = Object.fromEntries(["pelican", "candy", "fingerprint"].map(mode => [mode, parameterDefaults(mode, "animate")]));
  const ui = await uiHarness({ bootstrap: { ...boot(), settings: { revision: 0, manual }, settingsCapabilities: { memory: true } },
    settings: () => assert.fail("invalid input should not make a request") });
  context.after(() => ui.closeStream()); await select(ui);
  const get = id => ui.elements.get(id), field = get("generation-timeout"), before = new Set(ui.timers.keys());
  field.value = raw; await field.fire("input");
  ui.runTimer([...ui.timers.keys()].find(id => !before.has(id)));
  assert.match(get("settings-save-status").textContent, /动画.*超时.*秒/);
  assert.doesNotMatch(get("settings-save-status").textContent, /毫秒/);
  assert.equal(get("settings-retry").hidden, true);
  await get("candy-tab").fire("click"); assert.equal(field.value, "600");
  await get("current-tab").fire("click"); assert.equal(field.value, raw);
  await get("generate").fire("click"); assert.equal(ui.document.activeElement, field);
  assert.match(get("form-error").textContent, /生成超时.*秒/);
});

for (const [id, raw] of [['generation-timeout', '-1'], ['max-tokens', ''], ['concurrency', '0.1'], ['prompt', ' ']]) {
  test(`the correction shortcut for ${id} appears only on the affected tab and waits for activation`, async context => {
    const manual = { pelican: parameterDefaults('pelican', 'animate'), candy: parameterDefaults('candy') };
    const ui = await uiHarness({ bootstrap: { ...boot(), settings: { revision: 0, manual }, settingsCapabilities: { memory: true } },
      settings: () => assert.fail('invalid input must not be submitted') });
    context.after(() => ui.closeStream()); await select(ui);
    const get = name => ui.elements.get(name), field = get(id), link = get('settings-correction'), original = field.value;
    const before = new Set(ui.timers.keys()); field.value = raw; await field.fire('input');
    ui.runTimer([...ui.timers.keys()].find(key => !before.has(key)));
    assert.equal(link.hidden, false);
    for (const tab of ['candy-tab', 'history-tab']) { await get(tab).fire('click'); assert.equal(link.hidden, true); }
    get('current-tab').focus(); await get('current-tab').fire('click');
    assert.equal(ui.document.activeElement, get('current-tab')); assert.equal(link.hidden, false);
    await link.fire('click'); assert.equal(ui.document.activeElement, field); assert.equal(field.value, raw);
    assert.equal(get('setup-toggle').getAttribute('aria-expanded'), 'true');
    assert.equal(get('form-error').hidden, true); assert.equal(field.getAttribute('aria-invalid'), 'true');
    if (id !== 'prompt') assert.equal(get('advanced-settings').open, true);
    const previous = new Set(ui.timers.keys()); field.value = original; await field.fire('input');
    ui.runTimer([...ui.timers.keys()].find(key => !previous.has(key)));
    assert.equal(link.hidden, true); assert.equal(ui.document.activeElement, field);
  });
}

for (const id of ["max-tokens", "concurrency", "repeat-count"]) test(`${id} never rounds a noninteger into a valid limit`, async context => {
  const writes = [], runs = [], manual = { pelican: parameterDefaults("pelican", "animate") };
  const ui = await uiHarness({ bootstrap: { ...boot(), experimentsAvailable: true, settings: { revision: 0, manual }, settingsCapabilities: { memory: true } },
    settings: (path, options) => { writes.push(options.body); return { revision: 1 }; }, create: body => { runs.push(body); return { runs: [] }; } });
  context.after(() => ui.closeStream()); await select(ui);
  const get = name => ui.elements.get(name), field = get(id);
  for (const raw of ["1e-324", "1.0000000000000001"]) {
    const before = new Set(ui.timers.keys());
    field.value = raw; await field.fire("input");
    if (id !== "repeat-count") {
      ui.runTimer([...ui.timers.keys()].find(key => !before.has(key)));
      assert.equal(get("settings-save-status").dataset.error, "true");
      await get("candy-tab").fire("click"); await get("current-tab").fire("click"); assert.equal(field.value, raw);
    }
    await get("generate").fire("click"); assert.equal(ui.document.activeElement, field);
    assert.equal(writes.length, 0); assert.equal(runs.length, 0);
  }
});

test('selected models with the same truncated display name keep the full distinct route in titles and controls', async context => {
  const prefix = `fixture/${'m'.repeat(503)}`;
  const models = ['a', 'b'].map(suffix => ({ ...model, id: prefix + suffix, name: prefix.slice(0, 256) }));
  const runs = [], ui = await uiHarness({ bootstrap: { ...boot(), models, accountsAvailable: true },
    create: body => { runs.push(body); return { runs: [] }; } });
  context.after(() => ui.closeStream());
  const get = id => ui.elements.get(id);
  await waitFor(() => ui.descendants(get('model-list'), 'input').length === 2);
  for (const input of ui.descendants(get('model-list'), 'input')) { input.checked = true; await input.fire('change'); }
  const titles = ui.descendants(get('selected-models'), 'span').filter(item => item.className === 'selected-name');
  const accounts = ui.descendants(get('selected-models'), 'button').filter(item => item.className === 'account-target-button');
  const ids = models.map(item => item.id);
  assert.deepEqual(titles.map(item => item.title.split('\n').at(-1)), ids);
  for (const controls of [accounts, ui.descendants(get('selected-models'), 'select')]) {
    assert.deepEqual(controls.map(item => item.getAttribute('aria-description')), ids);
  }
  await get('generate').fire('click');
  assert.deepEqual(runs[0].targets.map(item => item.modelId), ids);
});

for (const edge of ["long model", "long effort", "full memory"]) test(`a temporary effort (${edge}) survives saving the prompt without changing saved levels`, async context => {
  const id = edge === "long model" ? `fixture/${"m".repeat(249)}` : model.id;
  const level = edge === "long effort" ? "h".repeat(41) : "high";
  const existing = edge === "full memory" ? Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`old/${index}`, "low"]))
    : edge === "long effort" ? { [id]: "low" } : { "old/model": "low" };
  const manual = { pelican: { ...parameterDefaults("pelican", "animate"), effortByModel: existing }, candy: parameterDefaults("candy") };
  const writes = [], runs = [];
  const ui = await uiHarness({ bootstrap: { ...boot(), models: [{ ...model, id, efforts: ["low", level] }], settings: { revision: 0, manual }, settingsCapabilities: { memory: true } },
    settings: (path, options) => { const { patch } = JSON.parse(options.body); writes.push(patch); return { revision: writes.length, changed: patch }; },
    create: body => { runs.push(body); const runId = randomUUID(); return { runs: [{ id: runId, batchId: runId, model: id, status: "queued", createdAt: new Date().toISOString() }] }; } });
  context.after(() => ui.closeStream()); await select(ui);
  const get = name => ui.elements.get(name), effort = () => ui.descendants(get("selected-models"), "select")[0];
  const warning = () => ui.descendants(get("selected-models"), "span").some(item => item.className === "temporary-effort" && !item.hidden && /仅.*不记忆/.test(item.textContent));
  effort().value = level; await effort().fire("change"); assert.ok(warning());
  const before = new Set(ui.timers.keys()); get("prompt").value = "new boat"; await get("prompt").fire("input");
  ui.runTimer([...ui.timers.keys()].find(key => !before.has(key)));
  await waitFor(() => get("settings-save-status").textContent.includes("已保存"));
  assert.deepEqual(writes, [{ manual: { pelican: { ...manual.pelican, prompt: "new boat" } } }]);
  assert.equal(effort().value, level); assert.ok(warning());
  await get("generate").fire("click"); assert.equal(runs[0].models[0].effort, level);
  await get("candy-tab").fire("click"); await get("current-tab").fire("click");
  assert.equal(effort().value, existing[id] || ""); assert.equal(warning(), false);
});

test("invalid generation timeout is identified and focused without sending a request", async () => {
  let requests = 0; const ui = await uiHarness({ bootstrap: boot(), create: () => { requests++; return { runs: [] }; } });
  await select(ui);
  const timeout = ui.elements.get("generation-timeout"); assert.ok(timeout, "Generation timeout control is missing");
  for (const value of ["", "-1", "0.0005", "2147483.648", "2147484"]) {
    timeout.value = value; await timeout.fire("input"); await ui.elements.get("generate").fire("click");
    assert.equal(timeout.getAttribute("aria-invalid"), "true"); assert.equal(ui.document.activeElement, timeout);
  }
  assert.equal(requests, 0);
});

for (const [id, invalid, corrected, message] of [
  ["max-tokens", "-1", "0", /输出上限/],
  ["generation-timeout", "2147483.648", "600", /生成超时/],
  ["concurrency", "0.5", "2", /并行数/],
  ["repeat-count", "0", "1", /重复次数/],
]) test(`correcting ${id} clears its alert and invalid state without resubmitting`, async context => {
  let requests = 0;
  const ui = await uiHarness({ bootstrap: { ...boot(), experimentsAvailable: true }, create: () => { requests++; } });
  context.after(() => ui.closeStream());
  await select(ui);
  const field = ui.elements.get(id), alert = ui.elements.get("form-error");
  field.value = invalid; await field.fire("input"); await ui.elements.get("generate").fire("click");
  assert.match(alert.textContent, message); assert.equal(ui.document.activeElement, field);
  field.value = corrected; await field.fire("input");
  assert.equal(alert.hidden, true); assert.equal(alert.textContent, "");
  assert.equal(field.getAttribute("aria-invalid"), null); assert.equal(requests, 0);
});

test("fixing an earlier prompt error does not dismiss the newer favorite validation error", async context => {
  const ui = await uiHarness({ bootstrap: boot() }), get = id => ui.elements.get(id);
  context.after(() => ui.closeStream());
  await select(ui);
  get("prompt").value = " "; await get("prompt").fire("input"); await get("generate").fire("click");
  assert.match(get("form-error").textContent, /提示词/);
  get("max-tokens").value = "-1"; await get("max-tokens").fire("input"); await get("favorite-selected").fire("click");
  await get("reset-prompt").fire("click");
  assert.equal(get("prompt").getAttribute("aria-invalid"), null);
  await get("provider").fire("change");
  get("max-tokens").value = ""; await get("max-tokens").fire("input");
  assert.equal(get("max-tokens").getAttribute("aria-invalid"), "true");
  assert.match(get("form-error").textContent, /输出上限/);
  get("max-tokens").value = "0"; await get("max-tokens").fire("input");
  assert.equal(get("form-error").hidden, true);
});

test("switching modes drops inapplicable errors and rechecks repeat totals against the current mode", async context => {
  const ui = await uiHarness({ bootstrap: { ...boot(), experimentsAvailable: true } }), get = id => ui.elements.get(id);
  context.after(() => ui.closeStream());
  await select(ui);
  get("prompt").value = ""; await get("prompt").fire("input"); await get("generate").fire("click");
  await get("fingerprint-tab").fire("click");
  assert.equal(get("form-error").hidden, true); assert.equal(get("prompt").getAttribute("aria-invalid"), null);
  get("repeat-count").value = "0"; await get("repeat-count").fire("input"); await get("generate").fire("click");
  await get("candy-tab").fire("click"); assert.match(get("form-error").textContent, /重复次数/);
  await get("fingerprint-tab").fire("click"); get("repeat-count").value = String(Number.MAX_SAFE_INTEGER); await get("repeat-count").fire("input");
  assert.match(get("form-error").textContent, /精确计算/);
  await get("candy-tab").fire("click");
  assert.equal(get("form-error").hidden, true); assert.equal(get("repeat-count").getAttribute("aria-invalid"), null);
});

test("presets and per-mode drafts clear corrected fields but preserve repeat and request errors", async context => {
  const parameters = parameterDefaults("pelican", "animate");
  const settings = { revision: 0, manual: { pelican: parameters }, presets: [{ id: "a", kind: "pelican", name: "A", parameters }] };
  const ui = await uiHarness({ bootstrap: { ...boot(), settings, experimentsAvailable: true, settingsCapabilities: { presets: true, memory: true } },
    settings: () => ({ settings }), create: () => { throw new Error("fixture request failed"); } });
  context.after(() => ui.closeStream());
  await select(ui);
  const get = id => ui.elements.get(id), apply = () => { get("preset-select").value = "a"; return get("preset-select").fire("change"); };
  const submit = async (id, value) => { get(id).value = value; await get(id).fire("input"); await get("generate").fire("click"); };
  await submit("generation-timeout", "-1"); await get("candy-tab").fire("click");
  assert.equal(get("generation-timeout").getAttribute("aria-invalid"), null); assert.equal(get("form-error").hidden, true);
  await get("current-tab").fire("click"); await submit("max-tokens", "-1"); await apply();
  assert.equal(get("max-tokens").getAttribute("aria-invalid"), null); assert.equal(get("form-error").hidden, true);
  await submit("repeat-count", "0"); await apply();
  assert.match(get("form-error").textContent, /重复次数/); assert.equal(get("repeat-count").getAttribute("aria-invalid"), "true");
  await submit("repeat-count", "1"); assert.match(get("form-error").textContent, /fixture request failed/);
  await apply(); await get("clear-selection").fire("click"); await select(ui);
  get("generation-timeout").value = "0"; await get("generation-timeout").fire("input");
  assert.match(get("form-error").textContent, /fixture request failed/);
});

test("a saved unsupported effort error is dismissed by selecting a supported effort or removing its model", async context => {
  const pelican = { ...parameterDefaults("pelican", "animate"), effortByModel: { [model.id]: "obsolete" } };
  const ui = await uiHarness({ bootstrap: { ...boot(), settings: { revision: 0, manual: { pelican } }, settingsCapabilities: { memory: true } } });
  context.after(() => ui.closeStream());
  await select(ui);
  const get = id => ui.elements.get(id);
  await get("generate").fire("click"); assert.match(get("form-error").textContent, /不支持保存的思考档位/);
  await get("clear-selection").fire("click"); assert.equal(get("form-error").hidden, true);
  await select(ui); await get("generate").fire("click"); assert.match(get("form-error").textContent, /不支持保存的思考档位/);
  const effort = ui.descendants(get("selected-models"), "select")[0];
  effort.value = ""; await effort.fire("change"); assert.equal(get("form-error").hidden, true);
});

test("automatic plan editor restores timeout and saves zero with model parameters", async () => {
  const calls = [], ui = await uiHarness({ bootstrap: boot(), favorites: (path, body) => { calls.push({ path, body }); return boot().favorites; } });
  await select(ui); await ui.elements.get("favorites-tab").fire("click");
  const settings = ui.descendants(ui.elements.get("favorite-candy-grid"), "button").find(button => button.getAttribute("aria-label") === "设置 Fixture 的糖果计划");
  assert.ok(settings); await settings.fire("click");
  const row = ui.descendants(ui.elements.get("drawer-content"), "label").find(label => label.children.some(child => child.textContent === "生成超时 · 秒"));
  const timeout = row && ui.descendants(row, "input")[0];
  assert.ok(timeout, "Plan editor is missing its generation timeout field"); assert.equal(timeout.value, "1200");
  timeout.value = "0"; await timeout.fire("input");
  const save = ui.descendants(ui.elements.get("drawer-footer"), "button").find(button => button.textContent.includes("保存"));
  assert.ok(save); await save.fire("click");
  assert.equal(calls.find(call => call.path === "api/schedules/save")?.body.parameters.timeoutMs, 0);
});
