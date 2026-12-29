import test from 'node:test';
import assert from 'node:assert/strict';
import { createLabTools } from '../ui/lab-tools.mjs';
import { confirmClick, uiHarness } from './ui-harness.mjs';
import { parameterDefaults } from '../lib/test-parameters.mjs';
import { waitFor } from './helpers.mjs';
import { createHash } from 'node:crypto';
const imported = { schema: 'model-lab-config-v1', payload: { settings: { retention: { days: 7 } }, favorites: [{ sourceRef: 'target-1', modelId: 'fixture/one', account: { mode: 'rebind' } }], plans: [] } };
async function setup(t, { api = async () => ({}), confirmAction = async () => true, settingsUI = {}, records = () => [] } = {}) {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'test' } }); await waitFor(() => !ui.elements.get('generate').disabled); t.after(() => ui.closeStream());
  let onClose; const body = ui.elements.get('drawer-content'), footer = ui.elements.get('drawer-footer');
  ui.elements.get('favorite-drawer').hidden = false;
  const close = () => { onClose?.(); onClose = null; body.replaceChildren(); footer.replaceChildren(); ui.elements.get('favorite-drawer').hidden = true; };
  const tools = createLabTools({ document: ui.document, $: id => ui.elements.get(id), api, settingsUI: { snapshot: () => ({ capabilities: {}, queue: null }), flush: async () => ({ state: 'saved' }), refresh: async () => {}, savePatch: async () => ({ state: 'saved' }), ...settingsUI }, openDrawer: (_title, _origin, _mode, callback) => { close(); onClose = callback; ui.elements.get('favorite-drawer').hidden = false; return body; }, closeDrawer: close, confirmAction,
    models: () => [{ provider: 'fixture', id: 'fixture/one' }], records, hasNotes: () => records().some(record => record.note), filteredIds: () => ['record'], readFilters: () => ui.filters || {}, setFilters: value => { ui.filters = value; }, onUpdated: async () => {} });
  tools.load({ configAvailable: true, notesAvailable: true });
  const find = label => [...ui.descendants(body, 'button'), ...ui.descendants(footer, 'button')].find(button => button.textContent === label);
  return { ui, tools, body, find, close };
}
async function openImport(env) {
  env.tools.appendLocal(env.body); await env.find('从本地 JSON 导入').fire('click');
  const file = env.ui.descendants(env.body, 'input').find(input => input.type === 'file');
  file.files = [{ size: 500, text: async () => JSON.stringify(imported) }]; await file.fire('change');
  const binding = env.ui.descendants(env.body, 'select').find(input => input.getAttribute('aria-label') === '导入目标账号绑定');
  binding.value = binding.children.find(option => option.textContent.includes('account-a')).value; await binding.fire('change');
}
test('config import distinguishes automatic assignment from an account named auto in both binding selectors', async context => {
  const previews = [];
  const env = await setup(context, { api: async (path, options) => {
    if (path.startsWith('api/accounts')) return { accounts: ['auto', 'pinned:auto'].map(id => ({ provider: 'fixture', id, name: '指定账号' })) };
    assert.equal(path, 'api/config/import/preview');
    previews.push(JSON.parse(options.body).bindings['target-1']);
    return { differences: [], pausedPlanIds: [], unresolved: [], token: 'preview' };
  } });
  const config = structuredClone(imported);
  config.payload.favorites[0].fingerprintAccount = { mode: 'rebind' };
  env.tools.appendLocal(env.body); await env.find('从本地 JSON 导入').fire('click');
  const file = env.ui.descendants(env.body, 'input').find(input => input.type === 'file');
  file.files = [{ size: 500, text: async () => JSON.stringify(config) }]; await file.fire('change');
  const choose = async (field, name) => {
    const input = env.ui.descendants(env.body, 'select').find(item => item.getAttribute('aria-label') === field);
    input.value = input.children.find(option => option.textContent === name).value;
    await input.fire('change');
  };
  for (const [account, fingerprint] of [['指定账号 · auto', '自动分配'], ['自动分配', '指定账号 · auto'], ['指定账号 · pinned:auto', '请选择绑定']]) {
    await choose('导入目标账号绑定', account); await choose('旧指纹账号绑定', fingerprint);
    assert.equal(env.find('确认应用导入').disabled, true);
    await env.find('预览配置差异').fire('click');
  }
  assert.deepEqual(previews, [
    { account: { mode: 'pinned', id: 'auto' }, fingerprintAccount: { mode: 'auto' } },
    { account: { mode: 'auto' }, fingerprintAccount: { mode: 'pinned', id: 'auto' } },
    { account: { mode: 'pinned', id: 'pinned:auto' } },
  ]);
});

