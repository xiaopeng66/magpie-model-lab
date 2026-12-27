import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAccountTargets } from '../ui/account-targets.mjs';
import { createLabTools } from '../ui/lab-tools.mjs';
import { uiHarness } from './ui-harness.mjs';
import { startTestServer, temporary, waitFor } from './helpers.mjs';
import { fingerprintGateway } from './fingerprint-helpers.mjs';

const primaryKey = 'synthetic-primary-key', spareKey = 'synthetic-spare-key';
const keyID = key => 'key:' + createHash('sha256').update(key).digest('hex');
const accounts = () => [
  { provider: 'fixture', id: keyID(primaryKey), name: '分组 A', kind: 'key', primary: true, keyPrefix: 'syntheti…', enabled: true, available: null },
  { provider: 'fixture', id: keyID(spareKey), name: '分组 B', kind: 'key', primary: false, keyPrefix: 'syntheti…', enabled: true, available: false, unavailableReason: '此 Key 未允许使用当前模型，请在 Magpie 调整模型范围' },
];

async function picker(t, response, initial = [{ mode: 'auto' }]) {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'test' } });
  t.after(() => ui.closeStream()); await waitFor(() => !ui.elements.get('generate').disabled);
  const body = ui.elements.get('drawer-content'), footer = ui.elements.get('drawer-footer'), requests = []; let applied;
  const targets = createAccountTargets({ document: ui.document, api: async path => { requests.push(path); return typeof response === 'function' ? response() : response; },
    openDrawer: () => body, closeDrawer: () => {}, footer: () => footer });
  await targets.open({ id: 'fixture/two', provider: 'fixture', name: '当前模型' }, null, { initial, onApply: value => { applied = value; } });
  const find = label => ui.descendants(body, 'button').find(button => button.textContent === label);
  const input = id => ui.descendants(body, 'input').find(input => input.dataset.accountId === id);
  return { ui, body, requests, find, input, applied: () => applied,
    apply: ui.descendants(footer, 'button').find(button => button.textContent === '确认账号选择'),
    all: ui.descendants(body, 'input').find(input => input.getAttribute('aria-label') === '全选可用账号') };
}

test('the account picker requests the current full model ID and shows ordinary Key metadata and disabled reasons', async t => {
  const env = await picker(t, { capabilities: { pinned: true }, accounts: accounts() });
  const query = new URL(env.requests[0], 'http://fixture.local/').searchParams;
  assert.equal(query.get('provider'), 'fixture'); assert.equal(query.get('model'), 'fixture/two');
  const rows = env.ui.descendants(env.body, 'label');
  const primary = rows.find(row => row.contains(env.input(keyID(primaryKey)))), spare = rows.find(row => row.contains(env.input(keyID(spareKey))));
  assert.ok(env.ui.descendants(primary).some(node => node.textContent === 'API Key · 主 Key · syntheti…'));
  assert.ok(env.ui.descendants(spare).some(node => node.textContent === 'API Key · 附加 Key · syntheti…'));
  assert.ok(env.ui.descendants(spare).some(node => node.textContent === accounts()[1].unavailableReason));
  assert.equal(env.ui.descendants(env.body).some(node => node.textContent.includes(keyID(primaryKey))), false, 'The full persistent digest must not crowd the Key row');
  assert.equal(env.input(keyID(spareKey)).disabled, true);
  env.all.checked = true; await env.all.fire('change'); await env.apply.fire('click');
  assert.deepEqual(env.applied(), [{ mode: 'pinned', id: keyID(primaryKey), name: '分组 A' }]);
});

test('the account refresh remains above the scrollable account list', async t => {
  const env = await picker(t, { capabilities: { pinned: true }, accounts: accounts() });
  const list = env.ui.descendants(env.body).find(element => element.className === 'phase-account-list');
  const refresh = env.find('刷新账号');
  const index = env.body.children.indexOf(refresh.parentElement);
  assert.ok(index >= 0 && index < env.body.children.indexOf(list));
  assert.equal(refresh.parentElement.contains(env.all), true);
});

