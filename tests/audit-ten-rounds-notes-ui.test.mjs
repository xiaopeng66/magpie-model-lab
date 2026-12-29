import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmClick, uiHarness } from './ui-harness.mjs';
import { waitFor } from './helpers.mjs';

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const record = { id: 'notes-ten-rounds', batchId: 'notes-ten-rounds-batch', kind: 'candy', status: 'completed', model: 'fixture/one', createdAt: '2026-12-08T01:00:00Z', content: '21', candy: { verdict: 'match', answer: 21, expected: 21 } };
const annotation = (note = '', revision = 0) => ({ runId: record.id, revision, runRevision: revision, annotation: revision ? { protected: false, note, revision } : null });
async function editor(t, { save = async () => annotation(), detail = async () => annotation(), detailId = () => record.id } = {}) {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [record], defaultPrompt: 'synthetic', candyAvailable: true, notesAvailable: true, annotationsAvailable: true },
    detail: async () => ({ ...record, annotation: await detail(), id: detailId() }), annotations: save, search: '?view=candy' });
  t.after(() => ui.closeStream());
  const buttons = id => ui.descendants(ui.elements.get(id), 'button');
  const open = () => buttons('candy-results').find(item => item.textContent === '查看详情').fire('click');
  const note = () => ui.descendants(ui.elements.get('drawer-content'), 'textarea').find(item => item.getAttribute('aria-label') === '记录备注');
  const action = label => buttons('drawer-content').find(item => item.textContent === label);
  const edit = async value => { note().value = value; await note().fire('input'); };
  const reopen = async () => { await ui.elements.get('drawer-close').fire('click'); await open(); };
  await waitFor(() => buttons('candy-results').some(item => item.textContent === '查看详情')); await open();
  return { ui, note, action, edit, reopen };
}

for (const [scenario, reply] of [
  ['missing record', {}], ['wrong id', { ...annotation('draft', 2), runId: 'another' }],
  ['wrong text', annotation('different', 2)], ['wrong revision', annotation('draft', 3)],
  ['invalid global revision', { ...annotation('draft', 2), revision: '2' }],
  ['inconsistent revision', { ...annotation('draft', 3), runRevision: 2, revision: 9 }],
  ['outdated global revision', annotation('draft', 2)],
  ['missing clear', { runId: record.id, revision: 8, runRevision: 2 }],
]) test(`unconfirmed note reply: ${scenario} cannot erase a draft or trigger a second write`, async context => {
  let reads = 0, writes = 0;
  const env = await editor(context, { detail: () => { reads++; return { ...annotation('previous', 1), revision: scenario === 'outdated global revision' ? 6 : 1 }; }, save: () => { writes++; return reply; } });
  await waitFor(() => env.note().value === 'previous');
  const draft = scenario === 'missing clear' ? '' : 'draft';
  await env.edit(draft); await env.action('保存备注').fire('click');
  assert.equal(env.action('放弃草稿').hidden, false);
  assert.equal(env.action('读取当前备注并保留草稿').hidden, false);
  assert.equal(reads, 2); assert.equal(writes, 1);
  await env.reopen(); assert.equal(env.note().value, draft); assert.equal(env.action('放弃草稿').hidden, false);
});

for (const outer of [false, true]) for (const explicit of [false, true]) test(`wrong record during ${explicit ? 'explicit refresh' : 'automatic note reconciliation'} in ${outer ? 'detail' : 'annotation'} cannot confirm a write or unlock a conflict`, async context => {
  let reads = 0;
  const env = await editor(context, { detail: () => ++reads === 1 ? annotation() : { ...annotation('draft', 1), runId: outer ? record.id : 'another' },
    detailId: () => outer && reads > 1 ? 'another' : record.id,
    save: () => { throw Object.assign(new Error('unconfirmed'), { status: explicit ? 409 : 503 }); } });
  await env.edit('draft'); await env.action('保存备注').fire('click');
  if (explicit) await env.action('读取当前备注并保留草稿').fire('click');
  assert.equal(env.action('保存备注').disabled, explicit); assert.equal(reads, 2);
  assert.equal(env.action('放弃草稿').hidden, false); assert.equal(env.note().value, 'draft');
  assert.doesNotMatch(env.ui.elements.get('drawer-content').textContent, /确认备注保存成功|当前备注：draft/);
});

