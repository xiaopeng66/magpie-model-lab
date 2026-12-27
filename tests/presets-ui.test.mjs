import test from "node:test";
import assert from "node:assert/strict";
import { createSettingsUI } from "../ui/settings.mjs";
import { parameterDefaults } from "../lib/test-parameters.mjs";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";

const pendingPreset = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const presetState = () => ({ revision: 0,
  manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(kind => [kind, parameterDefaults(kind, "animate")])),
  retention: { days: 7 }, progressNotice: { enabled: true },
  presets: [111, 222].map((maxTokens, index) => ({ id: ["a", "b"][index], name: ["A", "B"][index], kind: "pelican", parameters: { ...parameterDefaults("pelican", "animate"), maxTokens } })) });
test('client presets are opt-in, versioned, and do not switch the current client until applied', async context => {
  const state = presetState(), writes = [];
  state.presets[1].parameters.clientMode = 'standard';
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'animate', requestPlanVersion: 1, settings: state,
    settingsCapabilities: { memory: true, presets: true, clientPresets: true } },
    settings: async (path, options) => {
      assert.match(path, /\?parameterVersion=2$/);
      if (!options.body) return { settings: structuredClone(state) };
      const { patch } = JSON.parse(options.body);
      writes.push(patch); state.revision++;
      if (patch.manual) { Object.assign(state.manual, patch.manual); return { revision: state.revision, changed: patch }; }
      const preset = { ...patch.presetUpsert, id: 'new' };
      state.presets.push(preset);
      return { revision: state.revision, changed: {}, preset };
    } });
  context.after(() => ui.closeStream());
  const get = name => ui.elements.get(name);
  const edit = async (name, value) => { get(name).value = value; await get(name).fire('change'); };
  await waitFor(() => !get('manage-presets').hidden);
  await edit('client-environment', 'codex');
  await edit('preset-select', 'a');
  assert.equal(get('client-environment').value, 'codex');
  await edit('preset-select', 'b');
  assert.equal(get('client-environment').value, 'standard');
  await get('manage-presets').fire('click');
  const field = label => ui.descendants(get('drawer-content')).find(item => item.getAttribute('aria-label') === label);
  const save = field('保存客户端环境');
  assert.ok(save);
  assert.equal(save.checked, false);
  save.checked = true; await save.fire('change');
  field('方案客户端环境').value = 'claude'; await field('方案客户端环境').fire('change');
  field('方案名称').value = 'C'; await field('方案名称').fire('input');
  await ui.descendants(get('drawer-footer'), 'button').find(item => item.textContent === '保存为新方案').fire('click');
  assert.deepEqual(writes.filter(patch => patch.presetUpsert).map(patch => patch.presetUpsert.parameters.clientMode), ['claude'],
    ui.descendants(get('drawer-content')).find(item => item.id === 'phase-preset-status').textContent);
  assert.equal(get('client-environment').value, 'standard');
  assert.equal(state.manual.pelican.clientMode, undefined);
});
async function presetApplication(t) {
  const state = presetState(), reads = [], writes = [];
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: "animate", candyAvailable: true, settings: state, settingsCapabilities: { memory: true, presets: true } },
    settings: async (path, options) => {
      if (!options.body) { const read = pendingPreset(); reads.push(read); return read.promise; }
      assert.equal(path, "api/settings/save");
      const { patch } = JSON.parse(options.body); writes.push(patch); state.revision++;
      if (patch.manual) Object.assign(state.manual, patch.manual);
      return { revision: state.revision, changed: patch };
    } });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get("manage-presets").hidden);
  return { ui, reads, writes, state,
    choose(id) { ui.elements.get("preset-select").value = id; return ui.elements.get("preset-select").fire("change"); },
    release(index) { reads[index].resolve({ settings: structuredClone(state) }); },
    async saveDraft() {
      const timer = [...ui.timers].find(([, callback]) => callback.name === "pump");
      assert.ok(timer, "An edited draft must schedule its normal save"); ui.runTimer(timer[0]);
      await waitFor(() => writes.length && ui.elements.get("settings-save-status").textContent === "参数已保存到本地");
      return writes.at(-1).manual.pelican.maxTokens;
    },
  };
}

test("the main preset selector keeps the latest selection when older reads finish last", async t => {
  const f = await presetApplication(t), first = f.choose("a"); await waitFor(() => f.reads.length === 1);
  const second = f.choose("b"); await waitFor(() => f.reads.length === 2);
  f.release(1); await second; assert.equal(f.ui.elements.get("max-tokens").value, "222");
  f.release(0); await first;
  assert.equal(f.ui.elements.get("preset-select").value, "b");
  assert.equal(f.ui.elements.get("max-tokens").value, "222");
  assert.equal(await f.saveDraft(), 222);
});