test('import preview surfaces a failed settings read and remains retryable before the preview request', async context => {
  let reads = 0, previews = 0;
  const env = await setup(context, { settingsUI: { flush: async options => {
    assert.equal(options.configPreview, true);
    return ++reads === 1 ? { state: 'failed', message: '设置核对失败，请稍后重新预览' } : { state: 'saved' };
  } }, api: async path => {
    if (path.startsWith('api/accounts')) return { accounts: [{ provider: 'fixture', id: 'account-a', enabled: true }] };
    if (path === 'api/config/import/preview') { previews++; return { differences: [], pausedPlanIds: [], unresolved: [], token: 'preview' }; }
    assert.fail(path);
  } });
  await openImport(env); const preview = env.find('预览配置差异'), apply = env.find('确认应用导入');
  await preview.fire('click');
  assert.match(env.body.textContent, /设置核对失败，请稍后重新预览/);
  assert.equal(previews, 0); assert.equal(apply.disabled, true); assert.equal(preview.disabled, false);
  await preview.fire('click');
  assert.equal(previews, 1); assert.equal(apply.disabled, false); assert.doesNotMatch(env.body.textContent, /核对失败/);
});

test('config File API import binds accounts and invalidates an in-flight preview after any choice change', async t => {
  let resolvePreview, sent; const env = await setup(t, { api: async (path, options) => {
    if (path.startsWith('api/accounts')) return { accounts: [{ provider: 'fixture', id: 'account-a', enabled: true }] };
    if (path === 'api/config/import/preview') { sent = JSON.parse(options.body); return new Promise(resolve => { resolvePreview = resolve; }); }
    throw Error(path);
  } }); await openImport(env);
  const pending = env.find('预览配置差异').fire('click'); await waitFor(() => resolvePreview); assert.equal(sent.bindings['target-1'].account.id, 'account-a');
  const choice = env.ui.descendants(env.body, 'select').find(input => input.getAttribute('aria-label') === '目标冲突选择'); choice.value = 'skip'; await choice.fire('change');
  resolvePreview({ token: 'old-token', differences: [], pausedPlanIds: [], unresolved: [] }); await pending;
  assert.equal(env.find('确认应用导入').disabled, true, 'A preview for an obsolete choice cannot become applicable');
});
test('a resolved preview applies the token and confirmation after showing affected plans', async t => {
  let applied; const env = await setup(t, { api: async (path, options) => {
    if (path.startsWith('api/accounts')) return { accounts: [{ provider: 'fixture', id: 'account-a' }] };
    if (path.endsWith('/preview')) return { token: 'current-token', differences: [{ sourceRef: 'target-1', action: 'add' }], pausedPlanIds: ['plan'], unresolved: [], retentionImpact: { days: 1, candidateCount: 2 } };
    if (path.endsWith('/apply')) { applied = JSON.parse(options.body); return { applied: true }; }
    throw Error(path);
  } }); await openImport(env); await env.find('预览配置差异').fire('click');
  assert.ok(env.ui.descendants(env.body).some(node => node.textContent === '目标 1 · fixture/one：新增'));
  await env.find('确认应用导入').fire('click');
  assert.deepEqual(applied, { token: 'current-token', confirm: true, confirmRetention: true });
  assert.ok(env.ui.descendants(env.body).some(node => node.textContent.includes('保持暂停')));
});

test('config preview and confirmation keep focus in the panel while their controls are unavailable', async context => {
  let focusedDuringPreview;
  const env = await setup(context, { api: async path => {
    if (path.startsWith('api/accounts')) return { accounts: [{ provider: 'fixture', id: 'account-a' }] };
    if (path.endsWith('/preview')) {
      focusedDuringPreview = env.ui.document.activeElement.textContent;
      return { token: 'preview', differences: [], pausedPlanIds: [], unresolved: [] };
    }
    if (path.endsWith('/apply')) return { applied: true };
    throw Error(path);
  } });
  await openImport(env);
  const preview = env.find('预览配置差异'), apply = env.find('确认应用导入');
  preview.focus(); await preview.fire('click');
  assert.match(focusedDuringPreview, /正在预览/);
  assert.equal(apply.disabled, false);
  assert.ok(env.ui.document.activeElement === preview);
  apply.focus(); await apply.fire('click');
  assert.equal(apply.disabled, true);
  assert.match(env.ui.document.activeElement.textContent, /配置已应用/);
});

test('failed import returns to preview for retry unless focus moved during apply', async context => {
  let applying;
  const env = await setup(context, { api: async path => {
    if (path.startsWith('api/accounts')) return { accounts: [{ provider: 'fixture', id: 'account-a' }] };
    if (path.endsWith('/preview')) return { token: 'preview', differences: [], pausedPlanIds: [], unresolved: [] };
    if (path.endsWith('/apply')) { applying = Promise.withResolvers(); return applying.promise; }
    throw Error(path);
  } });
  await openImport(env);
  const preview = env.find('预览配置差异'), apply = env.find('确认应用导入'), close = env.find('关闭');
  for (const move of [false, true]) {
    applying = null; preview.focus(); await preview.fire('click');
    apply.focus(); const pending = apply.fire('click'); await waitFor(() => applying);
    if (move) close.focus();
    applying.reject(Error('本次应用失败')); await pending;
    assert.match(env.body.textContent, /本次应用失败；请重新预览/);
    assert.ok(apply.disabled && !preview.disabled);
    assert.ok(env.ui.document.activeElement === (move ? close : preview));
  }
});