for (const reconcile of [false, true]) test(`note confirmation tracks the per-record revision with a newer global revision (${reconcile ? 'read back' : 'save'})`, async context => {
  let reads = 0, writes = 0;
  const saved = { ...annotation('draft', 1), revision: 9 };
  const env = await editor(context, { detail: () => ++reads === 1 ? annotation() : saved, save: () => { writes++; return reconcile ? {} : saved; } });
  await env.edit('draft'); await env.action('保存备注').fire('click');
  assert.equal(reads, reconcile ? 2 : 1); assert.equal(writes, 1); assert.equal(env.action('放弃草稿').hidden, true);
  await env.reopen(); assert.equal(env.note().value, 'draft');
});

test('explicit note refresh accepts a legacy protection without a note', async context => {
  let reads = 0;
  const env = await editor(context, { detail: () => ++reads === 1 ? annotation() : { ...annotation(), revision: 9, annotation: { protected: true } },
    save: () => { throw Object.assign(new Error('changed'), { status: 409 }); } });
  await env.edit('draft'); await env.action('保存备注').fire('click'); await env.action('读取当前备注并保留草稿').fire('click');
  assert.equal(env.action('保存备注').disabled, false); assert.equal(env.note().value, 'draft');
  assert.match(env.ui.elements.get('drawer-content').textContent, /当前备注：无/);
});

for (const original of ['', 'saved note']) test(`discarding a local ${original ? 'clear' : 'addition'} restores the last known note without a request`, async context => {
  let reads = 0, writes = 0;
  const env = await editor(context, { detail: () => { reads++; return annotation(original, 1); }, save: () => { writes++; return annotation(); } });
  const { ui, action, note } = env, discard = action('放弃草稿');
  assert.ok(discard?.hidden);
  if (!original) await action('添加备注').fire('click');
  const draft = original ? '' : 'local note';
  await env.edit(draft); assert.equal(discard.hidden, false);
  discard.focus(); const cancel = discard.fire('click');
  assert.ok(ui.document.activeElement === ui.elements.get('confirm-cancel'));
  assert.match(ui.elements.get('confirm-message').textContent, /本页.*已保存/);
  await ui.elements.get('confirm-dialog').fire('cancel'); await cancel;
  assert.ok(ui.document.activeElement === discard && !discard.hidden);
  assert.equal(note().value, draft);
  await (await confirmClick(ui, discard)).completion;
  assert.ok(discard.hidden && action('读取当前备注并保留草稿').hidden);
  assert.equal(note().value, original);
  assert.ok(ui.document.activeElement === (original ? note() : action('添加备注')));
  assert.ok(ui.document.activeElement.getClientRects().length);
  await env.reopen(); assert.equal(note().value, original); assert.ok(action('放弃草稿').hidden);
  assert.equal(writes, 0); assert.equal(reads, 1);
});

