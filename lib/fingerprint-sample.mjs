import { randomUUID } from "node:crypto";
import { buildRequest, parseNumbers } from "../vendor/lmfpd-sdk/index.js";
import { boundedBytes, parseSSE, invalid, upstreamFailure, requestIdOf, finishCode, responseRefused, responsePartInfo, responsePartBudget } from "./gateway.mjs";
import { routingEvidence } from './targets.mjs';
import { mergeUsage, tokenUsage } from "./usage.mjs";
import { chatChoice, isModelEvent } from "./progress.mjs";
import { buildGeminiRequest, geminiDecoder } from './gemini.mjs';
import { selectApi } from './api-protocol.mjs';
import { requestObserver } from './diagnostics.mjs';
import { MESSAGES_ZERO_MAX_TOKENS } from './test-parameters.mjs';

const responseText = (body, reservePart) => {
  let text = "";
  const terminalIds = new Set((Array.isArray(body?.output) ? body.output : []).flatMap(item => typeof item?.id === 'string' && item.id ? [item.id] : []));
  reservePart.beginTerminal(terminalIds);
  for (const [output, item] of (Array.isArray(body?.output) ? body.output : []).entries()) {
    for (const [family, values] of item?.type === "message" ? [["text", item.content]] : item?.type === "reasoning" ? [["summary", item.summary], ["raw", item.content]] : []) {
      for (const [part, value] of (Array.isArray(values) ? values : []).entries()) {
        if (family === "text" && value?.type !== "output_text") continue;
        reservePart(responsePartInfo({ output_index: output, content_index: part, summary_index: part, item_id: item.id }, family), value?.text);
        if (family === "text" && typeof value?.text === "string") text += value.text;
      }
    }
  }
  return text;
};

export const fingerprintApi = selectApi;

export function buildFingerprintRequest(config, challenge, baseUrl = 'http://local/v1') {
  if (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 0) throw invalid('输出上限需为非负整数，0 表示不设自定义上限');
  if (config.api === 'gemini') return buildGeminiRequest(baseUrl, config.model, challenge.prompt, config);
  const built = buildRequest({ baseUrl, apiKey: 'local', model: config.model, api: config.api, effort: config.effort, serviceTier: config.serviceTier || 'default', strict: config.strict, stream: true }, challenge.prompt);
  if (built.error) throw invalid(built.error);
  const cap = config.api === 'responses' ? 'max_output_tokens' : 'max_tokens';
  if (config.maxTokens > 0) built.body[cap] = config.maxTokens;
  else if (config.api === 'messages') built.body[cap] = MESSAGES_ZERO_MAX_TOKENS;
  else delete built.body[cap];
  return built;
}