test('cleanup keeps retry focus on failure, respects navigation and announces success on the remaining status', async context => {
  let release;
  const env = await setup(context, { api: async () => new Promise(resolve => { release = resolve; }) });
  env.tools.load({ configAvailable: true, configCleanupWarning: '恢复文件清理未完成' });
  env.tools.appendLocal(env.body);
  const retry = env.find('重试清理恢复文件'), other = env.find('从本地 JSON 导入');
  for (const outcome of ['failed', 'moved', 'clean']) {
    release = null; retry.focus(); const pending = retry.fire('click'); await waitFor(() => release);
    const progress = env.ui.document.activeElement;
    if (outcome === 'moved') other.focus();
    release({ cleanupWarning: outcome === 'clean' ? '' : '恢复文件清理未完成' }); await pending;
    assert.equal(progress.getAttribute('role'), 'status');
    if (outcome === 'clean') {
      assert.equal(retry.hidden, true);
      assert.match(env.ui.document.activeElement.textContent, /清理完成/);
    } else assert.ok(env.ui.document.activeElement === (outcome === 'moved' ? other : retry));
  }
});

test('cleanup status follows a pending retry across drawers and stays cleared when reopened', async context => {
  let release;
  const env = await setup(context, { api: async (path, options) => {
    assert.equal(path, 'api/config/cleanup/retry'); assert.equal(options.method, 'POST'); assert.deepEqual(JSON.parse(options.body), {});
    return new Promise(resolve => { release = resolve; });
  } });
  env.tools.load({ configAvailable: true, configCleanupWarning: '恢复文件清理未完成' });
  env.tools.appendLocal(env.body);
  const retry = () => env.find('重试清理恢复文件');
  assert.equal(retry().hidden, false); assert.match(env.body.textContent, /清理未完成/);
  const pending = retry().fire('click'); await waitFor(() => release);
  await env.find('从本地 JSON 导入').fire('click');
  const disabled = retry().disabled;
  release({ cleanupWarning: '' }); await pending;
  assert.equal(disabled, true); assert.equal(retry().hidden, true);
  assert.ok(env.ui.descendants(env.body).some(node => node.getAttribute('role') === 'status' && !node.hidden && node.textContent.includes('清理完成')));
  env.close(); env.tools.appendLocal(env.body);
  assert.equal(retry().hidden, true); assert.doesNotMatch(env.body.textContent, /清理未完成/);
});

test('a confirmed import keeps the cleanup warning and application outcome when the UI refresh fails', async context => {
  let attempts = 0;
  const env = await setup(context, { settingsUI: { refresh: async () => { throw Error('refresh failed'); } }, api: async path => {
    if (path.startsWith('api/accounts')) return { accounts: [{ provider: 'fixture', id: 'account-a' }] };
    if (path.endsWith('/preview')) return { token: 'preview', differences: [], pausedPlanIds: [], unresolved: [] };
    if (path.endsWith('/apply')) return { applied: true, cleanupWarning: '恢复文件清理未完成' };
    if (path.endsWith('/cleanup/retry')) { if (!attempts++) throw Error('请稍后重试'); return { cleanupWarning: '' }; }
    throw Error(path);
  } });
  await openImport(env); await env.find('预览配置差异').fire('click'); await env.find('确认应用导入').fire('click');
  assert.match(env.body.textContent, /配置已应用/); assert.match(env.body.textContent, /刷新/);
  assert.doesNotMatch(env.body.textContent, /请重新预览/);
  assert.equal(env.find('确认应用导入').disabled, true); assert.equal(env.find('重试清理恢复文件').hidden, false);
  env.close(); env.tools.appendLocal(env.body);
  const retry = env.find('重试清理恢复文件'); assert.equal(retry.hidden, false); assert.match(env.body.textContent, /清理未完成/);
  await retry.fire('click'); assert.equal(retry.hidden, false); assert.equal(retry.disabled, false); assert.match(env.body.textContent, /请稍后重试/);
  await retry.fire('click'); assert.equal(retry.hidden, true); assert.match(env.body.textContent, /清理完成/);
});

for (const failed of [false, true]) test(`confirmed import reports a favorites refresh ${failed ? 'failure' : 'success'} in the import drawer`, async () => {
  const settings = { revision: 1, manual: Object.fromEntries(['pelican', 'candy', 'fingerprint'].map(kind => [kind, parameterDefaults(kind, 'test')])), retention: { days: 7 }, presets: [] };
  const favorites = { favorites: [], plans: [], enabled: true, concurrency: 3 };
  const requests = [];
  const ui = await uiHarness({ request: async path => {
    requests.push(path);
    if (path === 'api/bootstrap') return Response.json({ models: [], runs: [], defaultPrompt: 'test', settings, settingsCapabilities: { memory: true }, configAvailable: true, favoritesAvailable: true, favorites });
    if (path === 'api/events') return new Response(new ReadableStream());
    if (path === 'api/config/import/preview') return Response.json({ differences: [], pausedPlanIds: [], unresolved: [], token: 'preview' });
    if (path === 'api/config/import/apply') return Response.json({ applied: true });
    if (path === 'api/settings') return Response.json({ settings });
    if (path === 'api/favorites') return failed ? Response.json({ error: '读取收藏失败' }, { status: 503 }) : Response.json(favorites);
    throw Error(path);
  } });
  await waitFor(() => !ui.elements.get('generate').disabled);
  const body = ui.elements.get('drawer-content');
  const find = label => ui.descendants(body, 'button').find(button => button.textContent === label);
  await ui.elements.get('local-settings').fire('click');
  await find('配置迁移').fire('click'); await find('从本地 JSON 导入').fire('click');
  const file = ui.descendants(body, 'input').find(input => input.type === 'file');
  file.files = [{ size: 500, text: async () => JSON.stringify({ ...imported, payload: { ...imported.payload, favorites: [] } }) }];
  await file.fire('change'); await find('预览配置差异').fire('click');
  const apply = find('确认应用导入'); apply.focus();
  const { completion } = await confirmClick(ui, apply); await completion;
  assert.equal(requests.filter(path => path === 'api/config/import/apply').length, 1);
  assert.equal(requests.filter(path => path === 'api/favorites').length, 1);
  assert.match(body.textContent, /配置已应用/);
  assert.equal(body.textContent.includes('刷新失败'), failed);
  assert.doesNotMatch(body.textContent, /请重新预览/);
  assert.ok(apply.disabled && !find('预览配置差异').disabled);
});

