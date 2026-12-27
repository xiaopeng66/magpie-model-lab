import test from "node:test";
import assert from "node:assert/strict";
import { uiHarness, confirmClick } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";
import { parameterDefaults } from "../lib/test-parameters.mjs";

async function retentionDrawer(context, { preview, save, read } = {}) {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(kind => [kind, parameterDefaults(kind, "test")])), retention: { days: 30 }, progressNotice: { enabled: true }, presets: [] };
  const previews = [], saves = [], reads = [];
  const ui = await uiHarness({ search: "?view=history", bootstrap: { models: [], runs: [], defaultPrompt: "test", settings: state, settingsCapabilities: { memory: true, retention: true } },
    retention: async (_path, options) => {
      previews.push(JSON.parse(options.body).days);
      await preview?.(previews.length);
      return { candidateCount: 2, previewToken: `preview-${previews.length}` };
    }, settings: async (_path, options) => {
      if (!options.body) { reads.push(state.revision); await read?.(reads.length); return { settings: state }; }
      const body = JSON.parse(options.body); saves.push(body);
      await save?.(saves.length);
      state.retention = body.patch.retention;
      return { revision: ++state.revision, changed: { retention: state.retention } };
    } });
  context.after(() => ui.closeStream());
  const opener = ui.elements.get("history-retention");
  await waitFor(() => !opener.disabled && !ui.elements.get("history-panel").hidden);
  const open = async () => {
    await opener.fire("click");
    const fields = ui.descendants(ui.elements.get("drawer-content"));
    const find = label => fields.find(field => field.getAttribute("aria-label") === label || field.tagName === "BUTTON" && field.textContent === label);
    const select = find("保留策略"), custom = find("自定义保留天数");
    return { select, custom, preview: find("预览影响"), save: find("保存保留策略"), status: fields.find(field => field.id === "phase-retention-status"),
      async choose(value) { select.value = value; await select.fire("change"); },
      async enter(value) { custom.value = value; await custom.fire("input"); } };
  };
  return { ui, state, open, previews, saves, reads, ...await open() };
}

async function changeRemotePolicy(panel, days) {
  panel.state.retention.days = days;
  panel.ui.event("settings_changed", { revision: ++panel.state.revision });
  await waitFor(() => panel.ui.elements.get("retention-note").textContent === (days === null ? "永久保留" : `保留 ${days} 天`));
}

async function unconfirmedShortening(context) {
  const panel = await retentionDrawer(context, {
    save() { throw new TypeError("响应丢失"); },
    read(count) { if (count === 1) throw new TypeError("暂时离线"); },
  });
  await panel.choose("7"); await panel.preview.fire("click");
  await (await confirmClick(panel.ui, panel.save)).completion;
  assert.deepEqual(panel.reads, [0]);
  assert.equal(panel.ui.elements.get("settings-retry").hidden, false);
  panel.state.retention.days = 7; panel.state.revision++;
  return panel;
}

test("retention drawer follows remote custom days and permanent retention before any local edit", async context => {
  const panel = await retentionDrawer(context);
  await changeRemotePolicy(panel, 42);
  assert.equal(panel.select.value, "custom"); assert.equal(panel.custom.value, "42");
  assert.ok(panel.custom.getClientRects().length);
  await panel.preview.fire("click"); panel.save.focus();
  await changeRemotePolicy(panel, null);
  assert.equal(panel.select.value, "permanent"); assert.equal(panel.custom.getClientRects().length, 0);
  assert.equal(panel.save.disabled, true); assert.ok(panel.ui.document.activeElement === panel.preview);
  await panel.preview.fire("click");
  assert.deepEqual(panel.previews, [42, null]); assert.equal(panel.saves.length, 0);
});

test("retention drawer releases the submitted draft after explicit retry confirms a lost reply", async context => {
  const panel = await unconfirmedShortening(context);
  await panel.ui.elements.get("drawer-close").fire("click");
  await panel.ui.elements.get("settings-retry").fire("click");
  assert.deepEqual(panel.reads, [0, 1]); assert.equal(panel.saves.length, 1);
  assert.equal(panel.ui.elements.get("settings-retry").hidden, true);
  await changeRemotePolicy(panel, 90);
  assert.equal((await panel.open()).select.value, "90");
});

