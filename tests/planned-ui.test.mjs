import test from 'node:test';
import assert from 'node:assert/strict';
import { uiHarness } from './ui-harness.mjs';
import { waitFor } from './helpers.mjs';
import { planRequests } from '../lib/request-plan.mjs';

const base = { provider: 'fixture', providerName: 'Fixture', efforts: [], nativeEndpoints: ['responses'] };
const models = [
  { ...base, id: 'fixture/one', name: 'One', routes: { gateway: true, apis: ['responses'], clients: ['codex'] } },
  { ...base, id: 'fixture/two', name: 'Two', routes: { gateway: true } },
];
const boot = { models, runs: [], defaultPrompt: 'test', version: '1.1.4', dataDir: 'fixture', requestPlanVersion: 1,
  accountsAvailable: true, experimentsAvailable: true, fingerprintAvailable: true, candyAvailable: true };
async function setup(send, options = {}) {
  const calls = [];
  const catalog = options.models || models;
  const ui = await uiHarness({ request: async (path, request) => {
    if (path === 'api/bootstrap') return Response.json({ ...boot, ...options, models: catalog });
    if (path === 'api/events') return new Response(new ReadableStream());
    if (path === 'api/models') return Response.json({ models: catalog });
    if (path.startsWith('api/accounts?')) return Response.json({ accounts: options.accountList || [] });
    const body = request.body && JSON.parse(request.body);
    calls.push({ path, body });
    return send(path, body);
  } });
  const get = name => ui.elements.get(name);
  const edit = async (name, value, event = 'change') => {
    const field = get(name);
    if (typeof value === 'boolean') field.checked = value;
    else field.value = value;
    await field.fire(event);
  };
  await waitFor(() => ui.descendants(get('model-list'), 'input').length === catalog.length);
  for (const box of ui.descendants(get('model-list'), 'input')) { box.checked = true; await box.fire('change'); }
  return { ui, calls, get, edit, start: () => get('generate').fire('click') };
}

test('collapsed settings reopen on invalid input and display route totals without expanding estimates', async () => {
  const { get, edit, start, calls } = await setup(() => { throw Error('unexpected request'); });
  assert.match(get('client-count').textContent, /直连.*网关.*2 份.*2 次/);
  await get('setup-toggle').fire('click');
  await get('setup-toggle').fire('click');
  assert.equal(get('setup-toggle').getAttribute('aria-expanded'), 'false');
  await edit('repeat-count', '', 'input'); await start();
  assert.equal(get('setup-toggle').getAttribute('aria-expanded'), 'true');
  assert.ok(get('repeat-count').focused);
  assert.equal(calls.length, 0);
});

test('prompt edits skip planning and a filtered catalog never updates detached badges', async () => {
  const { get, edit } = await setup(() => { throw Error('unexpected request'); });
  const previous = get('model-list').querySelectorAll('.route-badge');
  await edit('model-search', 'one', 'input');
  const visible = get('model-list').querySelector('.route-badge');
  const writes = previous.map(badge => badge.textWrites), replacements = get('client-groups').replacements;
  await edit('prompt', 'new prompt', 'input');
  assert.equal(get('client-groups').replacements, replacements);
  await edit('generation-api', 'messages');
  assert.deepEqual(previous.map(badge => badge.textWrites), writes);
  assert.match(visible.title, /Messages/);
});

test('client choices show incompatible targets before sending and recover after target removal', async () => {
  const { ui, get, edit } = await setup(() => { throw Error('unexpected request'); });
  const choices = () => new Map(get('client-environment').children.map(option => [option.value, option]));
  assert.equal(choices().get('codex').disabled, true);
  assert.equal(choices().get('claude').disabled, true);
  assert.match(get('client-help').textContent, /标准 API：/);
  const before = get('client-groups').replacements;
  await edit('client-environment', 'match');
  assert.equal(get('client-groups').replacements - before, 1);
  assert.match(get('client-help').textContent, /Responses（R）→ Codex/);
  assert.match(get('client-groups').textContent, /网关R标准 API/);
  const two = ui.descendants(get('selected-models')).find(element => element.className === 'selected-row' && ui.descendants(element).some(child => child.textContent === 'Two'));
  await ui.descendants(two, 'button').find(button => button.getAttribute('aria-label')?.includes('移除')).fire('click');
  assert.equal(choices().get('codex').disabled, false);
  assert.equal(choices().get('claude').disabled, true);
});

