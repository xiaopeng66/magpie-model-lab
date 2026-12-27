import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { RunStore } from "../lib/store.mjs";
import { Runner } from "../lib/runner.mjs";
import { startTestServer as startServer, fakeGateway, temporary, waitFor, FIXTURE_HTML } from "./helpers.mjs";
import { Scheduler } from "../lib/scheduler.mjs";
import { historyBatches } from '../lib/history-groups.mjs';
import { uiHarness } from "./ui-harness.mjs";

test('daily sorting resolves each account once and keeps time, target and retry order', () => {
  let reads = 0;
  const scheduled = (account, hour, minute = '00') => ({
    id: `${account}-${hour}-${minute}`, model: 'fixture/same', source: 'automatic',
    scheduledAt: `2026-12-25T${hour}:00:00Z`, createdAt: `2026-12-25T${hour}:${minute}:00Z`,
    get accountTarget() { reads++; return { mode: 'pinned', id: account }; }
  });
  const runs = [scheduled('second', '09'), scheduled('first', '10'), scheduled('first', '09'), scheduled('second', '10'), scheduled('first', '10', '01')];
  const groups = historyBatches(runs, 'UTC');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].targetIds.length, 2);
  assert.deepEqual(groups[0].runs.map(run => run.id), ['second-10-00', 'first-10-01', 'first-10-00', 'second-09-00', 'first-09-00']);
  assert.equal(reads, runs.length);
});

test('daily cancellation refreshes changed membership without stopping an unseen model', async () => {
  const createdAt = new Date().toISOString();
  const records = ['one', 'two'].map((name, i) => ({ id: randomUUID(), model: `fixture/${name}`, source: 'automatic',
    kind: 'candy', status: i ? 'queued' : 'running', scheduledAt: createdAt, createdAt }));
  const calls = [];
  const ui = await uiHarness({ search: '?view=history', request: async (path, options) => {
    if (path === 'api/events') return new Response(new ReadableStream());
    if (path === 'api/bootstrap') return Response.json({ models: [], runs: records.slice(0, 1), defaultPrompt: 'animate', batchCancel: true, candyAvailable: true });
    if (path === 'api/runs') return Response.json({ runs: records });
    if (path === 'api/batches/cancel') {
      calls.push(JSON.parse(options.body).runIds);
      if (calls.length === 1) return Response.json({ error: '每日批次已变化' }, { status: 409 });
      return Response.json({ runs: records.map(run => ({ ...run, status: 'cancelled' })) });
    }
    return Response.json({});
  } });
  const row = await waitFor(() => ui.descendants(ui.elements.get('history-list')).find(item => item.className === 'history-row'));
  await row.fire('click');
  const cancel = ui.elements.get('history-cancel');
  cancel.focus();
  await cancel.fire('click');
  assert.deepEqual(calls, [[records[0].id]]);
  assert.match(ui.elements.get('notice').textContent, /未取消.*已刷新/);
  assert.ok(ui.document.activeElement === cancel, 'The changed daily membership still represents the selected history group');
  await cancel.fire('click');
  assert.deepEqual(new Set(calls[1]), new Set(records.map(run => run.id)));
  assert.equal(ui.elements.get('notice').hidden, true);
  assert.ok(ui.document.activeElement === ui.elements.get('history-preview-scroll'));
});