test('refresh removes deleted or unsupported Keys, updates renamed selections and preserves a partial-source warning', async t => {
  let reads = 0;
  const env = await picker(t, () => ({ capabilities: { pinned: true }, warning: '已注册账号缓存暂不可读，当前只显示本机 API Key。', accounts: reads++ ? [{ ...accounts()[0], name: '改名后的分组' }] : accounts().map(account => ({ ...account, available: null })) }),
    [{ mode: 'pinned', id: keyID(primaryKey), name: '旧名称' }, { mode: 'pinned', id: keyID(spareKey), name: '旧备用名称' }]);
  const refresh = env.find('刷新账号'); assert.ok(refresh);
  await refresh.fire('click'); await env.apply.fire('click');
  assert.deepEqual(env.applied(), [{ mode: 'pinned', id: keyID(primaryKey), name: '改名后的分组' }]);
  assert.ok(env.ui.descendants(env.body).some(node => node.textContent.includes('当前只显示本机 API Key')));
});

test('failed refresh keeps the fixed selection pending until a successful retry', async t => {
  let reads = 0;
  const selection = [{ mode: 'pinned', id: keyID(primaryKey), name: '分组 A' }];
  const env = await picker(t, () => { if (++reads === 2) throw Error('暂时离线'); return { accounts: accounts() }; }, selection);
  await env.find('刷新账号').fire('click'); assert.equal(env.apply.disabled, true);
  await env.find('刷新账号').fire('click'); await env.apply.fire('click');
  assert.deepEqual(env.applied(), selection);
});

test('account refresh announces loading once and distinguishes an unreadable directory from an empty one', async context => {
  let pending;
  const env = await picker(context, () => pending?.promise ?? { accounts: accounts() }, [{ mode: 'pinned', id: keyID(primaryKey) }]);
  const statuses = () => env.ui.descendants(env.body).filter(element => element.getAttribute('role') === 'status' && !element.hidden && element.textContent).map(element => element.textContent);
  const refresh = env.find('刷新账号');
  pending = Promise.withResolvers();
  const reading = refresh.fire('click');
  assert.deepEqual(statuses(), ['已选 1 / 可选 1 个固定账号', '正在读取账号…']);
  pending.reject(new Error('目录离线'));
  await reading;
  assert.equal(statuses().length, 1);
  assert.match(statuses()[0], /目录离线/);
  assert.equal(env.apply.disabled, true);
  pending = Promise.withResolvers();
  const retry = refresh.fire('click');
  assert.deepEqual(statuses(), ['正在读取账号…']);
  pending.resolve({ accounts: [] });
  await retry;
  assert.ok(statuses().includes('已选 0 / 可选 0 个固定账号'));
  assert.equal(env.all.disabled, true);
  assert.equal(env.apply.disabled, true);
  pending = undefined;
  await refresh.fire('click');
  assert.equal(env.input(keyID(primaryKey)).checked, false);
  assert.equal(env.apply.disabled, true);
});

test('keyboard account refresh keeps focus on a live status until failure or retry finishes', async t => {
  let pending;
  const env = await picker(t, () => pending?.promise ?? { accounts: accounts() });
  const refresh = env.find('刷新账号'), { document } = env.ui;
  refresh.focus();
  for (const fail of [true, false]) {
    pending = Promise.withResolvers();
    const loading = refresh.fire('click');
    assert.equal(refresh.disabled, true);
    assert.equal(env.apply.disabled, true);
    assert.ok(env.body.contains(document.activeElement));
    assert.equal(document.activeElement.getAttribute('role'), 'status');
    assert.match(document.activeElement.textContent, /正在读取账号/);
    if (fail) pending.reject(Object.assign(new Error('目录离线'), { status: 503 }));
    else pending.resolve({ accounts: accounts() });
    await loading;
    assert.equal(refresh.disabled, false);
    assert.equal(env.apply.disabled, fail);
    assert.ok(document.activeElement === refresh);
  }
});

test('account refresh does not reclaim focus after the user moves to close', async t => {
  let pending;
  const env = await picker(t, () => pending?.promise ?? { accounts: accounts() });
  const refresh = env.find('刷新账号'), close = env.ui.elements.get('drawer-close');
  for (const fail of [true, false]) {
    pending = Promise.withResolvers();
    refresh.focus();
    const loading = refresh.fire('click');
    close.focus();
    if (fail) pending.reject(new Error('目录离线'));
    else pending.resolve({ accounts: accounts() });
    await loading;
    assert.ok(env.ui.document.activeElement === close);
  }
});