test('an all-gateway selection disables interface matching and updates the explanation with the chosen API', async () => {
  const gateways = models.map(model => ({ ...model, routes: { gateway: true, reason: 'unverified' } }));
  const { get, edit } = await setup(() => { throw Error('unexpected request'); }, { models: gateways });
  const choices = () => new Map(get('client-environment').children.map(option => [option.value, option]));
  assert.equal(choices().get('match').disabled, true);
  assert.match(choices().get('match').title, /没有.*客户端模拟|仅会发送标准 API/);
  assert.match(get('client-groups').textContent, /网关R标准 API/);
  await edit('generation-api', 'messages');
  assert.match(get('client-groups').textContent, /Messages|M/);
  assert.match(get('client-groups').textContent, /标准 API/);
});

test('Messages with zero output limit keeps its API and offers Claude simulation with the default cap explained', async () => {
  const messages = models.map(model => ({ ...model, nativeEndpoints: [], routes: { gateway: true, apis: ['messages'], clients: ['claude'] } }));
  const { get, edit, start, calls } = await setup(() => Response.json({ error: 'fixture stop' }, { status: 400 }), { models: messages });
  await edit('generation-api', 'messages');
  await edit('max-tokens', '0', 'input');
  const choices = new Map(get('client-environment').children.map(option => [option.value, option]));
  assert.equal(choices.get('match').disabled, false);
  assert.equal(choices.get('claude').disabled, false);
  assert.equal(choices.get('codex').disabled, true);
  await edit('client-environment', 'claude');
  assert.match(get('client-help').textContent, /Messages（M）→ Claude Code/);
  assert.match(get('client-reasons').textContent, /Messages.*64000/);
  assert.doesNotMatch(get('client-help').textContent, /输出上限须大于 0|输出上限大于 0|改用 Chat/);
  await start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, 'api/runs/planned');
  assert.equal(calls[0].body.api, 'messages');
  assert.equal(calls[0].body.maxTokens, 0);
  assert.equal(calls[0].body.clientMode, 'claude');
});

for (const pinned of [false, true]) test(`refreshing ${pinned ? 'a pinned account' : 'the catalog'} updates the API and zero-limit explanation together with the estimate`, async () => {
  const catalog = [{ ...models[0] }];
  const account = { id: 'pinned', name: 'Pinned account', enabled: true, available: true, routes: catalog[0].routes };
  const { ui, get, edit, calls } = await setup(() => { throw Error('unexpected request'); }, { models: catalog, accountList: [account] });
  if (pinned) {
    await ui.descendants(get('selected-models'), 'button').find(button => button.className === 'account-target-button').fire('click');
    const checkbox = ui.descendants(get('drawer-content'), 'input').find(input => input.dataset.accountId === account.id);
    checkbox.checked = true; await checkbox.fire('change');
    await ui.descendants(get('drawer-footer'), 'button').find(button => button.textContent === '确认账号选择').fire('click');
  }
  await edit('client-environment', 'match');
  await edit('max-tokens', '0', 'input');
  assert.match(get('generation-api-help').textContent, /本次接口：Responses.*不指定上限/);
  const routes = { gateway: true, apis: ['messages'], clients: ['claude'] };
  if (pinned) account.routes = routes;
  else catalog[0].routes = routes;
  await get('refresh-models').fire('click');
  assert.match(get('client-groups').textContent, /直连MClaude Code/);
  assert.match(get('generation-api-help').textContent, /本次接口：Messages.*max_tokens=64000/);
  assert.equal(calls.length, 0);
});

