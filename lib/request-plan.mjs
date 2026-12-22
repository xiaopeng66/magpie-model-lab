import { API_LABELS, REQUEST_APIS, nativeApis, resolveApi } from './api-protocol.mjs';
import { identityHash, normalizeTarget, readRunTarget } from './targets.mjs';
import { DEFAULT_MAX_TOKENS, CLIENT_LABELS, validClientMode } from './test-parameters.mjs';

export { CLIENT_LABELS, validClientMode };
export const ROUTE_LABELS = Object.freeze({ direct: '直连', gateway: '网关' });
export const GATEWAY_REASONS = Object.freeze({
  unverified: '当前接入未确认此目标的直连能力，通过 Magpie 网关发送',
  endpoint: '当前供应商没有可用的 HTTP(S) 直连地址，通过 Magpie 网关发送',
  account: '未找到可用的直连 Key，使用 Magpie 网关和标准 API',
});
export const PLAN_REASONS = Object.freeze({
  gateway: '未确认该目标的直连能力，使用 Magpie 网关和标准 API',
  protocol: '直连未声明该接口，使用网关和标准 API',
  unsupported: '当前接入未实现对应的客户端模拟，使用标准 API',
  chat: 'Chat Completions 使用标准 API',
  unavailable: '所选接口没有可用通道，请调整接口或账号',
});
export const CLIENT_BY_API = Object.freeze({ responses: 'codex', messages: 'claude', gemini: 'antigravity' });
const apiForClient = mode => Object.keys(CLIENT_BY_API).find(api => CLIENT_BY_API[api] === mode);
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });

// Resolve against this account's endpoints, never another key's catalog badge. Manual
// interfaces are exact. Only auto may choose a different protocol before submission.
export function resolveTargetApi(configured, model, maxTokens, routes, clientMode = 'standard') {
  const base = resolveApi(configured, model, maxTokens);
  if (base.requestedApi !== 'auto' || !routes?.apis?.length) return base;
  const direct = REQUEST_APIS.filter(api => api !== 'auto' && routes.apis.includes(api));
  const fixed = apiForClient(clientMode);
  const simulated = direct.filter(api => CLIENT_BY_API[api] && routes.clients?.includes(CLIENT_BY_API[api]));
  const matching = clientMode === 'match' && simulated.length > 0;
  const pool = matching ? simulated : direct;
  const selected = fixed && direct.includes(fixed) ? fixed : nativeApis(model).find(api => pool.includes(api)) || pool[0];
  if (!selected || selected === base.api && base.source === 'metadata') return base;
  const source = matching || selected === fixed ? 'client' : 'direct';
  return { ...resolveApi(selected, model, maxTokens), requestedApi: 'auto', source, reason: `${source}-${selected}` };
}

export function clientConditions(run) {
  const selection = run.clientSelection;
  if (selection === undefined) return { route: 'gateway', client: 'standard' };
  const unknown = { route: null, client: null };
  const { mode, route, effective, pairId, role, reason } = selection || {};
  if (!validClientMode(mode) || typeof route !== 'string' || !Object.hasOwn(ROUTE_LABELS, route) ||
      !REQUEST_APIS.includes(run.api) || run.api === 'auto') return unknown;
  if (pairId !== undefined || role !== undefined) {
    if (run.kind !== 'fingerprint' || typeof pairId !== 'string' || !pairId || !['primary', 'control'].includes(role)) return unknown;
  }
  const control = role === 'control' || reason === 'control';
  if (effective === 'standard' && !control) return !role && ['standard', 'match'].includes(mode) ? { route, client: effective } : unknown;
  const preset = CLIENT_BY_API[run.api];
  if (!preset || route !== 'direct' || !['match', preset].includes(mode)) return unknown;
  if (control && (run.kind !== 'fingerprint' || role === 'primary' || effective !== 'standard')) return unknown;
  return control || effective === preset ? { route, client: effective } : unknown;
}

export function requestSent(run) {
  if (!Array.isArray(run.physicalRequests)) return null;
  if (run.physicalRequests.some(item => item?.state === 'started')) return true;
  if (run.physicalRequests.some(item => item?.state === 'reserved')) return null;
  return false;
}

