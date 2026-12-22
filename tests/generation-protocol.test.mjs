import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Gateway } from "../lib/gateway.mjs";
import { Runner } from "../lib/runner.mjs";
import { RunStore } from "../lib/store.mjs";
import { temporary, waitFor, FIXTURE_HTML } from "./helpers.mjs";
import { fingerprintGateway } from "./fingerprint-helpers.mjs";

async function setup(t, options = {}) {
  const upstream = await fingerprintGateway(t, { ...options, handler: options.handler || (({ req, payload, complete }) => {
    const prompt = payload.messages?.[0]?.content || payload.input?.[0]?.content || "";
    complete(prompt.includes("不放回") ? "先分析规则。\n最终答案：21" : FIXTURE_HTML);
  }) });
  const dir = await temporary(t), store = new RunStore(dir); await store.init();
  const runner = new Runner({ store, gateway: new Gateway({ url: upstream.url }) }); t.after(() => runner.close());
  return { upstream, store, runner };
}

test("pelican and candy automatically use the model's native Responses, Chat or Messages endpoint", async t => {
  const { upstream, store, runner } = await setup(t);
  for (const kind of ["pelican", "candy"]) {
    const models = ["responses", "chat", "messages"].map(id => ({ id: `fixture/${id}` }));
    const runs = await runner.submit({ kind, api: "auto", models, maxTokens: 4096, concurrency: 3, ...(kind === "pelican" ? { prompt: "animate" } : {}) });
    await waitFor(() => runs.every(run => !["queued", "running"].includes(runner.get(run.id).status)));
    assert.deepEqual(runs.map(run => runner.get(run.id).status), ["completed", "completed", "completed"]);
    assert.deepEqual(runs.map(run => runner.get(run.id).api), ["responses", "chat_completions", "messages"]);
    assert.ok(runs.every(run => runner.get(run.id).requestedApi === "auto"));
    for (const id of ["responses", "chat", "messages"]) {
      const call = upstream.seen.requests.find(request => {
        const prompt = request.payload.messages?.[0]?.content || request.payload.input?.[0]?.content || "";
        return request.payload.model === `fixture/${id}` && prompt.includes(kind === "candy" ? "不放回" : "animate");
      });
      assert.ok(call, `request for ${kind}/${id} was recorded`);
      assert.equal(call.path, id === "responses" ? "/v1/responses" : id === "messages" ? "/v1/messages" : "/v1/chat/completions");
      assert.equal(call.payload[id === "responses" ? "max_output_tokens" : "max_tokens"], 4096);
      if (id === "messages") { assert.equal(call.headers["x-api-key"], "magpie"); assert.equal(call.headers["anthropic-version"], "2023-06-01"); }
      else assert.match(call.headers.authorization, /^Bearer /);
    }
    for (const run of runs) {
      const stored = await store.get(run.id);
      assert.equal(stored.api, run.api);
      assert.equal(stored.status, "completed");
      if (kind === "pelican") assert.equal(stored.html, FIXTURE_HTML);
      else assert.equal(stored.candy.verdict, "match");
    }
  }
});

test("manual interface choice and default Messages cap are recorded and retained on retest", async t => {
  const { upstream, runner } = await setup(t);
  const [chosen] = await runner.submit({ kind: "pelican", api: "responses", prompt: "animate", models: [{ id: "fixture/messages" }] });
  await waitFor(() => !["queued", "running"].includes(runner.get(chosen.id).status));
  assert.equal(runner.get(chosen.id).api, "responses");
  assert.equal(runner.get(chosen.id).requestedApi, "responses");
  assert.equal(upstream.seen.requests[0].path, "/v1/responses");

  const operationId = randomUUID();
  await runner.retest({ operationId, runIds: [chosen.id] });
  await waitFor(() => upstream.seen.requests.length === 2 && runner.list().filter(run => run.retest?.operationId === operationId && !["queued", "running"].includes(run.status)).length === 1);
  assert.equal(upstream.seen.requests[1].path, "/v1/responses");
  assert.equal(runner.list().find(run => run.retest?.operationId === operationId).requestedApi, "responses");

  const [uncapped] = await runner.submit({ kind: "candy", api: "auto", maxTokens: 0, models: [{ id: "fixture/messages" }] });
  await waitFor(() => !["queued", "running"].includes(runner.get(uncapped.id).status));
  const defaulted = upstream.seen.requests.at(-1);
  assert.equal(defaulted.path, "/v1/messages");
  assert.equal(defaulted.payload.max_tokens, 64000);
  assert.equal(runner.get(uncapped.id).api, "messages");
  assert.equal(runner.get(uncapped.id).requestedApi, "auto");
  const messagesRetestId = randomUUID();
  await runner.retest({ operationId: messagesRetestId, runIds: [uncapped.id] });
  await waitFor(() => runner.list().some(run => run.retest?.operationId === messagesRetestId && !["queued", "running"].includes(run.status)));
  const retried = runner.list().find(run => run.retest?.operationId === messagesRetestId);
  assert.equal(retried.status, "completed");
  assert.equal(retried.api, "messages");
  assert.equal(retried.maxTokens, 0);
  assert.equal(retried.apiSelection.defaultMaxTokens, 64000);
  assert.equal(upstream.seen.requests.at(-1).payload.max_tokens, 64000);
});

