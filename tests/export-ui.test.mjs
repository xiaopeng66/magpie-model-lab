import test from 'node:test';
import assert from 'node:assert/strict';
import { uiHarness } from './ui-harness.mjs';
import { waitFor } from './helpers.mjs';

const run = { id: 'one', batchId: 'batch', kind: 'candy', model: 'fixture/one', modelName: 'One', status: 'completed', createdAt: '2026-11-19T09:00:00Z', candy: { answer: 21, verdict: 'match' } };
const boot = records => ({ version: '1.0.3', defaultPrompt: 'fixture prompt', dataDir: 'fixture-dir', historyTimeZone: 'UTC', runs: records, models: [{ id: run.model, name: 'One', provider: 'fixture', efforts: [] }], candyAvailable: true, batchExport: true, favoritesAvailable: true, favorites: { favorites: [], plans: [], enabled: true } });
const button = (ui, id, name) => ui.descendants(ui.elements.get(id), 'button').find(control => control.textContent === name);
async function open(ui) { await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length); await ui.elements.get('history-tab').fire('click'); const control = ui.descendants(ui.elements.get('history-list'), 'button').find(control => control.dataset.icon === 'export'); await control.fire('click'); return button(ui, 'drawer-footer', '下载 JSON'); }

test('JSON download waits for a confirmed save and blocks repeated clicks while the picker is open', async t => {
  let release, calls = 0, sent;
  const pending = new Promise(resolve => { release = resolve; }); t.after(() => release({ cancelled: true }));
  const ui = await uiHarness({ bootstrap: boot([run]), exportBatch: () => ({ runs: [run] }), saveBatch: async (path, body) => { calls++; sent = { path, body }; return pending; } });
  const download = await open(ui), saving = download.fire('click');
  await waitFor(() => calls === 1); assert.equal(download.disabled, true); assert.equal(download.getAttribute('aria-busy'), 'true');
  const sharing = ui.descendants(ui.elements.get('drawer-content'), 'input').find(control => control.type === 'checkbox');
  assert.equal(sharing.disabled, true, 'The export mode cannot change while its snapshot is in the native save dialog');
  const copy = button(ui, 'drawer-tools', '复制 JSON');
  assert.equal(copy.disabled, true, 'Copy must not replace the pending save feedback');
  assert.match(ui.elements.get('drawer-status').textContent, /保存位置/); await download.fire('click'); assert.equal(calls, 1);
  release({ path: 'C:/selected/saved.json' }); await saving;
  assert.deepEqual(sent, { path: 'api/batches/batch/save', body: {} }); assert.equal(download.disabled, false); assert.equal(download.getAttribute('aria-busy'), null);
  assert.equal(sharing.disabled, false);
  assert.equal(copy.disabled, false);
  assert.match(ui.elements.get('drawer-status').textContent, /已保存.*saved\.json/);
});

test('incomplete JSON save receipts do not report success or resend', async () => {
  const replies = [{}, { path: ' ' }, { path: 3 }, { cancelled: 'true' }]; let calls = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), exportBatch: () => ({ runs: [run] }), saveBatch: () => replies[calls++] });
  const download = await open(ui);
  for (const index of replies.keys()) {
    await download.fire('click');
    assert.match(ui.elements.get('drawer-status').textContent, /保存.*未确认/);
    assert.equal(calls, index + 1); assert.equal(download.disabled, false);
  }
});

test('cancelled or failed JSON saves leave content available and can retry', async () => {
  let calls = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), exportBatch: () => ({ runs: [run] }), saveBatch: async () => { if (++calls === 1) return { cancelled: true }; if (calls === 2) throw new Error('磁盘无法写入'); return { path: 'C:/selected/retry.json' }; } });
  const download = await open(ui), source = ui.descendants(ui.elements.get('drawer-content'), 'textarea')[0];
  const content = source.value; await download.fire('click'); assert.match(ui.elements.get('drawer-status').textContent, /取消/); assert.equal(source.value, content);
  await download.fire('click'); assert.match(ui.elements.get('drawer-status').textContent, /无法写入/); assert.equal(download.disabled, false);
  await download.fire('click'); assert.match(ui.elements.get('drawer-status').textContent, /已保存/); assert.equal(source.value, content);
});