test("retention drawer keeps a newer draft when retry confirms an older submission", async context => {
  const panel = await unconfirmedShortening(context);
  await panel.choose("custom"); await panel.enter("19");
  await panel.ui.elements.get("drawer-close").fire("click");
  await panel.ui.elements.get("settings-retry").fire("click");
  assert.deepEqual(panel.reads, [0, 1]); assert.equal(panel.saves.length, 1);
  const reopened = await panel.open();
  await changeRemotePolicy(panel, 90);
  assert.equal(reopened.select.value, "custom"); assert.equal(reopened.custom.value, "19");
  await reopened.preview.fire("click"); assert.deepEqual(panel.previews, [7, 19]);
});

test("retention recovery moves focus to a visible drawer control when retry disappears", async context => {
  const panel = await unconfirmedShortening(context), { ui } = panel;
  await ui.elements.get("drawer-close").fire("click");
  await ui.elements.get("local-settings").fire("click");
  const retry = ui.descendants(ui.elements.get("drawer-content"), "button").find(control => control.textContent === "重试保存");
  assert.ok(retry.getClientRects().length); retry.focus(); await retry.fire("click");
  assert.equal(retry.getClientRects().length, 0); assert.equal(panel.saves.length, 1);
  const focused = ui.document.activeElement;
  assert.ok(ui.elements.get("favorite-drawer").contains(focused) && focused.getClientRects().length && !focused.disabled);
});

test("retention preview after a rejected shortening reloads the revision without resending the save", async context => {
  const panel = await retentionDrawer(context, { save(count) { if (count === 1) throw Object.assign(new Error("保护已变化，请重新预览"), { status: 409 }); } });
  await panel.choose("7"); await panel.preview.fire("click"); panel.save.focus();
  await (await confirmClick(panel.ui, panel.save)).completion;
  assert.match(panel.status.textContent, /请重新预览/);
  assert.equal(panel.save.disabled, true);
  panel.state.revision = 3;
  await panel.preview.fire("click");
  assert.deepEqual(panel.reads, [3]); assert.deepEqual(panel.previews, [7, 7]); assert.equal(panel.saves.length, 1);
  assert.ok(panel.ui.document.activeElement === panel.preview);
  panel.save.focus(); await (await confirmClick(panel.ui, panel.save)).completion;
  assert.equal(panel.saves[1].expectedRevision, 3); assert.equal(panel.saves[1].previewToken, "preview-2");
  assert.match(panel.status.textContent, /保留策略已保存/); assert.ok(panel.ui.document.activeElement === panel.preview);
});

test("retention preview rejects an old confirmation after another page shortens the policy", async context => {
  const panel = await retentionDrawer(context);
  await panel.choose("7"); await panel.preview.fire("click"); panel.save.focus();
  const pending = panel.save.fire("click");
  assert.equal(panel.ui.elements.get("confirm-dialog").open, true);
  panel.state.revision++; panel.state.retention.days = 1;
  panel.ui.event("settings_changed", { revision: panel.state.revision });
  await waitFor(() => panel.ui.elements.get("retention-note").textContent === "保留 1 天");
  await panel.ui.elements.get("confirm-accept").fire("click"); await pending;
  assert.equal(panel.saves.length, 0); assert.equal(panel.save.disabled, true);
  assert.match(panel.status.textContent, /重新预览/); assert.ok(panel.ui.document.activeElement === panel.preview);
  await panel.preview.fire("click"); await panel.save.fire("click");
  assert.equal(panel.saves.length, 1); assert.equal(panel.saves[0].previewToken, undefined);
});

test("retention preview clears invalid feedback on edit and discards the old proof even when refresh fails", async context => {
  let rejectPreview;
  const panel = await retentionDrawer(context, { preview(count) { if (count === 2) return new Promise((_resolve, reject) => { rejectPreview = reject; }); } });
  await panel.choose("custom"); await panel.enter("0"); panel.preview.focus(); await panel.preview.fire("click");
  assert.equal(panel.custom.getAttribute("aria-invalid"), "true"); assert.ok(panel.ui.document.activeElement === panel.custom);
  await panel.enter("2"); assert.notEqual(panel.custom.getAttribute("aria-invalid"), "true");
  panel.preview.focus(); await panel.preview.fire("click"); assert.equal(panel.save.disabled, false);
  const pending = panel.preview.fire("click"); await waitFor(() => rejectPreview);
  const disabled = panel.save.disabled; panel.select.focus(); rejectPreview(new Error("暂时无法预览")); await pending;
  assert.equal(disabled, true); assert.equal(panel.save.disabled, true); assert.equal(panel.saves.length, 0);
  assert.notEqual(panel.custom.getAttribute("aria-invalid"), "true"); assert.equal(panel.status.textContent, "暂时无法预览");
  assert.ok(panel.ui.document.activeElement === panel.select);
});