test('a delayed daily refresh cannot transfer a cancellation notice or focus to an unrelated selection', async () => {
  const createdAt = '2026-12-24T12:00:00Z';
  const records = ['one', 'two', 'three'].map((name, index) => ({ id: randomUUID(), model: `fixture/${name}`, source: 'automatic',
    kind: 'candy', status: 'running', scheduledAt: index === 1 ? '2026-12-24T11:00:00Z' : createdAt, createdAt }));
  const refresh = Promise.withResolvers(); let refreshing = false;
  const ui = await uiHarness({ search: '?view=history', request: async (path, options) => {
    if (path === 'api/events') return new Response(new ReadableStream());
    if (path === 'api/bootstrap') return Response.json({ models: [], runs: records.slice(0, 2), defaultPrompt: 'test', batchCancel: true, candyAvailable: true });
    if (path === 'api/runs') { refreshing = true; return refresh.promise; }
    if (path === 'api/batches/cancel') {
      if (JSON.parse(options.body).runIds.includes(records[0].id)) return Response.json({ error: '每日批次已变化' }, { status: 409 });
      return Response.json({ runs: [{ ...records[1], status: 'cancelled' }] });
    }
    return Response.json({});
  } });
  const row = name => ui.descendants(ui.elements.get('history-list')).find(item => item.className === 'history-row' && item.title.includes(name));
  await (await waitFor(() => row('fixture/one'))).fire('click');
  const cancel = ui.elements.get('history-cancel'); cancel.focus();
  const pending = cancel.fire('click'); await waitFor(() => refreshing);
  await row('fixture/two').fire('click');
  const scroll = ui.elements.get('history-preview-scroll'); scroll.focus();
  refresh.resolve(Response.json({ runs: records })); await pending;
  assert.ok(ui.document.activeElement === scroll);
  await cancel.fire('click');
  assert.match(ui.elements.get('notice').textContent, /未取消.*已刷新/);
  await row('fixture/one').fire('click');
  assert.equal(cancel.hidden, false);
});

test("daily history cancels running and queued models together even with a delayed first reply", async t => {
  let scheduler;
  t.mock.method(Scheduler.prototype, "start", function () { scheduler = this; });
  const dir = await temporary(t), upstream = await fakeGateway(t, ({ res }) => {
    res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders();
  });
  const service = await startServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url, bankSource: dir });
  t.after(() => service.close());
  const token = (await (await fetch(service.url)).text()).match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const due = new Date((scheduler.lastMinute + 1) * 60000), favorites = scheduler.favorites;
  await favorites.settings({ enabled: true, concurrency: 1 });
  for (const modelId of ["fixture/one", "fixture/two"]) {
    const favorite = await favorites.save({ modelId });
    await favorites.savePlan({ favoriteIds: [favorite.id], kinds: ["candy"], enabled: true, mode: "times",
      timeZone: "UTC", days: [due.getUTCDay()], times: [due.toISOString().slice(11, 16)] });
  }
  await scheduler.tick(due);
  await waitFor(() => upstream.seen.requests.length === 1);
  const ui = await uiHarness({ search: "?view=history", token, request: async (path, options) => {
    if (path === "api/events") return new Response(new ReadableStream());
    const response = await fetch(service.url + path, options);
    if (path === "api/bootstrap") {
      const boot = await response.json();
      boot.runs.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
      return Response.json(boot);
    }
    if (path.startsWith("api/runs/") && path.endsWith("/cancel")) await waitFor(() => upstream.seen.requests.length > 1);
    return response;
  } });
  const row = await waitFor(() => ui.descendants(ui.elements.get("history-list")).find(item => item.className === "history-row"));
  await row.fire("click");
  await ui.elements.get("history-cancel").fire("click");
  assert.equal(upstream.seen.requests.length, 1, "Stopping the current model must not start the queued model");
  assert.deepEqual(favorites.runner.list().map(run => run.status), ["cancelled", "cancelled"]);
  assert.equal(favorites.runner.usage.summary().knownRequests, 1);
  assert.ok(favorites.state.plans.every(plan => plan.enabled));
});