test('same-name Keys remain distinguishable to assistive technology and long names keep a full text tooltip', async t => {
  const name = '不同上游的账号'.repeat(30);
  const env = await picker(t, { capabilities: { pinned: true }, accounts: accounts().map(account => ({ ...account, name, primary: false, available: null })) });
  const first = env.input(keyID(primaryKey)), second = env.input(keyID(spareKey));
  assert.notEqual(first.getAttribute('aria-label'), second.getAttribute('aria-label'));
  assert.match(first.getAttribute('aria-label'), /syntheti…/); assert.match(second.getAttribute('aria-label'), /syntheti…/);
  const titles = env.ui.descendants(env.body).filter(node => node.className === 'phase-account-name');
  assert.ok(titles.some(node => node.textContent === name && node.title === name));
});

test('selected model separates the fixed Key fingerprint from a clipped name and clears it when switching targets', async context => {
  const name = '跨区联合测试目录'.repeat(20);
  const fixed = accounts().map(account => ({ ...account, primary: false, available: true, name }));
  const model = { id: 'fixture/two', provider: 'fixture', name: '当前模型', efforts: [] };
  const ui = await uiHarness({ bootstrap: { models: [model], runs: [], defaultPrompt: 'test', accountsAvailable: true }, accounts: async () => fixed });
  context.after(() => ui.closeStream());
  const catalog = ui.elements.get('model-list'), selected = ui.elements.get('selected-models'), drawer = ui.elements.get('drawer-content');
  const pick = await waitFor(() => catalog.querySelector('input'));
  pick.checked = true; await pick.fire('change');
  const opener = () => selected.querySelector('.account-target-button');
  const change = async id => {
    await opener().fire('click');
    const input = await waitFor(() => ui.descendants(drawer, 'input').find(control => control.dataset.accountId === id));
    input.checked = true; await input.fire('change');
    await ui.descendants(ui.elements.get('drawer-footer'), 'button').find(control => control.textContent === '确认账号选择').fire('click');
    assert.equal(ui.document.activeElement, opener());
  };
  await change(fixed[1].id);
  const fingerprint = fixed[1].id.slice(4, 14);
  assert.equal(selected.querySelector('.account-target-label').textContent, `账号 · ${fingerprint}`);
  assert.equal(selected.querySelector('.account-target-value').textContent, name);
  assert.equal(opener().title, `${name} · ${fingerprint}`);
  assert.ok(opener().getAttribute('aria-label').endsWith(opener().title));
  await change(fixed[0].id);
  assert.equal(selected.querySelector('.account-target-label').textContent, '账号');
  assert.equal(opener().title, '2 个固定账号');
  pick.checked = false; await pick.fire('change');
  pick.checked = true; await pick.fire('change');
  assert.equal(selected.querySelector('.account-target-label').textContent, '账号');
  assert.equal(opener().title, '自动分配');
});

test('different long Key names with identical displayed prefixes still expose distinct fingerprints in the picker', async context => {
  const prefix = '跨区联合测试目录'.repeat(20);
  const fixed = accounts().map(account => ({ ...account, primary: false, available: true, name: prefix + account.name }));
  const env = await picker(context, { accounts: fixed });
  for (const account of fixed) {
    const label = env.input(account.id).parentElement;
    assert.ok(label.querySelector('.phase-account-key-meta').textContent.endsWith('指纹 ' + account.id.slice(4, 14)));
    assert.ok(env.input(account.id).getAttribute('aria-label').includes(account.name));
  }
});

