import { mergeUsage } from "./usage.mjs";
import metadata from "../package.json" with { type: "json" };
import { DEFAULT_MAX_TOKENS, MESSAGES_ZERO_MAX_TOKENS } from "./test-parameters.mjs";
import { chatChoice, isModelEvent } from "./progress.mjs";
import { buildGeminiRequest, geminiDecoder } from './gemini.mjs';
import { randomUUID } from "node:crypto";
import { buildRequest } from "../vendor/lmfpd-sdk/index.js";
import { accountHeader, MAX_MODEL_ID_LENGTH, MAX_PROVIDER_ID_LENGTH, normalizeAccount, routingEvidence, validAccountId } from "./targets.mjs";
import { readKeyAccounts } from './key-accounts.mjs';
import { requestObserver } from './diagnostics.mjs';
import { GATEWAY_REASONS } from './request-plan.mjs';
import { allowsCredentialTransport, credentialTransportMessage } from './credential-url.mjs';
export { DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS, generationTimeout } from "./test-parameters.mjs";
const MAX_MODEL_LABEL_LENGTH = 256;
const MAX_MODEL_EFFORTS = 64;
const MAX_MODEL_EFFORT_LENGTH = 128;
const MAX_NATIVE_ENDPOINTS = 32;
const MAX_NATIVE_ENDPOINT_LENGTH = 256;

export const DEFAULT_PROMPT = '请生成一个“鹈鹕骑自行车”的循环动画。输出一个完整的、保存为 .html 后可离线打开的单文件 HTML。使用内联 CSS、JavaScript，以及 SVG 或 Canvas；不要依赖外部图片、字体、CDN、库或网络。画面应让人清楚看出鹈鹕正在骑自行车，并有连续的骑行动作。只返回 HTML，不要 Markdown 代码围栏或解释。';
export function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
export function requestIdOf(response, redact) {
  const value = response.headers.get('x-request-id') || response.headers.get('x-magpie-request-id') || '';
  return value && redact(value) === value ? value : '';
}

export function finishCode(value) {
  if (value == null || value === '') return '';
  return ['stop', 'end_turn', 'completed', 'length', 'max_tokens', 'refusal', 'content_filter', 'tool_calls', 'function_call', 'tool_use', 'stop_sequence', 'pause_turn', 'incomplete', 'failed', 'error', 'cancelled'].includes(value) ? value : 'unknown';
}

export async function upstreamFailure(label, response, redact, onBytes, signal) {
  let detail;
  try {
    detail = (await boundedBytes(response, 65536, onBytes, signal)).toString('utf8');
    try { const body = JSON.parse(detail), message = body?.error?.message || body?.message; if (typeof message === 'string') detail = message; } catch {}
  } catch (error) { detail = error.message; }
  // Redact the complete detail before adding a label so JSON remains parseable,
  // including escaped field names and JSON carried in a message string.
  return upstreamError(redact(`${label}（HTTP ${response.status}）：${redact(detail)}`), response, redact);
}

export function upstreamError(message, response, redact = safeError) {
  const raw = response.headers.get('retry-after'), seconds = raw && /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw) * 1000 : raw ? Date.parse(raw) - Date.now() : null;
  return Object.assign(invalid(message, 502), { upstreamStatus: response.status, requestId: requestIdOf(response, redact),
    retryAfterMs: seconds !== null && Number.isFinite(seconds) ? Math.ceil(Math.max(1000, seconds)) : null });
}