test('discarding a conflict follows a newer annotation received during confirmation and resets the revision', async context => {
  const writes = []; let reads = 0;
  const env = await editor(context, { detail: () => ++reads === 1 ? annotation('old', 1) : annotation('comparison', 2),
    save: input => { writes.push(input); if (writes.length === 1) throw Object.assign(new Error('changed'), { status: 409 }); return annotation(input.note, 4); } });
  const { ui, action, note } = env, save = action('保存备注'), refresh = action('读取当前备注并保留草稿');
  await env.edit('draft'); await save.fire('click'); await refresh.fire('click');
  assert.match(ui.elements.get('drawer-content').textContent, /当前备注：comparison/);
  const discard = action('放弃草稿'); assert.ok(discard && !discard.hidden);
  discard.focus(); const confirmation = discard.fire('click');
  ui.event('annotation', annotation('updated during confirmation', 3)); await waitFor(() => save.disabled);
  await ui.elements.get('confirm-accept').fire('click'); await confirmation;
  assert.equal(note().value, 'updated during confirmation'); assert.ok(refresh.hidden && discard.hidden && !save.disabled);
  assert.doesNotMatch(ui.elements.get('drawer-content').textContent, /当前备注：|草稿保留|尚未保存/);
  assert.equal(reads, 2); assert.equal(writes.length, 1);
  await env.edit('next'); await save.fire('click'); assert.equal(writes[1].expectedRunRevision, 3);
  assert.equal(writes[1].note, 'next'); assert.ok(discard.hidden);
});

test('a discard confirmation cannot remove a replacement draft or outlive the detail drawer', async context => {
  const env = await editor(context), { ui, action, note } = env;
  await env.edit('first'); const discard = action('放弃草稿'); assert.ok(discard);
  const first = discard.fire('click'); await env.edit('second'); await ui.elements.get('confirm-accept').fire('click'); await first;
  assert.equal(note().value, 'second'); assert.equal(discard.hidden, false);
  const cancel = discard.fire('click'); await env.reopen();
  assert.equal(ui.elements.get('confirm-dialog').open, false); await cancel;
  assert.equal(note().value, 'second'); await discard.fire('click'); assert.equal(ui.elements.get('confirm-dialog').open, false);
  const removed = action('放弃草稿').fire('click'); ui.event('removed', { ids: [record.id] });
  await waitFor(() => ui.elements.get('favorite-drawer').hidden);
  assert.equal(ui.elements.get('confirm-dialog').open, false); await removed;
  assert.ok(ui.document.activeElement === ui.elements.get('candy-tab'));
});

for (const path of ['save', 'refresh', 'reconcile']) test(`discard stays disabled across a reopen during a pending ${path}`, async context => {
  const gate = deferred(); let reads = 0, writes = 0;
  const env = await editor(context, { detail: () => ++reads === 1 ? annotation('old', 1) : gate.promise,
    save: () => { writes++; if (path === 'save') return gate.promise; throw Object.assign(new Error('pending'), { status: path === 'refresh' ? 409 : 503 }); } });
  const { ui, action, note } = env;
  await waitFor(() => note().value === 'old');
  await env.edit('sent'); let request = action('保存备注').fire('click');
  if (path === 'refresh') { await request; request = action('读取当前备注并保留草稿').fire('click'); }
  await waitFor(() => path === 'save' ? writes === 1 : reads === 2);
  assert.ok(action('放弃草稿')?.disabled);
  await env.reopen(); await env.edit('continued');
  const discard = action('放弃草稿'); assert.ok(discard.disabled && action('保存备注').disabled);
  await discard.fire('click'); await action('保存备注').fire('click');
  assert.ok(!ui.elements.get('confirm-dialog').open); assert.equal(writes, 1);
  note().focus(); gate.resolve(annotation(path === 'refresh' ? 'other' : 'sent', 2)); await request;
  assert.ok(ui.document.activeElement === note()); assert.equal(note().value, 'continued'); assert.equal(discard.disabled, false);
  discard.focus(); await (await confirmClick(ui, discard)).completion;
  await env.reopen(); assert.ok(action('放弃草稿').hidden);
  assert.equal(note().value, path === 'refresh' ? 'other' : 'sent'); assert.equal(writes, 1); assert.equal(reads, path === 'save' ? 1 : 2);
});

