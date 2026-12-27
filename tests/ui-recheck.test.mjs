import test from 'node:test';
import assert from 'node:assert/strict';
import { uiHarness } from './ui-harness.mjs';
import { waitFor } from './helpers.mjs';
import { createAccountTargets } from '../ui/account-targets.mjs';

const record = (id, model = 'fixture/model-a') => ({ id, batchId: id, model, kind: 'candy', status: 'completed', createdAt: '2026-11-23T00:00:00Z', content: '最终答案：21' });
const find = (ui, root, label) => ui.descendants(ui.elements.get(root), 'button').find(control => control.textContent === label);

test('history ignores blank conditions, trims text and names the effective conditions in the tooltip', async context => {
  const runs = [record('a'), record('b', 'fixture/model-b')];
  const ui = await uiHarness({ bootstrap: { models: [], runs, defaultPrompt: 'test', notesAvailable: true }, search: '?view=history' });
  context.after(() => ui.closeStream());
  const items = () => ui.descendants(ui.elements.get('history-list')).filter(control => control.className === 'history-item');
  await waitFor(() => items().length === 2);
  const search = ui.elements.get('history-search'), tools = ui.elements.get('history-tools');
  search.value = '   '; await search.fire('input');
  assert.equal(items().length, 2);
  search.value = '  model-a  '; await search.fire('input');
  assert.equal(items().length, 1);
  await tools.fire('click');
  const field = label => ui.descendants(ui.elements.get('drawer-content')).find(control => control.getAttribute('aria-label') === label);
  field('模型名称或标识').value = '  model-a  ';
  field('账号名称或标识').value = '   ';
  field('请求通道').value = 'gateway'; field('实际客户端').value = 'standard'; field('对照角色').value = 'single';
  await find(ui, 'drawer-content', '应用筛选').fire('click');
  assert.equal(items().length, 1);
  assert.equal(ui.elements.get('history-tools-label').textContent, '筛选中 · 4');
  assert.equal(tools.title, '已应用：模型、请求通道、实际客户端、对照角色');
  await ui.elements.get('drawer-close').fire('click'); await tools.fire('click');
  assert.equal(field('账号名称或标识').value, '');
  assert.equal(field('模型名称或标识').value, 'model-a');
});

test('clearing history filters resets the visible type and source as well as search and drawer fields', async context => {
  const runs = [record('a'), { ...record('b'), kind: 'pelican', favoriteId: 'favorite' }];
  const ui = await uiHarness({ bootstrap: { models: [], runs, defaultPrompt: 'test', notesAvailable: true }, search: '?view=history' });
  context.after(() => ui.closeStream());
  const items = () => ui.descendants(ui.elements.get('history-list')).filter(control => control.className === 'history-item');
  await waitFor(() => items().length === 2);
  const type = ui.elements.get('history-filter'), source = ui.elements.get('history-source'), search = ui.elements.get('history-search');
  type.value = 'candy'; source.value = 'manual'; search.value = 'model-a'; await search.fire('input');
  assert.equal(items().length, 1);
  await ui.elements.get('history-tools').fire('click');
  await find(ui, 'drawer-content', '清除筛选').fire('click');
  assert.deepEqual([type.value, source.value, search.value], ['', '', '']);
  assert.equal(items().length, 2);
});

test('active history conditions remain visible after closing the filter panel and clear with the filter', async t => {
  const runs = [record('a'), record('b', 'fixture/model-b')];
  const ui = await uiHarness({ bootstrap: { models: [], runs, defaultPrompt: 'test', notesAvailable: true }, search: '?view=history' });
  t.after(() => ui.closeStream()); await waitFor(() => !ui.elements.get('history-panel').hidden);
  await ui.elements.get('history-tools').fire('click');
  const controls = ui.descendants(ui.elements.get('drawer-content'));
  controls.find(control => control.getAttribute('aria-label') === '模型名称或标识').value = 'model-a';
  controls.find(control => control.getAttribute('aria-label') === '保护状态').value = 'no';
  await find(ui, 'drawer-content', '应用筛选').fire('click'); await ui.elements.get('drawer-close').fire('click');
  assert.equal(ui.descendants(ui.elements.get('history-list')).filter(control => control.className === 'history-item').length, 1);
  assert.match(ui.elements.get('history-tools').getAttribute('aria-label') || '', /2.*条件/, 'Unprotected is an active condition even though its value is false');
  await ui.elements.get('history-tools').fire('click'); await find(ui, 'drawer-content', '清除筛选').fire('click'); await ui.elements.get('drawer-close').fire('click');
  assert.equal(ui.descendants(ui.elements.get('history-list')).filter(control => control.className === 'history-item').length, 2);
  assert.doesNotMatch(ui.elements.get('history-tools').getAttribute('aria-label') || '', /已应用/);
});

