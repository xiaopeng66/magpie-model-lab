import { geminiCandidate } from './progress.mjs';

const invalid = message => Object.assign(Error(message), { status: 400 });
const blocked = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'MODEL_ARMOR', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION']);

export function geminiEndpoint(baseUrl, model, gateway = false) {
  const url = new URL(baseUrl);
  const segments = (gateway ? model : model.replace(/^models\//, '')).split('/');
  if (segments.some(segment => !segment.trim() || segment === '.' || segment === '..')) throw invalid('Gemini 模型 ID 路径无效');
  const id = segments.map(encodeURIComponent).join('/');
  let base = url.pathname.replace(/\/+$/, '');
  if (gateway) base = base.replace(/\/v1$/, '') + '/v1beta';
  const full = /^(.*)\/models\/(.+):(?:streamGenerateContent|generateContent)$/.exec(base);
  if (full && decodeURIComponent(full[2]) !== segments.join('/')) throw invalid('Gemini 接口地址与所选模型不一致');
  const root = full ? full[1] : base.replace(/\/models$/, '');
  url.pathname = `${root || '/v1beta'}/models/${id}:streamGenerateContent`;
  url.searchParams.set('alt', 'sse');
  return url.href;
}

export function buildGeminiRequest(baseUrl, model, prompt, { maxTokens, effort = '', serviceTier = 'default' }) {
  const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }] };
  const generationConfig = maxTokens > 0 ? { maxOutputTokens: maxTokens } : {};
  const level = effort.trim().toLowerCase();
  if (level && level !== 'default') {
    if (level === 'none') generationConfig.thinkingConfig = { thinkingBudget: 0 };
    else if (/^(-1|\d+)$/.test(level) && Number(level) <= 2147483647) generationConfig.thinkingConfig = { thinkingBudget: Number(level) };
    else if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(level)) generationConfig.thinkingConfig = { thinkingLevel: level.toUpperCase() };
    else throw invalid('Gemini 思考档位无效，请选择支持的档位或数字预算');
  }
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  if (!['default', 'fast', 'flex'].includes(serviceTier)) throw invalid('Gemini 仅支持默认、Fast 和 Flex 服务档位');
  // Gemini's REST schema uses the camelCase field name. The OpenAI-compatible
  // protocols use `service_tier`, but that spelling is not a Gemini field.
  if (serviceTier !== 'default') body.serviceTier = serviceTier === 'fast' ? 'priority' : 'flex';
  return { api: 'gemini', model, url: geminiEndpoint(baseUrl, model, true), headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body };
}

const token = count => Number.isSafeInteger(count) && count >= 0;
export function geminiDecoder() {
  let candidates, thoughts;
  return frame => {
    const candidate = geminiCandidate(frame);
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    let content = '', reasoning = '';
    for (const part of parts) if (typeof part?.text === 'string') {
      if (part.thought === true) reasoning += part.text;
      else content += part.text;
    }
    const block = frame.promptFeedback?.blockReason;
    const finish = candidate?.finishReason;
    const finishReason = block && block !== 'BLOCK_REASON_UNSPECIFIED' || blocked.has(finish) ? 'content_filter'
      : finish === 'STOP' ? 'stop' : finish === 'MAX_TOKENS' ? 'length' : !finish || finish === 'FINISH_REASON_UNSPECIFIED' ? '' : 'unknown';
    const counts = frame.usageMetadata;
    const usage = {};
    if (counts) {
      if (token(counts.promptTokenCount)) usage.input_tokens = counts.promptTokenCount;
      if (token(counts.cachedContentTokenCount)) usage.input_tokens_details = { cached_tokens: counts.cachedContentTokenCount };
      if (token(counts.totalTokenCount)) usage.total_tokens = counts.totalTokenCount;
      if (token(counts.candidatesTokenCount)) candidates = counts.candidatesTokenCount;
      if (token(counts.thoughtsTokenCount)) thoughts = usage.reasoning_tokens = counts.thoughtsTokenCount;
      if (candidates != null && token(candidates + (thoughts ?? 0))) usage.output_tokens = candidates + (thoughts ?? 0);
    }
    return { content, reasoning, finishReason, usage: Object.keys(usage).length ? usage : null, model: frame.modelVersion, id: frame.responseId };
  };
}
