import { randomUUID } from "node:crypto";
import { buildRequest, parseNumbers } from "../vendor/lmfpd-sdk/index.js";
import { boundedBytes, parseSSE, invalid, upstreamFailure, requestIdOf, finishCode, messageText, messageFinish, responseEvent, responseFailure, responseRefused, responsePartInfo, responsePartBudget } from "./gateway.mjs";
import { routingEvidence } from './targets.mjs';
import { mergeUsage, tokenUsage } from "./usage.mjs";
import { chatChoice, isModelEvent } from "./progress.mjs";
import { buildGeminiRequest, geminiDecoder } from './gemini.mjs';
import { requestObserver } from './diagnostics.mjs';
import { MESSAGES_ZERO_MAX_TOKENS } from './test-parameters.mjs';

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

export async function sampleFingerprint(gateway, config, challenge, { signal, onUpdate = () => {}, onProgress = () => {}, beforeFetch, onFetch, onDispatch, onGenerationEnd, monoNow = () => performance.now() } = {}) {
  const own = new AbortController(), combined = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
  const session = randomUUID(), started = monoNow();
  const elapsed = () => Math.max(0, Math.floor(monoNow() - started));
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
  const eventMeta = body => {
    meta(body);
    if (config.api === 'responses') meta(body?.response);
    if (config.api === 'messages' && body?.type === 'message_start') meta(body.message);
    if (decodeGemini) {
      const gemini = decodeGemini(body);
      if (gemini) meta(gemini);
      return gemini;
    }
  };
  const think = value => {
    if (typeof value !== "string") return;
    reasoningBytes += Buffer.byteLength(value);
    if (bytes + reasoningBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    sample.reasoningChars += value.length;
  };
  let incremental = true, pendingDigits = '';
  const accept = (value, final = false) => {
    if (typeof value !== "string") return;
    incremental = false;
    pendingDigits = '';
    if (Buffer.byteLength(value) + reasoningBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    sample.raw_text = value;
    const numbers = parseNumbers(final ? value : value.replace(/[+\-\u2212]?(?:\d+\.?\d*|\.\d+)(?:[eE][+\-]?\d*)?$/, "")); sample.count = numbers.length; sample.text = value;
    prefixReady = !config.strict && numbers.length >= challenge.expected_count;
    truncated = prefixReady && numbers.length > challenge.expected_count;
    if (prefixReady) {
      sample.count = challenge.expected_count; sample.text = numbers.slice(0, challenge.expected_count).join(", ");
    }
  };
  const acceptDelta = value => {
    if (!value) return;
    if (!incremental || /[^\d,，、;；\s]/u.test(value)) return accept(sample.raw_text + value);
    sample.raw_text += value;
    if (prefixReady) return;
    sample.text = sample.raw_text;
    let boundary = value.length;
    while (boundary && value[boundary - 1] >= '0' && value[boundary - 1] <= '9') boundary--;
    if (!boundary) { pendingDigits += value; return; }
    sample.count += parseNumbers(pendingDigits + value.slice(0, boundary)).length;
    pendingDigits = value.slice(boundary);
    if (!config.strict && sample.count >= challenge.expected_count) {
      const numbers = parseNumbers(sample.raw_text.slice(0, sample.raw_text.length - pendingDigits.length));
      prefixReady = true;
      sample.count = challenge.expected_count;
      sample.text = numbers.slice(0, challenge.expected_count).join(', ');
    }
  };
  const append = value => {
    if (typeof value !== "string") return;
    bytes += Buffer.byteLength(value); if (bytes + reasoningBytes > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    acceptDelta(value);
  };
  const responseTextParts = new Map(), reservePart = responsePartBudget((info, before, text) => {
    const difference = Buffer.byteLength(text) - Buffer.byteLength(before);
    if (bytes + reasoningBytes + difference > 4 * 1024 * 1024) throw semanticFailure("指纹采样输出超过 4 MiB，已停止");
    if (info.family === 'text') bytes += difference;
    else { reasoningBytes += difference; sample.reasoningChars += text.length - before.length; }
  });
  const rememberResponseText = (info, part) => {
    if (!part) return;
    const previous = responseTextParts.get(part.key);
    responseTextParts.set(part.key, { output: previous?.output ?? info.output, part: previous?.part ?? info.part, text: part.text });
  };
  const collectedResponseText = () => [...responseTextParts.values()].sort((a, b) => a.output - b.output || a.part - b.part).map(value => value.text).join("");
  const responsePart = (body, value, done = false) => {
    const info = responsePartInfo(body, "text"), part = reservePart(info, value, !done);
    if (!part) return;
    rememberResponseText(info, part);
    // A done snapshot replaces only its own part; other output and content
    // indices remain present and repeated snapshots cannot duplicate numbers.
    if (!done && responseTextParts.size === 1) acceptDelta(value);
    else accept(collectedResponseText(), done);
  };
  const responseText = (body, correctionsOnly = false) => {
    const textOrder = [], output = Array.isArray(body?.output) ? body.output : [];
    reservePart.beginTerminal(new Set(output.flatMap(item => typeof item?.id === 'string' && item.id ? [item.id] : [])), correctionsOnly);
    for (const [index, item] of output.entries()) {
      for (const [family, values] of item?.type === "message" ? [["text", item.content]] : item?.type === "reasoning" ? [["summary", item.summary], ["raw", item.content]] : []) {
        for (const [part, value] of (Array.isArray(values) ? values : []).entries()) {
          if (family === "text" && value?.type !== "output_text") continue;
          const info = responsePartInfo({ output_index: index, content_index: part, summary_index: part, item_id: item.id }, family);
          const reserved = reservePart(info, value?.text);
          if (family === 'text' && reserved) { rememberResponseText(info, reserved); textOrder.push(reserved.text); }
        }
      }
    }
    // Partial terminal lists from compatibility adapters retain every part
    // already received. A complete terminal list supplies the final order.
    return textOrder.length === responseTextParts.size ? textOrder.join('') : collectedResponseText();
  };
  const event = (body, eventName) => {
    const modelEvent = isModelEvent(body, config.api);
    if (modelEvent) diagnostic.update({ stage: 'model_event', modelEventReceived: true });
    const gemini = eventMeta(body);
    if (body?.error || body?.type === "error") throw semanticFailure(body.error?.message || body.message || "采样接口返回错误");
    const previousText = sample.raw_text, previousReasoning = sample.reasoningChars;
    if (gemini) {
      sample.finishReason = gemini.finishReason || sample.finishReason;
      if (gemini.finishReason === 'content_filter') throw semanticFailure('模型拒绝了采样请求');
      if (gemini.finishReason === 'unknown') throw semanticFailure('Gemini 采样未正常结束');
      think(gemini.reasoning);
      append(gemini.content);
    }
    if (config.api === "chat_completions") {
      const choice = chatChoice(body);
      if (choice?.delta?.refusal) throw semanticFailure("模型拒绝了采样请求");
      think(choice?.delta?.reasoning_content || choice?.delta?.reasoning);
      sample.finishReason = finishCode(choice?.finish_reason) || sample.finishReason;
      append(messageText(choice?.delta?.content));
    } else if (config.api === "messages") {
      if (body.type === "content_block_start" && body.content_block?.type === "text") append(body.content_block.text);
      if (body.type === "content_block_start" && body.content_block?.type === "thinking") think(body.content_block.thinking);
      if (body.type === "content_block_delta" && body.delta?.type === "text_delta") append(body.delta.text);
      if (body.delta?.type === "thinking_delta") think(body.delta.thinking);
      if (body.type === "message_delta") sample.finishReason = messageFinish(body.delta?.stop_reason) || sample.finishReason;
      if (body.type === "message_stop") terminal = true;
    } else if (config.api === 'responses') {
      const response = body.response ?? body;
      if (['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled'].includes(body.type)) sample.finishReason = finishCode(response?.status) || sample.finishReason;
      const failure = responseFailure(body, eventName);
      if (failure) throw semanticFailure(failure);
      if (responseRefused(body)) throw semanticFailure("模型拒绝了采样请求");
      if (["response.reasoning_text.delta", "response.reasoning_summary_text.delta", "response.reasoning_text.done", "response.reasoning_summary_text.done"].includes(body.type)) {
        const done = body.type.endsWith(".done");
        reservePart(responsePartInfo(body, body.type.includes("summary") ? "summary" : "raw"), done ? body.text : body.delta, !done);
      }
      if (body.type === "response.output_text.delta") responsePart(body, body.delta);
      if (body.type === "response.output_text.done") responsePart(body, body.text, true);
      if (body.type === "response.completed") {
        terminal = true; sample.finishReason = "completed";
        accept(responseText(response), true);
      }
      if (body.type === "response.incomplete") {
        if (prefixReady) accept(responseText(response, true), true);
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
    if ((beforeFetch || onFetch) && account.mode === 'pinned') {
      binding = await gateway.resolveAccount(config.model, account, config.clientSelection?.route);
      combined.throwIfAborted();
    }
    const built = buildFingerprintRequest(config, challenge, gateway.url + '/v1');
    await beforeFetch?.(); combined.throwIfAborted();
    const startTicket = await onFetch?.(); combined.throwIfAborted();
    binding = await gateway.resolveAccount(config.model, account, config.clientSelection?.route);
    combined.throwIfAborted();
    const headers = { ...built.headers, ...gateway.headers, "x-magpie-session": session };
    delete headers["x-api-key"]; delete headers.Authorization;
    if (config.api === 'gemini') {
      delete headers.authorization;
      headers['x-goog-api-key'] = gateway.headers.authorization.replace(/^Bearer\s+/i, '');
    }
    if (config.api === "messages") headers["x-api-key"] = gateway.headers.authorization.replace(/^Bearer\s+/i, "");
    if (binding.header) headers["x-magpie-account"] = binding.header;
    const dispatch = () => { onDispatch?.(startTicket); sent = true; };
    if (!direct) dispatch();
    diagnostic.update({ stage: 'request' });
    response = direct ? await gateway.sendDirect(config.model, binding.account, config.api, config.clientSelection.effective, built.body, combined, dispatch, config.clientSelection.binding, { session, headers: built.headers })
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
          if (sample.first_byte_ms === null) { sample.first_byte_ms = elapsed(); sample.state = "streaming"; notify(); }
        }, combined)) {
          if (frame.event === "error") {
            let failure; try { failure = JSON.parse(frame.data); } catch { /* The event name already establishes an explicit failure. */ }
            eventMeta(failure);
            throw semanticFailure(failure?.error?.message || failure?.message || "采样接口返回错误");
          }
          if (frame.data.trim() === "[DONE]") { terminal = true; break; }
          let body; try { body = JSON.parse(frame.data); } catch { throw invalid("采样流包含无效 JSON", 502); }
          event(config.api === 'responses' ? responseEvent(body, frame.event) : body, frame.event);
          if (terminal) break;
          if (!prefixReady && grace) { clearTimeout(grace); grace = null; }
          if (prefixReady && !grace) grace = setTimeout(() => { stoppedEarly = true; own.abort(); }, 1500);
        }
      } catch (error) { if (!prefixReady || signal?.aborted || error.sampleSemanticFailure || error.responsePartLimit || error.responsePartIdentity || error.responseOutputLimit) throw error; stoppedEarly = true; }
      finally { clearTimeout(grace); }
      // Magpie sometimes omits [DONE] after an explicit stop.
      if (["stop", "end_turn", "completed"].includes(sample.finishReason)) terminal = true;
    } else if (decodeGemini) {
      const body = JSON.parse((await boundedBytes(response, 4 * 1024 * 1024, diagnostic.bytes, combined)).toString('utf8'));
      sample.first_byte_ms = elapsed();
      for (const frame of Array.isArray(body) ? body : [body]) event(frame);
      terminal = sample.finishReason === 'stop';
    } else {
      const body = JSON.parse((await boundedBytes(response, 4 * 1024 * 1024, diagnostic.bytes, combined)).toString("utf8")); meta(body);
      sample.first_byte_ms = elapsed();
      if (body.error) throw invalid(redact(body.error.message || "采样失败"), 502);
      let value = "";
      if (config.api === "responses") {
        const failure = responseFailure(body);
        if (failure) throw semanticFailure(failure);
        if (responseRefused(body)) throw semanticFailure("模型拒绝了采样请求");
        value = responseText(body); sample.finishReason = finishCode(body.status);
      }
      else if (config.api === "messages") {
        value = messageText(body.content); sample.finishReason = messageFinish(body.stop_reason);
        for (const item of Array.isArray(body.content) ? body.content : []) if (item?.type === "thinking") think(item.thinking);
      }
      else { const choice = chatChoice(body), message = choice?.message;
        if (typeof message?.refusal === "string" && message.refusal) {
          if (isModelEvent(body, config.api, false)) { diagnostic.update({ stage: 'model_event', modelEventReceived: true }); onProgress({ modelEvent: true }); }
          throw invalid("模型拒绝了采样请求", 502);
        }
        value = messageText(message?.content); sample.finishReason = finishCode(choice?.finish_reason); think(message?.reasoning_content || message?.reasoning);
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
    sample.elapsed_ms = elapsed(); notify();
  }
  return sample;
}