export function publicClientSelection(run) {
  if (!clientConditions(run).client || !run.clientSelection) return null;
  const { mode, effective, route, reason, role, pairId } = run.clientSelection;
  const known = typeof reason === 'string' && (Object.hasOwn(PLAN_REASONS, reason) || reason === 'control');
  return { mode, effective, route, reason: known ? reason : '', ...(role ? { pairId, role } : {}) };
}

export function samePair(run, peer) {
  const selection = run?.clientSelection;
  if (!selection?.pairId || peer?.clientSelection?.pairId !== selection.pairId || peer.batchId !== run.batchId ||
      peer.clientSelection.role === selection.role || peer.clientSelection.mode !== selection.mode || peer.api !== run.api ||
      !clientConditions(run).client || !clientConditions(peer).client) return false;
  try { return readRunTarget(peer).targetKey === readRunTarget(run).targetKey; } catch { return false; }
}

export function pairEvidence(run, peer) {
  const selection = run.clientSelection;
  if (!selection?.pairId || !clientConditions(run).client) return '';
  if (!samePair(run, peer)) return '账号未核实';
  const sides = [run.routing, peer.routing];
  const ids = sides.map(side => side?.reportedAccountId).filter(value => typeof value === 'string' && value);
  if (sides.some(side => side?.samplesConsistent === false || side?.verification === 'mismatch') || new Set(ids).size > 1) return '账号不一致';
  return ids.length === 2 && sides.every(side => side.samplesConsistent === true) ? '双方账号一致' : '账号未核实';
}

export function clientText(run) {
  const { route, client } = clientConditions(run);
  if (!client) return '客户端条件待核对';
  const sent = requestSent(run);
  const prefix = sent || !run.clientSelection && sent === null ? '' : ['queued', 'running'].includes(run.status) ? '计划' : sent === null ? '发送待核对' : '未发出';
  const role = run.clientSelection?.role === 'control' ? '标准对照' : '';
  return [prefix, ROUTE_LABELS[route], CLIENT_LABELS[client], role].filter(Boolean).join(' · ');
}

export function chooseClient(model, routes, apiSelection, mode) {
  const { api } = apiSelection;
  const direct = routes?.apis?.includes(api) === true;
  const route = direct ? 'direct' : 'gateway';
  const preset = direct && CLIENT_BY_API[api] && routes.clients?.includes(CLIENT_BY_API[api]) ? CLIENT_BY_API[api] : null;
  const unavailable = !direct && routes?.gateway === false;
  let reason = direct ? '' : unavailable ? 'unavailable' : routes?.apis?.length ? 'protocol' : 'gateway';
  let error = unavailable ? PLAN_REASONS.unavailable : '';
  if (!error && mode !== 'standard' && mode !== 'match' && preset !== mode) {
    const label = CLIENT_LABELS[mode], requiredApi = apiForClient(mode), required = API_LABELS[requiredApi];
    error = api !== requiredApi ? `${label} 仅适用于直连 ${required}；${routes?.apis?.includes(requiredApi) ? `请将请求接口改为 ${required} 或自动匹配模型。` : `当前账号没有 ${required} 直连接口。`}`
      : !direct ? `${label} 仅适用于直连 ${required}。当前目标通过 Magpie 网关发送；此目标只能使用标准 API。`
      : `该目标直连 ${required}，但当前接入未实现 ${label} 模拟；请选择“标准 API”，或让“按接口匹配”中的此目标使用标准 API。`;
  }
  if (direct && mode === 'match' && !preset) reason = CLIENT_BY_API[api] ? 'unsupported' : 'chat';
  const effective = mode === 'standard' || !preset || error ? 'standard' : preset;
  let routeReason = direct ? '' : GATEWAY_REASONS[routes?.reason] || PLAN_REASONS[reason];
  if (routes?.outsideModelList) {
    if (direct) routeReason = '此 Key 在 Magpie 中未勾选该模型，直连能否调用由供应商决定';
    else if (unavailable) routeReason = `此 Key 未勾选该模型，不能固定它走网关；请改选自动匹配或直连接口（${routes.apis.map(id => API_LABELS[id]).join('、')}）`;
  }
  return { clientSelection: { mode, effective, route, reason, ...(direct && routes.binding ? { binding: routes.binding, boundAccountId: routes.accountId } : {}) }, error, routeReason };
}

