import test from 'node:test';
import assert from 'node:assert/strict';
import { createLabTools } from '../ui/lab-tools.mjs';
import { uiHarness } from './ui-harness.mjs';
import { waitFor } from './helpers.mjs';

async function summaryPanel(t, fail = () => false, extra = {}) {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'test' } });
  await waitFor(() => !ui.elements.get('generate').disabled); t.after(() => ui.closeStream());
  const body = ui.elements.get('drawer-content'), value = { day: '2026-11-23', timeZone: 'UTC', knownRequests: 3, tokens: 1234567890,
    knownUsage: 2, unknownUsage: 1, providers: [{ provider: 'fixture', knownRequests: 3, tokens: 1234567890, unknownUsage: 1 }],
    accounts: [{ provider: 'fixture', accountId: 'a', knownRequests: 2, tokens: 1234567890, unknownUsage: 0 }], ...extra };
  let writes = 0;
  const tools = createLabTools({ document: ui.document, $: id => ui.elements.get(id), api: async path => {
    if (path === 'api/settings/save') { writes++; return {}; }
    if (fail()) throw Error('合成的读取失败');
    if (path === 'api/accounts') return { accounts: [{ provider: 'fixture', id: 'a', name: '友好账号名称' }] };
    return path === 'api/queue/status' ? { budget: value } : value;
  }, settingsUI: { snapshot: () => ({ capabilities: { usage: true, budget: true } }), savePatch: async () => { writes++; return { state: 'saved' }; }, refresh: async () => {} },
    openDrawer: () => body, closeDrawer() {}, confirmAction: async () => true,
    models: () => [{ provider: 'fixture', providerName: '供应商名称', id: 'fixture/one' }],
    records: () => [{ provider: 'fixture', accountTarget: { mode: 'pinned', id: 'a', name: '友好账号名称' } }], filteredIds: () => [], readFilters: () => ({}), setFilters() {} });
  tools.load({}); tools.appendLocal(body);
  const all = tag => ui.descendants(body, tag), find = label => all('button').find(button => button.textContent === label);
  await find('每日用量').fire('click'); await waitFor(() => !find('刷新今日用量').disabled);
  const panel = all('div').find(node => node.getAttribute('role') === 'tabpanel' && !node.hidden);
  return { ui, panel, all, find, value, writes: () => writes };
}

test('daily usage is a read-only view with formatted totals and readable account names', async t => {
  const env = await summaryPanel(t), visible = env.ui.descendants(env.panel);
  assert.equal(visible.some(node => ['input', 'select'].includes(node.tagName.toLowerCase())), false, 'Daily usage must not contain quota editors');
  assert.ok(visible.some(node => node.tagName.toLowerCase() === 'strong' && node.textContent === '1,234,567,890'));
  assert.ok(visible.some(node => node.textContent.includes('友好账号名称')));
  await env.find('刷新今日用量').fire('click'); assert.equal(env.writes(), 0);
});

test('a failed usage refresh keeps the last observed totals and permits retry', async t => {
  let fail = false; const env = await summaryPanel(t, () => fail); fail = true;
  await env.find('刷新今日用量').fire('click');
  const visible = env.ui.descendants(env.panel);
  assert.ok(visible.some(node => node.tagName.toLowerCase() === 'strong' && node.textContent === '1,234,567,890'));
  assert.ok(visible.some(node => !node.hidden && node.textContent.includes('已保留上次统计')));
  assert.equal(env.find('刷新今日用量').disabled, false);
});

test('daily usage warns before displaying stale or partially recovered numbers', async context => {
  let failing = false;
  const env = await summaryPanel(context, () => failing, { recoveryError: '仅恢复了部分用量' });
  const visible = () => env.ui.descendants(env.panel).filter(item => !item.hidden && !item.children.length).map(item => item.textContent);
  const checkWarning = warning => {
    const content = visible(), index = content.findIndex(text => text.includes(warning));
    assert.ok(index > content.indexOf('刷新今日用量') && index < content.indexOf('今日请求'), content.join(' '));
  };
  checkWarning('仅恢复了部分用量');
  failing = true;
  await env.find('刷新今日用量').fire('click');
  checkWarning('已保留上次统计');
  failing = false; env.value.recoveryError = '';
  await env.find('刷新今日用量').fire('click');
  assert.doesNotMatch(visible().join(' '), /仅恢复了部分用量|已保留上次统计/);
});

test('an incomplete usage response is not an empty day', async context => {
  const env = await summaryPanel(context, () => false, { day: undefined, timeZone: undefined, knownRequests: undefined, providers: [], accounts: [] });
  assert.match(env.panel.textContent, /今日用量暂不可用/);
  assert.doesNotMatch(env.panel.textContent, /undefined|今日暂无测试请求|已保留上次统计/);
  assert.equal(env.find('刷新今日用量').disabled, false);
});

test('a broken usage breakdown cannot partially replace the last valid day or totals', async context => {
  const env = await summaryPanel(context);
  const initial = structuredClone(env.value);
  for (const invalid of [{ providers: [null] }, { accounts: {} }, { knownRequests: -1 }, { tokens: 'unknown' }]) {
    Object.assign(env.value, initial, { day: '2026-11-24', tokens: 200 }, invalid);
    await env.find('刷新今日用量').fire('click');
    assert.match(env.panel.textContent, /已保留上次统计/);
    assert.match(env.panel.textContent, /2026-11-23/);
    assert.match(env.panel.textContent, /1,234,567,890/);
    assert.match(env.panel.textContent, /友好账号名称/);
    assert.doesNotMatch(env.panel.textContent, /2026-11-24|Cannot read|NaN/);
  }
  Object.assign(env.value, initial, { day: '2026-11-24' });
  await env.find('刷新今日用量').fire('click');
  assert.match(env.panel.textContent, /2026-11-24/);
  assert.equal(env.writes(), 0);
});