for (const outcome of ['saved', 'cleared', 'conflict', 'lost reply']) test(`a reopened unchanged draft shows the final ${outcome} outcome of its pending note write`, async context => {
  const gate = deferred(), original = annotation('original', 1), submitted = outcome === 'cleared' ? '' : 'submitted';
  let writes = 0, reads = 0;
  const env = await editor(context, { detail: () => ++reads === 1 ? original : annotation(submitted, 2), save: () => { writes++; return gate.promise; } });
  await waitFor(() => env.note().value === 'original'); await env.edit(submitted);
  const pending = env.action('保存备注').fire('click'); await waitFor(() => writes === 1);
  await env.reopen(); await env.reopen(); assert.equal(env.action('保存备注').disabled, true);
  if (outcome === 'lost reply') gate.reject(new Error('reply lost'));
  else if (outcome === 'conflict') gate.reject(Object.assign(new Error('changed'), { status: 409 }));
  else gate.resolve(annotation(submitted, 2));
  await pending;
  assert.equal(env.note().value, submitted);
  assert.equal(env.action('保存备注').disabled, outcome === 'conflict');
  assert.equal(env.action('放弃草稿').hidden, outcome !== 'conflict');
  assert.equal(env.action('读取当前备注并保留草稿').hidden, outcome !== 'conflict');
  assert.equal(env.action('添加备注').hidden, outcome !== 'cleared');
  assert.equal(writes, 1); assert.equal(reads, outcome === 'lost reply' ? 2 : 1);
  await env.reopen(); assert.equal(env.action('放弃草稿').hidden, outcome !== 'conflict');
  assert.equal(env.action('保存备注').disabled, outcome === 'conflict');
});

test('a cleanup lock in a reopened editor takes precedence over a late note rejection', async context => {
  const gate = deferred(); let writes = 0;
  const env = await editor(context, { detail: () => annotation('saved', 1), save: input => {
    writes++;
    if ('protected' in input) throw Object.assign(new Error('清理尚未完成'), { status: 423 });
    return gate.promise;
  } });
  await env.edit('draft'); const pending = env.action('保存备注').fire('click'); await waitFor(() => writes === 1);
  await env.reopen(); await env.ui.elements.get('drawer-tools').querySelector('.record-protect').fire('click');
  gate.reject(Object.assign(new Error('changed'), { status: 409 })); await pending;
  const root = env.ui.elements.get('drawer-content').querySelector('.run-notes');
  assert.match(root.querySelector('p').textContent, /清理尚未完成/);
  assert.equal(env.action('读取当前备注并保留草稿').hidden, true); assert.equal(env.action('保存备注').disabled, true);
  assert.equal(env.action('放弃草稿').disabled, false); assert.equal(env.note().value, 'draft'); assert.equal(writes, 2);
});

for (const clear of [false, true]) test(`a pending note ${clear ? 'clear' : 'save'} keeps focus in the drawer and returns to a visible control`, async context => {
  const gate = deferred();
  const env = await editor(context, { detail: () => annotation('previous', 1), save: () => gate.promise });
  await waitFor(() => env.note().value === 'previous');
  await env.edit(clear ? '' : 'updated');
  const save = env.action('保存备注'), active = () => env.ui.document.activeElement;
  save.focus(); const pending = save.fire('click');
  assert.equal(save.disabled, true);
  assert.equal(active()?.getAttribute('role'), 'status');
  assert.match(active().textContent, /正在保存/);
  gate.resolve(annotation(clear ? '' : 'updated', 2)); await pending;
  assert.ok(active() === (clear ? env.action('添加备注') : save));
  assert.ok(active().getClientRects().length && !active().disabled);
});

test('a conflict and explicit read keep keyboard access without allowing an overlapping write', async context => {
  const gate = deferred(); let reads = 0, writes = 0;
  const env = await editor(context, { detail: () => ++reads === 1 ? annotation() : gate.promise,
    save: () => { writes++; throw Object.assign(new Error('changed'), { status: 409 }); } });
  await env.edit('draft');
  const save = env.action('保存备注'), refresh = env.action('读取当前备注并保留草稿');
  save.focus(); await save.fire('click');
  assert.ok(env.ui.document.activeElement === refresh && !refresh.disabled && !refresh.hidden);
  const pending = refresh.fire('click'); await waitFor(() => reads === 2);
  assert.match(env.ui.document.activeElement.textContent, /正在读取/);
  assert.ok(refresh.disabled && save.disabled);
  await save.fire('click'); assert.equal(writes, 1);
  gate.resolve(annotation('remote', 1)); await pending;
  assert.equal(env.note().value, 'draft'); assert.ok(!save.disabled);
  assert.ok(env.ui.document.activeElement === env.note());
  save.focus(); env.ui.event('annotation', annotation('new remote', 2));
  await waitFor(() => save.disabled);
  assert.ok(env.ui.document.activeElement === refresh && !refresh.disabled && !refresh.hidden);
});