test('a conflicting annotation disables saving until the current annotation is read while preserving the draft', async t => {
  const run = record('note'); let annotation = null, revision = 0, submitted;
  const ui = await uiHarness({ bootstrap: { models: [], runs: [run], defaultPrompt: 'test', notesAvailable: true, annotationsAvailable: true }, search: '?view=candy',
    detail: () => ({ ...run, annotation: { runId: run.id, revision, runRevision: revision, annotation } }),
    annotations: input => { submitted = input; annotation = { note: input.note, revision: ++revision }; return { runId: run.id, revision, runRevision: revision, annotation }; } });
  t.after(() => ui.closeStream()); await (await waitFor(() => find(ui, 'candy-results', '查看详情'))).fire('click');
  const note = ui.descendants(ui.elements.get('drawer-content'), 'textarea').find(control => control.getAttribute('aria-label') === '记录备注');
  note.value = '保留的本地草稿'; await note.fire('input'); annotation = { note: '其他页面的备注', revision: 1 }; revision = 1;
  ui.event('annotation', { runId: run.id, revision, runRevision: revision, annotation });
  await waitFor(() => ui.descendants(ui.elements.get('drawer-content')).some(control => /备注.*已更新/.test(control.textContent)));
  const save = find(ui, 'drawer-content', '保存备注'); assert.equal(save.disabled, true, 'A visible save button must not look available when its click is ignored');
  await find(ui, 'drawer-content', '读取当前备注并保留草稿').fire('click');
  assert.ok(ui.descendants(ui.elements.get('drawer-content'), 'p').some(control => control.textContent === '当前备注：其他页面的备注'));
  assert.equal(note.value, '保留的本地草稿'); assert.equal(save.disabled, false); await save.fire('click');
  assert.equal(submitted.expectedRunRevision, 1); assert.equal(submitted.note, '保留的本地草稿');
  assert.equal(ui.descendants(ui.elements.get('drawer-content'), 'p').some(control => control.textContent === '当前备注：其他页面的备注'), false, 'A successful save must retire the previously reviewed remote note');
});

async function cancellationUI(run, cancel, events = new ReadableStream()) {
  return uiHarness({ search: `?view=${run.kind === 'pelican' ? 'current' : run.kind}`, request: async path => {
    if (path === 'api/events') return new Response(events);
    if (path === 'api/bootstrap') return Response.json({ models: [], runs: [run], defaultPrompt: 'test', batchCancel: true, candyAvailable: true, fingerprintAvailable: true });
    if (path.endsWith('/cancel')) return cancel(path);
    return Response.json({ ...run, status: 'cancelled' });
  } });
}

for (const [kind, results, label] of [['pelican', 'results', '取消生成'], ['candy', 'candy-results', '取消糖果测试'], ['fingerprint', 'fingerprint-results', '取消指纹检测']]) {
  test(`${kind} cancellation keeps focus and removes the failed attempt's message after retry`, async () => {
    const run = { ...record('cancel-card'), kind, status: 'running' }; let calls = 0;
    const ui = await cancellationUI(run, path => {
      assert.equal(path, 'api/runs/cancel-card/cancel');
      return ++calls === 1 ? Response.json({ error: '取消卡片失败' }, { status: 503 }) : Response.json({ ...run, status: 'cancelled' });
    });
    const cancel = await waitFor(() => ui.descendants(ui.elements.get(results), 'button').find(button => button.getAttribute('aria-label') === label));
    cancel.focus(); await cancel.fire('click');
    assert.equal(ui.elements.get('notice').textContent, '取消卡片失败');
    assert.ok(ui.document.activeElement === cancel);
    await cancel.fire('click');
    assert.equal(calls, 2); assert.equal(cancel.hidden, true);
    assert.equal(ui.elements.get('notice').hidden, true);
    assert.ok(ui.document.activeElement === find(ui, results, '查看详情'));
  });
}

test('batch cancellation retry clears only its own failure and leaves the keyboard in the results', async () => {
  const run = { ...record('cancel-group'), status: 'running' }; let calls = 0;
  const ui = await cancellationUI(run, path => {
    assert.equal(path, 'api/batches/cancel-group/cancel');
    return ++calls === 1 ? Response.json({ error: '本批取消失败' }, { status: 503 }) : Response.json({ runs: [{ ...run, status: 'cancelled' }] });
  });
  await waitFor(() => find(ui, 'candy-results', '查看详情'));
  const cancel = ui.elements.get('candy-cancel'), results = ui.elements.get('candy-scroll');
  cancel.focus(); const first = cancel.fire('click');
  assert.ok(ui.document.activeElement === results, 'Do not drop keyboard focus while the cancel button is disabled');
  await first;
  assert.equal(ui.elements.get('notice').textContent, '本批取消失败');
  assert.ok(ui.document.activeElement === cancel);
  await cancel.fire('click');
  assert.equal(calls, 2); assert.equal(cancel.hidden, true);
  assert.equal(ui.elements.get('notice').hidden, true);
  assert.ok(ui.document.activeElement === results);
});