test('invalid cache and coverage details never show unusable numbers or dates', async context => {
  const env = await summaryPanel(context);
  for (const details of [{ input: 'bad' }, { cacheRead: -1 }, { cacheHitRate: 1.2 }, { cacheCoverageRequests: -1 }]) {
    env.value.tokenDetails = details;
    await env.find('刷新今日用量').fire('click');
    assert.match(env.panel.textContent, /已保留上次统计/);
    assert.doesNotMatch(env.panel.textContent, /NaN|120\.00%|缓存读取-1|覆盖 -1/);
  }
  env.value.tokenDetails = {}; env.value.partial = true; env.value.coverageStartAt = 'bad';
  await env.find('刷新今日用量').fire('click');
  assert.doesNotMatch(env.panel.textContent, /Invalid Date/);
});

test('a failed first usage load stops loading, does not claim cached totals, and can recover', async t => {
  let fail = true; const env = await summaryPanel(t, () => fail);
  const content = () => env.ui.descendants(env.panel)
    .filter(node => node.children.length === 0)
    .filter(node => {
      for (let item = node; item && item !== env.panel; item = item.parentElement) {
        if (item.hidden) return false;
      }
      return true;
    }).map(node => node.textContent);
  assert.ok(content().some(text => text.includes('合成的读取失败')));
  assert.ok(!content().some(text => /正在读取|已保留上次统计/.test(text)));
  assert.equal(env.find('刷新今日用量').disabled, false);
  fail = false;
  await env.find('刷新今日用量').fire('click');
  assert.ok(content().includes('1,234,567,890'));
  assert.ok(!content().some(text => text.includes('合成的读取失败')));
});

test('a day with no requests shows one empty state instead of unknown token and source rows', async t => {
  const env = await summaryPanel(t, () => false, { knownRequests: 0, tokens: 0, knownUsage: 0, unknownUsage: 0, providers: [], accounts: [] });
  const visible = env.ui.descendants(env.panel);
  assert.ok(visible.some(node => node.textContent === '今日暂无测试请求。'));
  assert.ok(!visible.some(node => ['未提供', '来源明细'].includes(node.textContent)));
  assert.equal(env.find('刷新今日用量').disabled, false);
});

test('a failed ledger recovery is not reported as an empty day', async t => {
  const env = await summaryPanel(t, () => false, {
    knownRequests: 0, tokens: 0, knownUsage: 0, unknownUsage: 0, providers: [], accounts: [],
    partial: true, coverageStartAt: '2026-11-23T08:00:00Z', recoveryError: '用量账本读取失败',
  });
  const text = env.ui.descendants(env.panel).filter(node => !node.hidden).map(node => node.textContent);
  assert.ok(text.includes('今日用量暂不可用'));
  assert.ok(text.some(value => value.includes('用量账本读取失败')));
  assert.ok(!text.some(value => /暂无测试请求|今日统计从/.test(value)));
});

test('daily usage exposes compact input, output, cache reads, writes and the covered hit rate', async t => {
  const env = await summaryPanel(t, () => false, { tokenDetails: { input: 1000000, output: 479000, cacheRead: 800000, cacheWrite: 100000,
    cacheWriteRequests: 1, inputRequests: 2, outputRequests: 2, cacheReadRequests: 2, cacheCoverageRequests: 2, cacheHitRate: .8 } });
  const visible = env.ui.descendants(env.panel), labels = visible.map(node => node.textContent);
  for (const label of ['输入', '输出', '缓存读取', '缓存写入', '命中率']) assert.ok(labels.includes(label), label);
  for (const value of ['1M', '479K', '800K', '100K', '80.00%']) assert.ok(labels.includes(value), value);
  assert.ok(labels.some(text => text.includes('2/3') && text.includes('缓存')));
  assert.equal(env.writes(), 0);
});

test('missing cache detail stays unknown while an explicit cache miss displays zero', async t => {
  const unknown = await summaryPanel(t), visible = unknown.ui.descendants(unknown.panel);
  assert.ok(visible.some(node => node.textContent === '未提供'));
  const zero = await summaryPanel(t, () => false, { knownRequests: 1, tokenDetails: { input: 1000, output: 20, cacheRead: 0, cacheWrite: null,
    cacheWriteRequests: 0, inputRequests: 1, outputRequests: 1, cacheReadRequests: 1, cacheCoverageRequests: 1, cacheHitRate: 0 } });
  assert.ok(zero.ui.descendants(zero.panel).some(node => node.textContent === '0.00%'));
});

for (const [tokens, fixedTokens, expected] of [[0, 0, '0'], [null, 1, '—'], [100, null, '—']]) {
  test(`automatic usage displays ${expected} when the provider total is ${tokens}`, async t => {
    const env = await summaryPanel(t, () => false, {
      knownRequests: 2, knownUsage: 2, unknownUsage: 0, tokens,
      providers: [{ provider: 'fixture', knownRequests: 2, knownUsage: 2, unknownUsage: 0, tokens }],
      accounts: [{ provider: 'fixture', accountId: 'a', knownRequests: 1, knownUsage: 1, unknownUsage: 0, tokens: fixedTokens }],
    });
    const row = env.ui.descendants(env.panel).find(node => node.className.includes('phase-usage-account') &&
      env.ui.descendants(node).some(child => child.textContent === '自动分配'));
    assert.ok(row);
    assert.deepEqual(env.ui.descendants(row, 'strong').map(node => node.textContent), ['1', expected]);
  });
}