export function planRequests(input, models, routesFor = (model, target) => target.account.mode === 'auto' ? model.routes : null) {
  const { kind = 'pelican', clientMode, compareStandard, api = 'auto', maxTokens = DEFAULT_MAX_TOKENS } = input;
  const count = input.repeat === undefined ? 1 : input.repeat?.count;
  if (!Number.isSafeInteger(count) || count < 1) throw invalid('重复次数需为正整数');
  if (!REQUEST_APIS.includes(api) || !validClientMode(clientMode) || typeof compareStandard !== 'boolean') throw invalid('请求接口或客户端设置无效');
  if (compareStandard && kind !== 'fingerprint') throw invalid('只有模型指纹支持标准对照');
  const catalog = Array.isArray(models) ? new Map(models.map(model => [model.id, model])) : models;
  const groups = new Map(), keys = new Set();
  let eligible = 0, simulated = 0, error = '', plannedRunCount = 0;
  const add = (route, api, client, control) => {
    const key = [route, api, client, control].join('/');
    if (!groups.has(key)) groups.set(key, { route, api, client, control, runs: 0 });
    groups.get(key).runs += count;
    plannedRunCount += count;
  };
  const items = (input.targets ?? input.models ?? []).map(pick => {
    const target = normalizeTarget(input.targets ? pick : { modelId: pick.id, account: pick.account ? { mode: 'pinned', id: pick.account } : undefined });
    if (keys.has(target.targetKey)) throw invalid('同一批次不能重复选择相同模型账号目标');
    keys.add(target.targetKey);
    const model = catalog.get(target.modelId);
    if (!model) throw invalid('所选模型不在当前目录中，请刷新模型列表', 409);
    const routes = routesFor(model, target);
    const apiSelection = resolveTargetApi(api, model, maxTokens, routes, clientMode);
    const choice = chooseClient(model, routes, apiSelection, clientMode);
    if (kind === 'fingerprint' && apiSelection.api === 'gemini' && input.serviceTier === 'ultrafast') {
      choice.error ||= 'Gemini 不支持 ultrafast 服务档位，请选择默认、flex 或 fast。';
    }
    const { route, effective } = choice.clientSelection;
    const canCompare = kind === 'fingerprint' && effective !== 'standard' && !choice.error;
    if (effective !== 'standard' && !choice.error) simulated++;
    error ||= choice.error;
    if (canCompare) eligible++;
    add(choice.error === PLAN_REASONS.unavailable ? 'none' : route, apiSelection.api, effective, false);
    if (compareStandard && canCompare) add(route, apiSelection.api, 'standard', true);
    return { ...target, effort: pick.effort || '', apiSelection, ...choice, canCompare };
  });
  if (clientMode === 'match' && !simulated) error ||= '当前目标组合没有可用的客户端模拟；按接口匹配只会发送标准 API，请选择“标准 API”或调整接口与账号。';
  if (compareStandard && !eligible) error ||= '没有可追加标准对照的目标，请重新核对发送预估。';
  const plannedRequests = plannedRunCount * (kind === 'fingerprint' ? 3 : 1);
  if (!Number.isSafeInteger(plannedRequests)) throw invalid('实验请求规模超出安全范围', 413);
  const rows = items.map(item => [item.targetKey, item.effort, item.apiSelection.api, item.clientSelection.route, item.clientSelection.effective, item.canCompare,
    ...(item.clientSelection.binding ? [item.clientSelection.binding] : [])]);
  rows.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const planDigest = identityHash(JSON.stringify([1, kind, count, api, clientMode, compareStandard, rows, plannedRunCount, plannedRequests]));
  return { items, groups: [...groups.values()], eligible, error, plannedRunCount, plannedRequests, planDigest };
}