test('losing the final simulatable target keeps submission blocked and offers an explicit standard API switch', async () => {
  const { ui, get, edit, start, calls } = await setup(() => Response.json({ batchId: 'unused', runs: [] }));
  const choices = () => new Map(get('client-environment').children.map(option => [option.value, option]));
  await edit('client-environment', 'match');
  assert.equal(choices().get('match').disabled, false);

  const direct = ui.descendants(get('selected-models')).find(element => element.className === 'selected-row' && ui.descendants(element).some(child => child.textContent === 'One'));
  await ui.descendants(direct, 'button').find(button => button.getAttribute('aria-label')?.includes('移除')).fire('click');

  assert.equal(choices().get('match').disabled, true);
  assert.equal(get('client-environment').value, 'match');
  assert.equal(get('use-match').hidden, false);
  assert.equal(get('use-match').textContent, '改为标准 API');
  assert.equal(get('client-count').textContent, '本批不会发送');
  assert.doesNotMatch(get('client-groups').textContent, /标准 API|份/);
  await start();
  assert.equal(calls.length, 0, 'an unavailable match plan must not submit');

  const before = get('client-groups').replacements;
  await get('use-match').fire('click');
  assert.equal(get('client-groups').replacements - before, 1);
  assert.equal(get('client-environment').value, 'standard');
  assert.equal(get('client-problem').hidden, true);
  assert.equal(get('form-error').hidden, true);
  assert.match(get('client-groups').textContent, /网关R标准 API/);
});

test('an incompatible fixed client never looks like a planned standard fallback and recovers after explicit correction', async () => {
  const direct = { ...models[0], routes: { gateway: true, apis: ['responses', 'messages'], clients: ['codex', 'claude'] } };
  const { ui, get, edit, start, calls } = await setup(() => { throw Error('unexpected request'); }, { models: [direct] });
  await get('fingerprint-tab').fire('click');
  await edit('client-environment', 'codex');
  await edit('client-compare', true);
  assert.match(get('client-groups').textContent, /Codex.*标准 API 对照/);
  await edit('fp-api', 'messages');
  assert.equal(get('client-count').textContent, '本批不会发送');
  assert.match(get('client-groups').textContent, /直连M.*不发送/);
  assert.doesNotMatch(get('client-groups').textContent, /标准 API|份/);
  assert.doesNotMatch(get('client-reasons').textContent, /记入实验室/);
  for (const id of ['selected-models', 'model-list']) {
    const badge = ui.descendants(get(id)).find(element => element.className === 'route-badge');
    assert.match(badge.title, /Messages.*本批不会发送/);
    assert.doesNotMatch(badge.title, /标准 API/);
  }
  await start();
  assert.equal(calls.length, 0);
  await get('use-match').fire('click');
  assert.match(get('client-groups').textContent, /直连MClaude Code1 份/);
  assert.match(get('client-count').textContent, /1 份.*3 次/);
  assert.equal(get('client-compare').checked, false);
});

test('one incompatible target blocks the entire estimate even for a capable paired target', async () => {
  const { get, edit, start, calls } = await setup(() => { throw Error('unexpected request'); });
  await get('fingerprint-tab').fire('click');
  await edit('client-environment', 'codex');
  assert.equal(get('client-count').textContent, '本批不会发送');
  assert.doesNotMatch(get('client-groups').textContent, /份|标准 API|Codex/);
  assert.doesNotMatch(get('client-extra').textContent, /每轮可追加/);
  assert.equal(get('client-compare').disabled, true);
  await start();
  assert.equal(calls.length, 0);
});

test('a tier changed without a change event is checked even when the route and counts stay the same', async () => {
  const direct = { ...models[0], nativeEndpoints: ['gemini'], routes: { gateway: true, apis: ['gemini'], clients: ['antigravity'] } };
  const { get, start, calls } = await setup(() => Response.json({}, { status: 400 }), { models: [direct] });
  await get('fingerprint-tab').fire('click');
  get('fp-tier').value = 'ultrafast';
  await start();
  assert.equal(calls.length, 0);
  assert.match(get('form-error').textContent, /Gemini 不支持 ultrafast/);
  assert.equal(get('client-count').textContent, '本批不会发送');
});

