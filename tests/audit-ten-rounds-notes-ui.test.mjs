import test from 'node:test';
import assert from 'node:assert/strict';
import { uiHarness } from './ui-harness.mjs';
import { waitFor } from './helpers.mjs';

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const record = { id: 'notes-ten-rounds', batchId: 'notes-ten-rounds-batch', kind: 'candy', status: 'completed', model: 'fixture/one', createdAt: '2026-12-08T01:00:00Z', content: '21', candy: { verdict: 'match', answer: 21, expected: 21 } };
const annotation = (note = '', revision = 0) => ({ runId: record.id, revision, runRevision: revision, annotation: revision ? { protected: false, note, revision } : null });
async function editor(t, { save = async () => annotation(), detail = async () => annotation() } = {}) {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [record], defaultPrompt: 'synthetic', candyAvailable: true, notesAvailable: true, annotationsAvailable: true },
    detail: async () => ({ ...record, annotation: await detail() }), annotations: save, search: '?view=candy' });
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

for (const status of [400, 409, 503]) test(`a late ${status} note-save failure cannot replace a newer reopened editor draft`, async t => {
  const gate = deferred(); let requests = 0;
  const env = await editor(t, { save: () => { requests++; return gate.promise; } });
  await env.edit('submitted version A'); const pending = env.action('保存备注').fire('click'); await waitFor(() => requests === 1);
  await env.reopen(); await env.edit('newer unsaved version B');
  gate.reject(Object.assign(new Error('synthetic rejection'), { status })); await pending;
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
  const gate = deferred(); let requests = 0;
  const env = await editor(t, { save: () => { requests++; return gate.promise; } });
  await env.edit('submitted version A'); const pending = env.action('保存备注').fire('click'); await waitFor(() => requests === 1);
  await env.reopen(); await env.edit('newer unsaved version B'); gate.resolve(annotation('submitted version A', 1)); await pending;
  assert.equal(env.note().value, 'newer unsaved version B'); await env.reopen(); assert.equal(env.note().value, 'newer unsaved version B');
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