test('refreshing a config preview retires the old approval before a new request can complete', async context => {
  let previews = 0, finishPreview;
  const applied = [];
  const env = await setup(context, { api: async (path, options) => {
    if (path.startsWith('api/accounts')) return { accounts: [{ provider: 'fixture', id: 'account-a' }] };
    if (path.endsWith('/preview')) {
      const result = { token: `preview-${++previews}`, differences: [], pausedPlanIds: [], unresolved: [] };
      if (previews === 1) return result;
      return new Promise(resolve => { finishPreview = () => resolve(result); });
    }
    if (path.endsWith('/apply')) { applied.push(JSON.parse(options.body).token); return { applied: true }; }
    throw Error(path);
  } });
  await openImport(env);
  const preview = env.find('预览配置差异'), apply = env.find('确认应用导入');
  await preview.fire('click'); assert.equal(apply.disabled, false);
  const pending = preview.fire('click'); await waitFor(() => finishPreview);
  try { assert.equal(apply.disabled, true); await apply.fire('click'); assert.deepEqual(applied, []); }
  finally { finishPreview(); await pending; }
  assert.equal(apply.disabled, false); await apply.fire('click');
  assert.deepEqual(applied, ['preview-2']); assert.equal(apply.disabled, true);
});

test('incomplete config save receipt restores the locked share selection without resending', async context => {
  const pending = Promise.withResolvers(), requests = [];
  const env = await setup(context, { api: (path, options) => { requests.push([path, JSON.parse(options.body)]); return pending.promise; } });
  env.tools.appendLocal(env.body);
  const share = env.ui.descendants(env.body, 'input').find(input => input.getAttribute('aria-label')?.includes('去除账号绑定'));
  const save = env.find('保存配置 JSON');
  const saving = save.fire('click'); await save.fire('click');
  const locked = share.disabled;
  pending.resolve({}); await saving;
  assert.deepEqual(requests, [['api/config/save', { shareMode: true }]]);
  assert.equal(locked, true); assert.equal(share.disabled, false);
  assert.match(env.body.textContent, /保存.*未确认/);
});

test('a non-string plan kind cannot pass the draft check through string coercion', async context => {
  const requests = [], env = await setup(context, { api: async path => { requests.push(path); return { accounts: [] }; } });
  env.tools.appendLocal(env.body); await env.find('从本地 JSON 导入').fire('click');
  const file = env.ui.descendants(env.body, 'input').find(input => input.type === 'file');
  const document = structuredClone(imported);
  document.payload.plans.push({ sourceRef: 'plan-1', favoriteRef: 'target-1', kind: ['candy'] });
  file.files = [{ size: 500, text: async () => JSON.stringify(document) }]; await file.fire('change');
  assert.deepEqual(requests, []); assert.equal(env.find('预览配置差异').disabled, true);
  assert.match(env.body.textContent, /配置计划标识/);
});

test('config import validates local draft references and counts before building any account controls', async t => {
  const requests = [], env = await setup(t, { api: async path => { requests.push(path); return { accounts: [] }; } });
  env.tools.appendLocal(env.body); await env.find('从本地 JSON 导入').fire('click');
  const file = env.ui.descendants(env.body, 'input').find(input => input.type === 'file');
  const favorite = imported.payload.favorites[0];
  for (const favorites of [[{ ...favorite, sourceRef: '旧编号' }], [favorite, favorite],
    Array.from({ length: 501 }, (_, i) => ({ ...favorite, sourceRef: 'target-' + (i + 1) }))]) {
    const payload = { ...imported.payload, favorites };
    file.files = [{ size: 60000, text: async () => JSON.stringify({ ...imported, payload }) }];
    await file.fire('change');
    assert.equal(env.find('预览配置差异').disabled, true);
    assert.equal(env.find('确认应用导入').disabled, true);
    assert.equal(env.ui.descendants(env.body, 'select').length, 0);
  }
  assert.deepEqual(requests, []);
});