test('pending batch cancellation also disables the same batch and its cards in history', async () => {
  const run = { ...record('same-batch'), status: 'running' }; let complete;
  const ui = await cancellationUI(run, () => new Promise(resolve => { complete = resolve; }));
  await waitFor(() => find(ui, 'candy-results', '查看详情'));
  const cancel = ui.elements.get('candy-cancel'); cancel.focus();
  const pending = cancel.fire('click'); await waitFor(() => complete);
  const tab = ui.elements.get('history-tab'); tab.focus(); await tab.fire('click');
  const row = ui.descendants(ui.elements.get('history-list')).find(item => item.className === 'history-row');
  await row.fire('click');
  const card = ui.descendants(ui.elements.get('history-results'), 'button').find(button => button.getAttribute('aria-label') === '取消糖果测试');
  const group = ui.elements.get('history-cancel');
  assert.equal(group.disabled, true); assert.equal(card.disabled, true);
  complete(Response.json({ error: '取消未确认' }, { status: 503 })); await pending;
  assert.equal(group.disabled, false); assert.equal(card.disabled, false); assert.equal(cancel.disabled, false);
});

test('late batch cancellation keeps a newer notice and does not move focus back from history', async () => {
  const run = { ...record('late-cancel'), status: 'running' }; let complete, events;
  const stream = new ReadableStream({ start(controller) { events = controller; } });
  const ui = await cancellationUI(run, () => new Promise(resolve => { complete = resolve; }), stream);
  await waitFor(() => find(ui, 'candy-results', '查看详情'));
  const cancel = ui.elements.get('candy-cancel'); cancel.focus();
  const pending = cancel.fire('click'); await waitFor(() => complete);
  const tab = ui.elements.get('history-tab'); tab.focus(); await tab.fire('click');
  events.enqueue(new TextEncoder().encode('event: queue-error\ndata: {"error":"队列仍需检查"}\n\n'));
  await waitFor(() => ui.elements.get('notice').textContent === '队列仍需检查');
  complete(Response.json({ runs: [{ ...run, status: 'cancelled' }] })); await pending;
  assert.equal(ui.elements.get('notice').textContent, '队列仍需检查');
  assert.ok(ui.document.activeElement === tab);
});

test('a successful note save restores focus after temporarily disabling its button', async t => {
  const run = record('note-focus'); let revision = 0, ui;
  ui = await uiHarness({ bootstrap: { models: [], runs: [run], defaultPrompt: 'test', notesAvailable: true, annotationsAvailable: true }, search: '?view=candy',
    detail: () => ({ ...run, annotation: { runId: run.id, revision, runRevision: revision, annotation: null } }),
    annotations: async input => { if (ui.document.activeElement === save) ui.document.activeElement = null; revision++; return { runId: run.id, revision, runRevision: revision, annotation: { note: input.note, revision } }; } });
  t.after(() => ui.closeStream()); await (await waitFor(() => find(ui, 'candy-results', '查看详情'))).fire('click');
  const note = ui.descendants(ui.elements.get('drawer-content'), 'textarea').find(control => control.getAttribute('aria-label') === '记录备注');
  note.value = '保存后仍可用 Escape 关闭'; await note.fire('input');
  const save = find(ui, 'drawer-content', '保存备注'); save.focus(); await save.fire('click');
  assert.equal(ui.document.activeElement, save, 'Saving disables the button and browser focus falls back to BODY; restore it after confirmation');
});

test('retrying a failed detail keeps Escape available without stealing focus when the response arrives', async context => {
  const run = record('retry-focus'); let reads = 0, finishRead;
  const ui = await uiHarness({ bootstrap: { models: [], runs: [run], defaultPrompt: 'test' }, search: '?view=candy',
    detail: () => {
      if (++reads === 1) throw new Error('Temporary read failure');
      return new Promise(resolve => { finishRead = resolve; });
    } });
  context.after(() => ui.closeStream());
  const opener = await waitFor(() => find(ui, 'candy-results', '查看详情'));
  await opener.fire('click');
  const retry = await waitFor(() => find(ui, 'drawer-content', '重试读取'));
  await waitFor(() => !retry.hidden && reads === 1);
  retry.focus();
  const pending = retry.fire('click');
  await waitFor(() => finishRead);
  assert.equal(retry.hidden, true);
  assert.ok(ui.document.activeElement === ui.elements.get('drawer-title'), 'Focus must leave the retry button before it disappears');
  const params = find(ui, 'drawer-content', '参数');
  params.focus(); await params.fire('click');
  finishRead(run); await pending;
  await waitFor(() => !find(ui, 'drawer-tools', '复制请求诊断').disabled);
  assert.ok(ui.document.activeElement === params);
  await ui.elements.get('favorite-drawer').fire('keydown', { key: 'Escape' });
  assert.equal(ui.elements.get('favorite-drawer').hidden, true);
  assert.ok(ui.document.activeElement === opener);
});