test('a Gemini service tier error does not suggest changing the client environment as a remedy', async () => {
  const gemini = [{ ...models[0], nativeEndpoints: ['gemini'], routes: { gateway: true, apis: ['gemini'], clients: ['antigravity'] } }];
  const { get, edit, start, calls } = await setup(() => { throw Error('unexpected request'); }, { models: gemini });
  await get('fingerprint-tab').fire('click');
  await edit('client-environment', 'match');
  await edit('fp-tier', 'ultrafast');
  assert.match(get('client-error').textContent, /Gemini 不支持 ultrafast/);
  assert.equal(get('use-match').hidden, true);
  assert.doesNotMatch(get('client-help').textContent, /请改选标准 API/);
  await start(); assert.equal(calls.length, 0);
  await edit('fp-tier', 'default');
  assert.equal(get('client-problem').hidden, true);
  assert.equal(get('form-error').hidden, true);
  assert.equal(get('use-match').hidden, true);
});

test('an unavailable pinned protocol does not suggest standard API when the same protocol would still fail', async () => {
  const direct = { ...models[0], routes: { gateway: false, apis: ['responses'], clients: ['codex'] } };
  const account = { id: 'direct-only', name: 'Direct only', enabled: true, available: true, routes: direct.routes };
  const { ui, get, edit, start, calls } = await setup(() => { throw Error('unexpected request'); }, { models: [direct], accountList: [account] });
  await ui.descendants(get('selected-models'), 'button').find(element => element.className === 'account-target-button').fire('click');
  const checkbox = ui.descendants(get('drawer-content'), 'input').find(element => element.dataset.accountId === account.id);
  checkbox.checked = true; await checkbox.fire('change');
  await ui.descendants(get('drawer-footer'), 'button').find(element => element.textContent === '确认账号选择').fire('click');
  await edit('client-environment', 'codex');
  await edit('generation-api', 'chat_completions');
  assert.match(get('client-error').textContent, /所选接口没有可用通道/);
  assert.equal(get('use-match').hidden, true);
  await start(); assert.equal(calls.length, 0);
  await edit('generation-api', 'responses');
  assert.equal(get('client-problem').hidden, true);
  assert.equal(get('form-error').hidden, true);
  assert.match(get('client-groups').textContent, /直连RCodex/);
});

test('catalog and selected-target badges show the planned route, interface, and effective client', async () => {
  const direct = { ...models[0], routes: { gateway: true, apis: ['responses'], clients: ['codex'] } };
  const { get, edit, ui } = await setup(() => { throw Error('unexpected request'); }, { models: [direct, models[1]] });
  const catalogBadge = ui.descendants(get('model-list')).find(element => element.className === 'route-badge');
  assert.equal(catalogBadge.textContent, '直连');
  assert.match(catalogBadge.title, /按已选账号计划.*直连 · Responses · 标准 API/);
  const selected = ui.descendants(get('selected-models')).find(element => element.className === 'selected-row' && ui.descendants(element).some(child => child.textContent === 'One'));
  const selectedBadge = () => ui.descendants(selected).find(element => element.className === 'route-badge');
  assert.equal(selectedBadge().textContent, '直连 · R');
  await edit('generation-api', 'chat_completions');
  assert.equal(catalogBadge.textContent, '网关');
  assert.equal(selectedBadge().textContent, '网关 · C');
  assert.match(selectedBadge().title, /Chat Completions.*网关.*标准 API/);
});