for (const older of ["success", "failure"]) test(`a newer preset failure is not replaced or cleared by an older ${older}`, async t => {
  const f = await presetApplication(t), initial = f.ui.elements.get("max-tokens").value;
  const first = f.choose("a"); await waitFor(() => f.reads.length === 1);
  const second = f.choose("b"); await waitFor(() => f.reads.length === 2);
  f.reads[1].reject(new Error("Latest B read failed")); await second;
  assert.equal(f.ui.elements.get("form-error").textContent, "Latest B read failed");
  if (older === "success") f.release(0); else f.reads[0].reject(new Error("Obsolete A read failed"));
  await first;
  assert.equal(f.ui.elements.get("max-tokens").value, initial);
  assert.equal(f.ui.elements.get("form-error").textContent, "Latest B read failed");
});

test("an obsolete preset failure cannot replace the latest successful selection", async t => {
  const f = await presetApplication(t), first = f.choose("a"); await waitFor(() => f.reads.length === 1);
  const second = f.choose("b"); await waitFor(() => f.reads.length === 2);
  f.release(1); await second; f.reads[0].reject(new Error("Obsolete A read failed")); await first;
  assert.equal(f.ui.elements.get("max-tokens").value, "222");
  assert.equal(f.ui.elements.get("form-error").hidden, true);
});

for (const roundTrip of [false, true]) test(`a pending preset cannot overwrite a newer input${roundTrip ? " after leaving and returning to its mode" : ""}`, async t => {
  const f = await presetApplication(t), loading = f.choose("a"); await waitFor(() => f.reads.length === 1);
  if (roundTrip) { await f.ui.elements.get("candy-tab").fire("click"); await f.ui.elements.get("current-tab").fire("click"); }
  f.ui.elements.get("max-tokens").value = "333"; await f.ui.elements.get("max-tokens").fire("input");
  f.release(0); await loading;
  assert.equal(f.ui.elements.get("max-tokens").value, "333");
  assert.equal(await f.saveDraft(), 333);
  assert.equal(f.ui.elements.get("form-error").hidden, true);
});

for (const older of ["success", "failure"]) test(`clearing the preset selector cancels a pending ${older} without changing current fields`, async t => {
  const f = await presetApplication(t), initial = f.ui.elements.get("max-tokens").value;
  const loading = f.choose("a"); await waitFor(() => f.reads.length === 1); await f.choose("");
  if (older === "success") f.release(0); else f.reads[0].reject(new Error("Cleared A read failed"));
  await loading;
  assert.equal(f.ui.elements.get("preset-select").value, "");
  assert.equal(f.ui.elements.get("max-tokens").value, initial);
  assert.equal(f.ui.elements.get("form-error").hidden, true);
  assert.equal(f.writes.length, 0);
});

test("a direct preset load respects caller cancellation and later mode changes without stale errors", async () => {
  for (const cancel of ["caller", "mode", "dispose"]) {
    const pending = pendingPreset(), state = presetState(); let fields, current = true;
    const ui = createSettingsUI({ api: () => pending.promise, readFields: () => fields, writeFields: value => { fields = value; } });
    ui.load(state, { memory: true, presets: true });
    const loading = ui.loadPreset("a", { isCurrent: () => current });
    if (cancel === "caller") current = false;
    if (cancel === "mode") { ui.switchKind("candy"); ui.switchKind("pelican"); }
    if (cancel === "dispose") ui.dispose();
    pending.resolve({ settings: state });
    assert.equal(await loading, null);
    assert.equal(fields.maxTokens, 64000); ui.dispose();
  }
});

test("an edit made after a completed preset load is saved normally", async t => {
  const f = await presetApplication(t), loading = f.choose("a"); await waitFor(() => f.reads.length === 1);
  f.release(0); await loading; assert.equal(f.ui.elements.get("max-tokens").value, "111");
  f.ui.elements.get("max-tokens").value = "333"; await f.ui.elements.get("max-tokens").fire("input");
  assert.equal(await f.saveDraft(), 333);
});