test('a local configuration with 501 automatic targets can reach preview without account lookups', async context => {
  const requests = [];
  const env = await setup(context, { api: async path => { requests.push(path); return { token: 'preview', differences: [], pausedPlanIds: [], unresolved: [] }; } });
  env.tools.appendLocal(env.body);
  await env.find('从本地 JSON 导入').fire('click');
  const file = env.ui.descendants(env.body, 'input').find(input => input.type === 'file');
  const document = structuredClone(imported);
  document.payload.favorites = Array.from({ length: 501 }, (_, index) => ({ sourceRef: `target-${index + 1}`, modelId: `fixture/model-${index}`, account: { mode: 'auto' } }));
  const text = JSON.stringify(document);
  file.files = [{ size: text.length, text: async () => text }];
  await file.fire('change');
  const preview = env.find('预览配置差异');
  assert.equal(preview.disabled, false);
  await preview.fire('click');
  assert.deepEqual(requests, ['api/config/import/preview']);
});

test('configuration rebinding uses the target model and readable Key labels while skipping unavailable Keys', async t => {
  const id = 'key:' + createHash('sha256').update('synthetic-config-binding-key').digest('hex'); let requested;
  const env = await setup(t, { api: async path => {
    requested = new URL(path, 'http://fixture.local/');
    return { capabilities: { pinned: true }, warning: '部分账号缓存不可读', accounts: [
      { provider: 'fixture', id, name: '分组', kind: 'key', enabled: true, available: null },
      { provider: 'fixture', id: 'unsupported', available: false },
    ] };
  } });
  env.tools.appendLocal(env.body); await env.find('从本地 JSON 导入').fire('click');
  const file = env.ui.descendants(env.body, 'input').find(input => input.type === 'file');
  file.files = [{ size: 500, text: async () => JSON.stringify(imported) }]; await file.fire('change');
  assert.equal(requested.searchParams.get('model'), 'fixture/one'); assert.equal(requested.searchParams.get('provider'), 'fixture');
  const input = env.ui.descendants(env.body, 'select').find(input => input.getAttribute('aria-label') === '导入目标账号绑定');
  assert.deepEqual(input.children.map(option => option.textContent), ['请选择绑定', '自动分配', '分组 · ' + id.slice(4, 14)]);
  assert.ok(env.ui.descendants(env.body).some(node => node.textContent.includes('部分账号缓存不可读')));
});
test('invalid dates are shown beside the filter and do not apply conditions', async t => {
  const env = await setup(t); env.tools.openHistoryFilters();
  const from = env.ui.descendants(env.body, 'input').find(input => input.getAttribute('aria-label') === '开始日期 · 含当天'); from.value = 'invalid-date';
  await env.find('应用筛选').fire('click'); assert.equal(env.ui.filters, undefined); assert.ok(env.ui.descendants(env.body).some(node => /日期.*无效/.test(node.textContent)));
});

test('partially typed history dates keep the last applied boundaries until corrected or explicitly cleared', async context => {
  const env = await setup(context); env.tools.openHistoryFilters();
  const apply = env.find('应用筛选'), clear = env.find('清除筛选');
  const dates = env.ui.descendants(env.body, 'input').filter(input => input.type === 'date');
  for (const input of dates) {
    input.value = '2026-12-20'; apply.focus(); await apply.fire('click');
    const previous = structuredClone(env.ui.filters);
    input.value = ''; input.validity = { badInput: true }; await input.fire('input');
    apply.focus(); await apply.fire('click');
    assert.deepEqual(env.ui.filters, previous);
    assert.ok(env.ui.document.activeElement === input);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.match(input.parentElement.textContent, /日期无效/);
    input.validity.badInput = false;
    if (input === dates[0]) {
      await input.fire('input'); apply.focus(); await apply.fire('click');
      assert.equal(env.ui.filters.from, undefined);
    } else {
      clear.focus(); await clear.fire('click'); assert.deepEqual(env.ui.filters, {});
    }
    assert.equal(input.getAttribute('aria-invalid'), null);
    assert.equal(input.getAttribute('aria-describedby'), null);
    assert.doesNotMatch(env.body.textContent, /日期无效/);
  }
});

test('history filter feedback keeps the focused actions visible inside the drawer after reflow', async context => {
  const env = await setup(context);
  for (const label of ['应用筛选', '清除筛选']) {
    env.tools.openHistoryFilters();
    const control = env.find(label), actions = control.parentElement;
    const status = env.ui.descendants(env.body).find(item => item.getAttribute('role') === 'status');
    env.body.rect = { top: 80, bottom: 495 }; env.body.clientHeight = 415; env.body.scrollTop = 427;
    status.rect = { top: 440, bottom: 478 };
    actions.getBoundingClientRect = () => status.textContent ? { top: 490, bottom: 570 } : { top: 440, bottom: 520 };
    control.focus(); await control.fire('click');
    assert.ok(env.ui.document.activeElement === control);
    assert.match(status.textContent, label === '应用筛选' ? /1 条记录/ : /筛选已清除/);
    const shift = env.body.scrollTop - 427;
    assert.ok(570 - shift < 495 && 440 - shift > 80, `${label}: feedback and actions must fit with a margin`);
  }
});