test("automatic history export and deletion require exactly the displayed daily group", async t => {
  const dir = await temporary(t), store = new RunStore(dir); await store.init();
  const now = new Date(), date = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const [year, month, day] = date.split("-").map(Number);
  const roundId = randomUUID();
  async function record(model, hour, extra = {}) {
    return store.save({ id: randomUUID(), roundId, model: `fixture/${model}`, kind: "candy", source: "automatic", status: "completed",
      createdAt: now.toISOString(), scheduledAt: new Date(year, month - 1, day, hour).toISOString(),
      content: "最终答案：21", candy: { verdict: "match", answer: 21 }, ...extra });
  }
  const selected = [await record("one", 9), await record("one", 11), await record("two", 9), await record("two", 11)];
  const outside = [await record("three", 9), await record("one", 10, { kind: "pelican", html: FIXTURE_HTML }),
    await record("one", 11, { scheduledAt: new Date(year, month - 1, day - 1, 11).toISOString() }),
    await record("one", 9, { source: "manual", roundId: randomUUID() })];
  const upstream = await fakeGateway(t), service = await startServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url });
  t.after(() => service.close());
  const token = (await (await fetch(service.url)).text()).match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const headers = { "x-pelican-token": token, "content-type": "application/json", origin: "null" };
  const post = (path, body) => fetch(service.url + path, { method: "POST", headers, body: JSON.stringify(body) });
  const runIds = selected.map(run => run.id), cleanup = "api/runs/cleanup", exportPath = "api/batches/export";
  const exported = await post(exportPath, { runIds: [...runIds].reverse() });
  assert.equal(exported.status, 200);
  const body = await exported.json();
  assert.equal(body.date, date);
  assert.deepEqual(new Set(body.runs.map(run => run.id)), new Set(runIds));
  assert.ok(body.runs.every(run => !Object.hasOwn(run, "previewKey")));
  for (const stale of [runIds.slice(0, -1), [...runIds.slice(0, -1), outside[0].id]]) {
    assert.equal((await post("api/batches/cancel", { runIds: stale })).status, 409);
    assert.equal((await post(cleanup, { mode: "daily", runIds: stale })).status, 409);
  }
  const largeGroup = [...runIds, ...Array.from({ length: 72 * 24 }, () => randomUUID())];
  assert.equal((await post('api/batches/cancel', { runIds: largeGroup })).status, 409, 'Large daily groups must reach the membership check');
  assert.equal((await post(cleanup, { mode: 'daily', runIds: largeGroup })).status, 409, 'Large daily cleanup requests must reach the membership check');
  assert.equal((await post(exportPath, { runIds: largeGroup })).status, 409, 'Large daily export requests must reach the membership check');
  assert.equal((await post('api/batches/save', { runIds: largeGroup })).status, 409, 'Large daily save requests must reach the membership check');
  assert.equal((await post(exportPath, { oversized: 'x'.repeat(1024 * 1024) })).status, 413, 'Daily group request bodies stay capped at 1 MiB');
  const fullDay = Array.from({ length: 840 * 24 }, () => randomUUID());
  const snapshot = { mode: 'daily', runIds: fullDay, expectedProtectedIds: fullDay.slice(0, 7000) };
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) > 1024 * 1024);
  assert.equal((await post(cleanup, snapshot)).status, 409, 'Protection metadata must fit alongside the full daily group');
  const expectedProtectedIds = [...runIds, ...fullDay, ...Array.from({ length: 7000 }, () => randomUUID())];
  assert.equal((await post(cleanup, { mode: 'all', expectedProtectedIds })).status, 409, 'Large protection snapshots still block a stale all request');
  assert.equal((await post('api/batches/cancel', snapshot)).status, 413);
  assert.equal((await post(exportPath, snapshot)).status, 413);
  assert.equal((await post('api/batches/save', snapshot)).status, 413);
  assert.equal((await post(cleanup, { mode: 'all', oversized: 'x'.repeat(2 * 1024 * 1024) })).status, 413);
  const deleted = await post(cleanup, { mode: "daily", runIds });
  assert.equal(deleted.status, 200);
  assert.deepEqual(new Set((await deleted.json()).removed), new Set(runIds));
  assert.equal((await post(exportPath, { runIds })).status, 409);
  const remaining = await (await fetch(service.url + "api/runs", { headers })).json();
  assert.deepEqual(new Set(remaining.runs.map(run => run.id)), new Set(outside.map(run => run.id)));
  const restored = new RunStore(dir); await restored.init();
  assert.deepEqual(new Set(restored.records.keys()), new Set(outside.map(run => run.id)));
  assert.equal(upstream.seen.requests.length, 0);
});

test("daily cleanup is blocked while any run in the group is still active", async t => {
  const store = new RunStore(await temporary(t)); await store.init();
  const at = new Date().toISOString(), base = { source: "automatic", kind: "candy", createdAt: at, scheduledAt: at };
  const done = await store.save({ ...base, id: randomUUID(), model: "fixture/one", status: "completed" });
  const busy = await store.save({ ...base, id: randomUUID(), model: "fixture/two", status: "running" });
  const runner = new Runner({ store, gateway: {} }); t.after(() => runner.close());
  await assert.rejects(runner.cleanup({ mode: "daily", runIds: [done.id, busy.id] }), error => error.status === 409);
  assert.equal((await store.get(done.id)).status, "completed");
  assert.equal((await store.get(busy.id)).status, "running");
});
