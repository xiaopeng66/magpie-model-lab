import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Gateway, buildGenerationRequest, safeError } from "../lib/gateway.mjs";
import { sampleFingerprint } from "../lib/fingerprint-sample.mjs";
import { fingerprintGateway, numberReply } from "./fingerprint-helpers.mjs";
import { temporary, waitFor, FIXTURE_HTML } from "./helpers.mjs";
import { Runner } from "../lib/runner.mjs";
import { RunStore } from "../lib/store.mjs";

const model = api => ({ id: `fixture/${api}`, efforts: [] });
async function generationSetup(t, handler) {
  const dir = await temporary(t), configDir = join(dir, "empty-config"); await mkdir(configDir);
  const upstream = await fingerprintGateway(t, { handler });
  const gateway = new Gateway({ url: upstream.url, key: "fixture-gateway-key", configDir });
  const payload = api => buildGenerationRequest(upstream.url + "/v1", model(api), { prompt: "synthetic prompt", maxTokens: 128, api });
  return { dir, configDir, upstream, gateway, payload };
}

test("safeError redacts sensitive JSON keys, encoded keys, nested JSON strings, and remains safe on repetition", () => {
  const credential = "fixture-opaque-secret-91f2";
  const samples = [
    JSON.stringify({ api_key: credential }),
    '{"api\\u005fkey":"' + credential + '"}',
    JSON.stringify({ authorization: credential }),
    JSON.stringify({ access_token: credential }),
    JSON.stringify({ error: { message: JSON.stringify({ ApiKey: credential }) } }),
  ];
  for (const sample of samples) {
    const once = safeError(sample), twice = safeError(once);
    assert.equal(once.includes(credential), false);
    assert.equal(twice.includes(credential), false);
  }
  assert.ok(safeError("ordinary provider explanation").includes("ordinary provider explanation"));
  assert.ok(safeError("x".repeat(10000)).length <= 600);
  const tooDeep = "[".repeat(12000) + "0" + "]".repeat(12000);
  assert.ok(safeError(tooDeep).length <= 600);
});

test('safeError redacts prefixed credential headers without hiding token usage fields', () => {
  const fields = ['x-api-key', 'x-auth-token', 'x-access-token', 'proxy-authorization', 'cookie', 'provider_api_key'];
  const usage = { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 };
  for (const field of fields) {
    const value = JSON.parse(safeError(JSON.stringify({ [field]: 'synthetic-' + field, usage, prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 })));
    assert.equal(value[field], '[已隐藏凭据]', field);
    assert.deepEqual(value.usage, usage, field);
    assert.equal(value.prompt_tokens, 12, field);
    assert.equal(value.completion_tokens, 34, field);
    assert.equal(value.total_tokens, 46, field);
  }
});

test("JSON embedded in an ordinary error prefix cannot hide credential labels or encoded known keys", () => {
  const credential = "opaque-fixture-credential-401", gateway = new Gateway({ key: credential });
  const encoded = value => JSON.stringify(value).replace(credential, "\\u" + credential.charCodeAt(0).toString(16).padStart(4, "0") + credential.slice(1));
  for (const detail of [
    'Provider failed: {"api\\u005fkey":"' + credential + '"}',
    'Provider failed: ' + JSON.stringify({ authorization: { value: credential } }),
    'Provider failed: ' + JSON.stringify({ access_token: [credential] }),
  ]) assert.equal(safeError(detail).includes(credential), false);
  const decode = value => value.replace(/\\u([0-9a-f]{4})/gi, (_all, code) => String.fromCharCode(parseInt(code, 16)));
  assert.equal(decode(gateway.redact('Provider failed: ' + encoded({ message: credential }))).includes(credential), false);
  assert.equal(decode(gateway.redact(encoded({ message: credential }))).includes(credential), false);
});

test("an encoded quote in a prefixed JSON credential cannot split a value outside redaction", () => {
  const tail = "synthetic-private-tail", detail = 'Provider failed: ' + JSON.stringify({ api_key: 'synthetic-start"' + tail });
  const protectedDetail = safeError(detail);
  assert.equal(protectedDetail.includes(tail), false);
  assert.equal(safeError(protectedDetail).includes(tail), false);
});

