import { API_LABELS } from '../lib/api-protocol.mjs';
import { MESSAGES_ZERO_MAX_TOKENS, nonnegativeInteger } from '../lib/test-parameters.mjs';
import { CLIENT_BY_API, CLIENT_LABELS, ROUTE_LABELS, PLAN_REASONS, chooseClient, planRequests } from '../lib/request-plan.mjs';
import { accountLabel } from '../lib/targets.mjs';

export function operationId(crypto) {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = bytes[6] & 15 | 64;
  bytes[8] = bytes[8] & 63 | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

const apiForClient = mode => Object.keys(CLIENT_BY_API).find(api => CLIENT_BY_API[api] === mode);
const API_SHORT_LABELS = Object.freeze({ chat_completions: 'C', responses: 'R', messages: 'M', gemini: 'G' });
const apiShortLabel = api => API_SHORT_LABELS[api] || api;
const blockedLabel = '本批不会发送';
const routeNote = (item, blocked) => {
  if (item.error === PLAN_REASONS.unavailable) return item.routeReason;
  return blocked ? '' : item.routeReason || PLAN_REASONS[item.clientSelection.reason];
};
const clientRoute = mode => {
  const api = apiForClient(mode);
  return `${API_LABELS[api]} → ${CLIENT_LABELS[mode]}`;
};
const instructions = {
  standard: '标准 API：按每个目标的端点发送所选接口；直连和网关分别按发送预估执行。',
  match: `按接口匹配：每个目标独立确定通道；${Object.keys(CLIENT_BY_API).map(api => `${API_LABELS[api]}（${apiShortLabel(api)}）→ ${CLIENT_LABELS[CLIENT_BY_API[api]]}`).join(' · ')}。网关、Chat 和未实现模拟的接口使用标准 API。`,
  ...Object.fromEntries(Object.values(CLIENT_BY_API).map(mode => [mode,
    `${API_LABELS[apiForClient(mode)]}（${apiShortLabel(apiForClient(mode))}）→ ${CLIENT_LABELS[mode]}：所有目标都须直连；任一目标不兼容都会停止发送。`])),
};

export function createRequestControls({ $, node, api, kind, models, accounts, targets, experiments, crypto, onChange }) {
  const modes = new Map(), routeRows = new Map(), catalogBadges = new Map();
  const select = $('client-environment'), compare = $('client-compare');
  let enabled = false, lastPlan, lastInput, unavailable = '', uncertain = false;
  const modeFor = current => modes.get(current) || 'standard';
  const settings = () => ({ clientMode: modeFor(kind()), compareStandard: kind() === 'fingerprint' && compare.checked });
  const routesFor = (model, target) => accounts.routes(model, target.account);
  const badge = (route, description = '', customLabel) => {
    const label = customLabel || (route === 'direct' ? '直连' : route === 'gateway' ? '网关' : '通道不可用');
    const item = node('span', 'route-badge', label);
    item.dataset.route = route;
    item.title = description || label;
    return item;
  };
  function renderRoutes(items, blocked = false) {
    const byModel = new Map();
    for (const item of items) {
      if (!byModel.has(item.modelId)) byModel.set(item.modelId, []);
      byModel.get(item.modelId).push(item);
    }
    for (const [modelId, host] of routeRows) {
      const group = byModel.get(modelId) || [];
      host.replaceChildren();
      host.dataset.multiple = String(group.length > 1);
      for (const item of group) {
        const { route, effective } = item.clientSelection;
        const row = node('span', 'target-route');
        if (group.length > 1) row.append(node('span', 'target-account', accountLabel(item.account)));
        const routeLabel = item.error === PLAN_REASONS.unavailable ? '通道不可用' : ROUTE_LABELS[route];
        const composition = `${API_LABELS[item.apiSelection.api]} · ${routeLabel} · ${blocked ? blockedLabel : CLIENT_LABELS[effective]}`;
        row.append(badge(item.error === PLAN_REASONS.unavailable ? 'none' : route,
          [composition, item.error, routeNote(item, blocked)].filter(Boolean).join('。'),
          `${routeLabel} · ${apiShortLabel(item.apiSelection.api)}`));
        host.append(row);
      }
    }
  }
  function modelPlan(model) {
    const selected = lastPlan?.items.filter(item => item.modelId === model.id) || [];
    if (selected.length) return { items: selected, source: 'selected target', blocked: lastPlan.error ? blockedLabel : '' };
    if (!lastInput) return null;
    try {
      const preview = planRequests({ ...lastInput, targets: [{ modelId: model.id, account: { mode: 'auto' } }], compareStandard: false }, models, routesFor);
      return { items: preview.items, source: 'automatic-account preview', blocked: preview.error ? '当前设置无法发送' : '' };
    } catch { return null; }
  }
  function modelBadgeDetails(model) {
    const planned = modelPlan(model);
    if (!planned?.items.length) return { route: 'none', title: '当前请求设置无效，路由待核对。', label: '路由待核对' };
    const details = new Map();
    for (const item of planned.items) {
      const route = item.error === PLAN_REASONS.unavailable ? 'none' : item.clientSelection.route;
      const composition = [route === 'none' ? '路由不可用' : ROUTE_LABELS[route], API_LABELS[item.apiSelection.api] || item.apiSelection.api,
        planned.blocked || CLIENT_LABELS[item.clientSelection.effective]].join(' · ');
      details.set(composition, (details.get(composition) || 0) + 1);
    }
    const summary = [...details].map(([label, count]) => `${label}${count > 1 ? ` ×${count} 个账号` : ''}`);
    const routes = [...new Set(planned.items.map(item => item.error === PLAN_REASONS.unavailable ? 'none' : item.clientSelection.route))];
    const route = routes.length === 1 ? routes[0] : 'mixed';
    const label = [...new Set(routes.map(value => value === 'none' ? '路由不可用' : ROUTE_LABELS[value]))].join(' / ');
    const source = planned.source === 'selected target' ? '按已选账号计划' : '按自动账号预览';
    const warnings = planned.items.map(item => item.error === PLAN_REASONS.unavailable ? item.routeReason : item.error || routeNote(item, planned.blocked)).filter(Boolean);
    const description = `${source}：${summary.join('；')}。${warnings.length ? `说明：${[...new Set(warnings)].join('；')}` : ''}`;
    return { route, title: description, label };
  }
  function createModelBadge(model) {
    const details = modelBadgeDetails(model);
    return badge(details.route, details.title, details.label);
  }
  function refreshCatalogBadges() {
    for (const [modelId, current] of catalogBadges) {
      const model = models.get(modelId);
      if (!model) continue;
      const next = modelBadgeDetails(model);
      current.textContent = next.label;
      current.title = next.title;
      current.dataset.route = next.route;
    }
  }
  function showPlan(plan) {
    const groups = $('client-groups');
    groups.replaceChildren();
    const blocked = Boolean(plan.error);
    const rows = blocked ? new Map(plan.groups.map(group => [`${group.route}/${group.api}`, group])).values() : plan.groups;
    for (const group of rows) {
      const row = node('div', 'estimate-group');
      row.dataset.route = group.route;
      const route = node('span', 'estimate-route', group.route === 'none' ? '不可用' : ROUTE_LABELS[group.route]);
      route.title = group.route === 'none' ? '所选接口没有可用通道' : blocked ? blockedLabel : group.route === 'direct' ? '按目标账号的 Key 和 endpoint 直连' : '通过 Magpie 网关发送';
      const protocol = node('span', 'estimate-api', apiShortLabel(group.api));
      protocol.title = API_LABELS[group.api] || group.api;
      const client = node('span', 'estimate-client', group.route === 'none' ? '无法发送' : blocked ? '不发送' : group.control ? '标准 API 对照' : CLIENT_LABELS[group.client]);
      const count = node('strong', 'estimate-count', blocked ? '—' : `${group.runs} 份`);
      row.append(route, protocol, client, count);
      groups.append(row);
    }
    const reasons = new Set(plan.items.map(item => routeNote(item, blocked)).filter(Boolean));
    if (!blocked && plan.groups.some(group => group.route === 'direct')) reasons.add('直连用量记入实验室本地账本，Magpie 全局用量可能不包含这些请求');
    if (!blocked && plan.items.some(item => item.apiSelection.defaultMaxTokens === MESSAGES_ZERO_MAX_TOKENS)) reasons.add(`输出上限为 0，Messages 请求 max_tokens=${MESSAGES_ZERO_MAX_TOKENS} Token`);
    const reasonHost = $('client-reasons');
    reasonHost.replaceChildren();
    if (reasons.size) {
      reasonHost.append(node('strong', 'estimate-notes-title', '说明'));
      const list = node('ul', 'estimate-notes-list');
      for (const reason of reasons) list.append(node('li', '', reason));
      reasonHost.append(list);
    }
    reasonHost.hidden = !reasons.size;
    const routeCounts = new Map();
    for (const group of plan.groups) routeCounts.set(group.route, (routeCounts.get(group.route) || 0) + group.runs);
    const countHost = $('client-count');
    countHost.replaceChildren();
    if (blocked) countHost.append(node('span', 'estimate-summary-total', blockedLabel));
    else {
      const mixedRoutes = routeCounts.size > 1;
      for (const route of ['direct', 'gateway']) if (routeCounts.has(route)) {
        const label = mixedRoutes ? `${ROUTE_LABELS[route]} ${routeCounts.get(route)} 份` : ROUTE_LABELS[route];
        const chip = node('span', 'estimate-summary-route', label);
        chip.dataset.route = route; countHost.append(chip);
      }
      const total = mixedRoutes ? `共 ${plan.plannedRunCount} 份 · 最多 ${plan.plannedRequests} 次`
        : `${plan.plannedRunCount} 份 · 最多 ${plan.plannedRequests} 次`;
      countHost.append(node('span', 'estimate-summary-total', total));
    }
    $('client-extra').textContent = blocked ? '请先调整不兼容的设置，再选择是否追加对照。' : plan.eligible ? `${plan.eligible} / ${plan.items.length} 个目标每轮可追加对照；其余目标不追加。账号证据以结果为准。`
      : '选择支持专用客户端的直连目标及对应环境后可用。';
    renderRoutes(plan.items, blocked);
  }
  function update() {
    const summary = $('desk-advanced-summary');
    const rounds = $('repeat-count').value, concurrency = $('concurrency').value;
    summary.textContent = `${rounds || '—'} 轮 · 并行 ${concurrency === '0' ? '不限' : concurrency || '—'}`;
    if (!enabled) return;
    lastPlan = null; lastInput = null;
    const fingerprint = kind() === 'fingerprint';
    select.value = modeFor(kind());
    $('client-help').textContent = `${instructions[select.value]}\n${select.value === 'standard'
      ? '标准 API：不添加客户端身份特征。'
      : '客户端模拟：Full。可模拟目标的请求头和请求体都按对应客户端样例加入身份特征；不启动真实客户端。'}`;
    $('client-pair').hidden = !fingerprint;
    $('experiment-estimate').hidden = true;
    let issue = '';
    try {
      if (unavailable) throw new Error(unavailable);
      const input = { kind: kind(), targets: targets(), api: $(fingerprint ? 'fp-api' : 'generation-api').value || 'auto',
        maxTokens: nonnegativeInteger($('max-tokens').value), serviceTier: fingerprint ? $('fp-tier').value || 'default' : 'default',
        ...experiments.capture(), ...settings() };
      if (!Number.isSafeInteger(input.maxTokens)) throw new Error('请检查输出上限');
      lastInput = input;
      for (const option of select.children) {
        if (!['match', ...Object.values(CLIENT_BY_API)].includes(option.value)) continue;
        const check = planRequests({ ...input, clientMode: option.value, compareStandard: false }, models, routesFor);
        option.disabled = !check.items.length || Boolean(check.error);
        option.textContent = CLIENT_LABELS[option.value] + (option.disabled ? '（不可用）' : '');
        option.title = check.error || (option.value === 'match'
          ? `按本次直连接口选择客户端：${Object.entries(CLIENT_BY_API).map(([api, mode]) => clientRoute(mode)).join('；')}；网关目标仍发送标准 API`
          : `当前全部目标支持${clientRoute(option.value)}模拟`);
      }
      lastPlan = planRequests(input, models, routesFor);
      const unavailableMatch = select.value === 'match' && Boolean(lastPlan.error);
      $('client-help').textContent = `${instructions[select.value]}\n${select.value === 'standard'
        ? '标准 API：不添加客户端身份特征。'
        : '客户端模拟：Full。可模拟目标的请求头和请求体都按对应客户端样例加入身份特征；不启动真实客户端。'}${unavailableMatch ? '\n当前组合无法按接口匹配运行，本次提交会被阻止。请按下方原因调整接口、账号或测试设置。' : ''}`;
      const limitations = new Set(lastPlan.items.map(item => {
        const model = models.get(item.modelId), mode = CLIENT_BY_API[item.apiSelection.api];
        return mode ? chooseClient(model, routesFor(model, item), item.apiSelection, mode).error
          : item.apiSelection.api === 'chat_completions' ? 'Chat Completions 使用标准 API，不提供专用客户端模拟。' : '';
      }).filter(Boolean));
      $('client-availability').textContent = [...limitations].slice(0, 2).join(' ');
      $('client-availability').hidden = !limitations.size;
      if (fingerprint) {
        compare.disabled = !lastPlan.eligible || Boolean(lastPlan.error);
        if (compare.checked && compare.disabled) {
          compare.checked = false;
          lastPlan = planRequests({ ...input, compareStandard: false }, models, routesFor);
        }
      }
      showPlan(lastPlan);
      issue = lastPlan.error;
    } catch (error) {
      issue = error.message;
      $('client-count').replaceChildren(node('span', 'estimate-summary-total', '待核对'));
      $('client-groups').replaceChildren();
      $('client-reasons').replaceChildren();
      $('client-availability').hidden = true;
      compare.disabled = true;
      renderRoutes([]);
    }
    $('client-problem').hidden = !issue;
    $('client-error').textContent = issue;
    const matchOption = [...select.children].find(option => option.value === 'match');
    const canMatch = Boolean(matchOption && !matchOption.disabled);
    const clientModes = Object.values(CLIENT_BY_API);
    const canSwitchToMatch = Boolean(lastPlan?.error && canMatch && clientModes.includes(select.value));
    const standardPlan = lastPlan?.error && lastInput ? planRequests({ ...lastInput, clientMode: 'standard', compareStandard: false }, models, routesFor) : null;
    const canSwitchToStandard = Boolean(standardPlan?.items.length && !standardPlan.error && ['match', ...clientModes].includes(select.value));
    $('use-match').hidden = !(canSwitchToMatch || canSwitchToStandard);
    $('use-match').textContent = canSwitchToMatch ? '改为按接口匹配' : '改为标准 API';
    $('use-match').dataset.mode = canSwitchToMatch ? 'match' : 'standard';
    $('request-plan').dataset.warning = String(Boolean(issue));
    summary.dataset.invalid = String(!lastPlan && !unavailable);
    refreshCatalogBadges();
  }
  function change(mode) {
    modes.set(kind(), mode);
    onChange();
  }
  select.addEventListener('change', () => change(select.value));
  compare.addEventListener('change', update);
  $('use-match').addEventListener('click', () => { change($('use-match').dataset.mode || 'standard'); select.focus(); });
  $('repeat-count').addEventListener('input', update);
  function setUncertain(value) {
    uncertain = value;
    $('check-history').hidden = $('new-operation').hidden = !value;
  }
  async function submit(input) {
    const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
    if (!enabled) return post('api/runs', input);
    const fields = settings();
    if (unavailable || !lastPlan || lastPlan.error) throw Object.assign(new Error(unavailable || lastPlan?.error || '请核对发送预估'), { field: select });
    const frozen = planRequests({ ...input, ...fields }, models, routesFor);
    if (frozen.error) { update(); throw Object.assign(new Error(frozen.error), { field: select }); }
    if (frozen.planDigest !== lastPlan.planDigest) { update(); throw new Error('发送预估已更新，请核对后重新开始'); }
    const id = operationId(crypto);
    try {
      const result = await post('api/runs/planned', { ...input, ...fields, planDigest: frozen.planDigest, operationId: id });
      if (!result.runs?.length) throw new Error('未收到批次');
      return result;
    } catch (error) {
      if ([403, 404, 405].includes(error.status)) throw new Error('当前服务不支持请求计划或已更换，请核对服务并刷新页面。');
      if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
      try {
        const result = await post('api/runs/planned/status', { operationId: id });
        if (result.runs?.length) return result;
      } catch {}
      setUncertain(true);
      throw new Error('发送状态待核对，请先查看历史和用量。如果确认需要新的批次，请选择“另开测试”。');
    }
  }
  return {
    update, submit, modeFor, setUncertain,
    get enabled() { return enabled; }, get uncertain() { return uncertain; },
    get plan() { return lastPlan ? structuredClone(lastPlan) : null; },
    setMode(current, value) { if (enabled && value) modes.set(current, value); },
    load(boot) {
      enabled = boot.requestPlanVersion === 1;
      $('request-jump').textContent = enabled ? '接口与客户端' : '请求接口';
      $('client-settings').hidden = $('client-help').hidden = $('client-pair').hidden = $('request-plan').hidden = $('client-availability').hidden = !enabled;
      compare.checked = false;
      update();
    },
    catalogError(message) { unavailable = message; update(); },
    modelBadge(model) {
      const item = createModelBadge(model);
      catalogBadges.set(model.id, item);
      return item;
    },
    resetCatalog() { catalogBadges.clear(); },
    resetRows() { routeRows.clear(); },
    addRow(id, row) { const host = node('span', 'target-routes'); routeRows.set(id, host); row.querySelector('.selected-name').append(host); },
  };
}