for (const change of ['event', '409']) test(`a second note conflict from ${change} removes the outdated comparison but keeps the draft`, async context => {
  let reads = 0;
  const env = await editor(context, { detail: () => ++reads === 1 ? annotation() : annotation('first remote note', 1),
    save: () => { throw Object.assign(new Error('changed'), { status: 409 }); } });
  const save = env.action('保存备注'), refresh = env.action('读取当前备注并保留草稿');
  const content = env.ui.elements.get('drawer-content');
  await env.edit('unsaved version'); await save.fire('click'); await refresh.fire('click');
  assert.match(content.textContent, /当前备注：first remote note/);
  if (change === 'event') env.ui.event('annotation', annotation('second remote note', 2));
  else await save.fire('click');
  await waitFor(() => save.disabled);
  assert.doesNotMatch(content.textContent, /first remote note/);
  assert.equal(env.note().value, 'unsaved version');
  assert.ok(!refresh.disabled && !refresh.hidden);
  assert.equal(reads, 2);
});

test('a late note save leaves a newly focused tab alone and an overlong draft never reads back a local validation error', async context => {
  const gate = deferred(); let reads = 0, writes = 0;
  const env = await editor(context, { detail: () => { reads++; return annotation(); }, save: () => { writes++; return gate.promise; } });
  await env.edit('字'.repeat(2001));
  const save = env.action('保存备注'), tab = env.action('完整回答');
  save.focus(); await save.fire('click');
  assert.equal(writes, 0); assert.equal(reads, 1);
  assert.equal(env.action('读取当前备注并保留草稿').hidden, true);
  assert.ok(env.ui.document.activeElement === save);
  await env.edit('字'.repeat(2000)); const pending = save.fire('click');
  await waitFor(() => writes === 1); tab.focus();
  gate.resolve(annotation('字'.repeat(2000), 1)); await pending;
  assert.ok(env.ui.document.activeElement === tab);
});

for (const protect of [true, false]) test(`${protect ? 'protecting' : 'unprotecting'} keeps Escape available and does not steal focus after a tab change`, async context => {
  const gate = deferred();
  const initial = { ...annotation('keep', 1), annotation: { note: 'keep', revision: 1, protected: !protect } };
  const env = await editor(context, { detail: () => initial, save: () => gate.promise });
  const button = env.ui.elements.get('drawer-tools').querySelector('.record-protect'), tab = env.action('完整回答');
  await waitFor(() => env.note().value === 'keep');
  button.focus(); const pending = button.fire('click');
  assert.ok(button.disabled && env.ui.document.activeElement === env.ui.elements.get('drawer-title'));
  if (!protect) tab.focus();
  gate.resolve({ ...annotation('keep', 2), annotation: { note: 'keep', revision: 2, protected: protect } }); await pending;
  assert.equal(button.getAttribute('aria-pressed'), String(protect)); assert.equal(button.disabled, false);
  assert.ok(env.ui.document.activeElement === (protect ? button : tab));
});