test("a JSON credential echoed by an upstream 401 never reaches the displayed or stored run error", async t => {
  const credential = "fixture-opaque-json-credential-82ad", { dir, upstream, gateway } = await generationSetup(t, ({ req, res }) => {
    if (req.url === "/v1/chat/completions") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "invalid_credential", api_key: credential } }));
    }
  });
  const store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway }); t.after(() => runner.close());
  const [created] = await runner.submit({ kind: "candy", models: [{ id: "fixture/chat" }] });
  const failed = await waitFor(() => { const run = runner.get(created.id); return run?.status === "error" ? run : false; });
  const disk = await readFile(join(dir, created.id, "run.json"), "utf8");
  assert.equal(failed.upstreamStatus, 401);
  assert.equal(failed.error.includes(credential), false);
  assert.equal(disk.includes(credential), false);
  assert.match(failed.error, /已隐藏凭据/);
  assert.equal(upstream.seen.requests.length, 1);
});

test("a semantic Chat stop remains successful when the transport omits the optional DONE frame", async t => {
  const { gateway, payload } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ choices: [{ index: 0, delta: { content: FIXTURE_HTML }, finish_reason: "stop" }] });
    res.end();
  });
  const result = await gateway.generate(payload("chat_completions"));
  assert.equal(result.finishReason, "stop");
});

for (const [name, api, frames] of [
  ["Chat transport DONE without finish_reason", "chat_completions", [
    { choices: [{ index: 0, delta: { content: FIXTURE_HTML } }] }, "[DONE]",
  ]],
  ["Responses transport DONE without a terminal response event", "responses", [
    { type: "response.output_text.delta", delta: FIXTURE_HTML }, "[DONE]",
  ]],
  ["Messages message_stop without a stop_reason", "messages", [
    { type: "content_block_delta", delta: { type: "text_delta", text: FIXTURE_HTML } }, { type: "message_stop" },
  ]],
  ["Messages transport DONE without a stop_reason", "messages", [
    { type: "content_block_delta", delta: { type: "text_delta", text: FIXTURE_HTML } }, "[DONE]",
  ]],
]) test(`${name} is retained as failure rather than converted to a successful stop`, async t => {
  const { gateway, payload } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const frame of frames) typeof frame === "string" ? res.write(`data: ${frame}\n\n`) : chunk(frame);
    res.end();
  });
  let received = "";
  await assert.rejects(gateway.generate(payload(api), { onChunk: value => { received += value.content || ""; } }), /缺少|结束状态|未正常/);
  assert.equal(received, FIXTURE_HTML, "Already-received output remains available to the runner's failure path");
});

for (const [name, api, frames, expected] of [
  ["Chat explicit length", "chat_completions", [{ choices: [{ index: 0, delta: { content: FIXTURE_HTML }, finish_reason: "length" }] }], "length"],
  ["Messages explicit end-turn", "messages", [{ type: "message_delta", delta: { stop_reason: "end_turn" } }], "stop"],
  ["Responses explicit completion", "responses", [{ type: "response.completed", response: { status: "completed" } }], "stop"],
]) test(`${name} keeps its explicit semantic finish with or without transport DONE`, async t => {
  for (const includeDone of [false, true]) {
    const { gateway, payload } = await generationSetup(t, ({ res, chunk }) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of frames) chunk(frame);
      if (includeDone) res.write("data: [DONE]\n\n");
      res.end();
    });
    const result = await gateway.generate(payload(api));
    assert.equal(result.finishReason, expected);
  }
});

for (const [name, json, refusal] of [
  ["strict JSON refusal with a complete numeric body", true, true],
  ["strict JSON positive control without refusal", true, false],
  ["strict SSE refusal with a complete numeric body", false, true],
  ["strict SSE positive control without refusal", false, false],
]) test(`${name} applies refusal before accepting the sample`, async t => {
  const upstream = await fingerprintGateway(t, { models: ["chat"], handler: ({ res, chunk }) => {
    const message = { content: numberReply(300), ...(refusal ? { refusal: "Synthetic refusal" } : {}) };
    const body = { choices: [{ index: 0, message, finish_reason: "stop" }] };
    if (json) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }
    else {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk({ choices: [{ index: 0, delta: { ...message }, finish_reason: "stop" }] });
      res.end("data: [DONE]\n\n");
    }
  } });
  const gateway = new Gateway({ url: upstream.url, configDir: (await temporary(t)) });
  const sample = await sampleFingerprint(gateway, { model: "fixture/chat", api: "chat_completions", maxTokens: 4096, strict: true },
    { prompt: "synthetic numbers", expected_count: 300 });
  if (refusal) { assert.equal(sample.state, "failed"); assert.match(sample.error, /拒绝/); }
  else { assert.equal(sample.state, "complete"); assert.equal(sample.count, 300); assert.equal(sample.error, null); }
});

