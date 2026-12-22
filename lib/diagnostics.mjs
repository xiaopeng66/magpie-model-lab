import { actualRunApi, API_LABELS, apiSelectionText, SELECTION_SOURCES } from './api-protocol.mjs';
import { clientConditions, requestSent } from './request-plan.mjs';
import { MESSAGES_ZERO_MAX_TOKENS } from './test-parameters.mjs';

// RYP: only bounded protocol facts enter the copyable report, never raw request/response data.
const diagnosticStages = ['preparing', 'request', 'headers', 'body', 'model_event', 'completed'];
export function requestObserver(onUpdate = () => {}) {
  const state = { version: 1, stage: 'preparing', httpStatus: null, bodyReceived: false, modelEventReceived: false, requestId: '' };
  const update = patch => { if (Object.entries(patch).some(([key, value]) => state[key] !== value)) { Object.assign(state, patch); onUpdate({ ...state }); } };
  onUpdate({ ...state });
  return { update, bytes: size => { if (size > 0 && !state.bodyReceived) update({ bodyReceived: true, ...(state.modelEventReceived ? {} : { stage: 'body' }) }); } };
}

export function requestDiagnosticReport(run) {
  const safeId = value => typeof value === 'string' && value.length <= 256 && /^[\w.:/-]+$/.test(value) && !/sk-|bearer|authorization|api.?key|access.?token/i.test(value) ? value : null;
  const fact = item => {
    const d = item.requestDiagnostic;
    return { stage: diagnosticStages.includes(d?.stage) ? d.stage : null,
      httpStatus: Number.isInteger(d?.httpStatus ?? item.upstreamStatus) && (d?.httpStatus ?? item.upstreamStatus) >= 100 && (d?.httpStatus ?? item.upstreamStatus) <= 599 ? d?.httpStatus ?? item.upstreamStatus : null,
      requestId: safeId(item.requestId), bodyReceived: typeof d?.bodyReceived === 'boolean' ? d.bodyReceived : null,
      modelEventReceived: typeof d?.modelEventReceived === 'boolean' ? d.modelEventReceived : null,
      finishReason: ['stop', 'end_turn', 'completed', 'length', 'max_tokens', 'refusal', 'content_filter', 'tool_calls', 'function_call', 'tool_use', 'stop_sequence', 'pause_turn', 'incomplete', 'failed', 'error', 'cancelled', 'unknown'].includes(item.finishReason) ? item.finishReason : null };
  };
  const requestedApi = typeof run.requestedApi === 'string' && Object.hasOwn(API_LABELS, run.requestedApi) ? run.requestedApi : null;
  const selection = run.apiSelection;
  const safeSelection = selection && SELECTION_SOURCES.includes(selection.source) && typeof selection.selectedApi === 'string' && Object.hasOwn(API_LABELS, selection.selectedApi) && selection.selectedApi !== 'auto' ? {
    source: selection.source, selectedApi: selection.selectedApi, converted: selection.converted === true,
    ...(selection.selectedApi === 'messages' && selection.defaultMaxTokens === MESSAGES_ZERO_MAX_TOKENS ? { defaultMaxTokens: MESSAGES_ZERO_MAX_TOKENS } : {}),
  } : null;
  return { schema: 'model-lab-request-diagnostic-v1', kind: ['candy', 'pelican', 'fingerprint'].includes(run.kind) ? run.kind : 'pelican',
    requestedApi, actualApi: actualRunApi(run), selection: safeSelection, explanation: apiSelectionText(safeSelection),
    ...clientConditions(run), sent: requestSent(run),
    status: ['queued', 'running', 'completed', 'error', 'invalid', 'truncated', 'cancelled', 'interrupted'].includes(run.status) ? run.status : null,
    failure: failureInfo(run)?.code || null, request: fact(run),
    ...(run.kind === 'fingerprint' ? { samples: (run.samples || []).slice(0, 3).map((sample, index) => ({ index: index + 1, ...fact(sample) })) } : {}) };
}