async function trackedResults(context, runs, detail, search = '') {
  const ui = await uiHarness({ bootstrap: { models: [], runs, defaultPrompt: 'test', fingerprintAvailable: true, candyAvailable: true },
    intersection: true, trackCollections: true, detail, search });
  context.after(() => ui.closeStream());
  const index = await waitFor(() => ui.trackedMaps.find(map => map.get(runs[0].id)?.id === runs[0].id));
  return { ui, index };
}

test('idle result details retain recently revisited animations and reload evicted previews only once', async context => {
  const runs = Array.from({ length: 19 }, (_, position) => ({ id: `preview-${position}`, batchId: 'batch', model: `fixture/model-${position}`,
    kind: 'pelican', status: 'completed', createdAt: '2026-12-24T10:00:00Z', hasHTML: true, contentChars: 12, prompt: 'test' }));
  const reads = new Map();
  const { ui, index } = await trackedResults(context, runs, id => {
    reads.set(id, (reads.get(id) || 0) + 1);
    return { ...runs.find(run => run.id === id), html: `<html>${id}</html>`, content: 'saved output', previewUrl: `preview/${id}/${reads.get(id)}` };
  });
  const zones = ui.descendants(ui.elements.get('results')).filter(item => item.className === 'preview-zone');
  const visit = async position => {
    ui.intersect(zones[position], true);
    return waitFor(() => ui.descendants(zones[position], 'iframe')[0]);
  };
  const leave = async position => { ui.intersect(zones[position], false); await Promise.resolve(); };
  const pinned = await visit(0);
  for (let position = 1; position <= 16; position++) { await visit(position); await leave(position); }
  await visit(1); await leave(1);
  await visit(17); await leave(17);
  assert.equal([...index.values()].filter(run => run.loaded).length, 17, '16 idle records plus one visible preview');
  assert.equal(ui.descendants(zones[0], 'iframe')[0], pinned);
  assert.ok(index.get('preview-1').loaded);
  const cold = index.get('preview-2');
  assert.ok(!cold.html && !cold.content && !cold.previewUrl && !cold.loaded);
  assert.equal(cold.contentChars, 12); assert.equal(cold.hasHTML, true); assert.equal(cold.prompt, 'test');
  assert.equal((await visit(2)).src, 'preview/preview-2/2');
  assert.ok(index.get('preview-2') === cold);
  assert.equal(reads.get('preview-0'), 1); assert.equal(reads.get('preview-1'), 1);
  await ui.elements.get('history-tab').fire('click');
  assert.equal([...index.values()].filter(run => run.loaded).length, 16);
  ui.event('removed', { ids: runs.map(run => run.id) }); await waitFor(() => index.size === 0);
  assert.equal(ui.observed.size, 0);
});

test('idle result details enforce the text budget after a late read without disturbing an open drawer', async context => {
  const runs = Array.from({ length: 3 }, (_, position) => ({ id: `large-${position}`, batchId: 'group', model: 'fixture/large',
    kind: 'candy', status: 'completed', grade: { answer: 21, verdict: 'match' }, createdAt: '2026-12-24T10:00:00Z' }));
  const late = Promise.withResolvers(), reads = [];
  const detail = run => ({ ...run, content: 'answer 21', reasoning: '大'.repeat(3 * 1024 * 1024) });
  const { ui, index } = await trackedResults(context, runs, id => {
    reads.push(id); return id === runs[2].id ? late.promise : detail(runs.find(run => run.id === id));
  }, '?view=candy');
  const buttons = ui.descendants(ui.elements.get('candy-results'), 'button').filter(item => item.textContent === '查看详情');
  for (const [position, control] of buttons.entries()) {
    await control.fire('click');
    if (position !== 2) await waitFor(() => index.get(runs[position].id).loaded);
    await ui.elements.get('drawer-close').fire('click');
  }
  await buttons[0].fire('click'); late.resolve(detail(runs[2]));
  await waitFor(() => index.get(runs[2].id).loaded);
  assert.ok(index.get(runs[0].id).reasoning);
  await find(ui, 'drawer-tools', '复制回答').fire('click'); assert.deepEqual(ui.copied, ['answer 21']);
  await ui.elements.get('drawer-close').fire('click');
  assert.equal([...index.values()].filter(run => run.reasoning).length, 2);
  assert.ok(!index.get(runs[1].id).loaded && !index.get(runs[1].id).content);
  assert.equal(index.get(runs[1].id).grade.answer, 21);
  assert.equal(reads.length, 3);
});