test('daily JSON saves send the selected group IDs and late outcomes cannot update a newer drawer', async t => {
  const automatic = { ...run, source: 'automatic', scheduledAt: run.createdAt }; let release, sent;
  const pending = new Promise(resolve => { release = resolve; }); t.after(() => release({ cancelled: true }));
  const ui = await uiHarness({ bootstrap: boot([automatic]), exportBatch: () => ({ runs: [automatic] }), saveBatch: async (path, body) => { sent = { path, body }; return pending; } });
  const download = await open(ui), saving = download.fire('click'); await waitFor(() => sent);
  assert.deepEqual(sent, { path: 'api/batches/save', body: { runIds: ['one'] } });
  await ui.elements.get('drawer-close').fire('click'); await ui.elements.get('favorites-tab').fire('click'); await ui.elements.get('favorite-manage').fire('click');
  const title = ui.elements.get('drawer-title').textContent;
  release({ path: 'C:/selected/old.json' }); await saving;
  assert.equal(ui.elements.get('drawer-title').textContent, title); assert.equal(ui.elements.get('drawer-status').hidden, true);
});

test('sharing checkbox refreshes the copied JSON and applies the same mode to native saves', async () => {
  let saved, copied;
  const ui = await uiHarness({ bootstrap: boot([run]), exportBatch: (_id, options) => ({ runs: [options.shareMode ? { id: run.id } : { id: run.id, account: 'private-account' }] }),
    writeClipboard: value => { copied = value; }, saveBatch: async (_path, body) => { saved = body; return { cancelled: true }; } });
  const download = await open(ui), checkbox = ui.descendants(ui.elements.get('drawer-content'), 'input').find(control => control.type === 'checkbox');
  assert.ok(checkbox); checkbox.checked = true; await checkbox.fire('change');
  await waitFor(() => !download.disabled);
  await button(ui, 'drawer-tools', '复制 JSON').fire('click');
  assert.equal(JSON.parse(copied).runs[0].account, undefined);
  await download.fire('click'); assert.deepEqual(saved, { shareMode: true });
});

for (const denied of [false, true]) test(`an outstanding JSON copy keeps its export mode and restores the right focus on ${denied ? 'denial' : 'success'}`, async context => {
  const pending = Promise.withResolvers(), writes = [];
  context.after(pending.resolve);
  const ui = await uiHarness({ bootstrap: boot([run]), exportBatch: (_id, options) => ({ format: options.shareMode ? 'shared' : 'full' }),
    writeClipboard: value => { writes.push(JSON.parse(value).format); return pending.promise; } });
  const download = await open(ui), copy = button(ui, 'drawer-tools', '复制 JSON');
  const sharing = ui.descendants(ui.elements.get('drawer-content'), 'input').find(control => control.type === 'checkbox');
  const source = ui.descendants(ui.elements.get('drawer-content'), 'textarea')[0];
  copy.focus();
  const copying = copy.fire('click');
  assert.deepEqual(writes, ['full']);
  assert.equal(sharing.disabled, true);
  assert.equal(download.disabled, true);
  assert.equal(button(ui, 'drawer-footer', '关闭 JSON').disabled, false);
  assert.equal(ui.document.activeElement === ui.elements.get('drawer-title'), true);
  await copy.fire('click'); await download.fire('click');
  assert.deepEqual(writes, ['full']);
  if (denied) pending.reject(new Error('copy denied')); else pending.resolve();
  await copying;
  assert.equal(sharing.disabled || copy.disabled || download.disabled, false);
  assert.equal(ui.document.activeElement === (denied ? source : copy), true);
  if (denied) {
    assert.equal(source.selectionStart, 0); assert.equal(source.selectionEnd, source.value.length);
    assert.match(ui.elements.get('drawer-status').textContent, /选中/);
  } else assert.match(ui.elements.get('drawer-status').textContent, /已复制/);
  sharing.checked = true; await sharing.fire('change');
  assert.equal(ui.elements.get('drawer-status').hidden, true);
  assert.equal(JSON.parse(source.value).format, 'shared');
  await copy.fire('click');
  assert.deepEqual(writes, ['full', 'shared']);
});

test('JSON copy restores lost focus without pulling it away from a chosen control', async () => {
  const pending = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  let request = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), exportBatch: () => ({ runs: [run] }),
    writeClipboard: () => pending[request++].promise });
  await open(ui);
  const copy = button(ui, 'drawer-tools', '复制 JSON'), close = button(ui, 'drawer-footer', '关闭 JSON');
  ui.document.body ??= ui.document.createElement('body');
  for (const [index, target] of [ui.document.body, close, close].entries()) {
    copy.focus();
    const copying = copy.fire('click');
    target.focus();
    if (index === 2) pending[index].reject(Error('denied')); else pending[index].resolve();
    await copying;
    assert.ok(ui.document.activeElement === (target === close ? close : copy));
  }
  assert.match(ui.elements.get('drawer-status').textContent, /手动复制/);
});