test('a Key outside the Magpie model list can run Codex, with no false gateway estimate for an unsupported pinned API', async () => {
  const routes = { ...models[0].routes, outsideModelList: true };
  const account = { id: 'selected', kind: 'key', name: 'Selected', enabled: true, available: null, routes: { ...routes, gateway: false } };
  const { ui, get, edit, start, calls } = await setup(() => { throw Error('unexpected request'); }, {
    models: [{ ...models[0], routes }], accountList: [account],
  });
  const badge = () => ui.descendants(get('model-list')).find(el => el.className === 'route-badge');
  assert.equal(badge().textContent, '直连');
  assert.match(badge().title, /未勾选/);
  await edit('client-environment', 'codex');
  assert.match(get('client-groups').textContent, /直连RCodex/);
  await ui.descendants(get('selected-models'), 'button').find(el => el.className === 'account-target-button').fire('click');
  const box = ui.descendants(get('drawer-content'), 'input').find(el => el.dataset.accountId === account.id);
  assert.equal(box.disabled, false);
  assert.match(get('drawer-content').textContent, /仅直连/);
  box.checked = true; await box.fire('change');
  await ui.descendants(get('drawer-footer'), 'button').find(el => el.textContent === '确认账号选择').fire('click');
  assert.match(get('client-groups').textContent, /直连RCodex/);
  assert.match(get('client-reasons').textContent, /未勾选.*供应商/);
  await edit('client-environment', 'standard');
  await edit('generation-api', 'chat_completions');
  assert.match(get('client-groups').textContent, /不可用C无法发送/);
  assert.doesNotMatch(get('generation-api-help').textContent, /走 Magpie 网关/);
  assert.match(get('client-reasons').textContent, /不能固定.*Responses/);
  await start(); assert.equal(calls.length, 0);
  await edit('generation-api', 'auto');
  assert.match(get('client-groups').textContent, /直连R标准 API/);
});

test('send estimate uses compact protocol codes with aligned route and client fields', async () => {
  const { get } = await setup(() => { throw Error('unexpected request'); });
  const groups = [...get('client-groups').children];
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(row => row.className), ['estimate-group', 'estimate-group']);
  assert.deepEqual(groups.map(row => row.children.map(child => child.textContent)), [
    ['直连', 'R', '标准 API', '1 份'],
    ['网关', 'R', '标准 API', '1 份'],
  ]);
  assert.equal(groups[0].children[1].title, 'Responses');
  assert.match(get('client-help').textContent, /标准 API：不添加客户端身份特征/);
  assert.equal(get('client-reasons').children[0].textContent, '说明');
  assert.equal(get('client-reasons').children[1].className, 'estimate-notes-list');
});

test('a single route summary avoids repeating the total while mixed routes align their counts', async () => {
  const one = { ...models[0], routes: { gateway: true, apis: ['responses'], clients: ['codex'] } };
  const single = await setup(() => { throw Error('unexpected request'); }, { models: [one] });
  assert.deepEqual([...single.get('client-count').children].map(item => item.textContent), ['直连', '1 份 · 最多 1 次']);

  const mixed = await setup(() => { throw Error('unexpected request'); });
  assert.deepEqual([...mixed.get('client-count').children].map(item => item.textContent), ['直连 1 份', '网关 1 份', '共 2 份 · 最多 2 次']);
  assert.match(mixed.get('client-count').textContent, /直连 1 份.*网关 1 份.*共 2 份/);
});

test('client simulation copy uses Full for header and body features', async () => {
  const direct = { ...models[0], routes: { gateway: true, apis: ['responses'], clients: ['codex'] } };
  const { get, edit } = await setup(() => { throw Error('unexpected request'); }, { models: [direct] });
  await edit('client-environment', 'codex');
  assert.match(get('client-help').textContent, /Full.*请求头和请求体/);
  assert.doesNotMatch(get('client-help').textContent, /Lite/);
});

test('Gemini interface and Antigravity simulation are selectable and show the planned direct route', async () => {
  const gemini = models.map(model => ({ ...model, nativeEndpoints: ['gemini'], routes: { gateway: true, apis: ['gemini'], clients: ['antigravity'] } }));
  const { get, edit, ui } = await setup(() => { throw Error('unexpected request'); }, { models: gemini });
  const requestApis = new Map(get('generation-api').children.map(option => [option.value, option]));
  const clients = new Map(get('client-environment').children.map(option => [option.value, option]));
  assert.ok(requestApis.has('gemini'));
  assert.ok(clients.has('antigravity'));
  assert.equal(clients.get('antigravity').disabled, false);
  await edit('client-environment', 'antigravity');
  assert.match(get('client-help').textContent, /Gemini（G）→ Antigravity/);
  const selected = ui.descendants(get('selected-models')).find(element => element.className === 'selected-row');
  const selectedBadge = ui.descendants(selected).find(element => element.className === 'route-badge');
  assert.equal(selectedBadge.textContent, '直连 · G');
  assert.match(selectedBadge.title, /Antigravity/);
  const catalogBadge = ui.descendants(get('model-list')).find(element => element.className === 'route-badge');
  assert.equal(catalogBadge.textContent, '直连');
  assert.match(catalogBadge.title, /按已选账号计划.*Gemini.*Antigravity/);
  assert.equal(get('client-availability').hidden, true, 'a supported Gemini simulation must not be described as Chat-only');
});