test("a pending preset read cannot apply a snapshot older than an acknowledged settings save", async () => {
  const state = presetState(), stale = structuredClone(state), reads = [];
  let fields;
  const ui = createSettingsUI({ readFields: () => fields, writeFields: value => { fields = value; },
    timers: { setTimeout: () => 0, clearTimeout: () => {} }, api: async (path, options) => {
      if (!options.body) { const read = pendingPreset(); reads.push(read); return read.promise; }
      assert.equal(path, "api/settings/save");
      const { patch } = JSON.parse(options.body); state.revision++;
      state.presets[0] = patch.presetUpsert;
      return { revision: state.revision, changed: {}, preset: state.presets[0] };
    } });
  ui.load(state, { memory: true, presets: true });
  const loading = ui.loadPreset("a"); await waitFor(() => reads.length === 1);
  const result = await ui.savePatch({ presetUpsert: { ...state.presets[0], parameters: { ...state.presets[0].parameters, maxTokens: 222 } } });
  assert.equal(result.state, "saved"); assert.equal(ui.snapshot().revision, 1);
  reads[0].resolve({ settings: stale });
  assert.equal(await loading, null); assert.equal(fields.maxTokens, 64000);
  assert.equal(ui.snapshot().presets[0].parameters.maxTokens, 222);
  const current = ui.loadPreset("a"); await waitFor(() => reads.length === 2); reads[1].resolve({ settings: structuredClone(state) });
  assert.equal((await current).maxTokens, 222); assert.equal(fields.maxTokens, 222);
  ui.dispose();
});

test("the preset manager does not announce an application cancelled by a newer settings refresh", async t => {
  const f = await presetApplication(t), opening = f.ui.elements.get("manage-presets").fire("click");
  await waitFor(() => f.reads.length === 1); f.release(0); await opening;
  const controls = () => f.ui.descendants(f.ui.elements.get("drawer-content"));
  const pick = controls().find(control => control.getAttribute("aria-label") === "选择方案");
  pick.value = "a"; const choosing = pick.fire("change"); await waitFor(() => f.reads.length === 2); f.release(1); await choosing;
  const applying = controls().find(control => control.tagName === "BUTTON" && control.textContent === "应用到测试").fire("click");
  await waitFor(() => f.reads.length === 3);
  f.ui.event("settings_changed", { revision: 1 }); await waitFor(() => f.reads.length === 4);
  f.release(3); f.release(2); await applying;
  assert.equal(f.ui.elements.get("max-tokens").value, "64000");
  assert.equal(controls().find(control => control.id === "phase-preset-status").textContent.includes("已应用"), false);
});