const causes = {
  timeout: ["生成超时", "请求未在等待时间内完成。稍后按原条件复测；耗时对比应保留这次超时记录。", "error"],
  "rate-limit": ["请求限流", "供应商限制了请求频率。稍后复测；需要降低并行数时，应作为不同条件的新测试。", "error"],
  authentication: ["认证 / 权限错误", "核对供应商凭据、余额及模型权限，恢复可用后再按原条件复测。", "error"],
  connection: ["响应中断", "连接或流式响应没有正常结束。已有输出保留，可按原条件复测。", "error"],
  storage: ["保存失败", "先检查保存目录权限和磁盘空间，再核对已有输出；确认恢复后再复测。", "error"],
  oversize: ["输出过大", "输出超过保存限制，已有内容保留。调整题面或输出上限会形成新的比较条件。", "error"],
  truncated: ["输出截断", "回答未完整结束。可按原条件复测；增加输出上限会形成新的比较条件。", "warning"],
  route: ["模型路由不符", "实际供应商或模型与选择不符，本次不评分；先核对路由，再复测。", "error"],
  invalid: ["无效输出", "回答不符合本测试的输出要求。查看原始输出，再决定是否按原条件复测。", "error"],
  fingerprint: ["指纹无法评分", "有效采样或参考库证据不足。查看采样错误与原条件，不能据此判断模型身份。", "error"],
  mismatch: ["答案不匹配", "最终数值与预期不符；完整推理仍需人工核对，可选择这类记录复测。", "error"],
  review: ["答案待复核", "未提取到一致的最终数值。先查看完整回答，必要时按原条件复测。", "warning"],
  preview: ["预览运行错误", "HTML 已生成，但当前预览报告运行错误。先查看源码；按原条件复测会重新生成。", "error"],
  "preview-open": ["预览打开失败", "生成结果保留。先核对浏览器打开错误，或在详情里重新查看预览。", "warning"],
  load: ["结果读取失败", "先点击重试读取，恢复已有结果；读取失败不代表模型生成失败。", "warning", false],
  interrupted: ["测试已中断", "服务关闭或重启导致测试中断。已有输出保留，可按原条件复测。", "warning"],
  cancelled: ["测试已取消", "这是主动停止的记录，不计入近期趋势；需要时可以明确选择它复测。", "muted", false],
  request: ["请求失败", "没有足够信息确定更具体的原因。查看原始错误并核对供应商设置，再按原条件复测。", "error"],
  target: ['账号或目标不可用', '固定目标未通过启动检查，本次没有发出生成请求。核对账号缓存与宿主支持后再试。', 'warning', false],
};

const info = code => {
  const [label, advice, tone, abnormal = true] = causes[code];
  return { code, label, advice, tone, abnormal };
};

export function failureInfo(run, { previewError = "", loadError = "" } = {}) {
  if (!run || ["queued", "running"].includes(run.status)) return null;
  if (run.status === "completed" && loadError) return info("load");
  if (run.status === "completed" && previewError) return info(/预览运行错误/.test(previewError) ? "preview" : "preview-open");
  if (run.status === "cancelled") return info("cancelled");
  if (run.status === "interrupted") return info("interrupted");
  if (typeof run.diagnostic?.code === 'string' && Object.hasOwn(causes, run.diagnostic.code)) return info(run.diagnostic.code);
  const samples = Array.isArray(run.samples) ? run.samples.filter(sample => sample && typeof sample === "object") : [];
  const error = [run.error, ...samples.map(sample => sample.error)].filter(value => typeof value === "string").join("\n");
  if (run.routing?.verification === 'mismatch') return info('route');
  if (run.status === "error") {
    if ([run, ...samples].some(item => ['storage', 'usage_storage', 'budget_storage', 'queue_storage'].includes(item.failureKind))) return info('storage');
    if (run.failureKind === 'target_unavailable') return info('target');
    if ([run, ...samples].some(item => item.failureKind === 'timeout')) return info('timeout');
    const upstream = run.upstreamStatus || samples.find(sample => sample.upstreamStatus)?.upstreamStatus;
    if (upstream === 429 || [run, ...samples].some(item => item.failureKind === 'rate')) return info('rate-limit');
    if ([401, 403].includes(upstream) || [run, ...samples].some(item => item.failureKind === 'auth')) return info('authentication');
    if ([408, 504].includes(upstream)) return info('timeout');
    if (/保存失败|EACCES|ENOSPC|磁盘空间/i.test(error)) return info("storage");
    if (/超过\s*4\s*MiB|输出超过.*限制|输出过大/i.test(error)) return info("oversize");
    if (run.fingerprint?.mismatch || samples.some(sample => sample.provenance?.mismatch) || /路由.*不一致|路由.*不符/.test(error)) return info("route");
    if (/HTTP\s*429\b|rate[ _-]?limit|too many requests|限流|请求频率/i.test(error)) return info("rate-limit");
    if (/HTTP\s*(?:408|504)\b|time[ _-]?out|timed?\s+out|超时/i.test(error)) return info("timeout");
    if (/HTTP\s*(?:401|403)\b|unauthorized|forbidden|认证失败|权限不足/i.test(error)) return info("authentication");
    if (/结束标志之前断开|ECONNRESET|ENOTFOUND|fetch failed|socket|连接.*(?:断开|失败)|network error/i.test(error)) return info("connection");
    if (samples.some(sample => sample.state === "truncated") && !samples.some(sample => sample.state === "failed")) return info("truncated");
    if (run.kind === "fingerprint" && /有效采样|严格模式|评分失败|有效回答不足/.test(error)) return info("fingerprint");
    return info("request");
  }
  if (run.status === "truncated") return info("truncated");
  if (run.status === "invalid") return info(run.kind === "fingerprint" ? "fingerprint" : "invalid");
  if (run.status === "completed" && run.kind === "candy") {
    if ((run.grade || run.candy)?.verdict === "mismatch") return info("mismatch");
    if ((run.grade || run.candy)?.verdict === "review") return info("review");
  }
  return null;
}