test('Gemini matching simulates only the direct target and blocks a manual Antigravity plan containing a gateway target', async () => {
  const gemini = [
    { ...models[0], nativeEndpoints: ['gemini'], routes: { gateway: true, apis: ['gemini'], clients: ['antigravity'] } },
    { ...models[1], nativeEndpoints: ['gemini'], routes: { gateway: true, reason: 'unverified' } },
  ];
  const { get, edit, ui } = await setup(() => { throw Error('unexpected request'); }, { models: gemini });
  const clientOptions = () => new Map(get('client-environment').children.map(option => [option.value, option]));
  await edit('client-environment', 'match');
  assert.equal(clientOptions().get('match').disabled, false);
  const selectedRow = name => ui.descendants(get('selected-models')).find(row => row.className === 'selected-row' && ui.descendants(row).some(child => child.textContent === name));
  const badge = name => ui.descendants(selectedRow(name)).find(element => element.className === 'route-badge');
  assert.equal(badge('One').textContent, '直连 · G');
  assert.equal(badge('Two').textContent, '网关 · G');
  assert.match(badge('Two').title, /Gemini.*网关.*标准 API/);
  const catalogBadges = ui.descendants(get('model-list')).filter(element => element.className === 'route-badge');
  assert.deepEqual(catalogBadges.map(element => element.textContent), ['直连', '网关']);
  assert.match(get('client-help').textContent, /Gemini（G）→ Antigravity/);
  assert.match(get('client-groups').textContent, /网关.*标准 API/);
  assert.equal(clientOptions().get('antigravity').disabled, true, 'manual simulation must not silently downgrade the gateway target');
});

test('catalog and selected badges refresh together when a selected model changes from automatic to pinned account routes', async () => {
  const directModel = { ...models[0], routes: { gateway: true, apis: ['responses'], clients: ['codex'] } };
  const accounts = [
    { id: 'direct-account', name: 'Direct account', enabled: true, available: true, routes: { gateway: true, apis: ['responses'], clients: ['codex'] } },
    { id: 'gateway-account', name: 'Gateway account', enabled: true, available: true, routes: { gateway: true, reason: 'unverified' } },
  ];
  const { ui, get } = await setup(() => { throw Error('unexpected request'); }, { models: [directModel], accountList: accounts });
  const catalogBadge = ui.descendants(get('model-list')).find(element => element.className === 'route-badge');
  const selectedBadge = () => ui.descendants(get('selected-models')).find(element => element.className === 'route-badge');
  assert.equal(catalogBadge.textContent, '直连');
  assert.equal(selectedBadge().textContent, '直连 · R');
  const opener = ui.descendants(get('selected-models'), 'button').find(button => button.className === 'account-target-button');
  await opener.fire('click');
  await waitFor(() => ui.descendants(get('drawer-content'), 'input').length >= 3);
  const gateway = ui.descendants(get('drawer-content'), 'input').find(input => input.getAttribute('aria-label') === 'Gateway account');
  gateway.checked = true; await gateway.fire('change');
  await ui.descendants(get('drawer-footer'), 'button').find(button => button.textContent === '确认账号选择').fire('click');
  assert.equal(catalogBadge.textContent, '网关');
  assert.equal(selectedBadge().textContent, '网关 · R');
  assert.match(catalogBadge.title, /Gateway account|固定账号|网关/);
});