for (const [name, json, refusal] of [
  ["Chat JSON refusal with a complete animation", true, true],
  ["Chat JSON positive control without refusal", true, false],
  ["Chat SSE refusal with a complete animation", false, true],
  ["Chat SSE positive control without refusal", false, false],
]) test(`${name} prevents refusal from being classified as a successful generation`, async t => {
  const { gateway, payload } = await generationSetup(t, ({ res, chunk }) => {
    if (json) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { content: FIXTURE_HTML, ...(refusal ? { refusal: "Synthetic refusal" } : {}) }, finish_reason: "stop" }] }));
    } else {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk({ choices: [{ index: 0, delta: { content: FIXTURE_HTML, ...(refusal ? { refusal: "Synthetic refusal" } : {}) }, finish_reason: "stop" }] });
      res.end("data: [DONE]\n\n");
    }
  });
  if (refusal) await assert.rejects(gateway.generate(payload("chat_completions")), /拒绝/);
  else assert.equal((await gateway.generate(payload("chat_completions"))).finishReason, "stop");
});

test("Responses raw reasoning and summary use independent part namespaces and terminal suffixes", async t => {
  const raw = "raw reasoning", summary = "summary reasoning", rawItem = { id: "rs-fixture", type: "reasoning", status: "completed",
    content: [{ type: "reasoning_text", text: raw }], summary: [{ type: "summary_text", text: summary }] };
  const { gateway, payload } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: "response.reasoning_text.delta", item_id: rawItem.id, output_index: 0, content_index: 0, delta: raw });
    chunk({ type: "response.reasoning_summary_text.delta", item_id: rawItem.id, output_index: 0, summary_index: 0, delta: summary });
    chunk({ type: "response.reasoning_text.done", item_id: rawItem.id, output_index: 0, content_index: 0, text: raw });
    chunk({ type: "response.reasoning_summary_text.done", item_id: rawItem.id, output_index: 0, summary_index: 0, text: summary });
    chunk({ type: "response.completed", response: { status: "completed", output: [rawItem] } });
    res.end();
  });
  let reasoning = "";
  assert.equal((await gateway.generate(payload("responses"), { onChunk: value => { reasoning += value.reasoning || ""; } })).finishReason, "stop");
  assert.equal(reasoning, raw + summary);
});

for (const [family, delta] of [["reasoning_text", "raw prefix"], ["reasoning_summary_text", "summary prefix"]])
  test(`Responses terminal reconciles a partial ${family} independently from the other family`, async t => {
    const raw = family === "reasoning_text" ? delta + " suffix" : "raw complete", summary = family === "reasoning_summary_text" ? delta + " suffix" : "summary complete";
    const indexName = family === "reasoning_text" ? "content_index" : "summary_index";
    const otherFamily = family === "reasoning_text" ? "reasoning_summary_text" : "reasoning_text";
    const otherValue = family === "reasoning_text" ? summary : raw;
    const { gateway, payload } = await generationSetup(t, ({ res, chunk }) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk({ type: `response.${family}.delta`, item_id: "rs-fixture", output_index: 0, [indexName]: 0, delta });
      chunk({ type: `response.${otherFamily}.delta`, item_id: "rs-fixture", output_index: 0, [indexName === "content_index" ? "summary_index" : "content_index"]: 0, delta: otherValue });
      chunk({ type: "response.completed", response: { status: "completed", output: [{ id: "rs-fixture", type: "reasoning", content: [{ type: "reasoning_text", text: raw }], summary: [{ type: "summary_text", text: summary }] }] } });
      res.end();
    });
    let reasoning = "";
    await gateway.generate(payload("responses"), { onChunk: value => { reasoning += value.reasoning || ""; } });
    assert.equal(reasoning, delta + otherValue + " suffix", "Already emitted chunks retain their arrival order; only the missing part suffix is appended");
  });

test("Responses terminal completes raw and summary parts separately without merging one family's missing text into the other", async t => {
  const { gateway, payload } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: "response.reasoning_summary_text.delta", item_id: "rs-fixture", output_index: 0, summary_index: 1, delta: "summary second" });
    chunk({ type: "response.reasoning_text.delta", item_id: "rs-fixture", output_index: 0, content_index: 0, delta: "raw" });
    chunk({ type: "response.completed", response: { status: "completed", output: [{ id: "rs-fixture", type: "reasoning",
      content: [{ type: "reasoning_text", text: "raw suffix" }], summary: [{ type: "summary_text", text: "summary first" }, { type: "summary_text", text: "summary second" }] }] } });
    res.end();
  });
  let reasoning = "";
  await gateway.generate(payload("responses"), { onChunk: value => { reasoning += value.reasoning || ""; } });
  assert.equal(reasoning, "summary secondrawsummary first suffix");
});

