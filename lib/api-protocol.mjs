import { MESSAGES_ZERO_MAX_TOKENS, REQUEST_APIS } from './test-parameters.mjs';

export { REQUEST_APIS };
export const API_LABELS = Object.freeze({ auto: '自动匹配模型', responses: 'Responses', chat_completions: 'Chat Completions', messages: 'Messages', gemini: 'Gemini' });
export const SELECTION_SOURCES = Object.freeze(['manual', 'metadata', 'default', 'direct', 'client', 'retest']);

export function nativeApis(model) {
  const endpoints = (Array.isArray(model?.nativeEndpoints) ? model.nativeEndpoints : []).filter(value => typeof value === 'string').join(' ').toLowerCase();
  return [endpoints.includes('responses') && 'responses', /chat(?:_|\/|-)completions/.test(endpoints) && 'chat_completions',
    endpoints.includes('messages') && 'messages', /gemini|generatecontent/.test(endpoints) && 'gemini'].filter(Boolean);
}

export function resolveApi(configured, model, maxTokens) {
  const requestedApi = configured || 'auto', native = requestedApi === 'auto' ? nativeApis(model)[0] : null;
  const selectedApi = requestedApi === 'auto' ? native || 'chat_completions' : requestedApi;
  const source = requestedApi !== 'auto' ? 'manual' : native ? 'metadata' : 'default';
  const reason = source === 'manual' ? 'manual' : native ? `metadata-${selectedApi}` : 'default-chat';
  return { requestedApi, selectedApi, api: selectedApi, source, reason, converted: false,
    ...(selectedApi === 'messages' && maxTokens === 0 ? { defaultMaxTokens: MESSAGES_ZERO_MAX_TOKENS } : {}) };
}

export function selectApi(configured, model) { return resolveApi(configured, model).api; }
export function selectGenerationApi(configured, model, maxTokens) {
  return resolveApi(configured, model, maxTokens).api;
}

export function apiSelectionText(selection) {
  if (!selection) return '历史记录未保存接口选择依据。';
  if (!SELECTION_SOURCES.includes(selection.source) || !REQUEST_APIS.includes(selection.selectedApi) || selection.selectedApi === 'auto') return '接口选择依据不可用。';
  const label = API_LABELS[selection.selectedApi] || '未知接口';
  const reason = selection.source === 'retest' ? `原条件复测沿用原记录的实际接口 ${label}`
    : selection.source === 'direct' ? `自动匹配：按当前账号的直连接口选择 ${label}`
    : selection.source === 'client' ? `自动匹配：按客户端环境选择直连 ${label}`
    : selection.source === 'manual' ? `手动指定 ${label}` : selection.source === 'default' ? '模型目录未提供可识别的接口标记，默认使用 Chat Completions' : `按模型目录标记选择 ${label}（优先顺序：Responses → Chat → Messages → Gemini）`;
  if (selection.converted) return reason + '。此历史记录当时因输出上限为 0 转换为 Chat Completions。';
  return reason + (selection.selectedApi === 'messages' && selection.defaultMaxTokens === MESSAGES_ZERO_MAX_TOKENS
    ? `。输出上限为 0，Messages 使用 max_tokens=${MESSAGES_ZERO_MAX_TOKENS} Token。` : '。');
}

export function actualRunApi(run) {
  const value = run.api ?? run.conditions?.api;
  if (REQUEST_APIS.includes(value) && value !== 'auto') return value;
  return value == null && (run.kind ?? run.conditions?.kind) !== 'fingerprint' ? 'chat_completions' : null;
}