test('history filters prioritize the active button on very short screens and never scroll away from another field', async context => {
  const env = await setup(context); env.tools.openHistoryFilters();
  const apply = env.find('应用筛选'), clear = env.find('清除筛选');
  const from = env.ui.descendants(env.body, 'input').find(input => input.type === 'date');
  env.body.rect = { top: 80, bottom: 160 }; env.body.clientHeight = 80; env.body.scrollTop = 400;
  apply.parentElement.rect = { top: 140, bottom: 220 };
  apply.rect = { top: 140, bottom: 176 }; clear.rect = { top: 184, bottom: 220 };
  from.focus(); await clear.fire('click');
  assert.ok(env.ui.document.activeElement === from); assert.equal(env.body.scrollTop, 400);
  from.value = 'invalid-date'; apply.focus(); await apply.fire('click');
  assert.ok(env.ui.document.activeElement === from); assert.equal(env.body.scrollTop, 400);
  from.value = ''; apply.focus(); await apply.fire('click');
  const shift = env.body.scrollTop - 400;
  assert.ok(176 - shift < 160 && 140 - shift > 80, 'keep the entire focused button in view');
  assert.ok(env.ui.document.activeElement === apply);
});

test('history route, effective client and comparison filters survive reopening and clear together', async t => {
  const env = await setup(t); env.tools.openHistoryFilters();
  const select = label => env.ui.descendants(env.body, 'select').find(control => control.getAttribute('aria-label') === label);
  assert.ok(select('请求通道'));
  assert.ok(select('实际客户端'));
  assert.ok([...select('实际客户端').children].some(option => option.value === 'antigravity'));
  assert.ok(select('对照角色'));
  select('请求通道').value = 'direct'; select('实际客户端').value = 'antigravity'; select('对照角色').value = 'primary';
  await env.find('应用筛选').fire('click');
  assert.equal(env.ui.filters.route, 'direct'); assert.equal(env.ui.filters.client, 'antigravity'); assert.equal(env.ui.filters.role, 'primary');
  env.tools.openHistoryFilters();
  assert.equal(select('请求通道').value, 'direct'); assert.equal(select('实际客户端').value, 'antigravity'); assert.equal(select('对照角色').value, 'primary');
  await env.find('清除筛选').fire('click');
  assert.deepEqual(env.ui.filters, {});
  assert.equal(select('请求通道').value, ''); assert.equal(select('实际客户端').value, ''); assert.equal(select('对照角色').value, '');
});

test('history date filters retain the selected local dates and UTC boundaries when reopened and applied again', async t => {
  const env = await setup(t); env.tools.openHistoryFilters();
  const dateInput = label => env.ui.descendants(env.body, 'input').find(input => input.getAttribute('aria-label') === label);
  dateInput('开始日期 · 含当天').value = '2026-11-22'; dateInput('结束日期 · 不含当天').value = '2026-11-25';
  await env.find('应用筛选').fire('click');
  assert.equal(env.ui.filters.from, new Date(2026, 10, 22).toISOString());
  assert.equal(env.ui.filters.to, new Date(2026, 10, 25).toISOString());
  assert.ok(env.ui.descendants(env.body).some(control => control.getAttribute('role') === 'status' && /1 条记录符合筛选/.test(control.textContent)));
  const first = structuredClone(env.ui.filters);
  env.tools.openHistoryFilters();
  assert.equal(dateInput('开始日期 · 含当天').value, '2026-11-22');
  assert.equal(dateInput('结束日期 · 不含当天').value, '2026-11-25');
  await env.find('应用筛选').fire('click'); assert.deepEqual(env.ui.filters, first);
});

test('the app applies valid history filters and reports the actual filtered record count', async t => {
  const ui = await uiHarness({ bootstrap: { notesAvailable: true, models: [], runs: [{ id: 'record', batchId: 'batch', kind: 'candy', model: 'fixture/one', modelName: 'One', createdAt: new Date(2026, 10, 22, 12).toISOString(), status: 'completed', candy: { verdict: 'match', answer: 21, expected: 21 } }], defaultPrompt: 'test' } });
  t.after(() => ui.closeStream()); await waitFor(() => !ui.elements.get('generate').disabled);
  await ui.elements.get('history-tab').fire('click'); await ui.elements.get('history-tools').fire('click');
  const body = ui.elements.get('drawer-content'), field = label => ui.descendants(body, 'input').find(input => input.getAttribute('aria-label') === label);
  field('开始日期 · 含当天').value = '2026-11-22'; field('结束日期 · 不含当天').value = '2026-11-23';
  const apply = ui.descendants(body, 'button').find(control => control.textContent === '应用筛选'); await apply.fire('click');
  assert.ok(ui.descendants(body).some(control => control.getAttribute('role') === 'status' && /1 条记录符合筛选/.test(control.textContent)));
  field('模型名称或标识').value = 'missing-model'; await apply.fire('click');
  assert.ok(ui.descendants(body).some(control => control.getAttribute('role') === 'status' && /0 条记录符合筛选/.test(control.textContent)));
});

test('waiting status identifies queued models and pinned accounts without failing on an unknown record', async t => {
  const env = await setup(t, {
    records: () => [{ id: 'queued-run', model: 'fixture/one', modelName: '合成模型', accountTarget: { mode: 'pinned', id: 'account-a', name: '合成账号' } }],
    api: async path => {
      assert.equal(path, 'api/queue/status');
      return { queued: [{ runId: 'queued-run', reason: 'provider_limit' }, { runId: 'not-loaded-yet', reason: 'concurrency' }], cooldowns: [], recoveryError: '' };
    },
  });
  env.tools.load({ queueAvailable: true }); env.tools.appendLocal(env.body);
  await waitFor(() => !env.find('刷新等待状态').disabled);
  const messages = env.ui.descendants(env.body, 'p').map(value => value.textContent);
  assert.ok(messages.includes('合成模型 · 合成账号 · 等待供应商并行空位'), 'A queued request needs its model, account and waiting reason');
  assert.ok(messages.includes('not-loaded-yet · 等待本批并行空位'), 'A record arriving after queue status remains readable by its id');
});