test('idle result details release oversized fingerprint data but retain the sample summary and diagnostic', async context => {
  const run = { id: 'samples', batchId: 'samples', kind: 'fingerprint', model: 'fixture/probe', createdAt: '2026-12-24T10:00:00Z',
    status: 'error', diagnostic: { code: 'timeout' }, fingerprint: { samples: [{ state: 'failed', count: 0 }], completed: 1 } };
  let reads = 0;
  const { ui, index } = await trackedResults(context, [run], () => ({ ...run, samples: [{ state: 'failed', raw_text: `sample-${++reads}` }],
    challenges: [{ prompt: 'fixture' }], analysis: { results: [], metadata: 'x'.repeat(8 * 1024 * 1024) } }), '?view=fingerprint');
  const opener = find(ui, 'fingerprint-results', '查看详情'), saved = index.get(run.id);
  await opener.fire('click'); await waitFor(() => saved.loaded);
  assert.equal(saved.samples[0].raw_text, 'sample-1');
  await ui.elements.get('drawer-close').fire('click');
  assert.ok(!saved.samples && !saved.challenges && !saved.analysis && !saved.loaded);
  assert.equal(saved.fingerprint.samples[0].state, 'failed'); assert.equal(saved.diagnostic.code, 'timeout');
  await opener.fire('click'); await waitFor(() => saved.loaded);
  assert.match(ui.elements.get('drawer-content').textContent, /sample-2/);
  assert.equal(reads, 2);
});

test('idle result details discard completed streaming buffers even without opening a drawer or running animation frames', async context => {
  const runs = ['partial', 'other'].map(id => ({ id, batchId: 'stream', kind: 'candy', status: 'running', model: `fixture/${id}`, createdAt: '2026-12-24T10:00:00Z' }));
  const finished = { ...runs[0], status: 'completed', contentChars: 7, reasoningChars: 5, usageRevision: 3, grade: { answer: 21, verdict: 'match' } };
  let reads = 0;
  const { ui, index } = await trackedResults(context, runs, () => { reads++; return { ...finished, content: 'full 21', reasoning: 'saved' }; }, '?view=candy');
  for (const run of runs) ui.event('delta', { id: run.id, content: 'partial', reasoning: 'draft', contentChars: 7, reasoningChars: 5 });
  await waitFor(() => index.get('partial').content && index.get('other').content);
  ui.event('hello', { runs: [finished, runs[1]] });
  const saved = index.get('partial'); await waitFor(() => saved.status === 'completed');
  assert.ok(!saved.content && !saved.reasoning);
  assert.equal(saved.contentChars, 7); assert.equal(saved.usageRevision, 3); assert.equal(reads, 0);
  assert.equal(index.get('other').reasoning, 'draft');
  await find(ui, 'candy-results', '查看详情').fire('click'); await waitFor(() => saved.loaded);
  assert.equal(saved.content, 'full 21'); assert.equal(reads, 1);
});

test('account confirmation waits for the cache response before accepting an unavailable previous account', async t => {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'test' } }); t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get('generate').disabled);
  let resolveRead, applied; const body = ui.elements.get('drawer-content'), footer = ui.elements.get('drawer-footer');
  const targets = createAccountTargets({ document: ui.document, api: () => new Promise(resolve => { resolveRead = resolve; }),
    openDrawer: () => { ui.elements.get('favorite-drawer').hidden = false; return body; }, closeDrawer: () => { ui.elements.get('favorite-drawer').hidden = true; }, footer: () => footer });
  const pending = targets.open({ id: 'fixture/model-a', provider: 'fixture' }, null, { initial: [{ mode: 'pinned', id: 'previous-account' }], onApply: accounts => { applied = accounts; } });
  await waitFor(() => resolveRead);
  const apply = find(ui, 'drawer-footer', '确认账号选择'); assert.equal(apply.disabled, true, 'The previous cached account must not be confirmed before refreshing its availability');
  assert.equal(find(ui, 'drawer-content', '刷新账号').disabled, true);
  resolveRead({ capabilities: { pinned: true }, accounts: [{ id: 'previous-account', enabled: false }] }); await pending;
  await apply.fire('click'); assert.equal(applied, undefined);
  const automatic = ui.descendants(body, 'input').find(control => control.getAttribute('aria-label') === '自动分配'); automatic.checked = true; await automatic.fire('change');
  await apply.fire('click'); assert.deepEqual(applied, [{ mode: 'auto' }]);
});