export async function sampleFingerprint(gateway, config, challenge, { signal, onUpdate = () => {}, onProgress = () => {}, beforeFetch, onFetch, onGenerationEnd } = {}) {
  const own = new AbortController(), combined = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
  const session = randomUUID(), started = Date.now();
  const direct = config.clientSelection?.route === 'direct';
  const decodeGemini = config.api === 'gemini' && geminiDecoder();
  const sample = { state: "waiting", text: "", raw_text: "", reasoningChars: 0, count: 0, expected_count: challenge.expected_count, first_byte_ms: null,
    response_model: null, response_id: null, error: null, usage: null, finishReason: "", requestId: "",
    provenance: { session, requestedModel: config.model, requestedProvider: config.model.split("/")[0], verified: false, mismatch: false } };
  const account = config.account ? { mode: 'pinned', id: config.account } : { mode: 'auto' };
  let terminal = false, truncated = false, prefixReady = false, stoppedEarly = false, response = null, binding = null, bytes = 0, reasoningBytes = 0, sent = false;
  const redact = error => binding?.redact ? binding.redact(error) : gateway.redact(error);
  const semanticFailure = message => Object.assign(invalid(redact(message), 502), { sampleSemanticFailure: true });
  const notify = () => onUpdate({ ...sample });
  const diagnostic = requestObserver(({ requestId, ...value }) => { sample.requestDiagnostic = value; if (requestId) sample.requestId = requestId; notify(); });
  const meta = body => {
    if (typeof body?.model === "string" && redact(body.model) === body.model) sample.response_model = body.model;
    if (typeof body?.id === "string" && redact(body.id) === body.id) sample.response_id = body.id;
    if (body?.usage) sample.usage = mergeUsage(sample.usage, body.usage);
  };
  const think = value => {
    if (typeof value !== "string") return;
    reasoningBytes += Buffer.byteLength(value);
    if (bytes + reasoningBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    sample.reasoningChars += value.length;
  };
  const accept = (value, final = false) => {
    if (typeof value !== "string") return;
    if (Buffer.byteLength(value) + reasoningBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    sample.raw_text = value;
    const numbers = parseNumbers(final ? value : value.replace(/[+\-\u2212]?(?:\d+\.?\d*|\.\d+)(?:[eE][+\-]?\d*)?$/, "")); sample.count = numbers.length; sample.text = value;
    prefixReady = !config.strict && numbers.length >= challenge.expected_count;
    truncated = prefixReady && numbers.length > challenge.expected_count;
    if (prefixReady) {
      sample.count = challenge.expected_count; sample.text = numbers.slice(0, challenge.expected_count).join(", ");
    }
  };
  const append = value => {
    if (typeof value !== "string") return;
    bytes += Buffer.byteLength(value); if (bytes + reasoningBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    accept(sample.raw_text + value);
  };
  const responseTextParts = new Map(), reservePart = responsePartBudget((info, before, text) => {
    if (info.family === 'text') return;
    const nextBytes = reasoningBytes - Buffer.byteLength(before) + Buffer.byteLength(text);
    if (bytes + nextBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    reasoningBytes = nextBytes;
    sample.reasoningChars += text.length - before.length;
  });
  const responsePart = (body, value, done = false) => {
    const { key, output, part, itemId } = responsePartInfo(body, "text");
    if (typeof value !== "string" || !value) return;
    const previous = responseTextParts.get(key);
    if (previous?.itemId && itemId && previous.itemId !== itemId) throw Object.assign(invalid("Responses 输出部件标识不一致", 502), { responsePartIdentity: true });
    const before = previous?.text || "";
    const text = done ? before.endsWith(value) ? before : value : before + value;
    reservePart(responsePartInfo(body, "text"), text);
    const nextBytes = bytes - Buffer.byteLength(before) + Buffer.byteLength(text);
    if (nextBytes + reasoningBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    responseTextParts.set(key, { output, part, itemId: itemId || previous?.itemId || null, text });
    bytes = nextBytes;
    // A done snapshot replaces only its own part; other output and content
    // indices remain present and repeated snapshots cannot duplicate numbers.
    accept([...responseTextParts.values()].sort((a, b) => a.output - b.output || a.part - b.part).map(value => value.text).join(""), done);
  };
  const event = body => {
    const modelEvent = isModelEvent(body, config.api);
    if (modelEvent) diagnostic.update({ stage: 'model_event', modelEventReceived: true });
    if (body?.error || body?.type === "error") throw semanticFailure(body.error?.message || body.message || "采样接口返回错误");
    const previousText = sample.raw_text, previousReasoning = sample.reasoningChars;
    if (decodeGemini) {
      const part = decodeGemini(body);
      meta(part);
      sample.finishReason = part.finishReason || sample.finishReason;
      if (part.finishReason === 'content_filter') throw semanticFailure('模型拒绝了采样请求');
      if (part.finishReason === 'unknown') throw semanticFailure('Gemini 采样未正常结束');
      think(part.reasoning);
      append(part.content);
    } else meta(body);
    if (config.api === "chat_completions") {
      const choice = chatChoice(body);
      if (choice?.delta?.refusal) throw semanticFailure("模型拒绝了采样请求");
      think(choice?.delta?.reasoning_content || choice?.delta?.reasoning);
      sample.finishReason = finishCode(choice?.finish_reason) || sample.finishReason;
      append(choice?.delta?.content);
    } else if (config.api === "messages") {
      if (body.type === "message_start") meta(body.message);
      if (body.type === "content_block_start" && body.content_block?.type === "text") append(body.content_block.text);
      if (body.type === "content_block_start" && body.content_block?.type === "thinking") think(body.content_block.thinking);
      if (body.type === "content_block_delta" && body.delta?.type === "text_delta") append(body.delta.text);
      if (body.delta?.type === "thinking_delta") think(body.delta.thinking);
      if (body.type === "message_delta") sample.finishReason = finishCode(body.delta?.stop_reason) || sample.finishReason;
      if (body.type === "message_stop") terminal = true;
    } else if (config.api === 'responses') {
      if (responseRefused(body)) throw semanticFailure("模型拒绝了采样请求");
      if (["response.created", "response.in_progress"].includes(body.type)) meta(body.response);
      if (["response.reasoning_text.delta", "response.reasoning_summary_text.delta", "response.reasoning_text.done", "response.reasoning_summary_text.done"].includes(body.type)) {
        const done = body.type.endsWith(".done");
        reservePart(responsePartInfo(body, body.type.includes("summary") ? "summary" : "raw"), done ? body.text : body.delta, !done);
      }
      if (body.type === "response.output_text.delta") responsePart(body, body.delta);
      if (body.type === "response.output_text.done") responsePart(body, body.text, true);
      if (body.type === "response.completed") {
        meta(body.response); terminal = true; sample.finishReason = finishCode(body.response?.status) || "completed";
        const full = responseText(body.response, reservePart); if (full) accept(full, true);
      }
      if (["response.failed", "response.incomplete"].includes(body.type)) {
        meta(body.response);
        const filtered = body.response?.incomplete_details?.reason === "content_filter";
        if (body.type === "response.failed" || filtered) throw semanticFailure(filtered ? "模型拒绝了采样请求" : body.response?.error?.message || "Responses 采样请求失败");
        throw invalid("Responses 采样未完整结束", 502);
      }
    }
    if (bytes + reasoningBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    if (["refusal", "content_filter"].includes(sample.finishReason)) throw semanticFailure("模型拒绝了采样请求");
    if (modelEvent) onProgress({ modelEvent: true, content: sample.raw_text !== previousText, reasoning: sample.reasoningChars > previousReasoning });
    notify();
  };
  notify();
  try {
    combined.throwIfAborted();
    if (!beforeFetch || account.mode === 'pinned') binding = await gateway.resolveAccount(config.model, account); combined.throwIfAborted();
    const built = buildFingerprintRequest(config, challenge, gateway.url + '/v1');
    await beforeFetch?.(); combined.throwIfAborted();
    if (beforeFetch) binding = await gateway.resolveAccount(config.model, account);
    combined.throwIfAborted();
    const headers = { ...built.headers, ...gateway.headers, "x-magpie-session": session };
    delete headers["x-api-key"]; delete headers.Authorization;
    if (config.api === 'gemini') {
      delete headers.authorization;
      headers['x-goog-api-key'] = gateway.headers.authorization.replace(/^Bearer\s+/i, '');
    }
    if (config.api === "messages") headers["x-api-key"] = gateway.headers.authorization.replace(/^Bearer\s+/i, "");
    if (binding.header) headers["x-magpie-account"] = binding.header;
    const fetching = () => { onFetch?.(); sent = true; };
    if (!direct) fetching();
    diagnostic.update({ stage: 'request' });
    response = direct ? await gateway.sendDirect(config.model, binding.account, config.api, config.clientSelection.effective, built.body, combined, fetching, config.clientSelection.binding, { session, headers: built.headers })
      : await fetch(built.url, { method: "POST", headers, body: JSON.stringify(built.body), signal: combined, redirect: "error" });
    sample.requestId = requestIdOf(response, redact);
    diagnostic.update({ stage: 'headers', httpStatus: response.status, requestId: sample.requestId });
    if (!direct) for (const [header, key] of [["x-magpie-provider", "provider"], ["x-magpie-model", "model"]]) {
      const value = response.headers.get(header); if (value && redact(value) === value) { sample.provenance[key] = value; sample.provenance.verified = true; }
    }
    if (!response.ok) throw await upstreamFailure('采样失败', response, redact, diagnostic.bytes, combined);
    if (/text\/event-stream/i.test(response.headers.get("content-type") || "")) {
      let grace = null;
      try {
        for await (const frame of parseSSE(response.body, size => {
          diagnostic.bytes(size);
          if (sample.first_byte_ms === null) { sample.first_byte_ms = Date.now() - started; sample.state = "streaming"; notify(); }
        }, combined)) {
          if (frame.event === "error") {
            let failure; try { failure = JSON.parse(frame.data); } catch { /* The event name already establishes an explicit failure. */ }
            throw semanticFailure(failure?.error?.message || failure?.message || "采样接口返回错误");
          }
          if (frame.data.trim() === "[DONE]") { terminal = true; break; }
          let body; try { body = JSON.parse(frame.data); } catch { throw invalid("采样流包含无效 JSON", 502); }
          if (!prefixReady) event(body);
          else { try { event(body); } catch (error) { if (error.sampleSemanticFailure || error.responsePartLimit || error.responsePartIdentity || error.responseOutputLimit) throw error; stoppedEarly = true; break; } }
          if (terminal) break;
          if (prefixReady && !grace) grace = setTimeout(() => { stoppedEarly = true; own.abort(); }, 1500);
        }
      } catch (error) { if (!prefixReady || signal?.aborted || error.sampleSemanticFailure || error.responsePartLimit || error.responsePartIdentity || error.responseOutputLimit) throw error; stoppedEarly = true; }
      finally { clearTimeout(grace); }
      // Magpie sometimes omits [DONE] after an explicit stop.
      if (["stop", "end_turn", "completed"].includes(sample.finishReason)) terminal = true;
    } else if (decodeGemini) {
      const body = JSON.parse((await boundedBytes(response, 4 * 1024 * 1024, diagnostic.bytes, combined)).toString('utf8'));
      sample.first_byte_ms = Date.now() - started;
      for (const frame of Array.isArray(body) ? body : [body]) event(frame);
      terminal = sample.finishReason === 'stop';
    } else {
      const body = JSON.parse((await boundedBytes(response, 4 * 1024 * 1024, diagnostic.bytes, combined)).toString("utf8")); meta(body);
      sample.first_byte_ms = Date.now() - started;
      if (body.error) throw invalid(redact(body.error.message || "采样失败"), 502);
      let value = "";
      if (config.api === "responses") {
        if (responseRefused(body)) throw semanticFailure("模型拒绝了采样请求");
        value = responseText(body, reservePart); sample.finishReason = finishCode(body.status);
      }
      else if (config.api === "messages") {
        value = (body.content || []).filter(item => item.type === "text").map(item => item.text || "").join(""); sample.finishReason = finishCode(body.stop_reason);
        for (const item of body.content || []) if (item.type === "thinking") think(item.thinking);
      }
      else { const choice = chatChoice(body), message = choice?.message;
        if (typeof message?.refusal === "string" && message.refusal) {
          if (isModelEvent(body, config.api, false)) { diagnostic.update({ stage: 'model_event', modelEventReceived: true }); onProgress({ modelEvent: true }); }
          throw invalid("模型拒绝了采样请求", 502);
        }
        value = message?.content || ""; sample.finishReason = finishCode(choice?.finish_reason); think(message?.reasoning_content || message?.reasoning);
      }
      if (isModelEvent(body, config.api, false)) { diagnostic.update({ stage: 'model_event', modelEventReceived: true }); onProgress({ modelEvent: true, content: Boolean(value), reasoning: sample.reasoningChars > 0 }); }
      terminal = ["stop", "end_turn", "completed"].includes(sample.finishReason);
      if (!terminal) { sample.raw_text = value; sample.text = value; sample.count = parseNumbers(value).length; throw invalid(`采样未正常结束：${sample.finishReason || "缺少结束状态"}`, 502); }
      accept(value, true);
    }
    if (signal?.aborted) throw signal.reason;
    if (terminal && ["stop", "end_turn", "completed"].includes(sample.finishReason) && !stoppedEarly) accept(sample.raw_text, true);
    else if (prefixReady) truncated = true;
    else throw invalid(`采样未正常结束：${sample.finishReason || "响应中断"}`, 502);
    if (sample.count < Math.max(80, Math.ceil(challenge.expected_count * .55))) throw invalid(`有效数字不足：${sample.count}/${challenge.expected_count}`, 502);
    sample.state = truncated ? "truncated" : "complete";
    diagnostic.update({ stage: 'completed' });
  } catch (error) {
    if (error.readmit) throw error;
    sample.state = signal?.aborted ? "cancelled" : "failed";
    sample.error = signal?.aborted ? "采样已取消，已收到的回答保留" : redact(error);
    sample.failureKind = signal?.aborted ? 'cancelled' : !sent ? error.usageStorage ? 'usage_storage' : 'target_unavailable' : [401, 403].includes(error.upstreamStatus) ? 'auth' : error.upstreamStatus === 429 ? 'rate' : [408, 504].includes(error.upstreamStatus) ? 'timeout' : 'gateway';
    if (error.upstreamStatus) Object.assign(sample, { upstreamStatus: error.upstreamStatus, retryAfterMs: error.retryAfterMs, requestId: error.requestId });
  } finally {
    onGenerationEnd?.();
    own.abort(); await response?.body?.cancel().catch(() => {});
    if (!direct && !signal?.aborted) {
      try { Object.assign(sample.provenance, await gateway.route(session, signal, binding)); sample.provenance.verified ||= Boolean(sample.provenance.model || sample.provenance.provider); }
      catch (error) { sample.provenance.routeError = redact(error); }
    }
    sample.provenance.mismatch = Boolean((sample.provenance.model && sample.provenance.model !== config.model) || (sample.provenance.provider && sample.provenance.provider !== config.model.split("/")[0]));
    sample.routing = routingEvidence(binding?.account || account, sample.provenance, sample.provenance.verified ? 'magpie-route' : null);
    sample.provenance.mismatch ||= sample.routing.verification === 'mismatch';
    if (sample.usage && sample.usage.total_tokens == null) {
      const total = tokenUsage(sample).total;
      if (total !== null) sample.usage.total_tokens = total;
    }
    sample.elapsed_ms = Date.now() - started; notify();
  }
  return sample;
}