test("automatic interface selection is retained for historical retests", async t => {
  const { upstream, runner } = await setup(t);
  const [source] = await runner.submit({ kind: "pelican", api: "auto", prompt: "animate", models: [{ id: "fixture/responses" }] });
  await waitFor(() => !["queued", "running"].includes(runner.get(source.id).status));
  assert.equal(runner.get(source.id).api, "responses");
  assert.equal(runner.get(source.id).requestedApi, "auto");
  assert.equal(upstream.seen.requests[0].path, "/v1/responses");

  const operationId = randomUUID();
  await runner.retest({ operationId, runIds: [source.id] });
  await waitFor(() => upstream.seen.requests.length === 2 && runner.list().some(run => run.retest?.operationId === operationId && !["queued", "running"].includes(run.status)));
  const retest = runner.list().find(run => run.retest?.operationId === operationId);
  assert.equal(upstream.seen.requests[1].path, "/v1/responses");
  assert.equal(retest.api, "responses");
  assert.equal(retest.requestedApi, "auto");
});

test("JSON replies and Responses output-limit truncation preserve the returned text", async t => {
  const { upstream, runner } = await setup(t, { handler: ({ payload, complete }) => {
    const answer = payload.messages?.[0]?.content || payload.input?.[0]?.content || "";
    complete(answer.includes("不放回") ? "推理中\n最终答案：21" : FIXTURE_HTML, "length", true);
  } });
  const models = ["responses", "chat", "messages"].map(id => ({ id: `fixture/${id}` }));
  const runs = await runner.submit({ kind: "pelican", api: "auto", prompt: "animate", models, maxTokens: 64 });
  await waitFor(() => runs.every(run => !["queued", "running"].includes(runner.get(run.id).status)));
  assert.deepEqual(runs.map(run => runner.get(run.id).status), ["truncated", "truncated", "truncated"]);
  assert.ok(runs.every(run => runner.get(run.id).content === FIXTURE_HTML));
  assert.deepEqual(upstream.seen.requests.map(request => request.path).sort(), ["/v1/chat/completions", "/v1/messages", "/v1/responses"]);
  assert.equal(upstream.seen.requests.find(request => request.path === "/v1/responses").payload.max_output_tokens, 64);
});

test("non-streaming Responses and Messages replies preserve their reasoning text", async t => {
  const { runner } = await setup(t, { handler: ({ req, res }) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/v1/responses") res.end(JSON.stringify({ status: "completed", usage: { input_tokens: 10, output_tokens: 20 }, output: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "Responses reasoning" }] },
      { type: "message", content: [{ type: "output_text", text: FIXTURE_HTML }] },
    ] }));
    else res.end(JSON.stringify({ type: "message", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 20 }, content: [
      { type: "thinking", thinking: "Messages reasoning" }, { type: "text", text: FIXTURE_HTML },
    ] }));
  } });
  const runs = await runner.submit({ kind: "pelican", api: "auto", prompt: "animate", models: [
    { id: "fixture/responses" }, { id: "fixture/messages" },
  ] });
  await waitFor(() => runs.every(run => !["queued", "running"].includes(runner.get(run.id).status)));
  assert.deepEqual(runs.map(run => runner.get(run.id).status), ["completed", "completed"]);
  assert.deepEqual(runs.map(run => runner.get(run.id).reasoning), ["Responses reasoning", "Messages reasoning"]);
});

test("Responses failed terminal events preserve the provider error instead of reporting a dropped stream", async t => {
  const { upstream } = await setup(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: "response.created", response: { id: "r-failed", status: "in_progress" } });
    chunk({ type: "response.failed", response: { id: "r-failed", status: "failed", error: {
      code: "invalid_request", message: "Strait API: Invalid request (HTTP 400, invalid_request)",
    } } });
    res.end();
  } });
  const gateway = new Gateway({ url: upstream.url });
  const payload = {
    model: "fixture/responses", api: "responses", url: upstream.url + "/v1/responses", headers: {},
    body: { model: "fixture/responses", input: "Reply OK", stream: true, max_output_tokens: 32 },
  };

  await assert.rejects(gateway.generate(payload), /Invalid request \(HTTP 400, invalid_request\)/);
});