function liveFingerprint(revision) {
  const complete = revision > 1;
  const samples = [
    { state: complete ? 'complete' : 'streaming', count: complete ? 3 : 1, expectedCount: 3 },
    { state: 'waiting', count: 0, expectedCount: 3 }, { state: 'waiting', count: 0, expectedCount: 3 },
  ];
  const run = { id: 'live-probe', batchId: 'probe', model: 'fixture/probe', kind: 'fingerprint', status: 'running',
    createdAt: '2026-12-24T10:00:00Z', revision, fingerprint: { samples, completed: Number(complete), valid: Number(complete) } };
  const detail = { ...run, samples: samples.map(({ state, count, expectedCount }) => ({ state, count, expected_count: expectedCount,
    raw_text: count ? complete ? '11,22,33' : '11' : '' })) };
  return { run, detail };
}

async function advanceDetailTimers(ui) {
  for (const timer of [...ui.timers.keys()]) ui.runTimer(timer);
  ui.flushFrames();
  await new Promise(resolve => setImmediate(resolve));
}

for (const closed of [false, true]) test(`fingerprint detail refreshes a finished sample ${closed ? 'when reopened' : 'while open'} before the run ends`, async context => {
  const first = liveFingerprint(1), latest = liveFingerprint(2);
  let current = first, reads = 0;
  const { ui, index } = await trackedResults(context, [first.run], () => { reads++; return current.detail; }, '?view=fingerprint');
  const opener = find(ui, 'fingerprint-results', '查看详情'), saved = index.get(first.run.id);
  await opener.fire('click'); await waitFor(() => saved.loaded);
  assert.equal(saved.samples[0].raw_text, '11');
  if (closed) await ui.elements.get('drawer-close').fire('click');
  current = latest;
  ui.event('run', { run: latest.run });
  ui.event('run', { run: latest.run });
  await waitFor(() => saved.revision === latest.run.revision);
  await advanceDetailTimers(ui);
  if (closed) {
    assert.equal(reads, 1, 'Do not load raw samples for a closed drawer');
    await opener.fire('click'); await advanceDetailTimers(ui);
  }
  assert.equal(reads, 2, 'A finished sample should cause one refresh, even with a duplicate summary');
  assert.equal(saved.status, 'running');
  assert.match(ui.elements.get('drawer-content').textContent, /11,22,33/);
  await find(ui, 'drawer-tools', '复制采样').fire('click');
  assert.match(ui.copied[0], /11,22,33/);
});

for (const action of ['stay', 'close', 'finish']) test(`fingerprint detail coalesces a burst without copying stale samples: ${action}`, async context => {
  let current = liveFingerprint(1), reads = 0;
  const { ui, index } = await trackedResults(context, [current.run], () => { reads++; return current.detail; }, '?view=fingerprint');
  const opener = find(ui, 'fingerprint-results', '查看详情'), saved = index.get(current.run.id);
  await opener.fire('click'); await waitFor(() => saved.loaded);
  for (let revision = 2; revision <= 10; revision++) {
    current = liveFingerprint(revision);
    ui.event('run', { run: current.run });
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(saved.revision, 10); assert.equal(reads, 1);
  assert.equal(find(ui, 'drawer-tools', '复制采样').disabled, true);
  if (action === 'close') await ui.elements.get('drawer-close').fire('click');
  if (action === 'finish') {
    current.detail.status = current.run.status = 'completed';
    ui.event('run', { run: current.run });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2, 'A terminal update bypasses the pending timer');
  }
  await advanceDetailTimers(ui);
  if (action === 'close') {
    assert.equal(reads, 1, 'A closed drawer must cancel its pending refresh');
    await opener.fire('click');
  }
  await waitFor(() => saved.loaded);
  assert.equal(saved.samples[0].raw_text, '11,22,33'); assert.equal(reads, 2);
  assert.equal(find(ui, 'drawer-tools', '复制采样').disabled, false);
  ui.event('run', { run: current.run });
  await new Promise(resolve => setImmediate(resolve)); await advanceDetailTimers(ui);
  assert.equal(reads, 2, 'The same revision must not invalidate fresh samples');
});