test('request control and daily usage distinguish same-name Keys and shorten missing-history identities', async t => {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'test' } });
  t.after(() => ui.closeStream()); await waitFor(() => !ui.elements.get('generate').disabled);
  const body = ui.elements.get('drawer-content'), fixed = accounts().map(account => ({ ...account, name: '同名分组', available: null }));
  const state = { capabilities: { usage: true }, queue: { providerConcurrency: 0, accountConcurrency: 0, minIntervalMs: 0, providers: {}, accounts: {} } };
  const tools = createLabTools({ document: ui.document, $: id => ui.elements.get(id), api: async path => path.startsWith('api/accounts') ? { accounts: fixed } : path === 'api/usage' ? {
    day: '2026-11-24', timeZone: 'UTC', knownRequests: 2, tokens: 10, providers: [{ provider: 'fixture', knownRequests: 2, tokens: 10 }],
    accounts: fixed.map(account => ({ provider: 'fixture', accountId: account.id, knownRequests: 1, tokens: 5 })),
  } : { queued: [], cooldowns: [] }, settingsUI: { snapshot: () => state }, models: () => [{ id: 'fixture/two', provider: 'fixture' }],
    records: () => [{ provider: 'fixture', accountTarget: { mode: 'pinned', id: fixed[0].id, name: '同名分组' } }] });
  tools.load({ queueAvailable: true }); tools.appendLocal(body);
  const find = label => ui.descendants(body, 'button').find(button => button.textContent === label);
  await find('新增账号规则').fire('click');
  const input = ui.descendants(body, 'select').find(node => node.getAttribute('aria-label') === '规则账号');
  for (const account of fixed) {
    const option = input.children.find(node => node.value === account.id);
    assert.ok(option); assert.equal(option.textContent, '同名分组 · ' + account.id.slice(4, 14));
    assert.equal(option.title.includes(account.id), false);
  }
  await find('每日用量').fire('click'); await waitFor(() => !find('刷新今日用量').disabled);
  const labels = ui.descendants(body).filter(node => node.className === 'phase-usage-name').map(node => node.textContent);
  assert.ok(labels.includes('固定账号 · 同名分组 · ' + fixed[0].id.slice(4, 14)));
  assert.ok(labels.includes('固定账号 · API Key · ' + fixed[1].id.slice(4, 14)));
  assert.equal(labels.some(label => fixed.some(account => label.includes(account.id))), false);
});

test('the account endpoint projects model-specific safe Key metadata and retains registered accounts', async t => {
  const dataDir = await temporary(t), gatewayConfigDir = await temporary(t), upstream = await fingerprintGateway(t);
  await writeFile(join(gatewayConfigDir, 'gateway.json'), JSON.stringify({ addr: new URL(upstream.url).host }));
  await writeFile(join(gatewayConfigDir, 'providers.json'), JSON.stringify({ providers: [{ id: 'fixture', key: primaryKey, keys: [{ key: spareKey, name: '分组 B' }], accountModels: { e8774afc67: ['chat'] } }] }));
  const service = await startTestServer({ port: 0, dataDir, gatewayUrl: upstream.url, gatewayConfigDir }); t.after(() => service.close());
  const page = await (await fetch(service.url)).text(), token = page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const api = path => fetch(service.url + 'api/' + path, { headers: { 'x-pelican-token': token } });
  assert.equal((await fetch(service.url + 'api/accounts?provider=fixture')).status, 403);
  assert.equal((await api('accounts?provider=other&model=fixture%2Fmessages')).status, 400);
  assert.equal((await api('accounts?model=invalid')).status, 400);
  const response = await api('accounts?provider=fixture&model=fixture%2Fmessages'); assert.equal(response.status, 200);
  const result = await response.json(); assert.equal(result.accounts.length, 3);
  assert.ok(result.accounts.some(account => account.id === '北冥'));
  const keys = result.accounts.filter(account => account.kind === 'key'); assert.equal(keys.length, 2);
  assert.ok(keys.every(account => account.keyPrefix === 'syntheti…'));
  assert.equal(keys.find(account => account.id === keyID(spareKey)).available, false);
  assert.equal(JSON.stringify(result).includes('routingId'), false);
  assert.equal(JSON.stringify(result).includes(primaryKey), false); assert.equal(JSON.stringify(result).includes(spareKey), false);
  const unfiltered = await (await api('accounts?provider=fixture')).json();
  assert.ok(unfiltered.accounts.every(account => !Object.hasOwn(account, 'keyPrefix')));
  assert.equal(unfiltered.accounts.find(account => account.id === keyID(spareKey)).available, null);
  await writeFile(join(gatewayConfigDir, 'providers.json'), 'invalid JSON ' + spareKey);
  const partial = await (await api('accounts?provider=fixture')).json();
  assert.deepEqual(partial.accounts.map(account => account.id), ['北冥']); assert.ok(partial.warning);
  assert.equal(JSON.stringify(partial).includes(spareKey), false);
});
