export const REQUEST_APIS = Object.freeze(["auto", "responses", "chat_completions", "messages"]);
export const API_LABELS = Object.freeze({ auto: '自动匹配模型', responses: 'Responses', chat_completions: 'Chat Completions', messages: 'Messages' });

export function resolveApi(configured, model, maxTokens) {
  const requestedApi = configured || 'auto', source = requestedApi === 'auto' ? 'metadata' : 'manual';
  const endpoints = (Array.isArray(model?.nativeEndpoints) ? model.nativeEndpoints : []).filter(value => typeof value === 'string').join(' ').toLowerCase();
  const selectedApi = source === 'manual' ? requestedApi : endpoints.includes('responses') ? 'responses' : /chat(?:_|\/|-)completions/.test(endpoints) ? 'chat_completions' : endpoints.includes('messages') ? 'messages' : 'chat_completions';
  const known = /responses|chat(?:_|\/|-)completions|messages/.test(endpoints);
  const reason = source === 'manual' ? 'manual' : known ? `metadata-${selectedApi}` : 'default-chat';
  const converted = selectedApi === 'messages' && maxTokens === 0;
  return { requestedApi, selectedApi, api: converted ? 'chat_completions' : selectedApi, source: reason === 'default-chat' ? 'default' : source, reason, converted };
}

export function selectApi(configured, model) { return resolveApi(configured, model).api; }
export function selectGenerationApi(configured, model, maxTokens) {
  return resolveApi(configured, model, maxTokens).api;
}

export function apiSelectionText(selection) {
  if (!selection) return '历史记录未保存接口选择依据。';
  if (!['manual', 'metadata', 'default', 'retest'].includes(selection.source) || !REQUEST_APIS.includes(selection.selectedApi) || selection.selectedApi === 'auto') return '接口选择依据不可用。';
  const label = API_LABELS[selection.selectedApi] || '未知接口';
  if (selection.source === 'retest') return `原条件复测沿用原记录的实际接口 ${label}。`;
  const reason = selection.source === 'manual' ? `手动指定 ${label}` : selection.source === 'default' ? '模型目录未提供可识别的接口标记，默认使用 Chat Completions' : `按模型目录标记选择 ${label}（优先顺序：Responses → Chat → Messages）`;
  return reason + (selection.converted ? '；Messages 要求正数 max_tokens，输出上限为 0 时改用 Chat Completions。' : '。');
}

export function actualRunApi(run) {
  const value = run.api ?? run.conditions?.api;
  if (REQUEST_APIS.includes(value) && value !== 'auto') return value;
  return value == null && (run.kind ?? run.conditions?.kind) !== 'fingerprint' ? 'chat_completions' : null;
}