for (const field of ["output_index", "content_index", "summary_index"]) test(`Responses ${field} rejects a nonnumeric unbounded identity`, async t => {
  const { gateway, payload } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: field === "summary_index" ? "response.reasoning_summary_text.delta" : "response.output_text.delta", [field]: "x".repeat(65536), delta: "" });
    chunk({ type: "response.completed", response: { status: "completed" } }); res.end();
  });
  await assert.rejects(gateway.generate(payload("responses")), /索引格式无效/);
});

const longPrefix = numberReply(320) + ", ";
for (const [name, api, prefix, failure] of [
  ["Chat refusal", "chat_completions", { choices: [{ index: 0, delta: { content: longPrefix } }] }, { choices: [{ index: 0, delta: { refusal: "Synthetic refusal" } }] }],
  ["Chat content filter", "chat_completions", { choices: [{ index: 0, delta: { content: longPrefix } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] }],
  ["Chat structured error", "chat_completions", { choices: [{ index: 0, delta: { content: longPrefix } }] }, { error: { code: "synthetic", message: "Synthetic error" } }],
  ["Responses refusal", "responses", { type: "response.output_text.delta", delta: longPrefix }, { type: "response.refusal.delta", delta: "Synthetic refusal" }],
  ["Responses content filter", "responses", { type: "response.output_text.delta", delta: longPrefix }, { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" } } }],
  ["Responses structured error", "responses", { type: "response.output_text.delta", delta: longPrefix }, { type: "response.failed", response: { status: "failed", error: { code: "synthetic", message: "Synthetic error" } } }],
  ["Messages refusal", "messages", { type: "content_block_delta", delta: { type: "text_delta", text: longPrefix } }, { type: "message_delta", delta: { stop_reason: "refusal" } }],
  ["Messages structured error", "messages", { type: "content_block_delta", delta: { type: "text_delta", text: longPrefix } }, { type: "error", error: { type: "synthetic", message: "Synthetic error" } }],
]) test(`${name} observed after a sufficient non-strict prefix makes the sample fail`, async t => {
  const { gateway } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" }); chunk(prefix); chunk(failure); res.end();
  });
  const sample = await sampleFingerprint(gateway, { model: `fixture/${api}`, api, maxTokens: 4096, strict: false }, { prompt: "synthetic numbers", expected_count: 300 });
  assert.equal(sample.state, "failed"); assert.equal(sample.count, 300); assert.ok(sample.raw_text.length > 0); assert.ok(sample.error);
});

for (const finish of ["length", "early-end"]) test(`non-strict valid prefixes keep ${finish} as truncated rather than forcing strict completion`, async t => {
  const { gateway } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" }); chunk({ choices: [{ index: 0, delta: { content: longPrefix } }] });
    if (finish === "length") chunk({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] });
    res.end();
  });
  const sample = await sampleFingerprint(gateway, { model: "fixture/chat_completions", api: "chat_completions", maxTokens: 4096, strict: false }, { prompt: "synthetic numbers", expected_count: 300 });
  assert.equal(sample.state, "truncated"); assert.equal(sample.count, 300); assert.equal(sample.error, null);
});

for (const afterPrefix of [false, true]) test(`an SSE error event ${afterPrefix ? "after" : "before"} a sufficient prefix is an explicit sample failure`, async t => {
  const { gateway } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (afterPrefix) chunk({ choices: [{ index: 0, delta: { content: longPrefix } }] });
    res.end('event: error\ndata: {"message":"Synthetic SSE error"}\n\n');
  });
  const sample = await sampleFingerprint(gateway, { model: "fixture/chat_completions", api: "chat_completions", maxTokens: 4096, strict: false }, { prompt: "synthetic numbers", expected_count: 300 });
  assert.equal(sample.state, "failed"); assert.match(sample.error, /Synthetic SSE error/); assert.equal(sample.count, afterPrefix ? 300 : 0);
});

test("a normal SSE message event does not promote an arbitrary message field to an upstream failure", async t => {
  const { gateway } = await generationSetup(t, ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" }); chunk({ choices: [{ index: 0, delta: { content: longPrefix } }] });
    res.write('event: message\ndata: {"message":"Synthetic ordinary metadata"}\n\n'); res.end();
  });
  const sample = await sampleFingerprint(gateway, { model: "fixture/chat_completions", api: "chat_completions", maxTokens: 4096, strict: false }, { prompt: "synthetic numbers", expected_count: 300 });
  assert.equal(sample.state, "truncated"); assert.equal(sample.error, null); assert.equal(sample.count, 300);
});