for (const result of ['saved', 'unconfirmed', 'locked']) test(`a ${result} protection request keeps its identity and focus across a reopen`, async context => {
  const gate = deferred(); let writes = 0, reads = 0;
  const env = await editor(context, { detail: () => { if (++reads === 2) throw new Error('read failed'); return annotation('saved', 1); },
    save: () => { writes++; return gate.promise; } });
  const protect = () => env.ui.elements.get('drawer-tools').querySelector('.record-protect');
  const drawer = env.ui.elements.get('drawer-content');
  await env.edit('draft'); protect().focus(); const request = protect().fire('click'); await waitFor(() => writes === 1);
  await env.reopen(); const reopened = protect(); assert.ok(reopened.disabled); assert.match(drawer.textContent, /正在保护/);
  await reopened.fire('click'); assert.equal(writes, 1); env.note().focus();
  if (result === 'saved') gate.resolve({ ...annotation('saved', 2), annotation: { protected: true, note: 'saved', revision: 2 } });
  else gate.reject(Object.assign(new Error(result === 'locked' ? '清理尚未完成' : 'unknown'), { status: result === 'locked' ? 423 : 503 }));
  await request;
  assert.equal(reopened.disabled, result !== 'saved'); assert.equal(env.note().value, 'draft');
  assert.ok(env.ui.document.activeElement === env.note()); assert.equal(writes, 1);
  assert.equal(reads, result === 'unconfirmed' ? 2 : 1);
  assert.match(drawer.textContent, result === 'saved' ? /会跳过自动和手动清理/ : result === 'unconfirmed' ? /重新打开详情核对/ : /清理尚未完成/);
  assert.doesNotMatch(drawer.textContent, /正在保护/);
  if (result === 'unconfirmed') assert.equal(reopened.getAttribute('aria-pressed'), 'mixed');
});

test('a protection check never rolls back the known per-record revision even when the global revision advances', async context => {
  let reads = 0;
  const env = await editor(context, { detail: () => {
    if (++reads === 1) return annotation('saved', 3);
    if (reads === 2) return { ...annotation('outdated', 1), revision: 8 };
    if (reads === 3) return { runId: record.id, revision: 9, annotation: null };
    return { runId: record.id, revision: 10, runRevision: 4, annotation: null };
  }, save: () => { throw Object.assign(new Error('changed'), { status: 409 }); } });
  const protect = () => env.ui.elements.get('drawer-tools').querySelector('.record-protect');
  await protect().fire('click');
  assert.equal(env.note().value, 'saved'); assert.ok(protect().disabled);
  await env.reopen(); assert.equal(env.note().value, 'saved'); assert.ok(protect().disabled);
  const retry = env.action('重试读取'); await waitFor(() => !retry.hidden); await retry.fire('click');
  await waitFor(() => !protect().disabled); assert.equal(env.note().value, ''); assert.equal(reads, 4);
});

test('protection feedback changes with later external updates and ignores a stale event', async context => {
  const protectedNote = { ...annotation('keep', 1), annotation: { note: 'keep', revision: 1, protected: true } };
  const env = await editor(context, { save: () => protectedNote });
  const button = env.ui.elements.get('drawer-tools').querySelector('.record-protect');
  const content = env.ui.elements.get('drawer-content');
  await button.fire('click');
  assert.match(content.textContent, /会跳过自动和手动清理/);
  env.ui.event('annotation', annotation('keep', 2));
  await waitFor(() => button.getAttribute('aria-pressed') === 'false');
  assert.doesNotMatch(content.textContent, /会跳过自动和手动清理/);
  assert.match(content.textContent, /解除保护/);
  env.ui.event('annotation', { ...annotation('keep', 3), annotation: { note: 'keep', revision: 3, protected: true } });
  await waitFor(() => button.getAttribute('aria-pressed') === 'true');
  env.ui.event('annotation', annotation('keep', 2));
  assert.match(content.textContent, /会跳过自动和手动清理/);
  assert.doesNotMatch(content.textContent, /解除保护/);
});