test('switching sharing mode during export waits for the previous read and shows the latest mode', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), modes = [];
  let exporting = false, copied;
  const ui = await uiHarness({ bootstrap: boot([run]), exportBatch: async (_id, options) => {
    if (exporting) throw new Error('已有批次正在导出');
    modes.push(Boolean(options.shareMode));
    if (!options.shareMode) return { runs: [{ id: run.id, account: 'private-account' }] };
    exporting = true; started.resolve();
    await release.promise; exporting = false;
    return { runs: [{ id: run.id }] };
  }, writeClipboard: value => { copied = value; } });
  const download = await open(ui), checkbox = ui.descendants(ui.elements.get('drawer-content'), 'input').find(control => control.type === 'checkbox');
  checkbox.checked = true;
  const sharing = checkbox.fire('change');
  await started.promise;
  checkbox.checked = false;
  const full = checkbox.fire('change');
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await Promise.all([sharing, full]);
  assert.deepEqual(modes, [false, true, false]);
  assert.equal(download.disabled, false);
  await button(ui, 'drawer-tools', '复制 JSON').fire('click');
  assert.equal(JSON.parse(copied).runs[0].account, 'private-account');
});

test('opening another batch while the previous read is pending loads only the current drawer', { timeout: 5000 }, async t => {
  const next = { ...run, id: 'two', batchId: 'next-batch' };
  const started = Promise.withResolvers(), release = Promise.withResolvers(), requests = [];
  let firstReadFinished = false;
  t.after(release.resolve);
  const ui = await uiHarness({ bootstrap: boot([run, next]), exportBatch: async id => {
    requests.push(id);
    if (id === 'batch') { started.resolve(); await release.promise; firstReadFinished = true; }
    else if (!firstReadFinished) throw new Error('已有批次正在导出');
    return { runs: [{ id }] };
  } });
  await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length);
  await ui.elements.get('history-tab').fire('click');
  const exports = ui.descendants(ui.elements.get('history-list'), 'button').filter(control => control.dataset.icon === 'export');
  assert.equal(exports.length, 2);
  const first = exports.find(control => control.parentElement.parentElement.dataset.batchId === 'batch');
  const second = exports.find(control => control.parentElement.parentElement.dataset.batchId === 'next-batch');
  assert.ok(first && second);
  const opening = first.fire('click');
  await started.promise;
  await ui.elements.get('drawer-close').fire('click');
  const current = second.fire('click');
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await Promise.all([opening, current]);
  assert.deepEqual(requests, ['batch', 'next-batch']);
  const source = ui.descendants(ui.elements.get('drawer-content'), 'textarea')[0];
  assert.equal(source.hidden, false);
  assert.deepEqual(JSON.parse(source.value).runs, [{ id: 'next-batch' }]);
});

test('opening another batch while a save dialog is pending waits for the export slot', { timeout: 5000 }, async t => {
  const next = { ...run, id: 'two', batchId: 'next-batch' };
  const started = Promise.withResolvers(), release = Promise.withResolvers(), requests = [];
  let saving = false;
  t.after(release.resolve);
  const ui = await uiHarness({ bootstrap: boot([run, next]), exportBatch: id => {
    requests.push(id);
    if (saving) throw new Error('已有批次正在导出');
    return { runs: [{ id }] };
  }, saveBatch: async () => {
    saving = true;
    started.resolve();
    await release.promise;
    saving = false;
    return { cancelled: true };
  } });
  const download = await open(ui), pending = download.fire('click');
  await started.promise;
  await ui.elements.get('drawer-close').fire('click');
  const other = ui.descendants(ui.elements.get('history-list'), 'button').find(control =>
    control.dataset.icon === 'export' && control.parentElement.parentElement.dataset.batchId !== requests[0]);
  assert.ok(other);
  const reading = other.fire('click');
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await Promise.all([pending, reading]);
  const source = ui.descendants(ui.elements.get('drawer-content'), 'textarea')[0];
  assert.equal(source.hidden, false);
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0], requests[1]);
  assert.deepEqual(JSON.parse(source.value).runs, [{ id: requests[1] }]);
});
