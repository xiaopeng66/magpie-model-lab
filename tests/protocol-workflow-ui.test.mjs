import test from 'node:test';
import assert from 'node:assert/strict';
import { uiHarness } from './ui-harness.mjs';
import { waitFor } from './helpers.mjs';

const model = { id: 'fixture/one', name: 'Fixture', provider: 'fixture', providerName: 'Fixture Provider', efforts: [], nativeEndpoints: ['messages'] };
const favorite = { id: 'f44a6b2a-416c-497a-af1f-5ba6efa5f9cc', modelId: model.id, modelName: model.name, provider: model.provider,
  available: true, maxTokens: 128, prompt: 'animate', generationApis: { candy: 'messages', pelican: 'responses' }, concurrency: { candy: 3, pelican: 2 }, fingerprint: {} };
const run = { id: '70158f4b-7844-459d-85dc-3c1cdd0d0164', batchId: '70158f4b-7844-459d-85dc-3c1cdd0d0164', kind: 'candy', model: model.id, modelName: 'Fixture', status: 'error', createdAt: '2026-12-04T01:00:00Z', requestedApi: 'messages', api: 'chat_completions', maxTokens: 0,
  upstreamStatus: 403, requestId: 'fixture-trace', error: 'private prompt should not be copied', content: 'private model output', requestDiagnostic: { version: 1, stage: 'headers', httpStatus: 403, bodyReceived: true, modelEventReceived: false } };
const boot = { models: [model], runs: [], defaultPrompt: 'animate', candyAvailable: true, fingerprintAvailable: true, favoritesAvailable: true, favorites: { favorites: [favorite], plans: [], enabled: true, concurrency: 3 } };

test('the API explanation follows client changes and only describes the limit of the planned protocol', async t => {
  const target = { ...model, nativeEndpoints: ['chat_completions'], routes: { gateway: true, apis: ['chat_completions', 'messages'], clients: ['claude'] } };
  const ui = await uiHarness({ bootstrap: { ...boot, models: [target], requestPlanVersion: 1 } }); t.after(() => ui.closeStream());
  const get = id => ui.elements.get(id);
  await waitFor(() => ui.descendants(get('model-list'), 'input').length);
  const pick = ui.descendants(get('model-list'), 'input')[0]; pick.checked = true; await pick.fire('change');
  get('max-tokens').value = '0'; await get('max-tokens').fire('input');
  assert.match(get('generation-api-help').textContent, /Chat Completions/);
  assert.doesNotMatch(get('generation-api-help').textContent, /64000/);
  get('client-environment').value = 'match'; await get('client-environment').fire('change');
  assert.match(get('generation-api-help').textContent, /Messages.*64000/);
  assert.doesNotMatch(get('generation-api-help').textContent, /Chat/);
  get('generation-api').value = 'gemini'; await get('generation-api').fire('change');
  assert.match(get('generation-api-help').textContent, /Gemini.*网关/);
  assert.doesNotMatch(get('generation-api-help').textContent, /64000/);
});

test('manual API explanation updates before generation on selection, token change and mode switch', async t => {
  const ui = await uiHarness({ bootstrap: boot }); t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length);
  const pick = ui.descendants(ui.elements.get('model-list'), 'input')[0]; pick.checked = true; await pick.fire('change');
  assert.match(ui.elements.get('generation-api-help').textContent, /Messages/);
  ui.elements.get('max-tokens').value = '0'; await ui.elements.get('max-tokens').fire('input');
  assert.match(ui.elements.get('generation-api-help').textContent, /Messages.*64000/);
  assert.doesNotMatch(ui.elements.get('generation-api-help').textContent, /转换为 Chat|改用 Chat/);
  await ui.elements.get('fingerprint-tab').fire('click');
  ui.elements.get('max-tokens').value = '0'; await ui.elements.get('max-tokens').fire('input');
  assert.equal(ui.elements.get('generation-api-help').hidden, false);
  assert.match(ui.elements.get('generation-api-help').textContent, /Messages.*64000/);
  assert.doesNotMatch(ui.elements.get('generation-api-help').textContent, /转换为 Chat|改用 Chat/);
});