for (const status of [400, 409, 503]) test(`a late ${status} note-save failure cannot replace a newer reopened editor draft`, async t => {
  const gate = deferred(); let requests = 0;
  const env = await editor(t, { save: () => { requests++; return gate.promise; } });
  await env.edit('submitted version A'); const pending = env.action('保存备注').fire('click'); await waitFor(() => requests === 1);
  await env.reopen(); await env.edit('newer unsaved version B');
  gate.reject(Object.assign(new Error('synthetic rejection'), { status })); await pending;
  if (status === 409) assert.equal(env.action('保存备注').disabled, true);
  assert.equal(env.note().value, 'newer unsaved version B'); await env.reopen();
  assert.equal(env.note().value, 'newer unsaved version B', 'The shared draft must remain the newer editor version');
});

test('a late current-note refresh cannot replace the newer reopened editor draft', async t => {
  const gate = deferred(); let reads = 0;
  const env = await editor(t, { save: () => { throw Object.assign(new Error('synthetic conflict'), { status: 409 }); }, detail: () => ++reads === 1 ? annotation() : gate.promise });
  await env.edit('submitted version A'); await env.action('保存备注').fire('click');
  const pending = env.action('读取当前备注并保留草稿').fire('click'); await waitFor(() => reads === 2);
  await env.reopen(); await env.edit('newer unsaved version B'); gate.resolve(annotation('server note', 1)); await pending;
  assert.equal(env.note().value, 'newer unsaved version B'); await env.reopen();
  assert.equal(env.note().value, 'newer unsaved version B');
});

test('a late success from a closed note editor keeps the newer reopened draft', async t => {
  const gate = deferred(); let requests = 0, next;
  const env = await editor(t, { save: input => {
    if (++requests === 1) return gate.promise;
    next = input; return annotation(input.note, 2);
  } });
  await env.edit('submitted version A'); const pending = env.action('保存备注').fire('click'); await waitFor(() => requests === 1);
  await env.reopen(); await env.edit('newer unsaved version B'); gate.resolve(annotation('submitted version A', 1)); await pending;
  assert.equal(env.action('保存备注').disabled, false);
  assert.equal(env.note().value, 'newer unsaved version B'); await env.reopen(); assert.equal(env.note().value, 'newer unsaved version B');
  await env.action('保存备注').fire('click');
  assert.equal(next.expectedRunRevision, 1); assert.equal(next.note, 'newer unsaved version B');
});

test('a late success cannot clear a newer draft that reuses its text after another server revision', async t => {
  const gate = deferred(); let requests = 0;
  const env = await editor(t, { save: () => { requests++; return gate.promise; } });
  await env.edit('wanted text'); const pending = env.action('保存备注').fire('click'); await waitFor(() => requests === 1);
  await env.ui.elements.get('drawer-close').fire('click'); env.ui.event('annotation', annotation('newer server text', 2));
  await waitFor(() => env.ui.elements.get('connection').getAttribute('aria-label') === '已连接 Magpie');
  await new Promise(resolve => setImmediate(resolve)); await env.reopen();
  assert.equal(env.note().value, 'wanted text', 'The original unsaved draft survives opening against a newer server revision');
  await env.edit('wanted text'); gate.resolve(annotation('wanted text', 1)); await pending;
  await env.reopen(); assert.equal(env.note().value, 'wanted text', 'Matching text does not let an obsolete acknowledgement delete a newer editor draft');
});

test('a current note editor retains edits made while its save is awaiting a rejection', async t => {
  const gate = deferred(); let requests = 0;
  const env = await editor(t, { save: () => { requests++; return gate.promise; } });
  await env.edit('submitted version A'); const pending = env.action('保存备注').fire('click'); await waitFor(() => requests === 1);
  await env.edit('continued version B'); gate.reject(Object.assign(new Error('synthetic conflict'), { status: 409 })); await pending;
  await env.reopen(); assert.equal(env.note().value, 'continued version B');
  assert.equal(env.action('保存备注').disabled, true);
  assert.equal(env.action('读取当前备注并保留草稿').hidden, false);
  await env.action('保存备注').fire('click'); assert.equal(requests, 1);
});