function redactedError(error, hideKnown = value => value) {
  const hidden = "[已隐藏凭据]", field = '(?:(?:x|proxy|provider)[_-])?(?:api[_-]?(?:key|token)|authorization|(?:access|refresh|auth)[_-]?token|client[_-]?secret|(?:set[_-])?cookie|password)';
  const sensitive = new RegExp(`^${field}$`, 'i'), jsonSpace = String.raw`(?:\s|\\(?:[bfnrt]|u[0-9a-fA-F]{4}))*`, label = String.raw`(?:\b|["']${jsonSpace})${field}${jsonSpace}["']?\s*[=:]\s*`;
  const structured = new RegExp(String.raw`${label}[\[{]`, 'i');
  const legacyAuthorization = String.raw`(\bauthorization["']?\s*[=:]\s*)"\[已隐藏凭据\]"\s+[\w.~+/-]+=*(?![\w~+/=-])`;
  const credentials = new RegExp(String.raw`${legacyAuthorization}|\b(?:Bearer\s+|sk-)[\w.~+/=-]+|(${label})(?:(?:Bearer|Basic)\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}]+)`, 'gi');
  let nodes = 0;
  const check = (depth, text = "") => {
    if (depth > 16 || ++nodes > 2048 || text.length > 65536) throw new Error("Diagnostic limit");
  };
  const plain = value => {
    // Error messages can prefix JSON with prose, which is not itself a JSON
    // document. Its encoded quote boundaries cannot be safely inferred by a
    // field regex; hide that detail rather than expose part of an encoded key.
    if (/\\(?:u[0-9a-fA-F]{4}|["\\/])/.test(value)) throw new Error("Encoded plain diagnostic");
    if (structured.test(value)) throw new Error("Structured credential in plain diagnostic");
    let cursor = 0, knownProjection = "", output = "";
    for (const match of value.matchAll(credentials)) {
      const gap = value.slice(cursor, match.index);
      knownProjection += hideKnown(gap) + hideKnown(match[0]);
      const prefix = match[1] || match[2], quote = prefix?.includes('"') ? '"' : "'";
      output += hideKnown(gap) + hideKnown(prefix ? `${prefix}${quote}${hidden}${quote}` : hidden);
      cursor = match.index + match[0].length;
    }
    const tail = value.slice(cursor);
    knownProjection += hideKnown(tail); output += hideKnown(tail);
    // If a known credential spans a regex boundary, replacing part of it first
    // could expose the remainder. Keep that ambiguous diagnostic fully hidden.
    if (knownProjection !== hideKnown(value)) throw new Error("Overlapping diagnostic credential");
    return output.replace(/(\[已隐藏凭据\]["']?)[~+/=][\w.~+/=-]*/g, '$1');
  };
  const text = (value, depth) => {
    check(depth, value);
    let parsed;
    try { parsed = JSON.parse(value); } catch { return plain(value); }
    if (parsed && typeof parsed === "object") return hideKnown(JSON.stringify(visit(parsed, depth + 1)));
    if (typeof parsed === "string") return text(parsed, depth + 1);
    return plain(value);
  };
  const visit = (value, depth) => {
    check(depth);
    if (typeof value === "string") return text(value, depth + 1);
    if (Array.isArray(value)) return value.map(item => visit(item, depth + 1));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [plain(key), sensitive.test(key.trim()) ? hidden : visit(item, depth + 1)]));
    return value;
  };
  try { return text(String(error?.message || error || "请求失败"), 0).slice(0, 600); }
  catch { return "错误详情过大或格式过于复杂，已隐藏"; }
}

export function safeError(error) { return redactedError(error); }

const hideUnreadableDiagnostics = () => '本机凭据配置暂不可读，已隐藏上游详情';

// Some fetch implementations stop forwarding abort to the body after headers.
// Cancel the locked reader itself to unblock a read even if no more bytes arrive.
function cancelOnAbort(reader, signal) {
  const cancel = () => { reader.cancel(signal.reason).catch(() => {}); };
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  return () => signal?.removeEventListener('abort', cancel);
}

export async function boundedBytes(response, limit = 4 * 1024 * 1024, onBytes = () => {}, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw invalid("响应没有正文", 502);
  const detach = cancelOnAbort(reader, signal);
  let size = 0; const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      onBytes(value.byteLength);
      size += value.byteLength;
      if (size > limit) throw invalid("响应超过允许的字节大小", 502);
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally { detach(); await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function normalizeModels(body) {
  if (!Array.isArray(body?.data)) throw invalid("Magpie 返回的模型目录格式不正确", 502);
  const seen = new Set();
  return body.data.flatMap((m) => {
    const id = typeof m?.id === "string" ? m.id : "";
    const provider = id.split("/")[0];
    const output = m?.modalities?.output;
    if (!id || id.length > MAX_MODEL_ID_LENGTH || !provider || provider.length > MAX_PROVIDER_ID_LENGTH || /[\x00-\x1f\x7f]/.test(id) || id.startsWith("group/") || seen.has(id) || m.disabled || m.decides ||
        ["decision", "embedding", "rerank", "image", "audio", "video"].includes(m.type) ||
        (Array.isArray(output) && !output.includes("text"))) return [];
    seen.add(id);
    const effortValues = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map(x => x?.effort) : [];
    const efforts = [...new Set(effortValues.filter(value => typeof value === "string" && value && value.length <= MAX_MODEL_EFFORT_LENGTH && !/[\x00-\x1f\x7f]/.test(value)))].slice(0, MAX_MODEL_EFFORTS);
    const providerLabel = typeof m.magpie_label === "string" ? m.magpie_label.split(" · ").slice(1).join(" · ").trim() : "";
    return [{
      id, name: ([m.magpie_label, m.display_name, m.name].find(value => typeof value === "string" && value.trim()) || id).trim().slice(0, MAX_MODEL_LABEL_LENGTH),
      provider, providerName: (providerLabel || provider).slice(0, MAX_MODEL_LABEL_LENGTH), efforts,
      maxOutputTokens: Number.isInteger(m.max_output_tokens) && m.max_output_tokens > 0 ? m.max_output_tokens : null,
      nativeEndpoints: Array.isArray(m.native_endpoints) ? m.native_endpoints.filter(value => typeof value === "string" && value.length <= MAX_NATIVE_ENDPOINT_LENGTH && !/[\x00-\x1f\x7f]/.test(value)).slice(0, MAX_NATIVE_ENDPOINTS) : [],
    }];
  });
}

export function buildPayload(model, { prompt, maxTokens = DEFAULT_MAX_TOKENS, effort = "" }) {
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 12000) throw invalid("提示词需为 1–12000 个字符");
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) throw invalid("输出上限需为非负整数，0 表示不设自定义上限");
  if (typeof effort !== "string" || (effort && !model.efforts.includes(effort))) throw invalid(`${model.name || model.id} 不支持这个思考档位`);
  return {
    model: model.id, messages: [{ role: "user", content: prompt }], stream: true,
    stream_options: { include_usage: true }, ...(maxTokens ? { max_tokens: maxTokens } : {}),
    ...(effort ? { reasoning_effort: effort } : {}),
  };
}

export function buildGenerationRequest(baseUrl, model, { prompt, maxTokens = DEFAULT_MAX_TOKENS, effort = "", api = "chat_completions" }) {
  buildPayload(model, { prompt, maxTokens, effort });
  if (api === 'gemini') return buildGeminiRequest(baseUrl, model.id, prompt, { maxTokens, effort });
  if (!["responses", "chat_completions", "messages"].includes(api)) throw invalid("请求接口无效");
  const built = buildRequest({ baseUrl, apiKey: "local", model: model.id, api, effort, serviceTier: "default", strict: false, stream: true }, prompt);
  if (built.error) throw invalid(built.error);
  const cap = api === "responses" ? "max_output_tokens" : "max_tokens";
  if (maxTokens > 0) built.body[cap] = maxTokens;
  else if (api === 'messages') built.body[cap] = MESSAGES_ZERO_MAX_TOKENS;
  else delete built.body[cap];
  return { ...built, model: model.id, api };
}

const refusedMessage = item => item?.type === "message" && Array.isArray(item.content) && item.content.some(part => part?.type === "refusal");
const refusedOutput = output => Array.isArray(output) && output.some(refusedMessage);

export function responseRefused(body) {
  return body?.type === "response.refusal.delta" || body?.type === "response.refusal.done" || body?.part?.type === "refusal" ||
    refusedMessage(body?.item) || refusedOutput(body?.output) || refusedOutput(body?.response?.output);
}

const responseTerminals = new Set(['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled', 'response.canceled']);

export function responseEvent(body, eventName) {
  const type = body?.type ?? eventName;
  if (!responseTerminals.has(type)) return body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { type };
  if (Array.isArray(body.output) && body.response && typeof body.response === 'object' && !Array.isArray(body.response) && body.response.output == null) {
    const { output, ...envelope } = body;
    return { ...envelope, type, response: { ...body.response, output } };
  }
  return body.type == null ? { ...body, type } : body;
}

export function responseFailure(body, eventName) {
  const response = body?.response ?? body;
  const type = body?.type;
  if (responseTerminals.has(eventName) && type != null && type !== eventName) return 'Responses 结束事件与数据类型不一致';
  const event = type || eventName;
  const status = response?.status, reason = response?.incomplete_details?.reason, outerReason = body?.incomplete_details?.reason;
  if (event === 'response.failed' || status === 'failed' || status === 'error' || response?.error) {
    const detail = response?.error?.message || body?.message;
    return `Responses 请求失败${typeof detail === 'string' && detail ? `：${detail}` : '（供应商未提供错误详情）'}`;
  }
  if (event === 'response.cancelled' || event === 'response.canceled' || status === 'cancelled' || status === 'canceled') return 'Responses 请求已被上游取消';
  if (reason === 'content_filter' || outerReason === 'content_filter') return 'Responses 请求未正常结束：模型拒绝了请求';
  const conflictsWithStatus = (event === 'response.completed' && status !== 'completed')
    || (event === 'response.incomplete' && status !== 'incomplete')
    || (responseTerminals.has(event) && body?.status != null && body.status !== status);
  if (conflictsWithStatus || ((reason || outerReason) && (event === 'response.completed' || status === 'completed'))) return 'Responses 结束事件与响应状态不一致';
  return '';
}

export function responsePartInfo(body, family) {
  const output = body.output_index ?? 0, part = (family === "summary" ? body.summary_index : body.content_index) ?? 0;
  if (![output, part].every(value => Number.isSafeInteger(value) && value >= 0) || body.item_id != null && (typeof body.item_id !== "string" || body.item_id.length > 256)) {
    throw Object.assign(invalid("Responses 输出部件索引格式无效", 502), { responsePartIdentity: true });
  }
  return { key: `${output}:${family}:${part}`, output, part, family, itemId: body.item_id ?? null };
}

function terminalResponsePart(parts, info, text, used, terminalIds) {
  const compatible = value => value.family === info.family && value.part === info.part && (!info.itemId || !value.itemId || info.itemId === value.itemId) &&
    (info.itemId || !value.itemId || !terminalIds.has(value.itemId));
  const current = parts.get(info.key);
  // A stable item ID establishes identity even if its terminal snapshot
  // corrects the text or a legacy adapter changes the output index.
  if (info.itemId) {
    for (const value of parts.values()) if (!used.has(value.key) && value.itemId === info.itemId && compatible(value)) return value;
  }
  if (current && !used.has(current.key) && compatible(current)) return current;
  let first = null;
  for (const value of parts.values()) {
    if (used.has(value.key) || !compatible(value) || !(text.startsWith(value.text) || value.text.endsWith(text))) continue;
    // Equal no-ID snapshots can describe several independent items. Consume
    // one frozen stream part per terminal part, preserving their multiplicity.
    if (value.text === text) return value;
    first ||= value;
  }
  return first;
}

export function responsePartBudget(onChange = () => {}) {
  const parts = new Map();
  let beforeTerminal = null;
  let correctionsOnly = false;
  let terminalIds = new Set();
  const terminalUsed = new Set();
  // One request shares the budget across output text and both reasoning
  // families. Repeated snapshots and empty parts spend no additional slot.
  const reserve = (info, text, append = false) => {
    if (typeof text !== 'string' || !text && (!beforeTerminal || !info.itemId || info.family !== 'text')) return;
    let key = info.key;
    if (beforeTerminal) {
      const previous = terminalResponsePart(beforeTerminal, info, text, terminalUsed, terminalIds);
      if ((!text || correctionsOnly) && (!info.itemId || previous?.itemId !== info.itemId)) return;
      if (previous) key = previous.key;
      else if (parts.has(key)) key = `terminal:${key}`;
      terminalUsed.add(key);
    }
    const current = parts.get(key);
    if (current?.itemId && info.itemId && current.itemId !== info.itemId) throw Object.assign(invalid("Responses 输出部件标识不一致", 502), { responsePartIdentity: true });
    if (!current && parts.size >= 1024) throw Object.assign(invalid("Responses 输出部件超过 1024 个上限，已停止", 502), { responsePartLimit: true });
    const before = current?.text || '';
    // A terminal answer with the same item ID can retract an earlier prefix.
    // A .done event or legacy snapshot without IDs may only repeat the suffix.
    const finalAnswer = beforeTerminal && info.family === 'text' && info.itemId && info.itemId === current?.itemId;
    const value = append ? before + text : !finalAnswer && before.endsWith(text) ? before : text;
    onChange(info, before, value);
    parts.set(key, { ...info, key, itemId: info.itemId || current?.itemId || null, text: value });
    return { key, before, text: value };
  };
  // Freeze stream identities and text before the terminal object. Legacy
  // output-index renumbering reuses each compatible part at most once.
  reserve.beginTerminal = (ids = new Set(), onlyCorrections = false) => {
    beforeTerminal = new Map(parts); terminalUsed.clear(); terminalIds = ids; correctionsOnly = onlyCorrections;
  };
  return reserve;
}

export function messageText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter(item => item?.type === "text").map(item => typeof item.text === "string" ? item.text : "").join("") : "";
}

function responseFinish(response) {
  if (response?.status === "completed") return "stop";
  if (response?.status === "incomplete" && response?.incomplete_details?.reason === "max_output_tokens") return "length";
  return finishCode(response?.status);
}

export function messageFinish(reason) {
  if (["end_turn", "stop_sequence"].includes(reason)) return "stop";
  if (reason === "max_tokens") return "length";
  return finishCode(reason);
}

export async function* parseSSE(stream, onBytes = () => {}, signal) {
  if (!stream) throw invalid("响应没有流式正文", 502);
  const reader = stream.getReader();
  const detach = cancelOnAbort(reader, signal);
  const decoder = new TextDecoder();
  let buffer = "", event = "message", data = [], eventBytes = 0, skipLF = false;
  const line = (text) => {
    if (!text) {
      const out = data.length ? { event, data: data.join("\n") } : null;
      data = []; event = "message"; eventBytes = 0;
      return out;
    }
    eventBytes += Buffer.byteLength(text) + 1;
    if (eventBytes > 4 * 1024 * 1024) throw Object.assign(invalid("单个流式事件过大", 502), { responseOutputLimit: true });
    if (text.startsWith(":")) return null;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    const value = colon < 0 ? "" : text.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value || "message";
    if (field === "data") data.push(value);
    return null;
  };
  try {
    for (;;) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.value?.byteLength) onBytes(chunk.value.byteLength);
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (skipLF && buffer) { if (buffer.startsWith("\n")) buffer = buffer.slice(1); skipLF = false; }
      let end;
      while ((end = buffer.search(/[\r\n]/)) >= 0) {
        const cr = buffer[end] === "\r", out = line(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (cr) {
          if (buffer.startsWith("\n")) buffer = buffer.slice(1);
          else if (!buffer) skipLF = true;
        }
        if (out) { signal?.throwIfAborted(); yield out; }
      }
      if (eventBytes + Buffer.byteLength(buffer) > 4 * 1024 * 1024) throw Object.assign(invalid("单个流式事件过大", 502), { responseOutputLimit: true });
      if (chunk.done) break;
    }
    if (buffer) line(buffer);
    const last = line("");
    if (last) yield last;
  } finally {
    detach();
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class Gateway {
  #keyRedactor = value => value;
  constructor({ url = "http://127.0.0.1:3425", key = "magpie", configDir, directTransport } = {}) {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw invalid("网关地址需为 HTTP(S)，不能包含用户名或密码");
    if (parsed.href.includes("?") || parsed.href.includes("#")) throw invalid("网关地址不能包含查询参数或片段");
    if (!allowsCredentialTransport(parsed)) throw invalid(credentialTransportMessage('网关地址'));
    this.url = parsed.href.replace(/\/+$/, "").replace(/\/v1$/, "");
    this.configDir = configDir;
    this.directTransport = directTransport;
    this.catalog = [];
    this.headers = { "content-type": "application/json", authorization: `Bearer ${key}`, "user-agent": `${metadata.name}/${metadata.version}` };
  }

  redact(error, hideKeys = this.#keyRedactor) {
    const key = this.headers.authorization.replace(/^Bearer\s+/i, "");
    return redactedError(error, value => hideKeys(value).replaceAll(key || "\0", "[已隐藏凭据]"));
  }

  routes(modelId, account = { mode: 'auto' }) {
    const capability = this.directTransport?.capabilities(modelId, account);
    if (capability?.verified !== true || typeof this.directTransport?.send !== 'function') {
      const reason = this.directTransport?.reason?.(modelId, account);
      return { gateway: true, ...(Object.hasOwn(GATEWAY_REASONS, reason) ? { reason } : {}) };
    }
    return { gateway: capability.gateway !== false,
      ...(capability.outsideModelList === true ? { outsideModelList: true } : {}),
      apis: ['chat_completions', 'responses', 'messages', 'gemini'].filter(api => Array.isArray(capability.apis) && capability.apis.includes(api)),
      clients: ['codex', 'claude', 'antigravity'].filter(client => Array.isArray(capability.clients) && capability.clients.includes(client)),
      ...(/^[a-f0-9]{64}$/.test(capability.binding || '') ? { binding: capability.binding, accountId: capability.accountId } : {}) };
  }

  async sendDirect(modelId, account, api, client, body, signal, onDispatch, binding, requestContext = {}) {
    const routes = this.routes(modelId, account);
    if (!routes.apis?.includes(api) || client !== 'standard' && !routes.clients.includes(client)) throw invalid('直连能力已变化，未发送，请重新确认', 409);
    const request = { modelId, account, api, client, body, signal, binding, ...requestContext };
    const send = this.directTransport.prepare ? await this.directTransport.prepare(request) : () => this.directTransport.send(request);
    signal?.throwIfAborted();
    onDispatch?.();
    try { return await send(); }
    catch { signal?.throwIfAborted(); throw invalid('直连请求失败，请核对服务状态和用量', 502); }
  }

  async models() {
    const signal = AbortSignal.timeout(10000);
    const response = await fetch(`${this.url}/v1/models`, { headers: this.headers, signal, redirect: "error" });
    if (!response.ok) throw invalid(`模型目录请求失败（HTTP ${response.status}）`, 502);
    const reader = response.body?.getReader();
    if (!reader) throw invalid("模型目录没有正文", 502);
    const detach = cancelOnAbort(reader, signal);
    let size = 0; const chunks = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > 4 * 1024 * 1024) throw invalid("模型目录过大", 502);
        chunks.push(value);
      }
      let catalog;
      try { catalog = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))); }
      catch { throw invalid('模型目录不是有效的 UTF-8 JSON', 502); }
      const models = normalizeModels(catalog);
      await this.directTransport?.refresh?.(models);
      this.catalog = models;
      return models.map(model => ({ ...model, routes: this.routes(model.id) }));
    } finally { detach(); await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }

  async cachedAccounts() {
    const signal = AbortSignal.timeout(2500);
    const response = await fetch(`${this.url}/v1/magpie/quotas?kept=1`, { headers: this.headers, signal, redirect: "error" });
    if (!response.ok) { await response.body?.cancel(); throw upstreamError("当前网关未提供缓存账号", response); }
    let body;
    try { body = JSON.parse((await boundedBytes(response, 1024 * 1024, undefined, signal)).toString("utf8")); } catch { throw invalid('缓存账号响应无效', 502); }
    if (!Array.isArray(body?.data)) throw invalid('缓存账号响应格式不正确', 502);
    const seen = new Set();
    return (Array.isArray(body.data) ? body.data : []).flatMap(item => {
      if (typeof item?.provider !== "string" || !validAccountId(item?.user) || (item.kind && item.kind !== "subscription")) return [];
      const key = `${item.provider}\0${item.user}`; if (seen.has(key)) return [];
      seen.add(key); return [{ provider: item.provider, id: item.user, name: typeof item.alias === "string" && item.alias ? item.alias.slice(0,256) : item.user,
        enabled: typeof item.on === 'boolean' ? item.on : typeof item.enabled === 'boolean' ? item.enabled : null, available: typeof item.available === 'boolean' ? item.available : null }];
    });
  }

  async accountSnapshot({ modelId, gatewayOnly = false } = {}) {
    const capability = await this.accountCapabilities();
    if (modelId && this.catalog.length) await this.directTransport?.refresh?.(this.catalog);
    let hideKeys = value => value;
    const [cached, local] = await Promise.allSettled([this.cachedAccounts(), capability.pinned ? readKeyAccounts({ url: this.url, configDir: this.configDir, onRedact: redact => { hideKeys = redact; } }) : Promise.resolve({ accounts: [], warning: '' })]);
    this.#keyRedactor = hideKeys;
    const keys = local.status === 'fulfilled' ? local.value : { accounts: [], warning: '本机 API Key 配置暂不可读，请在 Magpie 检查后刷新。' };
    if (cached.status === 'rejected' && !keys.accounts.length) throw cached.reason;
    const registered = (cached.status === 'fulfilled' ? cached.value : []).filter(account => hideKeys(account.id) === account.id && hideKeys(account.provider) === account.provider).map(account => ({ ...account, name: hideKeys(account.name) }));
    const accounts = [...registered, ...keys.accounts];
    const identities = new Map();
    for (const account of accounts) {
      const identity = account.provider + '\0' + account.id;
      identities.set(identity, (identities.get(identity) || 0) + 1);
    }
    for (const account of accounts) {
      if (identities.get(account.provider + '\0' + account.id) > 1) Object.assign(account, { available: false, unavailableReason: '账号标识冲突，请在 Magpie 检查账号配置' });
      else if (modelId && account.modelIds && !account.modelIds.includes(modelId) &&
          (gatewayOnly || !this.routes(modelId, { mode: 'pinned', id: account.id }).apis?.length)) {
        Object.assign(account, { available: false, unavailableReason: '此 Key 在 Magpie 中未勾选该模型，不能固定它走网关' });
      }
    }
    const redact = keys.warning ? hideUnreadableDiagnostics : error => this.redact(error, hideKeys);
    return { accounts, warning: [cached.status === 'rejected' ? '已注册账号缓存暂不可读，当前只显示本机 API Key。' : '', keys.warning].filter(Boolean).join(' '), redact };
  }

  async accounts(options) { return (await this.accountSnapshot(options)).accounts; }

  async accountCapabilities() {
    if (!this.hostCapability) this.hostCapability = (async () => {
      const signal = AbortSignal.timeout(2500);
      const res = await fetch(this.url + '/', { headers: this.headers, signal, redirect: 'error' });
      if (!res.ok) { await res.body?.cancel(); return { pinned: false, reason: '无法核实宿主账号路由能力' }; }
      const body = JSON.parse((await boundedBytes(res, 262144, undefined, signal)).toString('utf8'));
      const version = String(body.version || '').replace(/^v/,''), match = /^0\.1\.(\d+)$/.exec(version);
      return { pinned: String(body.name || '').toLowerCase() === 'magpie' && Boolean(match && Number(match[1]) >= 4530), hostVersion: version,
        reason: '固定账号按 Magpie X-Magpie-Account 契约请求；实际账号仅在可信 ID 证据匹配时验证', cachedStates: true };
    })().catch(() => ({ pinned: false, reason: '无法核实宿主账号路由能力' })).then(result => {
      if (!result.hostVersion) this.hostCapability = null;
      return result;
    });
    return this.hostCapability;
  }
  async bindAccount(provider, account, modelId, { gatewayOnly = false } = {}) {
    account = normalizeAccount(account);
    if (account.mode === 'auto') return { account, header: '' };
    if (modelId && modelId.split('/')[0] !== provider) throw invalid('账号供应商与模型不一致', 409);
    const capability = await this.accountCapabilities();
    if (!capability.pinned) throw invalid('当前宿主未确认固定账号路由能力，请保留自动路由或升级宿主', 409);
    const snapshot = await this.accountSnapshot({ modelId, gatewayOnly }), found = snapshot.accounts.find(item => item.provider === provider && item.id === account.id);
    if (!found) throw invalid('固定账号不存在或不属于该模型供应商', 409);
    if (found.enabled === false || found.available === false) throw invalid(found.unavailableReason || '固定账号已停用或当前不可用', 409);
    return { account: { ...account, name: found.name }, header: accountHeader(found.kind === 'key' ? found.routingId : account.id), redact: snapshot.redact };
  }
  async assertAccount(provider, account, modelId) { return (await this.bindAccount(provider, account, modelId)).account; }
  async resolveAccount(modelId, account, route) {
    const binding = await this.bindAccount(modelId?.split('/')[0], account, modelId, { gatewayOnly: route !== 'direct' });
    if (binding.header) return binding;
    let hideKeys = value => value;
    const result = await readKeyAccounts({ url: this.url, configDir: this.configDir, redactOnly: true, onRedact: redact => { hideKeys = redact; } });
    return { ...binding, redact: result.warning ? hideUnreadableDiagnostics : error => this.redact(error, hideKeys) };
  }

  async route(session, signal, binding) {
    const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500);
    const response = await fetch(`${this.url}/v1/magpie/route?session=${encodeURIComponent(session)}`, {
      headers: this.headers, signal: deadline, redirect: "error",
    });
    if (!response.ok) { await response.body?.cancel(); throw invalid(`路由信息不可用（HTTP ${response.status}）`, 502); }
    const bytes = await boundedBytes(response, 256 * 1024, undefined, deadline);
    let body;
    try { body = JSON.parse(bytes.toString('utf8')); } catch { throw invalid('路由响应格式不正确', 502); }
    const value = body?.route || body;
    const evidence = { ...(typeof value?.model === "string" ? { model: value.model } : {}), ...(typeof value?.provider === "string" ? { provider: value.provider } : {}),
      ...(validAccountId(value?.accountId) ? { accountId: value.accountId } : {}), ...(validAccountId(value?.providerAccount) ? { providerAccount: value.providerAccount } : {}) };
    const redact = binding?.redact || (text => this.redact(text));
    for (const [field, text] of Object.entries(evidence)) if (redact(text) !== text) delete evidence[field];
    if (/^key:[a-f0-9]{64}$/.test(binding?.account?.id || '')) {
      for (const field of ['accountId', 'providerAccount']) if (evidence[field] === binding.header) {
        // A lone Key's provider seat gives no Key identity evidence.
        if (!binding.header.includes('#')) delete evidence[field];
        else evidence[field] = binding.account.id;
      }
    }
    return evidence;
  }

  async generate(payload, { signal, onChunk = () => {}, onDiagnostic, account = { mode: 'auto' }, clientSelection, session = randomUUID(), beforeFetch, onFetch, onDispatch, onGenerationEnd } = {}) {
    const diagnostic = requestObserver(onDiagnostic);
    signal?.throwIfAborted();
    if ((beforeFetch || onFetch) && normalizeAccount(account).mode === 'pinned') {
      await this.resolveAccount(payload.model, account, clientSelection?.route);
      signal?.throwIfAborted();
    }
    await beforeFetch?.(); signal?.throwIfAborted();
    const startTicket = await onFetch?.(); signal?.throwIfAborted();
    const binding = await this.resolveAccount(payload.model, account, clientSelection?.route);
    signal?.throwIfAborted(); account = binding.account;
    const redact = binding.redact || (error => this.redact(error));
    const built = payload.url && payload.body ? payload : { model: payload.model, api: payload.api || "chat_completions", url: `${this.url}/v1/chat/completions`, headers: {}, body: payload };
    const api = built.api || "chat_completions";
    const headers = Object.fromEntries(Object.entries({ ...built.headers, ...this.headers, 'x-magpie-session': session,
      ...(binding.header ? { 'x-magpie-account': binding.header } : {}) }).map(([name, value]) => [name.toLowerCase(), value]));
    delete headers.authorization;
    delete headers["x-api-key"];
    if (api === 'gemini') {
      headers['x-goog-api-key'] = this.headers.authorization.replace(/^Bearer\s+/i, '');
    } else if (api === "messages") {
      headers["x-api-key"] = this.headers.authorization.replace(/^Bearer\s+/i, "");
      headers["anthropic-version"] ||= "2023-06-01";
    } else {
      headers.authorization = this.headers.authorization;
    }
    const direct = clientSelection?.route === 'direct';
    const dispatch = () => onDispatch?.(startTicket);
    if (!direct) dispatch();
    diagnostic.update({ stage: 'request' });
    const response = direct ? await this.sendDirect(payload.model, account, api, clientSelection.effective, built.body, signal, dispatch, clientSelection.binding, { session, headers: built.headers }) : await fetch(built.url, {
      method: "POST", headers, body: JSON.stringify(built.body), signal, redirect: "error",
    });
    diagnostic.update({ stage: 'headers', httpStatus: response.status, requestId: requestIdOf(response, redact) });
    if (!response.ok) throw await upstreamFailure('生成失败', response, redact, diagnostic.bytes, signal);
    let finishReason = "", usage = null, ended = false;
    const decodeGemini = api === 'gemini' && geminiDecoder();
    const responseTextParts = new Map(), responseReasoningParts = new Map(), reservePart = responsePartBudget();
    let deliveredText = "", deliveredReasoning = "";
    const reasoningFamilies = new Set();
    const revised = new Set();
    const appendTextPart = (parts, info, delta) => {
      const part = reservePart(info, delta, true);
      if (!part) return "";
      if (parts === responseReasoningParts) reasoningFamilies.add(info.family);
      parts.set(part.key, part.text);
      return delta;
    };
    const finishTextPart = (parts, info, value, terminalOrder) => {
      const part = reservePart(info, value);
      if (!part) return "";
      if (parts === responseReasoningParts) reasoningFamilies.add(info.family);
      parts.set(part.key, part.text);
      terminalOrder?.push(part.text);
      if (part.text.startsWith(part.before)) return part.text.slice(part.before.length);
      // A corrected snapshot is not a delta. Publish one replacement per
      // affected channel, after all parts in this event have been reconciled.
      revised.add(parts);
      return "";
    };
    const terminalOutput = response => {
      let content = "", reasoning = "";
      const terminalIds = new Set((Array.isArray(response?.output) ? response.output : []).flatMap(item => typeof item?.id === 'string' && item.id ? [item.id] : []));
      reservePart.beginTerminal(terminalIds);
      const textOrder = [], reasoningOrder = [];
      for (const [output, item] of (Array.isArray(response?.output) ? response.output : []).entries()) {
        if (item?.type === "message") for (const [part, value] of (Array.isArray(item.content) ? item.content : []).entries()) {
          if (value?.type === "output_text") content += finishTextPart(responseTextParts, responsePartInfo({ output_index: output, content_index: part, item_id: item.id }, "text"), value.text, textOrder);
        }
        if (item?.type === "reasoning") for (const [family, values] of [["summary", item.summary], ["raw", item.content]]) for (const [part, value] of (Array.isArray(values) ? values : []).entries()) {
          reasoning += finishTextPart(responseReasoningParts, responsePartInfo({ output_index: output, content_index: part, summary_index: part, item_id: item.id }, family), value?.text, reasoningOrder);
        }
      }
      return { content, reasoning, textOrder, reasoningOrder };
    };
    const requestId = requestIdOf(response, redact);
    const consume = (body, stream, eventName = "message") => {
      const modelEvent = isModelEvent(body, api, stream);
      if (modelEvent) diagnostic.update({ stage: 'model_event', modelEventReceived: true });
      const part = api === 'gemini' ? decodeGemini(body) : null;
      const updatedUsage = part?.usage ?? (api === 'responses' ? body.response?.usage :
        api === 'messages' && body.type === 'message_start' ? body.message?.usage : null) ?? body.usage;
      if (api === 'responses' && body.usage && body.response?.usage) usage = mergeUsage(usage, body.usage);
      if (updatedUsage) usage = mergeUsage(usage, updatedUsage);
      const fail = message => {
        // A refusal or failed terminal event may still report billable tokens.
        if (updatedUsage && usage) onChunk({ usage });
        throw invalid(message, 502);
      };
      if (body.error || body.type === "error" || eventName === "error") fail(redact(body.error?.message || body.message || "网关请求失败"));
      let content = "", reasoning = "", textOrder, reasoningOrder;
      revised.clear();
      if (api === 'gemini') {
        if (part.finishReason === 'content_filter') fail('模型拒绝了生成请求');
        if (part.finishReason === 'unknown') fail('Gemini 请求未正常结束');
        finishReason = part.finishReason || finishReason;
        content = part.content;
        reasoning = part.reasoning;
      } else if (api === "chat_completions") {
        const choice = chatChoice(body), value = stream ? choice?.delta : choice?.message;
        if (typeof value?.refusal === "string" && value.refusal) fail("模型拒绝了生成请求");
        if (choice?.finish_reason != null) finishReason = finishCode(choice.finish_reason) || finishReason;
        content = messageText(value?.content);
        reasoning = typeof value?.reasoning_content === "string" ? value.reasoning_content : typeof value?.reasoning === "string" ? value.reasoning : "";
      } else if (api === "messages") {
        if (body.type === "content_block_start" && body.content_block?.type === "text") content = messageText(body.content_block.text);
        if (body.type === "content_block_start" && body.content_block?.type === "thinking") reasoning = body.content_block.thinking;
        if (body.type === "content_block_delta" && body.delta?.type === "text_delta") content = body.delta.text;
        if (body.type === "content_block_delta" && body.delta?.type === "thinking_delta") reasoning = body.delta.thinking;
        if (body.type === "message_delta") finishReason = messageFinish(body.delta?.stop_reason) || finishReason;
        if (!stream) {
          content = messageText(body.content);
          reasoning = (Array.isArray(body.content) ? body.content : []).filter(item => item?.type === "thinking")
            .map(item => typeof item.thinking === "string" ? item.thinking : "").join("");
          finishReason = messageFinish(body.stop_reason) || finishReason;
        }
        if (body.type === "message_stop") ended = true;
      } else {
        const response = body.response || body;
        const failure = responseFailure(body, eventName);
        if (failure) fail(redact(failure));
        if (responseRefused(body)) fail("模型拒绝了生成请求");
        if (body.type === "response.output_text.delta") {
          content = appendTextPart(responseTextParts, responsePartInfo(body, "text"), body.delta);
        }
        if (body.type === "response.output_text.done") content = finishTextPart(responseTextParts, responsePartInfo(body, "text"), body.text);
        if (["response.reasoning_text.delta", "response.reasoning_summary_text.delta"].includes(body.type)) {
          reasoning = appendTextPart(responseReasoningParts, responsePartInfo(body, body.type.includes("summary") ? "summary" : "raw"), body.delta);
        }
        if (["response.reasoning_text.done", "response.reasoning_summary_text.done"].includes(body.type)) reasoning = finishTextPart(responseReasoningParts, responsePartInfo(body, body.type.includes("summary") ? "summary" : "raw"), body.text);
        if (["response.completed", "response.incomplete"].includes(body.type) || !stream && response.status) {
          finishReason = responseFinish(response);
          if (response.status === "failed" || response.status === "cancelled" || response.status === "incomplete" && finishReason !== "length") {
            fail(`Responses 请求未正常结束：${finishReason || "缺少结束状态"}`);
          }
          if (response.status !== "completed" && finishReason !== "length") fail(`Responses 请求未正常结束：${finishReason || "缺少结束状态"}`);
          ended = true; finishReason ||= "stop";
          if (stream) ({ content, reasoning, textOrder, reasoningOrder } = terminalOutput(response));
        }
        if (!stream) {
          ({ content, reasoning } = terminalOutput(response));
        }
      }
      // Non-streaming Chat/Completions and Messages responses carry their
      // terminal reason in the JSON object instead of an SSE end marker.
      if (!stream && api !== "responses" && finishReason) ended = true;
      let replace;
      if (api === 'responses' && stream) {
        // A complete terminal list gives the final order. Partial lists and
        // done events must retain all other parts already shown to the user.
        const reconcile = (field, parts, order, delivered, delta) => {
          const corrected = revised.has(parts);
          if (!corrected && !order?.length && !body.type?.endsWith?.('.done')) return delta;
          // Raw thoughts and summaries have separate indexes and no common
          // ordering. Preserve their interleaving for append-only updates.
          if (!corrected && field === 'reasoning' && reasoningFamilies.size > 1) return delta;
          const snapshot = (order?.length === parts.size ? order : [...parts.values()]).join('');
          if (snapshot.startsWith(delivered)) return snapshot.slice(delivered.length);
          (replace ??= {})[field] = snapshot;
          return '';
        };
        content = reconcile('content', responseTextParts, textOrder, deliveredText, content);
        reasoning = reconcile('reasoning', responseReasoningParts, reasoningOrder, deliveredReasoning, reasoning);
        deliveredText = replace?.content ?? deliveredText + content;
        deliveredReasoning = replace?.reasoning ?? deliveredReasoning + reasoning;
      }
      if (content || reasoning || updatedUsage || modelEvent || replace) onChunk({ content, reasoning, modelEvent, ...(replace ? { replace } : {}), ...(usage ? { usage } : {}) });
    };
    if (/text\/event-stream/i.test(response.headers.get("content-type") || "")) {
      for await (const item of parseSSE(response.body, diagnostic.bytes, signal)) {
        if (item.data.trim() === "[DONE]") break;
        let body;
        try { body = JSON.parse(item.data); } catch { throw invalid("网关返回了无效的流式 JSON", 502); }
        consume(api === 'responses' ? responseEvent(body, item.event) : body, true, item.event);
        if (ended) break;
      }
      // Transport EOF/DONE cannot establish whether a missing semantic finish was
      // stop, length or refusal. Keep explicit Chat/Messages reasons without DONE.
      if (!finishReason || api === "responses" && !ended) throw invalid("响应缺少有效的结束状态，保留了已收到的输出", 502);
    } else {
      let body;
      try { body = JSON.parse((await boundedBytes(response, 4 * 1024 * 1024, diagnostic.bytes, signal)).toString("utf8")); }
      catch { signal?.throwIfAborted(); throw invalid("网关返回了无效的 JSON 响应", 502); }
      if (api === 'gemini' && Array.isArray(body)) for (const frame of body) consume(frame, false);
      else consume(body, false);
      if (!ended) throw invalid("响应缺少有效的结束状态，保留了已收到的输出", 502);
    }
    onGenerationEnd?.();
    diagnostic.update({ stage: 'completed' });
    let evidence = {}; try { if (!direct) evidence = await this.route(session, signal, binding); } catch { /* absent account evidence remains unavailable */ }
    return { api, finishReason, usage, requestId, routing: routingEvidence(account, evidence, Object.keys(evidence).length ? 'magpie-route' : null) };
  }
}