test('saving a plan sends the selected API and preserves a different animation API', async t => {
  const calls = [], ui = await uiHarness({ bootstrap: boot, favorites: async (path, body) => { calls.push({ path, body }); return boot.favorites; } }); t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length);
  await ui.elements.get('favorites-tab').fire('click');
  const settings = ui.descendants(ui.elements.get('favorite-candy-grid'), 'button').find(button => button.getAttribute('aria-label') === '设置 Fixture 的糖果计划');
  await settings.fire('click');
  const api = ui.descendants(ui.elements.get('drawer-content'), 'select').find(select => select.getAttribute('aria-label') === '请求接口');
  assert.ok(api); assert.equal(api.value, 'messages'); api.value = 'responses'; await api.fire('change');
  const save = ui.descendants(ui.elements.get('drawer-footer'), 'button').find(button => button.textContent === '保存计划');
  await save.fire('click');
  const saved = calls.find(call => call.path === 'api/schedules/save');
  assert.equal(saved.body.parameters.api, 'responses');
  assert.equal(favorite.generationApis.pelican, 'responses');
});

for (const [kind, tab, area] of [['pelican', 'current-tab', 'results'], ['candy', 'candy-tab', 'candy-results'], ['fingerprint', 'fingerprint-tab', 'fingerprint-results']]) test(`${kind} diagnostic has a separate copy action and excludes prompts, output and arbitrary fields`, async t => {
  const record = { ...run, kind, ...(kind === 'fingerprint' ? { samples: [], fingerprint: { samples: [], completed: 0, valid: 0 } } : {}) };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [record] }, detail: () => ({ ...record, headers: { authorization: 'private-secret' } }) }); t.after(() => ui.closeStream());
  await ui.elements.get(tab).fire('click');
  const isDetail = button => button.textContent === '查看详情' || button.getAttribute('aria-label') === '指纹详情';
  await waitFor(() => ui.descendants(ui.elements.get(area), 'button').some(isDetail));
  await ui.descendants(ui.elements.get(area), 'button').find(isDetail).fire('click');
  await waitFor(() => ui.descendants(ui.elements.get('drawer-tools'), 'button').some(button => button.textContent === '复制请求诊断' && !button.disabled));
  await ui.descendants(ui.elements.get('drawer-tools'), 'button').find(button => button.textContent === '复制请求诊断').fire('click');
  const copied = JSON.parse(ui.copied.at(-1));
  assert.equal(copied.actualApi, 'chat_completions'); assert.equal(copied.requestedApi, 'messages'); assert.equal(copied.request.httpStatus, 403); assert.equal(copied.request.requestId, 'fixture-trace');
  assert.ok(!ui.copied.at(-1).includes('private'));
});

test('manual selection for more than four models does not describe the remaining models as automatic', async t => {
  const models = Array.from({ length: 5 }, (_, index) => ({ ...model, id: `fixture/model-${index}`, name: `Fixture ${index}` }));
  const ui = await uiHarness({ bootstrap: { ...boot, models } }); t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length === 5);
  for (const pick of ui.descendants(ui.elements.get('model-list'), 'input')) { pick.checked = true; await pick.fire('change'); }
  ui.elements.get('generation-api').value = 'responses'; await ui.elements.get('generation-api').fire('change');
  const help = ui.elements.get('generation-api-help').textContent;
  assert.match(help, /另有 1 个模型/);
  assert.doesNotMatch(help, /按各自目录标记/);
  assert.match(help, /手动/);
});

test('historical malformed selection metadata does not break details or manual diagnostic copy fallback', async t => {
  const record = { ...run, apiSelection: JSON.parse('{"source":"metadata","selectedApi":{"toString":null}}') };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [record] }, detail: () => record,
    writeClipboard: async () => { throw new Error('clipboard unavailable'); } }); t.after(() => ui.closeStream());
  await ui.elements.get('candy-tab').fire('click');
  await waitFor(() => ui.descendants(ui.elements.get('candy-results'), 'button').some(button => button.textContent === '查看详情'));
  await ui.descendants(ui.elements.get('candy-results'), 'button').find(button => button.textContent === '查看详情').fire('click');
  await waitFor(() => ui.descendants(ui.elements.get('drawer-tools'), 'button').some(button => button.textContent === '复制请求诊断' && !button.disabled));
  await ui.descendants(ui.elements.get('drawer-tools'), 'button').find(button => button.textContent === '复制请求诊断').fire('click');
  const fallback = ui.descendants(ui.elements.get('drawer-content'), 'textarea').find(field => field.value.includes('model-lab-request-diagnostic-v1'));
  assert.ok(fallback); assert.equal(fallback.hidden, false);
  const report = JSON.parse(fallback.value);
  assert.equal(report.selection, null); assert.equal(report.actualApi, 'chat_completions');
  assert.ok(!fallback.value.includes('private'));
});