for (const control of ['复制采样', '复制请求诊断', '请手动复制', '路由']) test(`sample refresh keeps focus in the drawer after ${control}`, async context => {
  let current = liveFingerprint(1);
  const ui = await uiHarness({ bootstrap: { models: [], runs: [current.run], defaultPrompt: 'test', fingerprintAvailable: true },
    search: '?view=fingerprint', detail: () => current.detail,
    writeClipboard: async () => { if (control === '请手动复制') throw new Error('Clipboard unavailable'); } });
  context.after(() => ui.closeStream());
  await (await waitFor(() => find(ui, 'fingerprint-results', '查看详情'))).fire('click');
  const target = find(ui, control === '路由' ? 'drawer-content' : 'drawer-tools', control === '请手动复制' ? '复制采样' : control);
  await waitFor(() => !target.disabled);
  target.focus(); await target.fire('click');
  if (control === '请手动复制') assert.equal(ui.document.activeElement.getAttribute('aria-label'), control);
  current = liveFingerprint(2);
  ui.event('run', { run: current.run });
  await waitFor(() => find(ui, 'drawer-tools', '复制请求诊断')?.disabled);
  const expected = control === '路由' ? target : ui.elements.get('drawer-title');
  assert.ok(ui.document.activeElement === expected, 'Move focus before disabling the current control, but leave an active tab alone');
  assert.match(ui.elements.get('drawer-content').textContent, /正在更新采样/);
  assert.doesNotMatch(ui.elements.get('drawer-content').textContent, /采样 1 · 1\/3/);
  await advanceDetailTimers(ui);
  assert.ok(ui.document.activeElement === expected);
  assert.doesNotMatch(ui.elements.get('drawer-content').textContent, /正在更新采样/);
  assert.equal(find(ui, 'drawer-tools', '复制请求诊断').disabled, false);
});

test('reconnecting to a live fingerprint immediately invalidates displayed samples even at the same revision', async context => {
  const first = liveFingerprint(1), pending = Promise.withResolvers();
  let reads = 0;
  const { ui, index } = await trackedResults(context, [first.run], () => ++reads === 1 ? first.detail : pending.promise, '?view=fingerprint');
  const saved = index.get(first.run.id);
  await find(ui, 'fingerprint-results', '查看详情').fire('click');
  await waitFor(() => saved.loaded);
  const copy = find(ui, 'drawer-tools', '复制采样');
  copy.focus();
  ui.event('hello', { runs: [first.run] });
  await waitFor(() => reads === 2);
  assert.equal(copy.disabled, true);
  assert.ok(ui.document.activeElement === ui.elements.get('drawer-title'));
  assert.match(ui.elements.get('drawer-content').textContent, /正在更新采样/);
  pending.resolve(liveFingerprint(2).detail);
  await waitFor(() => saved.loaded);
  assert.equal(copy.disabled, false);
  assert.match(ui.elements.get('drawer-content').textContent, /11,22,33/);
});

for (const scenario of ['older fingerprint revision', 'terminal candy with an active snapshot', 'late read failure followed by an active snapshot']) test(`${scenario} stops after one stale retry and allows manual recovery`, async context => {
  const fingerprint = scenario === 'older fingerprint revision';
  const candy = { id: 'late-candy', batchId: 'candy', model: 'fixture/candy', kind: 'candy', status: 'running', createdAt: '2026-12-24T10:00:00Z' };
  const first = fingerprint ? liveFingerprint(1) : { run: candy, detail: { ...candy, content: 'draft' } };
  const finished = { ...candy, status: 'completed', contentChars: 8, grade: { answer: 21, verdict: 'match' } };
  const latest = fingerprint ? liveFingerprint(2) : { run: finished, detail: { ...finished, content: 'final 21' } };
  const pending = Promise.withResolvers();
  let reads = 0, ready = false;
  const { ui, index } = await trackedResults(context, [first.run], () => {
    if (++reads === 1) return pending.promise;
    if (reads > 4) throw new Error('Mock stopped repeated stale reads');
    return ready ? latest.detail : first.detail;
  }, `?view=${first.run.kind}`);
  const saved = index.get(first.run.id);
  await find(ui, `${first.run.kind}-results`, '查看详情').fire('click');
  await waitFor(() => reads === 1);
  ui.event('run', { run: latest.run });
  await waitFor(() => fingerprint ? saved.revision === 2 : saved.status === 'completed');
  if (scenario.startsWith('late read')) pending.reject(new Error('Active read failed'));
  else pending.resolve(first.detail);
  await new Promise(resolve => setImmediate(resolve));
  await advanceDetailTimers(ui);
  assert.equal(reads, 2, 'Repeated stale snapshots must not start an unbounded request chain');
  assert.equal(saved.status, latest.run.status);
  if (fingerprint) assert.equal(saved.fingerprint.samples[0].count, 3);
  else assert.equal(saved.grade.answer, 21);
  assert.ok(!saved.loaded && !saved.loading && saved.loadError);
  const retry = find(ui, 'drawer-content', '重试读取');
  assert.equal(retry.hidden, false);
  ready = true; await retry.fire('click'); await waitFor(() => saved.loaded);
  assert.equal(reads, 3); assert.equal(retry.hidden, true);
  assert.match(ui.elements.get('drawer-content').textContent, fingerprint ? /11,22,33/ : /final 21/);
});