test('an external direct transport without simulation explains the implementation limit without blaming credentials', async () => {
  const direct = { ...models[0], routes: { gateway: true, apis: ['responses'], clients: [] } };
  const { get, edit, start, calls } = await setup(() => { throw Error('unexpected request'); }, { models: [direct, models[1]] });
  assert.equal(get('client-availability').hidden, false);
  assert.match(get('client-availability').textContent, /未实现.*Codex.*模拟/);
  await edit('client-environment', 'codex');
  assert.match(get('client-error').textContent, /未实现.*Codex.*模拟/);
  assert.doesNotMatch(get('client-error').textContent, /检查.*账号/);
  await start();
  assert.equal(calls.length, 0);
});

test('the page freezes a mixed comparison and checks a lost response without resubmitting on double-click', async () => {
  const { get, edit, calls, start } = await setup(async path => {
    if (path === 'api/runs/planned') throw new Error('network');
    return Response.json({ error: 'missing' }, { status: 404 });
  });
  await get('fingerprint-tab').fire('click');
  assert.equal(get('client-compare').disabled, true);
  await edit('client-environment', 'match');
  await edit('repeat-count', '2', 'input');
  assert.match(get('client-count').textContent, /4 份.*12 次/);
  assert.equal(get('client-compare').disabled, false);
  await edit('client-compare', true);
  assert.match(get('client-count').textContent, /6 份.*18 次/);
  assert.equal(get('client-groups').children.length, 3);
  await Promise.all([start(), start()]);
  assert.deepEqual(calls.map(call => call.path), ['api/runs/planned', 'api/runs/planned/status']);
  const request = calls[0].body;
  assert.equal(request.planDigest, planRequests(request, models).planDigest);
  assert.deepEqual(calls[1].body, { operationId: request.operationId });
  await edit('client-environment', 'standard');
  assert.match(get('form-error').textContent, /发送状态待核对/);
  assert.equal(get('check-history').hidden, false);
  assert.equal(get('generate').disabled, true);
  await get('new-operation').fire('click');
  await start();
  assert.notEqual(calls[2].body.operationId, request.operationId);
});

test('manual clients are isolated per test and incompatible choices do not send or downgrade', async () => {
  const { ui, get, edit, calls, start } = await setup(() => Response.json({ error: '旧版' }, { status: 404 }));
  await edit('client-environment', 'claude');
  await start();
  assert.equal(calls.length, 0);
  assert.equal(ui.document.activeElement, get('client-environment'));
  await get('candy-tab').fire('click');
  assert.equal(get('client-environment').value, 'standard');
  await get('current-tab').fire('click');
  assert.equal(get('client-environment').value, 'claude');
  await get('use-match').fire('click');
  for (const rounds of ['', '0', '-1', '1.5']) {
    await edit('repeat-count', rounds, 'input');
    await start();
    assert.equal(ui.document.activeElement, get('repeat-count'));
    assert.equal(get('advanced-settings').open, true);
  }
  await edit('repeat-count', '1', 'input');
  await start();
  assert.deepEqual(calls.map(call => call.path), ['api/runs/planned']);
  assert.equal(calls[0].body.clientMode, 'match');
  assert.match(get('form-error').textContent, /服务.*刷新/);
});

test('no plan declaration keeps legacy submissions free of new fields', async () => {
  const { get, calls, start } = await setup(() => Response.json({ error: 'stop' }, { status: 400 }), { requestPlanVersion: undefined });
  assert.equal(get('client-settings').hidden, true);
  await start();
  assert.equal(calls[0].path, 'api/runs');
  assert.equal(calls[0].body.clientMode, undefined);
});

test('starting never accepts a changed estimate that was not displayed', async () => {
  const { get, calls, start } = await setup(() => Response.json({}, { status: 400 }));
  get('repeat-count').value = '2';
  await start();
  assert.equal(calls.length, 0);
  assert.match(get('form-error').textContent, /预估已更新/);
  assert.match(get('client-count').textContent, /4 份.*4 次/);
  await start();
  assert.equal(calls[0].body.repeat.count, 2);
});

test('a legacy HTML 404 stops the new submission without a status request or fallback', async () => {
  const { get, calls, start } = await setup(() => new Response('<html>Missing</html>', { status: 404 }));
  await start();
  assert.deepEqual(calls.map(call => call.path), ['api/runs/planned']);
  assert.match(get('form-error').textContent, /服务.*刷新/);
});
