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

test("manual interface choice and uncapped Messages fallback are recorded and retained on retest", async t => {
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
  const fallback = upstream.seen.requests.at(-1);
  assert.equal(fallback.path, "/v1/chat/completions");
  assert.equal(Object.hasOwn(fallback.payload, "max_tokens"), false);
  assert.equal(runner.get(uncapped.id).api, "chat_completions");
  assert.equal(runner.get(uncapped.id).requestedApi, "auto");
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