test('result detail does not keep cleared notes in the cached run', async context => {
  const run = { id: 'cached-note', batchId: 'notes', model: 'fixture/notes', kind: 'candy', status: 'completed', createdAt: '2026-12-24T10:00:00Z' };
  const entry = { runId: run.id, revision: 1, runRevision: 1, annotation: { revision: 1, note: '旧备注', protected: false } };
  let reads = 0;
  const ui = await uiHarness({ bootstrap: { models: [], runs: [run], defaultPrompt: 'test', notesAvailable: true, annotationsAvailable: true },
    trackCollections: true, search: '?view=candy', detail: () => { reads++; return { ...run, content: 'answer', annotation: entry }; } });
  context.after(() => ui.closeStream());
  const opener = await waitFor(() => find(ui, 'candy-results', '查看详情'));
  const note = () => ui.descendants(ui.elements.get('drawer-content'), 'textarea').find(control => control.getAttribute('aria-label') === '记录备注');
  await opener.fire('click'); await waitFor(() => note()?.value === '旧备注');
  ui.event('annotation', { runId: run.id, revision: 2, runRevision: 2, annotation: null });
  await waitFor(() => note().value === '');
  await ui.elements.get('drawer-close').fire('click'); await opener.fire('click');
  assert.equal(note().value, ''); assert.equal(reads, 1);
  const saved = ui.trackedMaps.find(map => map.get(run.id)?.id === run.id).get(run.id);
  assert.equal(saved.content, 'answer');
  assert.ok(!saved.annotation?.annotation?.note, 'Only the revision-aware annotation store should retain a note');
});

for (const outcome of ['late rejection', 'late success', 'another editor']) test(`removing a run retires its draft and annotation after ${outcome}`, async context => {
  const first = record('notes-deleted'), other = { ...record('notes-kept'), batchId: first.batchId, model: 'fixture/model-b' };
  const pending = Promise.withResolvers();
  let writes = 0;
  const ui = await uiHarness({ bootstrap: { models: [], runs: [first, other], defaultPrompt: 'test', notesAvailable: true, annotationsAvailable: true },
    search: '?view=candy', trackCollections: true, detail: id => id === first.id ? first : other, annotations: () => { writes++; return pending.promise; } });
  context.after(() => ui.closeStream());
  const index = await waitFor(() => ui.trackedMaps.find(map => map.get(first.id)?.id === first.id));
  const open = async id => {
    const card = await waitFor(() => ui.descendants(ui.elements.get('candy-results'), 'article').find(item => item.dataset.runId === id));
    const button = ui.descendants(card, 'button').find(control => control.textContent === '查看详情');
    await button.fire('click');
    return ui.descendants(ui.elements.get('drawer-content'), 'textarea').find(control => control.getAttribute('aria-label') === '记录备注');
  };
  const firstNote = await open(first.id); firstNote.value = '已删除的草稿'; await firstNote.fire('input');
  const saving = find(ui, 'drawer-content', '保存备注').fire('click'); await waitFor(() => writes === 1);
  let otherNote;
  if (outcome === 'another editor') {
    await ui.elements.get('drawer-close').fire('click'); otherNote = await open(other.id);
    await find(ui, 'drawer-content', '添加备注').fire('click');
    assert.ok(ui.document.activeElement === otherNote);
  }
  ui.event('hello', { runs: [other] }); await waitFor(() => !index.has(first.id));
  const focusRestored = ui.document.activeElement === (otherNote || ui.elements.get('candy-tab'));
  if (otherNote) { otherNote.value = '另一条记录'; await otherNote.fire('input'); }
  if (outcome === 'late success') pending.resolve({ runId: first.id, revision: 1, runRevision: 1, annotation: { revision: 1, note: firstNote.value } });
  else pending.reject(Object.assign(new Error('synthetic conflict'), { status: 409 }));
  await saving;
  assert.ok(focusRestored, 'Removing a record should return focus to the active view without disturbing another editor');
  assert.ok(!ui.trackedMaps.some(map => map.get(first.id)?.note), 'An obsolete save must not recreate a removed annotation');
  if (otherNote) {
    await ui.elements.get('drawer-close').fire('click'); assert.equal((await open(other.id)).value, '另一条记录');
    await ui.elements.get('drawer-close').fire('click');
  }
  ui.event('run', { run: first }); await waitFor(() => index.has(first.id));
  assert.equal((await open(first.id)).value, '', 'A newly loaded record must not inherit the deleted draft');
});

test('removing a focused result card returns focus to the selected tab', async context => {
  const current = record('focused-card');
  const ui = await uiHarness({ bootstrap: { models: [], runs: [current], defaultPrompt: 'test' }, search: '?view=candy' });
  context.after(() => ui.closeStream());
  const opener = await waitFor(() => find(ui, 'candy-results', '查看详情'));
  opener.focus(); ui.event('removed', { ids: [current.id] });
  await waitFor(() => !opener.isConnected);
  assert.ok(ui.document.activeElement === ui.elements.get('candy-tab'));
});