test("retention preview ignores a late response even after the value changes back", async context => {
  let complete;
  const panel = await retentionDrawer(context, { preview() { return new Promise(resolve => { complete = resolve; }); } });
  await panel.choose("7"); const pending = panel.preview.fire("click"); await waitFor(() => complete);
  await panel.choose("30"); await panel.choose("7"); complete(); await pending;
  assert.equal(panel.save.disabled, true); assert.match(panel.status.textContent, /请预览/);
});

test("retention save feedback belongs to the submitted draft, not a new selection or reopened drawer", async context => {
  let complete;
  const panel = await retentionDrawer(context, { save() { return new Promise(resolve => { complete = resolve; }); } });
  await panel.choose("90"); await panel.preview.fire("click"); panel.save.focus();
  const pending = panel.save.fire("click"); await waitFor(() => complete);
  panel.select.focus(); await panel.choose("permanent"); complete(); await pending;
  assert.match(panel.status.textContent, /请预览/); assert.ok(panel.ui.document.activeElement === panel.select);
  assert.equal(panel.ui.elements.get("retention-note").textContent, "保留 90 天");
  await panel.ui.elements.get("drawer-close").fire("click");
  const reopened = await panel.open(); assert.equal(reopened.select.value, "permanent");
  complete = undefined; await reopened.preview.fire("click");
  const second = reopened.save.fire("click"); await waitFor(() => complete);
  await panel.ui.elements.get("drawer-close").fire("click"); complete(); await second;
  panel.state.revision++; panel.state.retention.days = 7;
  panel.ui.event("settings_changed", { revision: panel.state.revision });
  await waitFor(() => panel.ui.elements.get("retention-note").textContent === "保留 7 天");
  assert.equal((await panel.open()).select.value, "7");
});

test("permanent and paused policies are displayed without falling back to seven days", async () => {
  for (const paused of [false, true]) {
    const ui = await uiHarness({ bootstrap: { version: "retention-fixture", models: [], runs: [], defaultPrompt: "test", retentionDays: null, cleanupPaused: paused } });
    await waitFor(() => ui.elements.get("version").textContent === "retention-fixture");
    assert.equal(ui.elements.get("retention-note").textContent, paused ? "清理已暂停" : "永久保留");
  }
});
test("retention drawer previews shortening and saves only after explicit confirmation", async () => {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(k => [k, parameterDefaults(k, "test")])), retention: { days: 30 }, progressNotice: { enabled: true }, presets: [] };
  const calls = []; const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: "test", settings: state, settingsCapabilities: { memory: true, retention: true } }, retention: async (_path, options) => { calls.push(["preview", JSON.parse(options.body)]); return { days: 7, candidateCount: 2, skippedActive: 1, skippedProtected: 1, estimatedMetadataBytes: 100, measuredFileBytes: 500, previewToken: "fixture-token" }; }, settings: async (_path, options) => { const body = JSON.parse(options.body); calls.push(["save", body]); state.revision++; state.retention = body.patch.retention; return { revision: state.revision, changed: { retention: state.retention } }; } });
  await waitFor(() => !ui.elements.get("history-retention").disabled); await ui.elements.get("history-retention").fire("click");
  const controls = () => ui.descendants(ui.elements.get("drawer-content"));
  const days = controls().find(e => e.getAttribute("aria-label") === "保留策略"); days.value = "7"; await days.fire("change");
  await controls().find(e => e.textContent === "预览影响").fire("click"); assert.equal(calls.length, 1);
  const save = controls().find(e => e.textContent === "保存保留策略"); const { completion } = await confirmClick(ui, save); await completion;
  assert.equal(calls[1][1].previewToken, "fixture-token"); assert.equal(calls[1][1].patch.retention.days, 7);
});