test("loading a preset copies its parameters; deleting the source cannot mutate current or captured parameters", async () => {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(k => [k, parameterDefaults(k, "animate")])), presets: [{ id: "preset", kind: "candy", name: "Long", parameters: { maxTokens: 0, timeoutMs: 1800000, concurrency: 1 } }] };
  let fields; const ui = createSettingsUI({ api: async () => ({ settings: state }), readFields: () => fields, writeFields: value => { fields = value; } });
  ui.load(state, { memory: true, presets: true }); ui.switchKind("candy"); await ui.loadPreset("preset"); const captured = ui.capture("candy");
  state.presets[0].parameters.timeoutMs = 0; state.presets = []; assert.equal(fields.timeoutMs, 1800000); assert.equal(captured.timeoutMs, 1800000);
  await assert.rejects(() => ui.loadPreset("preset")); assert.equal(fields.timeoutMs, 1800000); ui.dispose();
});
test("a lost preset creation reply is reconciled to the committed ID without a second create", async () => {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(k => [k, parameterDefaults(k, "animate")])), presets: [] }; let fields, writes = 0;
  const ui = createSettingsUI({ api: async (path, options) => {
    if (path === "api/settings") return { settings: state };
    writes++; const value = JSON.parse(options.body).patch.presetUpsert; state.revision = 1; state.presets.push({ ...value, id: "committed-id" }); throw new Error("reply lost");
  }, readFields: () => fields, writeFields: value => { fields = value; } });
  ui.load(state, { memory: true, presets: true });
  const result = await ui.savePatch({ presetUpsert: { name: "Long", kind: "candy", parameters: { maxTokens: 0, timeoutMs: 1800000, concurrency: 1 } } });
  assert.equal(result.state, "saved"); assert.equal(ui.snapshot().presets[0].id, "committed-id"); assert.equal(writes, 1); ui.dispose();
});
test("retry retains an unknown preset command and reconciles its late commit without creating again", async () => {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(k => [k, parameterDefaults(k, "animate")])), presets: [] }; let fields, writes = 0, offline = true, submitted;
  const ui = createSettingsUI({ api: async (path, options) => {
    if (path === "api/settings") { if (offline) throw new Error("offline"); return { settings: state }; }
    writes++; submitted = JSON.parse(options.body).patch.presetUpsert; throw new Error("reply lost");
  }, readFields: () => fields, writeFields: value => { fields = value; } });
  ui.load(state, { memory: true, presets: true });
  assert.equal((await ui.savePatch({ presetUpsert: { name: "Late", kind: "candy", parameters: { maxTokens: 0, timeoutMs: 0, concurrency: 1 } } })).state, "failed");
  state.revision = 1; state.presets.push({ ...submitted, id: "late-id" }); offline = false;
  assert.equal((await ui.retry()).state, "saved"); assert.equal(ui.snapshot().presets[0].id, "late-id"); assert.equal(writes, 1); ui.dispose();
});
test("a known preset rejection keeps its error and allows a corrected command", async () => {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(k => [k, parameterDefaults(k, "animate")])), presets: [] }; let fields, writes = 0;
  const ui = createSettingsUI({ api: async (path, options) => {
    if (path === "api/settings") return { settings: state };
    const value = JSON.parse(options.body).patch.presetUpsert; writes++;
    if (!value.name.trim()) throw Object.assign(new Error("name required"), { status: 400 });
    state.revision++; const preset = { ...value, id: "fixed" }; state.presets.push(preset); return { revision: state.revision, changed: {}, preset };
  }, readFields: () => fields, writeFields: value => { fields = value; } });
  ui.load(state, { memory: true, presets: true });
  assert.equal((await ui.savePatch({ presetUpsert: { name: " ", kind: "candy", parameters: {} } })).state, "failed");
  const result = await ui.savePatch({ presetUpsert: { name: "Fixed", kind: "candy", parameters: {} } });
  assert.equal(result.state, "saved"); assert.equal(writes, 2); ui.dispose();
});
test("preset management uses the existing drawer and sends a parameter snapshot without selected accounts", async () => {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(k => [k, parameterDefaults(k, "animate")])), retention: { days: 7 }, progressNotice: { enabled: true }, presets: [] }; let saved;
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: "animate", settings: state, settingsCapabilities: { memory: true, presets: true } }, settings: async (path, options) => {
    if (!options.body) return { settings: state };
    const body = JSON.parse(options.body); if (body.patch.presetUpsert) { saved = body.patch.presetUpsert; state.presets.push({ ...saved, id: "new-preset" }); }
    return { revision: ++state.revision, changed: { presetCatalog: state.presets }, preset: state.presets[0] };
  } });
  await waitFor(() => !ui.elements.get("manage-presets").hidden); await ui.elements.get("manage-presets").fire("click");
  const controls = ui.descendants(ui.elements.get("drawer-content")), name = controls.find(e => e.getAttribute("aria-label") === "方案名称"); name.value = "Animation"; await name.fire("input");
  const requestApi = controls.find(e => e.getAttribute("aria-label") === "方案请求接口");
  assert.ok(requestApi.children.some(option => option.value === 'gemini'), 'saved parameter presets must expose the Gemini protocol'); requestApi.value = "gemini"; await requestApi.fire("change");
  await ui.descendants(ui.elements.get("drawer-footer"), "button").find(e => e.textContent === "保存为新方案").fire("click"); assert.equal(saved.kind, "pelican"); assert.equal(saved.parameters.timeoutMs, 600000); assert.equal(saved.parameters.prompt, "animate"); assert.equal(Object.hasOwn(saved, "models"), false); assert.equal(Object.hasOwn(saved.parameters, "account"), false);
  assert.equal(saved.parameters.api, "gemini");
});

test('deleting a preset keeps the result keyboard-accessible when delete becomes unavailable', async context => {
  const state = presetState();
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'animate', settings: state, settingsCapabilities: { memory: true, presets: true } },
    settings: async (_path, options) => {
      if (!options.body) return { settings: state };
      assert.deepEqual(JSON.parse(options.body).patch, { presetDelete: { id: 'a' } });
      return { revision: 1, changed: {} };
    } });
  context.after(() => ui.closeStream());
  const opener = ui.elements.get('manage-presets');
  await waitFor(() => !opener.hidden); await opener.fire('click');
  const controls = ui.descendants(ui.elements.get('drawer-content'));
  const pick = controls.find(control => control.getAttribute('aria-label') === '选择方案');
  pick.value = 'a'; await pick.fire('change');
  const remove = controls.find(control => control.tagName === 'BUTTON' && control.textContent === '删除方案');
  remove.focus(); const pending = remove.fire('click');
  await waitFor(() => ui.elements.get('confirm-dialog').open);
  await ui.elements.get('confirm-accept').fire('click'); await pending;
  assert.equal(remove.disabled, true);
  assert.match(ui.document.activeElement.textContent, /方案已删除/);
  assert.ok(ui.elements.get('drawer-content').contains(ui.document.activeElement));
  await ui.elements.get('favorite-drawer').fire('keydown', { key: 'Escape' });
  assert.ok(ui.document.activeElement === opener);
});

