import test from "node:test";
import assert from "node:assert/strict";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";

test('empty annotations hide the editor and inactive filter without hiding protection, drafts or existing notes', async () => {
  const record = { id: 'single', batchId: 'batch', kind: 'candy', status: 'completed', model: 'fixture/one', createdAt: '2026-11-22T00:00:00Z' };
  const ui = await uiHarness({ bootstrap: { models: [], runs: [record], defaultPrompt: 'test', notesAvailable: true, annotationsAvailable: true },
    search: '?view=candy', detail: () => record, annotations: () => ({ runId: record.id, revision: 3, runRevision: 3, annotation: null }) });
  const drawer = ui.elements.get('drawer-content');
  const open = await waitFor(() => ui.elements.get('candy-results').querySelector('.detail-button'));
  await open.fire('click');
  const editor = drawer.querySelector('.run-notes');
  assert.equal(editor.hidden, true);
  const add = drawer.querySelector('.add-run-note');
  assert.ok(add);
  assert.equal(add.hidden, false);
  await add.fire('click');
  assert.equal(editor.hidden, false);
  assert.equal(add.hidden, true);
  assert.equal(ui.document.activeElement, editor.querySelector('textarea'));
  assert.equal(ui.elements.get('drawer-tools').querySelector('.record-protect').hidden, false);
  await ui.elements.get('drawer-close').fire('click');
  await ui.elements.get('history-tools').fire('click');
  const filter = () => ui.descendants(drawer, 'input').find(item => item.getAttribute('aria-label') === '备注包含文字');
  assert.equal(filter().parentElement.hidden, true);
  await ui.elements.get('drawer-close').fire('click');
  ui.event('annotation', { runId: record.id, revision: 2, runRevision: 2, annotation: { note: '旧备注' } });
  await new Promise(resolve => setTimeout(resolve, 10));
  await ui.elements.get('history-tools').fire('click');
  assert.equal(filter().parentElement.hidden, false);
  await ui.elements.get('drawer-close').fire('click');
  await open.fire('click');
  const root = drawer.querySelector('.run-notes'), note = root.querySelector('textarea');
  assert.equal(note.value, '旧备注');
  note.value = ''; await note.fire('input'); assert.equal(root.hidden, false);
  await root.querySelector('.primary').fire('click'); assert.equal(root.hidden, true);
});

test("local annotation events merge by run ID; a higher revision on another run does not hide valid details", async () => {
  const records = ["a", "b"].map(id => ({ id, batchId: "batch", kind: "candy", status: "completed", model: "fixture/one", createdAt: "2026-11-22T00:00:00Z", content: "21" }));
  const ui = await uiHarness({ bootstrap: { models: [], runs: records, defaultPrompt: "test", annotationsAvailable: true, annotations: { revision: 0, scopeRunIds: ["a", "b"], byRunId: {} } }, detail: id => ({ ...records.find(r => r.id === id), annotation: { runId: id, revision: id === "b" ? 7 : 0, annotation: id === "b" ? { protected: true } : null } }), search: "?view=candy" });
  await waitFor(() => ui.elements.get("candy-panel").hidden === false);
  ui.event("annotation", { runId: "a", revision: 8, annotation: { protected: true } }); await new Promise(resolve => setTimeout(resolve, 10));
  const buttons = ui.descendants(ui.elements.get("candy-results"), "button").filter(b => b.textContent === "查看详情"); await buttons[1].fire("click");
  const protect = await waitFor(() => ui.descendants(ui.elements.get("drawer-tools"), "button").find(b => b.textContent === "解除记录保护"));
  ui.event("annotation", { runId: "b", revision: 6, annotation: null }); await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(protect.textContent, "解除记录保护");
  ui.event("hello", { runs: records, annotations: { revision: 9, scopeRunIds: ["a"], byRunId: {} } }); await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(protect.textContent, "解除记录保护");
  ui.event("annotation", { runId: "b", revision: 10, annotation: null }); await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(protect.textContent, "保护此记录");
});
test("an annotation reply lost after commit is reconciled by reading details instead of toggled again", async () => {
  let protectedValue = false, writes = 0;
  const run = { id: "run", batchId: "run", kind: "candy", status: "completed", model: "fixture/one", createdAt: "2026-11-22T00:00:00Z", content: "21" };
  const ui = await uiHarness({ bootstrap: { models: [], runs: [run], defaultPrompt: "test", annotationsAvailable: true }, detail: () => ({ ...run, annotation: { runId: run.id, revision: protectedValue ? 1 : 0, annotation: protectedValue ? { protected: true } : null } }), annotations: () => { writes++; protectedValue = true; throw new Error("reply lost"); }, search: "?view=candy" });
  const open = await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "button").find(b => b.textContent === "查看详情")); await open.fire("click");
  const protect = await waitFor(() => ui.descendants(ui.elements.get("drawer-tools"), "button").find(b => b.textContent === "保护此记录")); await protect.fire("click");
  assert.equal(writes, 1); assert.equal(protect.textContent, "解除记录保护");
});