test('a current note refresh retains edits made during its read and advances the explicit-save revision', async t => {
  const gate = deferred(); let reads = 0, requests = 0, submitted;
  const env = await editor(t, { save: input => { if (++requests === 1) throw Object.assign(new Error('synthetic conflict'), { status: 409 }); submitted = input; return annotation(input.note, 2); },
    detail: () => ++reads === 1 ? annotation() : gate.promise });
  await env.edit('submitted version A'); await env.action('保存备注').fire('click');
  const pending = env.action('读取当前备注并保留草稿').fire('click'); await waitFor(() => reads === 2);
  await env.edit('continued version B'); gate.resolve(annotation('server note', 1)); await pending;
  assert.equal(env.note().value, 'continued version B'); await env.action('保存备注').fire('click');
  assert.equal(submitted.expectedRunRevision, 1); assert.equal(submitted.note, 'continued version B');
});

test('closing a note editor during a failed save preserves its existing draft without requiring a reopen first', async t => {
  const gate = deferred(); let requests = 0;
  const env = await editor(t, { save: () => { requests++; return gate.promise; } });
  await env.edit('draft kept across close'); const pending = env.action('保存备注').fire('click'); await waitFor(() => requests === 1);
  await env.ui.elements.get('drawer-close').fire('click'); gate.reject(Object.assign(new Error('synthetic conflict'), { status: 409 })); await pending;
  await env.reopen(); assert.equal(env.note().value, 'draft kept across close');
});

test('a current note save whose reply is lost reconciles the committed note without repeating the write', async t => {
  let committed = false, requests = 0;
  const env = await editor(t, { save: () => { requests++; committed = true; throw new Error('synthetic reply lost'); }, detail: () => committed ? annotation('saved once', 1) : annotation() });
  await env.edit('saved once'); await env.action('保存备注').fire('click'); await env.reopen();
  assert.equal(requests, 1); assert.equal(env.note().value, 'saved once');
  assert.equal(env.action('保存备注').disabled, false);
});

for (const reconciliation of [false, true]) test(`a current editor keeps its newer server conflict after a stale ${reconciliation ? 'lost-reply reconciliation' : 'save acknowledgement'}`, async t => {
  const gate = deferred(); let requests = 0, reads = 0;
  const env = await editor(t, { save: () => { requests++; return gate.promise; }, detail: () => ++reads === 1 ? annotation() : annotation('submitted A', 1) });
  await env.edit('submitted A'); const pending = env.action('保存备注').fire('click'); await waitFor(() => requests === 1);
  env.ui.event('annotation', annotation('independent server version', 2));
  await waitFor(() => env.action('保存备注').disabled && !env.action('读取当前备注并保留草稿').hidden);
  if (reconciliation) gate.reject(new Error('synthetic lost reply')); else gate.resolve(annotation('submitted A', 1));
  await pending;
  assert.equal(env.action('保存备注').disabled, true, 'The known newer conflict still requires an explicit read');
  assert.equal(env.action('读取当前备注并保留草稿').hidden, false);
  assert.equal(env.note().value, 'submitted A'); await env.reopen(); assert.equal(env.note().value, 'submitted A', 'The conflicted draft remains available after reopening');
});

test('a current-note refresh captured before a newer event cannot reset the known revision or clear its conflict', async t => {
  const gate = deferred(); let reads = 0;
  const env = await editor(t, { save: () => { throw Object.assign(new Error('synthetic conflict'), { status: 409 }); }, detail: () => ++reads === 1 ? annotation() : gate.promise });
  await env.edit('draft retained'); await env.action('保存备注').fire('click');
  const pending = env.action('读取当前备注并保留草稿').fire('click'); await waitFor(() => reads === 2);
  env.ui.event('annotation', annotation('newer server version', 2));
  await waitFor(() => env.action('保存备注').disabled);
  gate.resolve(annotation('older captured note', 1)); await pending;
  assert.equal(env.action('保存备注').disabled, true); assert.equal(env.action('读取当前备注并保留草稿').hidden, false);
  await env.reopen(); assert.equal(env.note().value, 'draft retained');
});