test('waiting status distinguishes a pending read and an incomplete response from an empty queue', async context => {
  let finish;
  const env = await setup(context, { api: () => new Promise(resolve => { finish = resolve; }) });
  env.tools.load({ queueAvailable: true }); env.tools.appendLocal(env.body);
  const refresh = env.find('刷新等待状态');
  const list = env.ui.descendants(env.body, 'div').find(item => item.getAttribute('role') === 'status');
  assert.match(list.textContent, /正在读取/);
  assert.equal(refresh.getAttribute('aria-busy'), 'true');
  finish({}); await waitFor(() => !refresh.disabled);
  assert.match(list.textContent, /不完整/);
  assert.doesNotMatch(list.textContent, /当前没有排队/);
  assert.notEqual(refresh.getAttribute('aria-busy'), 'true');
  const retry = refresh.fire('click');
  finish({ queued: [], cooldowns: [] }); await retry;
  assert.match(list.textContent, /当前没有排队/);
  assert.doesNotMatch(list.textContent, /不完整/);
});

test('a manually refreshed waiting list stays keyboard reachable and reveals its refresh button', async context => {
  const queue = { queued: [] };
  const env = await setup(context, { api: async () => queue });
  env.tools.load({ queueAvailable: true }); env.tools.appendLocal(env.body);
  const refresh = env.find('刷新等待状态');
  await waitFor(() => !refresh.disabled);
  const list = env.ui.descendants(env.body, 'div').find(item => item.getAttribute('role') === 'status' && item.textContent.includes('当前没有排队'));
  let revealed = false;
  refresh.scrollIntoView = () => { revealed = env.ui.document.activeElement === refresh; };
  list.scrollHeight = 500;
  queue.queued = Array.from({ length: 101 }, (_, index) => ({ runId: `queued-${index}`, reason: 'concurrency' }));
  refresh.focus(); await refresh.fire('click');
  assert.match(list.textContent, /显示前 100 个等待请求/);
  assert.equal(list.getAttribute('tabindex'), '0');
  assert.ok(revealed);
  revealed = false;
  const pending = refresh.fire('click');
  env.find('保存默认限制').focus();
  await pending;
  assert.equal(env.ui.document.activeElement, env.find('保存默认限制'));
  assert.equal(revealed, false);
});

test('manual refresh and config export keep a live focus target while busy and respect subsequent navigation', async context => {
  let finish;
  const env = await setup(context, {
    settingsUI: { snapshot: () => ({ capabilities: { usage: true } }) },
    api: async () => new Promise(resolve => { finish = resolve; }),
  });
  env.tools.load({ queueAvailable: true, configAvailable: true }); env.tools.appendLocal(env.body);
  for (const [tab, label, result] of [
    ['请求控制', '刷新等待状态', { queued: [] }],
    ['每日用量', '刷新今日用量', { knownRequests: 0, day: '2026-12-26', timeZone: 'UTC' }],
    ['配置迁移', '保存配置 JSON', { cancelled: true }],
  ]) {
    const action = env.find(label);
    if (!action.getClientRects().length) await env.find(tab).fire('click');
    if (action.disabled) { finish(result); await waitFor(() => !action.disabled); }
    for (const move of [false, true]) {
      finish = null; action.focus(); const pending = action.fire('click'); await waitFor(() => finish);
      const held = env.ui.document.activeElement;
      const focusInside = env.body.contains(held) && !held.disabled && held.getClientRects().length > 0;
      if (move) env.find(tab).focus();
      finish(result); await pending;
      assert.ok(focusInside, `${label} left keyboard focus on a disabled control`);
      assert.ok(env.ui.document.activeElement === (move ? env.find(tab) : action), label);
    }
  }
  assert.match(env.body.textContent, /已取消保存/);
});

test('rule save, cancel and confirmed deletion leave focus on controls or status still in the drawer', async context => {
  const settings = { capabilities: {} };
  const env = await setup(context, { settingsUI: {
    snapshot: () => settings,
    savePatch: async patch => { Object.assign(settings, patch); return { state: 'saved' }; },
  } });
  env.tools.load({ queueAvailable: true }); env.tools.appendLocal(env.body);
  const click = async label => { const action = env.find(label); action.focus(); await action.fire('click'); };
  await click('新增供应商规则'); await click('保存规则');
  assert.ok(env.body.contains(env.ui.document.activeElement));
  assert.match(env.ui.document.activeElement.textContent, /规则已保存/);
  await click('编辑规则'); await click('取消编辑');
  assert.ok(env.ui.document.activeElement === env.find('编辑规则'));
  await click('删除规则');
  assert.ok(env.body.contains(env.ui.document.activeElement));
  assert.match(env.ui.document.activeElement.textContent, /规则已删除/);
  assert.deepEqual(settings.queue.providers, {});
});

