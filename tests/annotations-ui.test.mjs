import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Annotations } from "../lib/annotations.mjs";
import { confirmClick, uiHarness } from "./ui-harness.mjs";
import { temporary, waitFor } from "./helpers.mjs";

async function protectionFixture(context, protectedValue = false, initialNote = '原备注') {
  const annotations = new Annotations(await temporary(context));
  await annotations.init(); context.after(() => annotations.close());
  const records = [22, 21].map(day => ({ id: randomUUID(), batchId: randomUUID(), kind: 'candy', status: 'completed', model: 'fixture/one', createdAt: `2026-11-${day}T00:00:00Z` }));
  const [current, other] = records, reads = [], writes = [];
  await annotations.save({ runId: current.id, expectedRunRevision: 0, note: initialNote, protected: protectedValue });
  const ui = await uiHarness({ bootstrap: { models: [], runs: records, defaultPrompt: 'test', notesAvailable: true, annotationsAvailable: true, annotations: annotations.projection(records.map(record => record.id)) },
    search: '?view=candy', detail: id => { reads.push(id); return { ...records.find(record => record.id === id), content: '回答', annotation: annotations.detail(id) }; },
    annotations: input => { writes.push(input); return annotations.save(input); } });
  context.after(() => ui.closeStream());
  const open = async () => {
    const button = await waitFor(() => ui.elements.get('candy-results').querySelector('.detail-button'));
    await button.fire('click');
    await waitFor(() => ui.elements.get('drawer-tools').querySelector('button')?.disabled === false);
    return ui.elements.get('drawer-tools').querySelector('.record-protect');
  };
  return { ui, annotations, current, other, reads, writes, open };
}

test('clearing another batch does not block the first protection on a cached detail', async context => {
  const { ui, annotations, current, other, reads, writes, open } = await protectionFixture(context);
  await open(); await ui.elements.get('drawer-close').fire('click');
  await annotations.prepareOrphanRemoval([other.id]); await annotations.removeOrphans([other.id]);
  ui.event('removed', { ids: [other.id] }); await waitFor(() => ui.elements.get('history-count').textContent === '1 批');
  const button = await open(); await button.fire('click');
  assert.equal(annotations.isProtected(current.id), true);
  assert.equal(annotations.detail(current.id).annotation.note, '原备注');
  assert.deepEqual(writes, [{ runId: current.id, protected: true, expectedRunRevision: 1 }]);
  assert.deepEqual(reads, [current.id]);
  assert.equal(button.getAttribute('aria-pressed'), 'true');
});

test('a conflicting note on the same record still requires confirmation before protecting it', async context => {
  const { ui, annotations, current, writes, reads, open } = await protectionFixture(context);
  const button = await open();
  await annotations.save({ runId: current.id, expectedRunRevision: 1, note: '已更新' });
  const scrolled = [];
  for (const paragraph of ui.elements.get('drawer-content').querySelectorAll('p')) paragraph.scrollIntoView = () => scrolled.push(paragraph.textContent);
  button.focus();
  await button.fire('click');
  assert.equal(annotations.isProtected(current.id), false);
  assert.equal(writes.length, 1); assert.deepEqual(reads, [current.id, current.id]);
  assert.match(ui.elements.get('drawer-content').textContent, /核对后重试/);
  assert.match(scrolled.at(-1) || '', /核对后重试/);
  assert.ok(ui.document.activeElement === button);
  await button.fire('click');
  assert.equal(annotations.isProtected(current.id), true);
  assert.equal(annotations.detail(current.id).annotation.note, '已更新');
  assert.deepEqual(writes.map(input => input.expectedRunRevision), [1, 2]);
});

