import { tokenUsage, boundedUsage } from "./usage.mjs";
import { createHash } from "node:crypto";
import { failureInfo } from "./diagnostics.mjs";
import { conditionProfile } from "./comparison.mjs";
import { publicClientSelection } from './request-plan.mjs';
import { htmlTags } from './preview.mjs';
export { PREVIEW_POLICY, previewDocument } from './preview.mjs';

export const SAVED_SUMMARY = Symbol("saved run summary");
const optionalCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function extractHTML(text) {
  if (typeof text !== "string") return "";
  const fenced = [...text.matchAll(/```(?:html)?\s*\n([\s\S]*?)```/gi)].map((m) => m[1]);
  for (const candidate of [...fenced, text]) {
    let root = -1, doctype = -1, templates = 0;
    for (const tag of htmlTags(candidate)) {
      if (tag.name === "template") { templates = Math.max(0, templates + (tag.closing ? -1 : 1)); continue; }
      if (templates) continue;
      if (tag.name === "!doctype" && root < 0) doctype = tag.start;
      if (tag.name !== "html") continue;
      if (!tag.closing && root < 0) root = doctype < 0 ? tag.start : doctype;
      if (tag.closing && root >= 0) return candidate.slice(root, tag.end).trim();
    }
  }
  return "";
}

export function classifyResult(content, finishReason) {
  const html = extractHTML(content);
  if (["length", "max_tokens"].includes(finishReason)) return { status: "truncated", html, error: "输出达到 Token 上限；本次结果不自动预览" };
  if (finishReason !== "stop") return { status: "error", html, error: `请求未正常结束：${finishReason || "缺少结束标志"}` };
  if (!html) return { status: "invalid", html: "", error: "回复未包含完整 HTML 文档；原始输出已保留" };
  return { status: "completed", html, error: "" };
}

export function publicFields(run) {
  const { manualOperation, clientSelection, ...fields } = run;
  if (clientSelection !== undefined) fields.clientSelection = publicClientSelection(run);
  return fields;
}

export function summary(run) {
  if (run[SAVED_SUMMARY]) {
    const saved = run[SAVED_SUMMARY];
    return { ...saved, ...(saved.usage === undefined ? {} : { usage: boundedUsage(saved.usage) }) };
  }
  const usage = run.usage === undefined ? {} : { usage: boundedUsage(run.usage) };
  const question = run.kind === "fingerprint" ? Array.isArray(run.challenges) && run.challenges.length === 3 && run.challenges.every(challenge => typeof challenge?.prompt === "string" && Number.isSafeInteger(challenge.expected_count))
    ? JSON.stringify(run.challenges.map(challenge => [challenge.prompt, challenge.expected_count])) : null : typeof run.prompt === "string" && run.prompt.trim() ? run.prompt : null;
  const questionHash = question ? createHash("sha256").update(question).digest("hex") : run.kind === "fingerprint" ? null : run.promptHash;
  const insights = { diagnostic: failureInfo(run), conditions: conditionProfile({ ...run, conditions: undefined, questionHash }) };
  if (run.kind === "fingerprint") {
    const { samples = [], challenges, analysis, content, reasoning, html, payload, previewKey, ...meta } = publicFields(run);
    const reasoningChars = samples.reduce((sum, sample) => sum + optionalCount(sample.reasoningChars), 0);
    return { ...meta, ...usage, ...insights, tokens: tokenUsage(run), hasHTML: false, contentChars: samples.reduce((sum, sample) => sum + (sample.raw_text?.length || 0), 0), reasoningChars: Number.isSafeInteger(reasoningChars) ? reasoningChars : null,
      fingerprint: { samples: samples.map(sample => ({ state: sample.state, count: sample.count, expectedCount: sample.expected_count,
        ...(sample.progress ? { progress: sample.progress, startedAt: sample.startedAt, finishedAt: sample.finishedAt, elapsedMs: sample.elapsed_ms } : {}), ...(sample.progressWarning ? { progressWarning: sample.progressWarning } : {}) })),
        completed: samples.filter(sample => !["queued", "waiting", "streaming"].includes(sample.state)).length,
        valid: samples.filter(sample => ["complete", "truncated"].includes(sample.state)).length,
        prediction: analysis?.results?.[0]?.display_name || analysis?.results?.[0]?.model || "", family: analysis?.family_prediction_name || "", decision: analysis?.decision || "",
        probability: analysis?.probability ?? null, verified: samples.length > 0 && samples.every(sample => sample.provenance?.verified),
        mismatch: samples.some(sample => sample.provenance?.mismatch) } };
  }
  const { content, reasoning, html, payload, previewKey, samples, ...meta } = publicFields(run);
  return { ...meta, ...usage, ...insights, tokens: tokenUsage(run), hasHTML: Boolean(html), contentChars: content?.length || 0, reasoningChars: reasoning?.length || 0 };
}