test('preset deletion rechecks the displayed version after confirmation instead of deleting a remote edit', async context => {
  const state = presetState(); let writes = 0;
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'animate', settings: state, settingsCapabilities: { memory: true, presets: true } },
    settings: async (_path, options) => {
      if (!options.body) return { settings: state };
      writes++; return { revision: ++state.revision, changed: {} };
    } });
  context.after(() => ui.closeStream());
  const opener = ui.elements.get('manage-presets');
  await waitFor(() => !opener.hidden); await opener.fire('click');
  const content = ui.elements.get('drawer-content'), controls = ui.descendants(content);
  const pick = controls.find(control => control.getAttribute('aria-label') === '选择方案');
  pick.value = 'a'; await pick.fire('change');
  const remove = controls.find(control => control.tagName === 'BUTTON' && control.textContent === '删除方案');
  const pending = remove.fire('click'); await waitFor(() => ui.elements.get('confirm-dialog').open);
  state.presets.find(preset => preset.id === 'a').name = '另一个窗口刚刚改名'; state.revision++;
  await ui.elements.get('confirm-accept').fire('click'); await pending;
  assert.equal(writes, 0); assert.match(content.textContent, /其他页面修改或删除/);
  assert.equal(pick.value, 'a');
});

test('adding the last effort model and removing its row both leave a usable focus target', async context => {
  const state = presetState();
  const ui = await uiHarness({ bootstrap: { models: [{ id: 'fixture/one', name: 'One', provider: 'fixture', efforts: ['low'] }], runs: [], defaultPrompt: 'animate', settings: state,
    settingsCapabilities: { memory: true, presets: true } }, settings: async () => ({ settings: state }) });
  context.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get('manage-presets').hidden); await ui.elements.get('manage-presets').fire('click');
  const buttons = () => ui.descendants(ui.elements.get('drawer-content'), 'button');
  const add = buttons().find(control => control.textContent === '添加模型思考档位');
  add.focus(); await add.fire('click');
  assert.equal(add.disabled, true);
  assert.equal(ui.document.activeElement.getAttribute('aria-label'), '方案档位模型');
  const remove = buttons().find(control => control.textContent === '移除此档位');
  remove.focus(); await remove.fire('click');
  assert.equal(add.disabled, false);
  assert.ok(ui.document.activeElement === add);
});

for (const action of ['new', 'switch', 'delete']) for (const cancel of ['button', 'Escape'])
  test(`canceling preset ${action} with ${cancel} retains the draft and restores trigger focus`, async t => {
    const state = { revision: 0, manual: Object.fromEntries(['pelican', 'candy', 'fingerprint'].map(kind => [kind, parameterDefaults(kind, 'animate')])),
      retention: { days: 7 }, progressNotice: { enabled: true }, presets: ['one', 'two'].map(id => ({ id, name: id, kind: 'pelican', parameters: parameterDefaults('pelican', 'animate') })) };
    let writes = 0;
    const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'animate', settings: state, settingsCapabilities: { memory: true, presets: true } },
      settings: async (_path, options) => { if (options.body) writes++; return { settings: state }; } });
    t.after(() => ui.closeStream());
    await waitFor(() => !ui.elements.get('manage-presets').hidden); await ui.elements.get('manage-presets').fire('click');
    const controls = ui.descendants(ui.elements.get('drawer-content'));
    const pick = controls.find(control => control.getAttribute('aria-label') === '选择方案');
    const name = controls.find(control => control.getAttribute('aria-label') === '方案名称');
    pick.value = 'one'; await pick.fire('change'); name.value = '尚未保存的草稿'; await name.fire('input');
    const control = action === 'switch' ? pick : controls.find(control => control.tagName === 'BUTTON' && control.textContent === (action === 'new' ? '新建方案' : '删除方案'));
    control.focus(); if (action === 'switch') pick.value = 'two';
    const completion = control.fire(action === 'switch' ? 'change' : 'click');
    await waitFor(() => ui.elements.get('confirm-dialog').open);
    await ui.elements.get(cancel === 'button' ? 'confirm-cancel' : 'confirm-dialog').fire(cancel === 'button' ? 'click' : 'cancel');
    await completion;
    assert.equal(control.disabled, false); assert.equal(ui.elements.get('favorite-drawer').hidden, false);
    assert.equal(name.value, '尚未保存的草稿'); assert.equal(pick.value, 'one'); assert.equal(writes, 0);
    assert.ok(ui.document.activeElement === control, 'The confirmation must return focus to its enabled trigger');
  });