for (const action of ['protect', 'save']) test(`pending cleanup rejected by ${action} keeps this record's draft but locks both writes`, async context => {
  const { ui, annotations, current, writes, reads, open } = await protectionFixture(context);
  const protect = await open(), drawer = ui.elements.get('drawer-content');
  const editor = drawer.querySelector('.run-notes'), note = editor.querySelector('textarea');
  const [save, refresh] = editor.querySelectorAll('button'), status = editor.querySelector('p');
  const scrolled = [];
  for (const paragraph of drawer.querySelectorAll('p')) paragraph.scrollIntoView = () => scrolled.push(paragraph.textContent);
  note.value = '草稿'; await note.fire('input');
  await annotations.prepareOrphanRemoval([current.id]);
  const control = action === 'protect' ? protect : save;
  control.focus(); await control.fire('click');
  assert.equal(protect.disabled, true); assert.equal(save.disabled, true); assert.equal(refresh.hidden, true);
  assert.match(scrolled.at(-1) || '', /清理尚未完成.*另存草稿.*重启/);
  assert.ok(ui.document.activeElement === (action === 'protect' ? ui.elements.get('drawer-title') : status));
  note.value = '仍可编辑和复制'; await note.fire('input');
  assert.match(status.textContent, /清理尚未完成/);
  ui.event('annotation', { runId: current.id, revision: 6, runRevision: 2, annotation: { protected: true, note: '另一页的备注' } });
  await waitFor(() => protect.getAttribute('aria-pressed') === 'true');
  assert.equal(note.value, '仍可编辑和复制'); assert.equal(refresh.hidden, true);
  assert.match(status.textContent, /清理尚未完成/);
  await refresh.fire('click'); await save.fire('click'); await protect.fire('click');
  assert.doesNotMatch(drawer.textContent, /重试。|再次保存|尚未确认/);
  await ui.elements.get('drawer-close').fire('click');
  assert.equal((await open()).disabled, true);
  assert.equal(drawer.querySelector('.run-notes').querySelector('.primary').disabled, true);
  assert.equal(drawer.querySelector('.run-notes').querySelector('textarea').value, '仍可编辑和复制');
  assert.deepEqual(reads, [current.id]); assert.equal(writes.length, 1);
  assert.equal(annotations.detail(current.id).annotation.note, '原备注');
});

for (const initialNote of ['', '已有备注']) test(`a cleanup lock moves focus before disabling ${initialNote ? 'save' : 'add'} and follows late saved notes`, async context => {
  const { ui, annotations, current, open } = await protectionFixture(context, false, initialNote);
  const protect = await open(), drawer = ui.elements.get('drawer-content');
  const editor = drawer.querySelector('.run-notes'), status = editor.querySelector('p'), note = editor.querySelector('textarea');
  await annotations.prepareOrphanRemoval([current.id]);
  const focus = status.focus.bind(status);
  status.focus = () => { if (status.textContent) focus(); };
  const target = initialNote ? editor.querySelector('.primary') : drawer.querySelector('.add-run-note');
  assert.equal(target.hidden, false);
  protect.focus(); const pending = protect.fire('click'); target.focus(); await pending;
  assert.ok(ui.document.activeElement === (initialNote ? status : ui.elements.get('drawer-title')));
  ui.event('annotation', { runId: current.id, revision: 6, runRevision: 2, annotation: { protected: true, note: '另一页的备注' } });
  await waitFor(() => protect.getAttribute('aria-pressed') === 'true');
  assert.equal(note.value, '另一页的备注'); assert.equal(editor.hidden, false);
  assert.equal(editor.querySelector('.primary').disabled, true); assert.equal(protect.disabled, true);
  assert.match(status.textContent, /清理尚未完成/);
});

test('a late cleanup rejection leaves a newly focused field in view', async context => {
  const { ui, annotations, current, open } = await protectionFixture(context);
  const protect = await open(), drawer = ui.elements.get('drawer-content');
  await annotations.prepareOrphanRemoval([current.id]);
  const note = drawer.querySelector('.run-notes').querySelector('textarea');
  let scrolls = 0;
  for (const paragraph of drawer.querySelectorAll('p')) paragraph.scrollIntoView = () => scrolls++;
  protect.focus(); const pending = protect.fire('click'); note.focus(); await pending;
  assert.equal(protect.disabled, true); assert.equal(scrolls, 0);
  assert.ok(ui.document.activeElement === note);
});