test("Responses done events preserve text and reasoning when deltas are omitted", async t => {
  const { upstream, runner } = await setup(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: "response.output_text.done", text: FIXTURE_HTML });
    chunk({ type: "response.reasoning_summary_text.done", text: "Completed reasoning" });
    chunk({ type: "response.completed", response: { id: "r-done", status: "completed", output: [] } });
    res.end();
  } });
  const [run] = await runner.submit({ kind: "pelican", api: "responses", prompt: "animate", models: [{ id: "fixture/responses" }] });
  await waitFor(() => !["queued", "running"].includes(runner.get(run.id).status));
  assert.equal(upstream.seen.requests[0].path, "/v1/responses");
  assert.equal(runner.get(run.id).content, FIXTURE_HTML);
  assert.equal(runner.get(run.id).reasoning, "Completed reasoning");
});

test("Responses corrections replace only the revised answer and reasoning in live updates and saved grades", async t => {
  const { runner, store } = await setup(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: "response.output_text.delta", item_id: "answer", output_index: 3, delta: "最终答案：20" });
    chunk({ type: "response.reasoning_text.delta", item_id: "thought", delta: "old" });
    chunk({ type: "response.reasoning_summary_text.delta", item_id: "thought", delta: "summary" });
    chunk({ type: "response.reasoning_text.done", item_id: "thought", text: "new" });
    chunk({ type: "response.completed", response: { status: "completed", output: [
      { id: "answer", type: "message", content: [{ type: "output_text", text: "最终答案：21" }] },
    ] } });
    res.end();
  } });
  const live = { content: "", reasoning: "" };
  runner.subscribe(event => {
    if (event.type !== "delta") return;
    for (const field of Object.keys(live)) live[field] = event.replace?.[field] ?? live[field] + (event[field] || "");
  });
  const [run] = await runner.submit({ kind: "candy", models: [{ id: "fixture/responses" }] });
  await waitFor(() => !["queued", "running"].includes(runner.get(run.id).status));
  const saved = await store.get(run.id);
  assert.deepEqual(live, { content: "最终答案：21", reasoning: "newsummary" });
  assert.equal(saved.content, live.content);
  assert.equal(saved.reasoning, live.reasoning);
  assert.equal(saved.candy.verdict, "match");
});

for (const stableId of [true, false]) test(`Responses terminal suffix ${stableId ? "corrects a stable answer before grading" : "preserves a legacy answer without item IDs"}`, async t => {
  const id = stableId ? "answer" : undefined, final = "最终答案：21";
  const streamed = `${stableId ? "最终答案：20" : "先分析规则。"}\n${final}`;
  const { runner, store } = await setup(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: "response.output_text.delta", item_id: id, output_index: 3, delta: streamed });
    chunk({ type: "response.output_text.done", item_id: id, output_index: 3, text: final });
    chunk({ type: "response.completed", response: { status: "completed", output: [
      { id, type: "message", content: [{ type: "output_text", text: final }] },
    ] } });
    res.end();
  } });
  let live = "";
  runner.subscribe(event => { if (event.type === "delta") live = event.replace?.content ?? live + (event.content || ""); });
  const [run] = await runner.submit({ kind: "candy", models: [{ id: "fixture/responses" }] });
  await waitFor(() => !["queued", "running"].includes(runner.get(run.id).status));
  const saved = await store.get(run.id);
  assert.equal(saved.candy.verdict, "match");
  assert.equal(saved.content, stableId ? final : streamed);
  assert.equal(live, saved.content);
});

test("Responses done and terminal events do not append already streamed text again", async t => {
  const { runner } = await setup(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: FIXTURE_HTML });
    chunk({ type: "response.output_text.done", output_index: 0, content_index: 0, text: FIXTURE_HTML });
    chunk({ type: "response.reasoning_summary_text.delta", output_index: 1, summary_index: 0, delta: "Completed reasoning" });
    chunk({ type: "response.reasoning_summary_text.done", output_index: 1, summary_index: 0, text: "Completed reasoning" });
    chunk({ type: "response.completed", response: { id: "r-done-duplicate", status: "completed", output: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "Completed reasoning" }] },
      { type: "message", content: [{ type: "output_text", text: FIXTURE_HTML }] },
    ] } });
    res.end();
  } });
  const [run] = await runner.submit({ kind: "pelican", api: "responses", prompt: "animate", models: [{ id: "fixture/responses" }] });
  await waitFor(() => !["queued", "running"].includes(runner.get(run.id).status));
  assert.equal(runner.get(run.id).content, FIXTURE_HTML);
  assert.equal(runner.get(run.id).reasoning, "Completed reasoning");
});

test("Responses terminal output appends a missing suffix after a partial stream", async t => {
  const partial = FIXTURE_HTML.slice(0, 48);
  const { runner } = await setup(t, { handler: ({ res, chunk }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: partial });
    chunk({ type: "response.completed", response: { id: "r-partial", status: "completed", output: [
      { type: "message", content: [{ type: "output_text", text: FIXTURE_HTML }] },
    ] } });
    res.end();
  } });
  const [run] = await runner.submit({ kind: "pelican", api: "responses", prompt: "animate", models: [{ id: "fixture/responses" }] });
  await waitFor(() => !["queued", "running"].includes(runner.get(run.id).status));
  assert.equal(runner.get(run.id).content, FIXTURE_HTML);
});