test('queue validation focuses an enabled invalid field, but a late response never moves focus off another tab', async context => {
  let finish, saves = 0;
  const env = await setup(context, { settingsUI: {
    refresh: () => new Promise(resolve => { finish = resolve; }),
    savePatch: async () => { saves++; return { state: 'saved' }; },
  } });
  env.tools.load({ queueAvailable: true, configAvailable: true }); env.tools.appendLocal(env.body);
  const input = env.ui.descendants(env.body, 'input').find(control => control.getAttribute('aria-label') === '供应商并行上限');
  const focus = input.focus.bind(input);
  input.focus = () => { if (!input.disabled) focus(); };
  const save = env.find('保存默认限制'), away = env.find('配置迁移');
  for (const move of [false, true]) {
    input.value = '-1'; await input.fire('input'); finish = null;
    save.focus(); const pending = save.fire('click'); await waitFor(() => finish);
    const held = env.ui.document.activeElement;
    if (move) { away.focus(); await away.fire('click'); }
    finish(); await pending;
    assert.ok(env.ui.document.activeElement === (move ? away : input));
    assert.equal(held.getAttribute('role'), 'status');
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(input.disabled, false);
  }
  assert.equal(saves, 0);
});

test('local category navigation retains unsaved input while hiding inactive forms and supports arrow keys', async t => {
  const env = await setup(t, { settingsUI: { snapshot: () => ({ capabilities: { usage: true } }) } });
  env.tools.load({ queueAvailable: true, configAvailable: true }); env.tools.appendLocal(env.body);
  const tabs = env.ui.descendants(env.body, 'button').filter(control => control.getAttribute('role') === 'tab');
  const queue = tabs.find(tab => tab.textContent === '请求控制'), usage = tabs.find(tab => tab.textContent === '每日用量');
  assert.ok(queue && usage, 'Local settings must have separate accessible category controls');
  const formScroll = env.ui.descendants(env.body).find(control => control.getAttribute('aria-label') === '设置内容');
  assert.ok(formScroll, 'Long settings forms need their own scroll area below the category controls');
  assert.equal(formScroll.contains(queue), false, 'Category controls must stay outside the scrolling forms');
  const input = env.ui.descendants(env.body, 'input').find(control => control.getAttribute('aria-label') === '供应商并行上限');
  input.value = '42'; await input.fire('input');
  env.body.scrollTop = 150; formScroll.scrollTop = 250; await usage.fire('click'); assert.equal(env.body.scrollTop, 0); assert.equal(formScroll.scrollTop, 0); assert.equal(input.getClientRects().length, 0); assert.equal(usage.getAttribute('aria-selected'), 'true');
  await usage.fire('keydown', { key: 'ArrowLeft' });
  assert.equal(input.getClientRects().length, 1); assert.equal(input.value, '42'); assert.equal(queue.getAttribute('aria-selected'), 'true');
  await queue.fire('keydown', { key: 'End' }); assert.equal(tabs.at(-1).getAttribute('aria-selected'), 'true');
});

test('a late read error from the previous config file does not replace the current file feedback', async t => {
  const env = await setup(t); env.tools.appendLocal(env.body); await env.find('从本地 JSON 导入').fire('click');
  const file = env.ui.descendants(env.body, 'input').find(input => input.type === 'file'); let rejectOldRead;
  file.files = [{ size: 500, text: () => new Promise((_resolve, reject) => { rejectOldRead = reject; }) }]; const pending = file.fire('change');
  file.files = [{ size: 500, text: async () => JSON.stringify({ ...imported, payload: { settings: {}, favorites: [], plans: [] } }) }]; await file.fire('change');
  rejectOldRead(Error('旧文件读取失败')); await pending;
  assert.equal(env.find('预览配置差异').disabled, false);
  assert.equal(env.ui.descendants(env.body).some(control => control.getAttribute('role') === 'status' && control.textContent.includes('旧文件读取失败')), false);
});

test('a stale config preview failure cannot disable a newer file preview or replace its apply token', async t => {
  let rejectOldPreview, previews = 0, applied;
  const env = await setup(t, { api: async (path, options) => {
    if (path.startsWith('api/accounts')) return { accounts: [{ provider: 'fixture', id: 'account-a', enabled: true }] };
    if (path === 'api/config/import/preview') {
      if (++previews === 1) return new Promise((_resolve, reject) => { rejectOldPreview = reject; });
      return { token: 'new-file-preview', differences: [], pausedPlanIds: [], unresolved: [] };
    }
    if (path === 'api/config/import/apply') { applied = JSON.parse(options.body); return { applied: true }; }
    throw Error(path);
  } });
  await openImport(env); const pending = env.find('预览配置差异').fire('click'); await waitFor(() => rejectOldPreview);
  const file = env.ui.descendants(env.body, 'input').find(input => input.type === 'file');
  file.files = [{ size: 500, text: async () => JSON.stringify({ ...imported, payload: { settings: {}, favorites: [], plans: [] } }) }]; await file.fire('change');
  await env.find('预览配置差异').fire('click'); rejectOldPreview(Error('旧文件预览失败')); await pending;
  assert.equal(env.find('确认应用导入').disabled, false, 'The current preview must stay applicable after an obsolete request fails');
  await env.find('确认应用导入').fire('click'); assert.equal(applied.token, 'new-file-preview');
});