for (const original of ['', '原备注']) test(`discarding a draft during cleanup preserves the lock and the ${original ? 'saved' : 'empty'} note`, async context => {
  const { ui, annotations, current, open, reads, writes } = await protectionFixture(context, false, original);
  const protect = await open(), drawer = ui.elements.get('drawer-content');
  const editor = drawer.querySelector('.run-notes'), note = editor.querySelector('textarea'), [save, refresh, discard] = editor.querySelectorAll('button');
  if (!original) await drawer.querySelector('.add-run-note').fire('click');
  note.value = '待丢弃的草稿'; await note.fire('input');
  await annotations.prepareOrphanRemoval([current.id]); await save.fire('click');
  assert.ok(discard && !discard.hidden && !discard.disabled);
  discard.focus(); await (await confirmClick(ui, discard)).completion;
  assert.equal(note.value, original); assert.ok(discard.hidden && save.disabled && refresh.hidden && protect.disabled);
  assert.match(editor.querySelector('p').textContent, /清理尚未完成/);
  assert.ok(ui.document.activeElement.getClientRects().length && !ui.document.activeElement.disabled);
  await save.fire('click'); await protect.fire('click');
  await ui.elements.get('drawer-close').fire('click'); assert.equal((await open()).disabled, true);
  assert.equal(drawer.querySelector('.run-notes').querySelector('textarea').value, original);
  assert.equal(annotations.detail(current.id).annotation?.note ?? '', original);
  assert.equal(writes.length, 1); assert.deepEqual(reads, [current.id]);
});

test('a normal note conflict gives the draft one clear instruction, not a cleanup lock', async context => {
  const { ui, annotations, current, open } = await protectionFixture(context);
  const protect = await open(), editor = ui.elements.get('drawer-content').querySelector('.run-notes');
  const note = editor.querySelector('textarea'), [save, refresh] = editor.querySelectorAll('button');
  note.value = '我的草稿'; await note.fire('input');
  await annotations.save({ runId: current.id, expectedRunRevision: 1, note: '已更新' });
  await save.fire('click');
  assert.equal(editor.querySelector('p').textContent.match(/草稿保留/g)?.length, 1);
  assert.equal(refresh.hidden, false); assert.equal(protect.disabled, false);
  await refresh.fire('click');
  assert.equal(save.disabled, false); assert.equal(note.value, '我的草稿');
});

for (const rejection of [409, 503]) test(`reopening after a failed protection check reads the current annotation once without repeating the ${rejection} write`, async context => {
  const record = { id: 'checked', batchId: 'group', kind: 'candy', status: 'completed', model: 'fixture/test', createdAt: '2026-11-22T00:00:00Z' };
  let reads = 0, writes = 0;
  const ui = await uiHarness({ bootstrap: { models: [], runs: [record], defaultPrompt: 'test', notesAvailable: true, annotationsAvailable: true }, search: '?view=candy',
    detail: () => {
      reads++;
      if (reads === 2) throw Object.assign(new Error('未找到记录'), { status: 404 });
      return { ...record, content: '回答', annotation: { runId: record.id, revision: reads, runRevision: reads, annotation: { note: '原备注', protected: reads >= 3 } } };
    },
    annotations: () => { writes++; throw Object.assign(new Error('未能提交'), { status: rejection }); } });
  context.after(() => ui.closeStream());
  const open = await waitFor(() => ui.elements.get('candy-results').querySelector('.detail-button'));
  const drawer = ui.elements.get('drawer-content');
  const note = () => drawer.querySelector('.run-notes').querySelector('textarea');
  const protect = () => ui.elements.get('drawer-tools').querySelector('.record-protect');
  await open.fire('click'); await waitFor(() => note().value === '原备注');
  note().value = '本地草稿'; await note().fire('input');
  await protect().fire('click');
  assert.equal(reads, 2); assert.equal(writes, 1);
  assert.match(drawer.textContent, /重新打开详情核对/);
  assert.equal(protect().disabled, true); assert.equal(protect().getAttribute('aria-pressed'), 'mixed');
  await protect().fire('click'); assert.equal(writes, 1); assert.equal(reads, 2);
  await ui.elements.get('drawer-close').fire('click'); await open.fire('click');
  assert.equal(reads, 3);
  await waitFor(() => protect().getAttribute('aria-pressed') === 'true');
  assert.equal(note().value, '本地草稿');
  assert.equal(drawer.querySelector('.run-notes').querySelector('.primary').disabled, true);
  await ui.elements.get('drawer-close').fire('click'); await open.fire('click');
  assert.equal(reads, 3); assert.equal(writes, 1);
});

for (const incomplete of [false, true]) test(`a ${incomplete ? 'mismatched or stale' : 'failed'} protection recheck does not claim cached protection and can retry without losing the draft`, async context => {
  const record = { id: 'recheck', batchId: 'group', kind: 'candy', status: 'failed', error: '原始运行错误', model: 'fixture/test', createdAt: '2026-11-22T00:00:00Z' };
  let reads = 0, writes = 0;
  const ui = await uiHarness({ bootstrap: { models: [], runs: [record], defaultPrompt: 'test', notesAvailable: true, annotationsAvailable: true }, search: '?view=candy',
    detail: () => {
      reads++;
      if (reads === 2 || reads === 3) {
        if (incomplete) return { ...record, annotation: { runId: reads === 2 ? 'another' : record.id, revision: reads === 2 ? 5 : 0, annotation: null } };
        throw Object.assign(new Error('未找到记录'), { status: 404 });
      }
      return { ...record, annotation: { runId: record.id, revision: reads, runRevision: reads, annotation: { note: '原备注', protected: reads === 1 } } };
    },
    annotations: () => { writes++; throw Object.assign(new Error('未能提交'), { status: 409 }); } });
  context.after(() => ui.closeStream());
  const open = await waitFor(() => ui.elements.get('candy-results').querySelector('.detail-button'));
  const drawer = ui.elements.get('drawer-content'), tools = ui.elements.get('drawer-tools');
  const note = () => drawer.querySelector('.run-notes').querySelector('textarea');
  const protect = () => tools.querySelector('.record-protect');
  await open.fire('click'); await waitFor(() => protect().getAttribute('aria-pressed') === 'true');
  note().value = '请保留'; await note().fire('input'); await protect().fire('click');
  await ui.elements.get('drawer-close').fire('click'); await open.fire('click');
  assert.equal(reads, 3);
  const retry = await waitFor(() => ui.descendants(drawer, 'button').find(control => !control.hidden && control.textContent === '重试读取'));
  assert.match(drawer.textContent, incomplete ? /未能核对保护状态.*未读取到保护状态/ : /未能核对保护状态.*未找到记录/);
  assert.match(drawer.textContent, /原始运行错误/);
  assert.doesNotMatch(drawer.textContent, /会跳过自动和手动清理/);
  assert.equal(protect().disabled, true); assert.equal(protect().getAttribute('aria-pressed'), 'mixed'); assert.equal(note().value, '请保留');
  await protect().fire('click'); retry.focus(); await retry.fire('click');
  await waitFor(() => !protect().disabled && protect().getAttribute('aria-pressed') === 'false');
  assert.ok(ui.document.activeElement === ui.elements.get('drawer-title'));
  assert.doesNotMatch(drawer.textContent, /未能核对保护状态|正在核对保护状态/);
  assert.equal(note().value, '请保留'); assert.equal(reads, 4); assert.equal(writes, 1);
});

test('a record already protected in bootstrap explains cleanup on first open', async context => {
  const { ui, open } = await protectionFixture(context, true);
  const button = await open();
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.match(ui.elements.get('drawer-content').textContent, /会跳过自动和手动清理/);
});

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
  let protectedValue = false;
  const writes = [];
  const run = { id: "run", batchId: "run", kind: "candy", status: "completed", model: "fixture/one", createdAt: "2026-11-22T00:00:00Z", content: "21" };
  const ui = await uiHarness({ bootstrap: { models: [], runs: [run], defaultPrompt: "test", annotationsAvailable: true }, detail: () => ({ ...run, annotation: { runId: run.id, revision: protectedValue ? 1 : 0, annotation: protectedValue ? { protected: true } : null } }), annotations: input => { writes.push(input); protectedValue = true; throw new Error("reply lost"); }, search: "?view=candy" });
  const open = await waitFor(() => ui.descendants(ui.elements.get("candy-results"), "button").find(b => b.textContent === "查看详情")); await open.fire("click");
  const protect = await waitFor(() => ui.descendants(ui.elements.get("drawer-tools"), "button").find(b => b.textContent === "保护此记录")); await protect.fire("click");
  assert.deepEqual(writes, [{ runId: run.id, expectedRevision: 0, protected: true }]); assert.equal(protect.textContent, "解除记录保护");
});
