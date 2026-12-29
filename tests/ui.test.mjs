import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { confirmClick, uiHarness } from "./ui-harness.mjs";
import { startTestServer as startServer, waitFor, fakeGateway, temporary, FIXTURE_HTML } from "./helpers.mjs";
import { DEFAULT_QUEUE } from "../lib/queue-policy.mjs";

const id = "70158f4b-7844-459d-85dc-3c1cdd0d0164";
const run = { id, batchId: id, model: "fixture/one", modelName: "Fixture", prompt: "test", maxTokens: 1024, effort: "",
  createdAt: "2026-11-12T00:00:00Z", startedAt: "2026-11-12T00:00:00Z", status: "completed", hasHTML: true };
const model = { id: "fixture/one", name: "Fixture", provider: "fixture", providerName: "Fixture Provider", efforts: ["low"], maxOutputTokens: 4096 };
const boot = (runs) => ({ models: [model], runs, defaultPrompt: "test", dataDir: "test-dir", version: "test", batchCleanup: true });
const control = (ui, label) => ui.descendants(ui.elements.get("results"), "button")
  .find((element) => element.attributes["aria-label"] === label || element.textContent === label);
const drawerControl = (ui, label) => ["drawer-content", "drawer-tools"].flatMap(id => ui.descendants(ui.elements.get(id), "button"))
  .find(element => element.getAttribute("aria-label") === label || element.textContent === label);
const historyRows = ui => ui.descendants(ui.elements.get("history-list"), "button").filter(element => element.className === "history-row");
const historyDeletes = ui => ui.descendants(ui.elements.get("history-list"), "button").filter(element => element.className === "history-delete");

async function chooseProvider(ui, id = "fixture") {
  const control = ui.elements.get("provider");
  assert.ok(control, "Model selection needs a provider control");
  await waitFor(() => ui.descendants(control, "option").some((option) => option.value === id));
  control.value = id; await control.fire("change");
}

test("the request API selector has its own flexible row for longer interface labels", async () => {
  const [html, css] = await Promise.all([
    readFile(new URL("../ui/index.html", import.meta.url), "utf8"),
    readFile(new URL("../ui/style.css", import.meta.url), "utf8"),
  ]);
  assert.match(html, /<div id="generation-api-row" class="option-row"><label for="generation-api">请求接口<\/label><select id="generation-api">[\s\S]*?<option value="chat_completions">Chat Completions<\/option>/);
  assert.match(css, /#generation-api-row\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);\s*gap:\s*4px;\s*\}/);
  assert.match(css, /#generation-api-row select\s*\{\s*min-width:\s*0;\s*width:\s*100%;/);
});

test("a manually selected theme survives refresh without dropping the current view", async () => {
  const ui = await uiHarness({ bootstrap: boot([]), search: "?theme=dark&view=history&provider=fixture" });
  await chooseProvider(ui);
  await ui.elements.get("theme").fire("click");
  assert.equal(ui.document.documentElement.dataset.theme, "light");
  const reloaded = await uiHarness({ bootstrap: boot([]), search: ui.location.search });
  await chooseProvider(reloaded);
  assert.equal(reloaded.document.documentElement.dataset.theme, "light");
  assert.equal(reloaded.elements.get("history-tab").getAttribute("aria-selected"), "true");
  assert.equal(new URLSearchParams(reloaded.location.search).get("provider"), "fixture");
});

test("history detail still mounts preview when the SSE ready snapshot arrives during loading", async () => {
  let resolveDetail, requested = false;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => { requested = true; return new Promise((resolve) => { resolveDetail = resolve; }); } });
  await waitFor(() => requested);
  ui.event("hello", { runs: [run] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  resolveDetail({ ...run, html: FIXTURE_HTML, content: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 1, "The current run object must receive the loaded detail");
});

test('manual animation history includes older records without a kind', async context => {
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => run });
  context.after(() => ui.closeStream());
  await waitFor(() => historyRows(ui).length === 1);
  await ui.elements.get('current-history-link').fire('click');
  assert.equal(ui.elements.get('history-filter').value, 'pelican');
  assert.equal(historyRows(ui).length, 1);
});

test('bootstrap history token is sent only on first stream and unchanged hello preserves local rows', async () => {
  const headers = [], streams = [], body = { ...boot([{ ...run, kind: 'candy' }]), historySnapshot: 'snapshot-1' };
  const ui = await uiHarness({ request: async (path, options) => {
    if (path === 'api/bootstrap') return Response.json(body);
    if (path !== 'api/events') throw Error(path);
    headers.push(new Headers(options.headers).get('x-history-snapshot'));
    return new Response(new ReadableStream({ start(controller) { streams.push(controller); } }));
  } });
  const send = value => streams.at(-1).enqueue(new TextEncoder().encode(`event: hello\ndata: ${JSON.stringify(value)}\n\n`));
  await waitFor(() => streams.length === 1);
  assert.deepEqual(headers, ['snapshot-1']);
  const original = historyRows(ui)[0], note = ui.elements.get('candy-note'), writes = note.textWrites;
  send({ unchanged: true }); await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(historyRows(ui)[0] === original); assert.equal(note.textWrites, writes);
  assert.equal(ui.elements.get('connection').title, '已连接 Magpie');
  streams[0].close(); await waitFor(() => ui.elements.get('connection').title === '连接中断');
  for (const timer of [...ui.timers.keys()]) ui.runTimer(timer);
  await waitFor(() => streams.length === 2); assert.deepEqual(headers, ['snapshot-1', null]);
  send({ runs: [] }); await waitFor(() => !historyRows(ui).length);
  streams[1].close();
});

test('a full hello refreshes summaries once and preserves live, new and removed records', async context => {
  const records = Array.from({ length: 80 }, (_, index) => ({ ...run, kind: 'candy', id: `row-${index}`, batchId: `group-${index}`, status: 'running' }));
  const ui = await uiHarness({ bootstrap: boot(records), search: '?view=candy' });
  context.after(() => ui.closeStream()); await waitFor(() => historyRows(ui).length === records.length);
  const note = ui.elements.get('candy-note'), writes = note.textWrites;
  const finished = { ...records[0], status: 'completed', grade: { answer: 21, verdict: 'match' } };
  const member = { ...records[0], id: 'new-member' };
  ui.event('hello', { runs: [finished, member, ...records.slice(2)], annotations: { revision: 1, scopeRunIds: [finished.id], byRunId: {} } });
  await waitFor(() => historyRows(ui).length === records.length - 1);
  assert.ok(note.textWrites - writes <= 3, `redundant writes: ${note.textWrites - writes}`);
  assert.match(note.textContent, /2 份结果/);
  assert.equal(ui.elements.get('candy-results').querySelector('.candy-answer').textContent, '21');
  assert.equal(ui.elements.get('candy-results').querySelectorAll('.candy-card').length, 2);
});

test("late create response does not regress a live generation from running to queued", async () => {
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, create: async (_body, event) => {
    event("run", { run: { ...run, status: "running", hasHTML: false } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { runs: [{ ...run, status: "queued", startedAt: null, hasHTML: false }] };
  } });
  await chooseProvider(ui);
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length === 1);
  const input = ui.descendants(ui.elements.get("model-list"), "input")[0];
  input.checked = true; await input.fire("change");
  await ui.elements.get("generate").fire("click");
  const badges = ui.descendants(ui.elements.get("results"), "span").filter((element) => element.className.includes("badge"));
  assert.equal(badges.length, 1, "Clicking Generate must create a result without a native form submission");
  assert.equal(badges[0].textContent, "生成中");
});

test("Generate button sends the selected model and prompt without a submit event", async () => {
  const requests = [];
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, create: async (body) => {
    requests.push(body);
    return { runs: [{ ...run, status: "queued", startedAt: null, hasHTML: false }] };
  } });
  await chooseProvider(ui);
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length === 1);
  const input = ui.descendants(ui.elements.get("model-list"), "input")[0];
  input.checked = true; await input.fire("change");
  await ui.elements.get("generate").fire("click");
  assert.equal(requests.length, 1, "The sandbox blocks native submission, so a button click must send the request itself");
  assert.deepEqual(requests[0], { prompt: "test", maxTokens: 64000, timeoutMs: 600000, concurrency: 2, api: "auto", models: [{ id: "fixture/one", effort: "" }] });
});

test("pelican and candy restore independent request interface settings when switching modes", async t => {
  const settings = { revision: 0, manual: {
    pelican: { prompt: "test", maxTokens: 64000, timeoutMs: 600000, concurrency: 2, api: "responses" },
    candy: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: "messages" },
    fingerprint: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: "auto", strict: false, serviceTier: "default" },
  }, retention: { days: 7 }, progressNotice: { enabled: true }, presets: [] };
  const ui = await uiHarness({ bootstrap: { ...boot([]), settings, settingsCapabilities: { memory: true }, candyAvailable: true } });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get("generate").disabled);

  await ui.elements.get("candy-tab").fire("click");
  assert.equal(ui.elements.get("generation-api").value, "messages");
  ui.elements.get("generation-api").value = "chat_completions";
  await ui.elements.get("generation-api").fire("change");

  await ui.elements.get("current-tab").fire("click");
  assert.equal(ui.elements.get("generation-api").value, "responses");
  await ui.elements.get("candy-tab").fire("click");
  assert.equal(ui.elements.get("generation-api").value, "chat_completions");

  await ui.elements.get("fingerprint-tab").fire("click");
  assert.equal(ui.elements.get("generation-api-row").hidden, true);
  await ui.elements.get("current-tab").fire("click");
  assert.equal(ui.elements.get("generation-api-row").hidden, false);
  assert.equal(ui.elements.get("generation-api").value, "responses");
});

test("all providers are shown by default and model search still respects a chosen provider", async () => {
  const other = { ...model, id: "other/one", provider: "other", providerName: "Other Provider", name: "Other Fixture" };
  const ui = await uiHarness({ bootstrap: { ...boot([]), models: [model, other] }, detail: () => run });
  const inputs = () => ui.descendants(ui.elements.get("model-list"), "input");
  const provider = ui.elements.get("provider");
  assert.ok(provider, "Model selection needs a provider control");
  await waitFor(() => ui.descendants(provider, "option").some((option) => option.value === "fixture"));
  assert.equal(inputs().length, 2, "The initial list must include every provider");
  assert.equal(ui.elements.get("model-search").disabled, false);
  await chooseProvider(ui);
  assert.equal(inputs().length, 1, "Other providers must stay out of this model list");
  assert.equal(inputs()[0].value, "fixture/one");
  ui.elements.get("model-search").value = "Other";
  await ui.elements.get("model-search").fire("input");
  assert.equal(inputs().length, 0, "Searching cannot leak models from a different provider");
  await chooseProvider(ui, "other");
  assert.equal(inputs().length, 1);
  assert.equal(inputs()[0].value, "other/one");
  provider.value = ""; await provider.fire("change");
  assert.equal(inputs().length, 2);
  assert.equal(ui.elements.get("model-search").disabled, false);
});

test("choosing a provider shows only model names while all providers remain distinguishable", async () => {
  const labelled = { ...model, name: "Coder · v2 · Fixture Provider" };
  const ui = await uiHarness({ bootstrap: { ...boot([]), models: [labelled] }, detail: () => run });
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "strong").length === 1);
  assert.equal(ui.descendants(ui.elements.get("model-list"), "strong")[0].textContent, "Coder · v2");
  assert.equal(ui.descendants(ui.elements.get("model-list"), "small")[0].textContent, "Fixture Provider");
  await chooseProvider(ui);
  assert.equal(ui.descendants(ui.elements.get("model-list"), "strong")[0].textContent, "Coder · v2", "Only the known provider suffix should be removed");
  assert.equal(ui.descendants(ui.elements.get("model-list"), "small").length, 0, "A selected provider must not be repeated as a model-ID subtitle");
  const input = ui.descendants(ui.elements.get("model-list"), "input")[0];
  input.checked = true; await input.fire("change");
  const selected = ui.descendants(ui.elements.get("selected-models")).find((element) => element.className === "selected-name");
  assert.equal(ui.descendants(selected).find(element => element.className === "selected-model-title")?.textContent, "Coder · v2");
  assert.equal(ui.descendants(selected).find(element => element.className === "selected-provider")?.textContent, "Fixture Provider", "The provider needs a separate visible label beside effort selection");
  assert.equal(ui.descendants(ui.elements.get("selected-models"), "select")[0].attributes["aria-label"], "Coder · v2 · Fixture Provider 的思考档位");
  assert.equal(input.value, "fixture/one", "The submitted model identifier must stay intact");
  ui.elements.get("provider").value = ""; await ui.elements.get("provider").fire("change");
  assert.equal(ui.descendants(ui.elements.get("model-list"), "strong")[0].textContent, "Coder · v2");
  assert.equal(ui.descendants(ui.elements.get("model-list"), "small")[0].textContent, "Fixture Provider");
});

test("prompt is collapsed by default and editing it preserves the value when collapsed again", async () => {
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run });
  await waitFor(() => ui.elements.get("prompt").value === "test");
  const editor = ui.elements.get("prompt-editor"), toggle = ui.elements.get("edit-prompt");
  assert.ok(editor && toggle, "Prompt editing needs an explicit collapsed panel");
  assert.equal(editor.hidden, true);
  await toggle.fire("click");
  assert.equal(editor.hidden, false);
  assert.equal(toggle.attributes["aria-expanded"], "true");
  ui.elements.get("prompt").value = "edited prompt";
  await ui.elements.get("prompt").fire("input");
  await toggle.fire("click");
  assert.equal(editor.hidden, true);
  assert.equal(toggle.attributes["aria-expanded"], "false");
  assert.equal(ui.elements.get("prompt").value, "edited prompt");
});

test("restoring the default prompt clears its validation error and allows generation", async () => {
  let sent;
  const ui = await uiHarness({ bootstrap: { models: [model], runs: [], defaultPrompt: "default animation", dataDir: "fixture-dir" }, detail: () => ({}),
    create: async body => { sent = body; return { runs: [{ id, batchId: id, model: model.id, status: "queued", createdAt: "2026-11-13T00:00:00Z" }] }; } });
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0]; pick.checked = true; await pick.fire("change");
  ui.elements.get("prompt").value = ""; await ui.elements.get("generate").fire("click");
  assert.equal(ui.elements.get("prompt").attributes["aria-invalid"], "true");
  await ui.elements.get("reset-prompt").fire("click");
  assert.equal(ui.elements.get("prompt").attributes["aria-invalid"], undefined); assert.equal(ui.elements.get("form-error").hidden, true);
  await ui.elements.get("generate").fire("click"); assert.equal(sent.prompt, "default animation");
});

test("host selects light or dark without mixing incomplete host colors into the local palette", async () => {
  const tokens = { bg: "#141720", card: "#1d222e", fg: "#ecf0fa", muted: "#aab5ca", line: "#374154", accent: "#b5c4ff", "accent-soft": "#2b385b", "accent-fg": "#1b294e", green: "#a0dcc2", red: "#ffb0be", amber: "#f3cb89", font: "ignored" };
  const search = `?theme=dark&tokens=${encodeURIComponent(JSON.stringify(tokens))}`;
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, search });
  const style = ui.document.documentElement.style;
  assert.equal(ui.document.documentElement.dataset.theme, "dark");
  assert.ok(!Object.keys(style).some(key => key.startsWith("--")), "Keep paired surfaces, text and state colors in the tested local palette");
  await ui.elements.get("theme").fire("click");
  assert.equal(ui.document.documentElement.dataset.theme, "light");
  await ui.elements.get("theme").fire("click");
  assert.equal(ui.document.documentElement.dataset.theme, "dark");
});

test("cleanup removes displayed cards and history, and a deleted preview detail cannot reappear", async () => {
  let resolveDetail, requested = false;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => { requested = true; return new Promise((resolve) => { resolveDetail = resolve; }); } });
  await waitFor(() => requested);
  ui.event("removed", { ids: [id] });
  await waitFor(() => ui.elements.get("history-count").textContent === "0 批");
  assert.equal(ui.descendants(ui.elements.get("results"), "article").length, 0);
  resolveDetail({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 0);
  ui.event("hello", { runs: [run] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ui.elements.get("history-count").textContent, "0 批", "A late snapshot cannot restore deleted records");
});

test("cleanup controls send all or a UTC cutoff and update history after the response", async () => {
  const calls = [];
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }), cleanup: async (body) => {
    calls.push(body); return { removed: [id], skippedActive: 0, errors: [] };
  } });
  await waitFor(() => ui.elements.get("history-count").textContent === "1 批");
  const all = ui.elements.get("clear-all"), before = ui.elements.get("clear-before"), time = ui.elements.get("cleanup-before");
  assert.ok(all && before && time, "History needs both cleanup actions");
  await ui.elements.get("manage-history").fire("click");
  assert.match(ui.elements.get("cleanup-hint").textContent, /保留.*受保护记录/);
  const cancelAll = all.fire("click");
  await waitFor(() => ui.elements.get("confirm-dialog").open);
  assert.match(ui.elements.get("confirm-message").textContent, /受保护记录.*保留/);
  await ui.elements.get("confirm-cancel").fire("click"); await cancelAll;
  assert.equal(calls.length, 0);
  assert.equal(ui.elements.get("history-count").textContent, "1 批");
  await (await confirmClick(ui, all)).completion;
  assert.deepEqual(calls[0], { mode: "all" });
  assert.equal(ui.elements.get("history-count").textContent, "0 批");
  time.value = "2026-11-13T08:30";
  const cutoff = before.fire("click");
  await waitFor(() => ui.elements.get("confirm-dialog").open);
  assert.match(ui.elements.get("confirm-message").textContent, /受保护记录.*保留/);
  await ui.elements.get("confirm-accept").fire("click"); await cutoff;
  assert.deepEqual(calls[1], { mode: "before", before: new Date("2026-11-13T08:30").toISOString() });
});

for (const cancel of ["button", "Escape"]) test(`batch deletion confirmation describes its dynamic message and restores focus when canceled with ${cancel}`, async t => {
  const calls = [], ui = await uiHarness({ bootstrap: boot([run]), detail: () => run, cleanup: async body => { calls.push(body); return { removed: [id], skippedActive: 0, errors: [] }; } });
  t.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  const remove = historyDeletes(ui)[0], dialog = ui.elements.get("confirm-dialog"), description = ui.elements.get("confirm-message");
  assert.equal(dialog.tagName, "DIALOG");
  assert.equal(dialog.getAttribute("aria-labelledby"), "confirm-title");
  assert.equal(dialog.getAttribute("aria-describedby"), "confirm-message");
  remove.focus();
  const deleting = remove.fire("click");
  await waitFor(() => dialog.open);
  assert.match(description.textContent, /批次共有 1 份结果/);
  assert.match(description.textContent, /受保护记录.*保留/);
  assert.equal(ui.document.activeElement, ui.elements.get("confirm-cancel"));
  if (cancel === "button") await ui.elements.get("confirm-cancel").fire("click");
  else await dialog.fire("cancel");
  await deleting;
  assert.equal(dialog.open, false);
  assert.equal(ui.document.activeElement, remove);
  assert.deepEqual(calls, []);
});

for (const action of ["delete", "clear-before", "clear-all"]) test(`history action ${action} keeps focus on an enabled control without overriding later navigation`, async context => {
  let release;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => run, cleanup: () => new Promise(resolve => { release = resolve; }) });
  context.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  await ui.elements.get("history-tab").fire("click");
  const manage = ui.elements.get("manage-history");
  await manage.fire("click");
  const opener = action === "delete" ? historyDeletes(ui)[0] : ui.elements.get(action);
  opener.focus();
  const { completion } = await confirmClick(ui, opener);
  await waitFor(() => typeof release === "function");
  assert.ok(opener.disabled);
  assert.ok(ui.document.activeElement === (action === "delete" ? historyRows(ui)[0] : manage), "Disabling the trigger must not lose focus");
  if (action === "clear-before") {
    ui.elements.get("current-tab").focus();
    await ui.elements.get("current-tab").fire("click");
  }
  release({ removed: [id], errors: [] });
  await completion;
  const expected = { delete: "history-scroll", "clear-before": "current-tab", "clear-all": "manage-history" };
  assert.ok(ui.document.activeElement === ui.elements.get(expected[action]), "Only move focus if the focused row disappears");
});

for (const state of ["focused", "confirming", "canceling"]) test(`history action ${state} returns to the list when another page removes the batch`, async context => {
  const calls = [];
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => run, cleanup: body => { calls.push(body); return { removed: [], errors: [] }; } });
  context.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  await ui.elements.get("history-tab").fire("click");
  await ui.elements.get("manage-history").fire("click");
  const trigger = historyDeletes(ui)[0]; trigger.focus();
  const pending = state === "focused" ? null : trigger.fire("click");
  ui.event("removed", { ids: [id] });
  await waitFor(() => historyRows(ui).length === 0);
  if (pending) {
    assert.ok(ui.document.activeElement === ui.elements.get("confirm-cancel"));
    await ui.elements.get(state === "confirming" ? "confirm-accept" : "confirm-cancel").fire("click");
    await pending;
  }
  assert.deepEqual(calls, []);
  assert.ok(ui.document.activeElement === ui.elements.get("history-scroll"));
});

test("filtering for protected records explains the whole batch and confirms deletion beyond the matches", async context => {
  const peer = { ...run, id: "0cb36afe-a3f1-43d8-a8e3-7198126172be" }, calls = [];
  const annotations = { revision: 1, scopeRunIds: [id, peer.id], byRunId: { [id]: { protected: true, revision: 1 } } };
  const ui = await uiHarness({ bootstrap: { ...boot([run, peer]), notesAvailable: true, annotationsAvailable: true, annotations }, detail: value => value === id ? run : peer,
    cleanup: body => { calls.push(body); return { removed: [peer.id], skippedProtected: 1, errors: [] }; } });
  context.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  await ui.elements.get("history-tab").fire("click"); await ui.elements.get("history-tools").fire("click");
  ui.descendants(ui.elements.get("drawer-content"), "select").find(control => control.getAttribute("aria-label") === "保护状态").value = "yes";
  await drawerControl(ui, "应用筛选").fire("click");
  const message = ui.descendants(ui.elements.get("drawer-content")).find(control => control.getAttribute("role") === "status");
  assert.match(message.textContent, /1 条记录符合筛选.*整批/);
  await ui.elements.get("drawer-close").fire("click"); await ui.elements.get("manage-history").fire("click");
  const pending = historyDeletes(ui)[0].fire("click");
  const description = ui.elements.get("confirm-message").textContent;
  assert.match(description, /共有 2 份结果，1 份受保护/);
  assert.match(description, /整批.*不限于筛选结果/);
  await ui.elements.get("confirm-accept").fire("click"); await pending;
  assert.deepEqual(calls, [{ mode: "batch", batchId: id, runIds: [id, peer.id], expectedProtectedIds: [id] }]);
});

for (const [mode, field, value] of [["before", "history-search", "not-present"], ["all", "history-source", "manual"], ["all", "history-filter", "pelican"]]) {
  test(`history ${mode} warns that cleanup covers all history even with ${field} active`, async context => {
    const calls = [], ui = await uiHarness({ bootstrap: { ...boot([run]), notesAvailable: true }, detail: () => run, cleanup: body => calls.push(body) });
    context.after(() => ui.closeStream());
    await waitFor(() => historyDeletes(ui).length === 1);
    await ui.elements.get("history-tab").fire("click"); await ui.elements.get("manage-history").fire("click");
    const control = ui.elements.get(field); control.value = value; await control.fire(field === "history-search" ? "input" : "change");
    ui.elements.get("cleanup-before").value = "2026-11-13 08:30";
    const trigger = ui.elements.get(`clear-${mode}`);
    const pending = trigger.fire("click");
    assert.match(ui.elements.get("confirm-message").textContent, /全部历史.*不限于筛选结果/);
    await ui.elements.get("confirm-cancel").fire("click"); await pending;
    control.value = ""; await control.fire(field === "history-search" ? "input" : "change");
    const unfiltered = trigger.fire("click");
    assert.doesNotMatch(ui.elements.get("confirm-message").textContent, /筛选结果/);
    await ui.elements.get("confirm-cancel").fire("click"); await unfiltered;
    assert.deepEqual(calls, []);
  });
}

test("history delete snapshots protected members and requires new confirmation after protection is removed", async context => {
  const peer = { ...run, id: "0cb36afe-a3f1-43d8-a8e3-7198126172be" }, calls = [];
  const annotations = { revision: 1, scopeRunIds: [id, peer.id], byRunId: { [id]: { protected: true, revision: 1 } } };
  const ui = await uiHarness({ bootstrap: { ...boot([run, peer]), annotationsAvailable: true, annotations }, detail: value => value === peer.id ? peer : run,
    cleanup: body => { calls.push(body); return { removed: [], skippedProtected: 1, errors: [] }; } });
  context.after(() => ui.closeStream());
  const trigger = await waitFor(() => historyDeletes(ui)[0]);
  await ui.elements.get("history-tab").fire("click");
  await ui.elements.get("manage-history").fire("click");
  const pending = trigger.fire("click");
  ui.event("annotation", { runId: id, revision: 2, runRevision: 2, annotation: null });
  await new Promise(resolve => setImmediate(resolve));
  await ui.elements.get("confirm-accept").fire("click"); await pending;
  assert.deepEqual(calls, []);
  assert.match(ui.elements.get("history-status").textContent, /保护.*已变化/);
  ui.event("annotation", { runId: id, revision: 3, runRevision: 3, annotation: { protected: true } });
  await new Promise(resolve => setImmediate(resolve));
  const retry = trigger.fire("click");
  assert.match(ui.elements.get("confirm-message").textContent, /1 份受保护/);
  await ui.elements.get("confirm-accept").fire("click"); await retry;
  assert.deepEqual(calls, [{ mode: "batch", batchId: id, runIds: [id, peer.id], expectedProtectedIds: [id] }]);
});

for (const mode of ["all", "before"]) test(`history ${mode} cleanup snapshots protected records in range before confirmation`, async context => {
  const peer = { ...run, id: "0cb36afe-a3f1-43d8-a8e3-7198126172be", finishedAt: "2026-11-15T00:00:00Z" }, calls = [];
  const annotations = { revision: 1, scopeRunIds: [id, peer.id], byRunId: { [id]: { protected: true, revision: 1 }, [peer.id]: { protected: true, revision: 1 } } };
  const ui = await uiHarness({ bootstrap: { ...boot([run, peer]), annotationsAvailable: true, annotations }, detail: value => value === peer.id ? peer : run,
    cleanup: body => { calls.push(body); return { removed: [], skippedProtected: 2, errors: [] }; } });
  context.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  await ui.elements.get("history-tab").fire("click");
  await ui.elements.get("manage-history").fire("click");
  ui.elements.get("cleanup-before").value = "2026-11-13 08:30";
  const trigger = ui.elements.get(`clear-${mode}`);
  const pending = trigger.fire("click");
  ui.event("annotation", { runId: id, revision: 2, runRevision: 2, annotation: null });
  await new Promise(resolve => setImmediate(resolve));
  await ui.elements.get("confirm-accept").fire("click"); await pending;
  assert.deepEqual(calls, []);
  assert.match(ui.elements.get("cleanup-status").textContent, /保护.*已变化/);
  await (await confirmClick(ui, trigger)).completion;
  assert.deepEqual(calls[0].expectedProtectedIds, mode === "before" ? [] : [peer.id]);
});

for (const inRange of [true, false]) test(`history before cleanup rechecks protection after a running record finishes ${inRange ? 'inside' : 'outside'} the cutoff`, async context => {
  const peer = { ...run, id: "0cb36afe-a3f1-43d8-a8e3-7198126172be" }, calls = [];
  const annotations = { revision: 1, scopeRunIds: [id, peer.id], byRunId: { [id]: { protected: true, revision: 1 } } };
  const ui = await uiHarness({ bootstrap: { ...boot([{ ...run, status: "running", hasHTML: false }, peer]), annotationsAvailable: true, annotations },
    detail: value => value === peer.id ? peer : run, cleanup: body => { calls.push(body); return { removed: [peer.id], errors: [] }; } });
  context.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  await ui.elements.get("history-tab").fire("click");
  await ui.elements.get("manage-history").fire("click");
  ui.elements.get("cleanup-before").value = "2026-11-13 08:30";
  const pending = ui.elements.get("clear-before").fire("click");
  ui.event("run", { run: { ...run, finishedAt: inRange ? "2026-11-12T01:00:00Z" : "2026-11-15T00:00:00Z" } });
  ui.event("annotation", { runId: id, revision: 2, runRevision: 2, annotation: null });
  await new Promise(resolve => setImmediate(resolve));
  await ui.elements.get("confirm-accept").fire("click"); await pending;
  if (inRange) {
    assert.deepEqual(calls, []);
    assert.match(ui.elements.get("cleanup-status").textContent, /保护.*已变化/);
  } else {
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].expectedProtectedIds, [id]);
    assert.match(ui.elements.get("cleanup-status").textContent, /已清除 1 条/);
  }
});

test("history action skips a changed batch and does not mix successful single and bulk cleanup messages", async context => {
  const peer = { ...run, id: "0cb36afe-a3f1-43d8-a8e3-7198126172be" }, calls = [];
  const ui = await uiHarness({ bootstrap: boot([run, peer]), detail: value => value === peer.id ? peer : run, cleanup: body => { calls.push(body); return { removed: [], skippedProtected: 1, errors: [] }; } });
  context.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  await ui.elements.get("history-tab").fire("click");
  await ui.elements.get("manage-history").fire("click");
  const trigger = historyDeletes(ui)[0]; trigger.focus();
  const pending = trigger.fire("click");
  assert.match(ui.elements.get("confirm-message").textContent, /共有 2 份/);
  ui.event("removed", { ids: [peer.id] });
  await waitFor(() => historyDeletes(ui)[0].getAttribute("aria-label").includes("1 份"));
  await ui.elements.get("confirm-accept").fire("click"); await pending;
  const single = ui.elements.get("history-status"), bulk = ui.elements.get("cleanup-status");
  assert.deepEqual(calls, []);
  assert.match(single.textContent, /已变化/);
  await (await confirmClick(ui, trigger)).completion;
  assert.match(single.textContent, /保留 1 份/);
  await (await confirmClick(ui, ui.elements.get("clear-all"))).completion;
  assert.ok(single.hidden); assert.match(bulk.textContent, /保留 1 条/);
  await (await confirmClick(ui, trigger)).completion;
  assert.equal(bulk.textContent, ""); assert.match(single.textContent, /保留 1 份/);
});

test("canceling a request rule deletion keeps the rule and restores focus inside settings", async () => {
  const queue = { ...DEFAULT_QUEUE, providers: { fixture: { concurrency: 2, intervalMs: 0 } } };
  const settings = { revision: 0, queue };
  const writes = [];
  const ui = await uiHarness({ request: async (path, options) => {
    if (path === "api/bootstrap") return Response.json({ ...boot([]), queueAvailable: true, settings, settingsCapabilities: { memory: true, queue: true } });
    if (path === "api/events") return new Response(new ReadableStream());
    if (path === "api/queue/status") return Response.json({ queued: [], cooldowns: [] });
    if (path === "api/settings") return Response.json({ settings });
    if (path === "api/settings/save") { writes.push(JSON.parse(options.body)); return Response.json({ revision: 1, changed: {} }); }
    throw Error(path);
  } });
  await waitFor(() => ui.elements.get("version").textContent === "test");
  await ui.elements.get("local-settings").fire("click");
  await drawerControl(ui, "请求控制").fire("click");
  const remove = drawerControl(ui, "删除规则：供应商 · Fixture Provider"), dialog = ui.elements.get("confirm-dialog");
  for (const method of ["button", "Escape"]) {
    remove.focus();
    const deletion = remove.fire("click");
    await waitFor(() => dialog.open);
    assert.equal(ui.document.activeElement, ui.elements.get("confirm-cancel"));
    if (method === "button") await ui.elements.get("confirm-cancel").fire("click");
    else await dialog.fire("cancel");
    await deletion;
    assert.equal(dialog.open, false);
    assert.ok(ui.document.activeElement === remove, `Expected deletion trigger to regain focus after ${method}`);
    assert.equal(ui.elements.get("favorite-drawer").hidden, false);
    assert.equal(remove.disabled, false);
  }
  assert.deepEqual(writes, []);
});

test("automatic refresh keeps focus by model and control, respects the account drawer and handles removed models", async () => {
  const other = { ...model, id: "fixture/two", name: "Other" };
  let clock = 0, models = [model, other];
  const ui = await uiHarness({ now: () => clock, monotonicNow: () => clock, request: async path => {
    if (path === "api/bootstrap") return Response.json({ ...boot([]), models, accountsAvailable: true });
    if (path === "api/events") return new Response(new ReadableStream());
    if (path === "api/models") return Response.json({ models });
    if (path.startsWith("api/accounts?")) return Response.json({ accounts: [] });
    throw Error(path);
  } });
  await chooseProvider(ui);
  const refresh = ui.elements.get("refresh-models"), list = ui.elements.get("model-list"), selected = ui.elements.get("selected-models");
  const update = async next => {
    models = next; clock += 300000; ui.tickIntervals();
    assert.ok(refresh.disabled); await waitFor(() => !refresh.disabled);
  };
  for (const input of list.querySelectorAll("input")) { input.checked = true; await input.fire("change"); }
  const checkbox = () => list.querySelectorAll("input").find(input => input.value === other.id);
  const account = () => selected.querySelectorAll(".account-target-button")[1];
  for (const target of [checkbox, () => selected.querySelectorAll("select")[1], account, () => selected.querySelectorAll(".icon-button")[1]]) {
    target().focus(); await update([...models].reverse());
    assert.ok(ui.document.activeElement === target()); assert.equal(checkbox().checked, true);
  }
  await account().fire("click");
  const close = ui.elements.get("drawer-close"); close.focus(); await update([other, model]);
  assert.ok(ui.document.activeElement === close); assert.equal(account().getAttribute("aria-expanded"), "true");
  await ui.elements.get("favorite-drawer").fire("keydown", { key: "Escape" });
  assert.ok(ui.document.activeElement === account()); assert.equal(account().getAttribute("aria-expanded"), "false");
  await update([model]);
  assert.ok(ui.document.activeElement === ui.elements.get("model-search"));
  assert.equal(selected.querySelectorAll("select").length, 1);
  list.querySelector("input").focus(); await update([]);
  assert.ok(ui.document.activeElement === refresh && !refresh.disabled);
});

test("adding automatic targets preserves fingerprint settings only in fingerprint mode", async t => {
  let saved;
  const state = { favorites: [], plans: [], enabled: true, concurrency: 3 };
  const ui = await uiHarness({ bootstrap: { ...boot([]), favoritesAvailable: true, fingerprintAvailable: true, candyAvailable: true, accountsAvailable: true, favorites: state }, favorites: async (path, body) => {
    if (path === "api/favorites/save") { saved = body; return { favorite: body }; }
    return state;
  } });
  t.after(() => ui.closeStream());
  await chooseProvider(ui);
  const checkbox = ui.descendants(ui.elements.get("model-list"), "input")[0]; checkbox.checked = true; await checkbox.fire("change");
  await ui.elements.get("fingerprint-tab").fire("click");
  ui.elements.get("fp-api").value = "messages";
  ui.elements.get("fp-tier").value = "fast";
  ui.elements.get("fp-strict").checked = true;
  await ui.elements.get("favorite-selected").fire("click");
  assert.deepEqual(saved.fingerprint, { api: "messages", strict: true, serviceTier: "fast" });
  assert.equal(saved.generationApis, undefined, "Adding a fingerprint target does not write generation API overrides");
  for (const [view, kind] of [["candy", "candy"], ["current", "pelican"]]) {
    await ui.elements.get(`${view}-tab`).fire("click");
    ui.elements.get("generation-api").value = "responses";
    await ui.elements.get("favorite-selected").fire("click");
    assert.equal(saved.fingerprint, undefined);
    assert.deepEqual(saved.generationApis, { [kind]: "responses" });
  }
});

test("bulk cleanup keeps only a bounded set of IDs for late-event protection", async () => {
  const records = Array.from({ length: 300 }, (_, index) => ({ ...run, id: `retained-${index}`, batchId: `retained-${index}`, source: "automatic", hasHTML: false }));
  const ids = records.map(item => item.id);
  const ui = await uiHarness({ bootstrap: boot(records), trackCollections: true, detail: () => ({}), cleanup: async () => ({ removed: ids, skippedActive: 0, skippedProtected: 0, errors: [], annotationErrors: [] }) });
  await waitFor(() => ui.elements.get("history-count").textContent !== "");
  await ui.elements.get("manage-history").fire("click");
  const request = await confirmClick(ui, ui.elements.get("clear-all"));
  await request.completion;
  const tombstones = ui.trackedSets.find(set => set.size === 256 && [...set].every(value => ids.includes(value)));
  assert.ok(tombstones, "Long-lived pages must cap late-event tombstones at 256 run IDs");
});

test("bulk cleanup toggles to Close, preserves its cutoff and restores focus when closed", async () => {
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run });
  await waitFor(() => ui.elements.get("prompt").value === "test");
  const toggle = ui.elements.get("manage-history"), panel = ui.elements.get("cleanup-panel"), input = ui.elements.get("cleanup-before");
  assert.equal(panel.hidden, true); await toggle.fire("click");
  assert.equal(panel.hidden, false); assert.equal(toggle.textContent, "关闭"); assert.equal(toggle.attributes["aria-expanded"], "true");
  input.value = "2026-11-13 08:30"; await toggle.fire("click");
  assert.equal(panel.hidden, true); assert.equal(toggle.textContent, "批量清理"); assert.equal(toggle.attributes["aria-expanded"], "false");
  assert.equal(input.value, "2026-11-13 08:30"); assert.equal(toggle.focused, true);
});

test("folder control uses the fixed storage endpoint, prevents duplicate clicks and allows a failed launch to retry", async () => {
  let attempts = 0, release;
  const ui = await uiHarness({ bootstrap: { ...boot([]), openDataDir: true }, detail: () => run, openStorage: options => {
    assert.equal(options.body, undefined, "Only the server chooses a folder path"); attempts++;
    if (attempts === 1) return new Promise((_, reject) => { release = () => reject(new Error("Fixture launch failure")); });
    return { opened: true };
  } });
  await waitFor(() => ui.elements.get("prompt").value === "test");
  const button = ui.elements.get("open-data-dir"); assert.ok(button, "Saving needs a folder action"); assert.equal(button.disabled, false);
  const opening = button.fire("click"); await waitFor(() => attempts === 1);
  assert.equal(button.disabled, true); await button.fire("click"); assert.equal(attempts, 1);
  release(); await opening; assert.equal(button.disabled, false); assert.equal(ui.elements.get("storage-status").textContent, "Fixture launch failure");
  await button.fire("click"); assert.equal(attempts, 2); assert.equal(ui.elements.get("storage-status").hidden, true);
  assert.equal(ui.elements.get("storage-status").textContent, ""); assert.equal(button.disabled, false);
});

test("an older backend leaves the storage path readable and does not send unsupported folder-open requests", async () => {
  let calls = 0;
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, openStorage: () => { calls++; return {}; } });
  await waitFor(() => ui.elements.get("prompt").value === "test");
  const button = ui.elements.get("open-data-dir"); assert.ok(button); assert.equal(button.disabled, true);
  assert.match(button.title, /重新开启插件/); assert.equal(ui.elements.get("data-dir").textContent, "test-dir");
  assert.equal(ui.elements.get("plugin-location").hidden, true);
  await button.fire("click"); assert.equal(calls, 0);
});

test("plugin diagnostics display the actual load path separately from the storage folder", async t => {
  const pluginDir = "C:/fixture/plugins/node_modules/magpie-pelican-bench";
  const ui = await uiHarness({ bootstrap: { ...boot([]), pluginDir }, detail: () => run });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get("plugin-location").hidden);
  assert.equal(ui.elements.get("plugin-dir").textContent, pluginDir);
  assert.equal(ui.elements.get("data-dir").textContent, "test-dir");
});

test("cleanup rejects nonexistent local calendar dates and prevents overlapping deletion requests", async () => {
  let calls = 0, release;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }), cleanup: body => {
    calls++;
    if (body.before !== new Date("2026-11-13T08:30").toISOString()) return { removed: [], errors: [], skippedActive: 0 };
    return new Promise(resolve => { release = () => resolve({ removed: [], errors: [], skippedActive: 0 }); });
  } });
  await waitFor(() => ui.elements.get("history-count").textContent === "1 批");
  const input = ui.elements.get("cleanup-before"), before = ui.elements.get("clear-before"), all = ui.elements.get("clear-all");
  input.value = "2026-02-31 08:30"; await before.fire("click");
  assert.equal(calls, 0); assert.match(ui.elements.get("cleanup-status").textContent, /有效/); assert.equal(input.attributes["aria-invalid"], "true");
  input.value = "2026-11-13 08:30"; const { completion: clearing } = await confirmClick(ui, before); await waitFor(() => calls === 1);
  assert.equal(before.disabled, true); assert.equal(all.disabled, true);
  await all.fire("click"); await before.fire("click"); assert.equal(calls, 1);
  release(); await clearing; assert.equal(all.disabled, false); assert.equal(before.disabled, false); assert.equal(input.attributes["aria-invalid"], undefined);
});

for (const correction of ["typing", "calendar", "submit"]) test(`cleanup clears stale cutoff validation after ${correction} even if confirmation is canceled`, async context => {
  const calls = [];
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, cleanup: body => calls.push(body) });
  context.after(() => ui.closeStream());
  await waitFor(() => ui.elements.get("prompt").value === "test");
  await ui.elements.get("manage-history").fire("click");
  const input = ui.elements.get("cleanup-before"), before = ui.elements.get("clear-before"), status = ui.elements.get("cleanup-status");
  input.value = "2026-02-30 08:30"; await before.fire("click");
  assert.match(status.textContent, /有效/); assert.equal(input.getAttribute("aria-invalid"), "true");
  if (correction === "calendar") {
    await ui.elements.get("choose-date").fire("click"); await ui.elements.get("calendar-today").fire("click");
  } else {
    input.value = "2026-02-28 08:30";
    if (correction === "typing") await input.fire("input");
  }
  if (correction !== "submit") assert.equal(status.textContent, "");
  const pending = before.fire("click");
  await waitFor(() => ui.elements.get("confirm-dialog").open);
  assert.equal(status.textContent, ""); assert.notEqual(status.dataset.error, "true");
  assert.notEqual(input.getAttribute("aria-invalid"), "true");
  await ui.elements.get("confirm-cancel").fire("click"); await pending;
  assert.equal(status.textContent, ""); assert.deepEqual(calls, []);
});

test("editing a cutoff does not hide the result or failure of a subsequent clear-all operation", async context => {
  let errors = [];
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, cleanup: () => ({ removed: [], errors }) });
  context.after(() => ui.closeStream());
  await waitFor(() => ui.elements.get("prompt").value === "test");
  const input = ui.elements.get("cleanup-before"), status = ui.elements.get("cleanup-status");
  for (const failed of [false, true]) {
    input.value = "2026-02-30 08:30"; await ui.elements.get("clear-before").fire("click");
    errors = failed ? [{ error: "文件正被使用" }] : [];
    await (await confirmClick(ui, ui.elements.get("clear-all"))).completion;
    assert.notEqual(input.getAttribute("aria-invalid"), "true");
    const message = status.textContent;
    assert.match(message, failed ? /文件正被使用/ : /已清除/);
    input.value = "2026-02-28 08:30"; await input.fire("input");
    assert.equal(status.textContent, message); assert.equal(status.dataset.error, String(failed));
  }
});

test("the page calendar aligns selected dates, changes months and retains the chosen local time", async () => {
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run });
  await waitFor(() => ui.elements.get("prompt").value === "test");
  const input = ui.elements.get("cleanup-before"), toggle = ui.elements.get("choose-date"), popup = ui.elements.get("cleanup-calendar");
  assert.ok(toggle && popup, "Use a page-controlled calendar rather than browser popup styling");
  input.value = "2026-11-13 08:30"; await toggle.fire("click");
  assert.equal(popup.hidden, false); assert.equal(toggle.attributes["aria-expanded"], "true");
  const day = ui.descendants(ui.elements.get("calendar-days"), "button").find(button => button.attributes["aria-label"] === "2026年11月13日");
  assert.ok(day); assert.equal(day.attributes["aria-pressed"], "true");
  await ui.elements.get("calendar-next").fire("click"); assert.equal(ui.elements.get("calendar-month").textContent, "2026年12月");
  const selected = ui.descendants(ui.elements.get("calendar-days"), "button").find(button => button.attributes["aria-label"] === "2026年12月15日");
  await selected.fire("click"); assert.equal(input.value, "2026-12-15 08:30"); assert.equal(popup.hidden, true); assert.equal(input.focused, true);
  await toggle.fire("click"); await popup.fire("keydown", { key: "Escape" });
  assert.equal(popup.hidden, true); assert.equal(toggle.attributes["aria-expanded"], "false"); assert.equal(toggle.focused, true);
});

test("history updates retain the existing row, buttons and focus rather than rebuilding the list", async () => {
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const row = historyRows(ui)[0], remove = historyDeletes(ui)[0], list = ui.elements.get("history-list"); remove.focus();
  const replacements = list.replacements;
  ui.event("run", { run: { ...run, usage: { total_tokens: 1234 } } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(historyRows(ui)[0], row); assert.equal(historyDeletes(ui)[0], remove); assert.equal(remove.focused, true);
  assert.equal(list.replacements, replacements, "A metric-only event does not rebuild historical navigation");
  const earlierId = "828715f8-bf8c-4669-a027-66b13e432291";
  ui.event("run", { run: { ...run, id: earlierId, batchId: earlierId, createdAt: "2026-11-11T00:00:00Z" } });
  await waitFor(() => ui.elements.get("history-count").textContent === "2 批");
  assert.equal(historyRows(ui)[0], row); assert.equal(historyDeletes(ui)[0], remove);
});

test("streaming bursts refresh once per animation frame and leave closed details and icons untouched", async () => {
  const pending = { ...run, status: "running", hasHTML: false };
  const ui = await uiHarness({ bootstrap: boot([pending]), detail: () => pending });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "article").length === 1);
  const panel = ui.elements.get("drawer-content"), badge = ui.descendants(ui.elements.get("results"), "span").find(element => element.className === "badge running");
  const toggle = control(ui, "源码与详情"), replay = control(ui, "重播");
  const progress = ui.descendants(ui.elements.get("results")).find(element => element.className === "progress-line");
  const writes = { badge: badge.textWrites, replay: replay.replacements };
  for (let index = 0; index < 100; index++) ui.event("delta", { id, content: "鹈", contentChars: index + 1, reasoningChars: 0 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ui.pendingFrames(), 1, "One render is scheduled for the whole burst");
  assert.equal(badge.textWrites, writes.badge); assert.equal(replay.replacements, writes.replay);
  ui.flushFrames(); assert.equal(ui.pendingFrames(), 0);
  assert.equal(ui.descendants(ui.elements.get("results")).find(element => element.className === "progress-line"), progress, "Refreshing character counts must not restart the progress animation");
  assert.equal(ui.descendants(panel, "pre").length, 0, "Closed details do not copy streaming output into the DOM");
  await toggle.fire("click"); await drawerControl(ui, "原始输出").fire("click");
  assert.equal(ui.descendants(panel, "pre")[0].textContent, "鹈".repeat(100));
});

test("a late active detail cannot regress a completed run and the current terminal detail is loaded", async () => {
  const pending = { ...run, status: "running", hasHTML: false, contentChars: 0 };
  let release, loads = 0; const ui = await uiHarness({ bootstrap: boot([pending]), detail: () => ++loads === 1 ? new Promise(resolve => { release = resolve; }) : ({ ...run, content: FIXTURE_HTML, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "article").length === 1);
  await control(ui, "源码与详情").fire("click");
  await waitFor(() => typeof release === "function");
  ui.event("delta", { id, content: "正文", contentChars: 2, reasoningChars: 0 });
  ui.event("run", { run: { ...run, contentChars: 2 } }); await new Promise(resolve => setTimeout(resolve, 20));
  release({ ...pending, content: "旧", contentChars: 1 }); await new Promise(resolve => setTimeout(resolve, 20));
  const badge = ui.descendants(ui.elements.get("results"), "span").find(element => element.className.includes("badge"));
  assert.equal(badge.textContent, "已完成", "A late active snapshot cannot overwrite a terminal status");
  assert.equal(loads, 2); assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 1);
});

test("an active detail snapshot already containing a queued SSE chunk does not duplicate the original output", async () => {
  const pending = { ...run, status: "running", hasHTML: false, contentChars: 0 };
  let release; const ui = await uiHarness({ bootstrap: boot([pending]), detail: () => new Promise(resolve => { release = resolve; }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "article").length === 1);
  await control(ui, "源码与详情").fire("click"); await drawerControl(ui, "原始输出").fire("click");
  release({ ...pending, contentChars: undefined, content: "鹈鹕" }); await new Promise(resolve => setTimeout(resolve, 20));
  ui.event("delta", { id, content: "鹈鹕", contentChars: 2, reasoningChars: 0 }); await new Promise(resolve => setTimeout(resolve, 20)); ui.flushFrames();
  assert.equal(ui.descendants(ui.elements.get("drawer-content"), "pre")[0].textContent, "鹈鹕");
});

test("a queued detail arriving after generation starts preserves its live running status", async () => {
  const pending = { ...run, status: "queued", startedAt: null, hasHTML: false, contentChars: 0 };
  let release; const ui = await uiHarness({ bootstrap: boot([pending]), detail: () => new Promise(resolve => { release = resolve; }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "article").length === 1);
  await control(ui, "源码与详情").fire("click");
  ui.event("run", { run: { ...pending, status: "running", startedAt: new Date().toISOString() } }); await new Promise(resolve => setTimeout(resolve, 20));
  release({ ...pending, content: "" }); await new Promise(resolve => setTimeout(resolve, 20));
  const badge = ui.descendants(ui.elements.get("results"), "span").find(element => element.className.includes("badge"));
  assert.equal(badge.textContent, "生成中");
  const elapsed = ui.descendants(ui.elements.get("drawer-content"), "span").find(element => element.className === "stat-value");
  assert.match(elapsed.textContent, / s$/, "The late queued detail must also preserve the start time");
});

test("a delayed detail snapshot restores the output prefix while preserving later streaming text", async () => {
  const pending = { ...run, status: "running", hasHTML: false, contentChars: 2 };
  let release; const ui = await uiHarness({ bootstrap: boot([pending]), detail: () => new Promise(resolve => { release = resolve; }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "article").length === 1);
  await control(ui, "源码与详情").fire("click"); await drawerControl(ui, "原始输出").fire("click");
  ui.event("delta", { id, content: "骑车", contentChars: 4, reasoningChars: 0 }); await new Promise(resolve => setTimeout(resolve, 20));
  release({ ...pending, content: "鹈鹕" }); await new Promise(resolve => setTimeout(resolve, 20)); ui.flushFrames();
  assert.equal(ui.descendants(ui.elements.get("drawer-content"), "pre")[0].textContent, "鹈鹕骑车");
});

test("calendar keyboard navigation crosses a month and closing cleanup restores keyboard focus", async () => {
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run });
  await waitFor(() => ui.elements.get("prompt").value === "test");
  const input = ui.elements.get("cleanup-before"), popup = ui.elements.get("cleanup-calendar");
  input.value = "2026-11-30 08:30"; await ui.elements.get("manage-history").fire("click"); await ui.elements.get("choose-date").fire("click");
  const day = ui.descendants(ui.elements.get("calendar-days"), "button").find(button => button.attributes["aria-label"] === "2026年11月30日");
  await day.fire("keydown", { key: "ArrowRight" });
  const next = ui.descendants(ui.elements.get("calendar-days"), "button").find(button => button.attributes["aria-label"] === "2026年12月1日");
  assert.equal(next.focused, true); assert.equal(next.attributes.tabindex, "0");
  await next.fire("click"); assert.equal(input.value, "2026-12-01 08:30");
  await ui.elements.get("choose-date").fire("click"); await ui.elements.get("manage-history").fire("click");
  assert.equal(popup.hidden, true); assert.equal(ui.elements.get("manage-history").focused, true);
});

test("a calendar near the viewport edge stays on screen and closes when the page scrolls", async () => {
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, viewport: { width: 375, height: 360 } });
  await waitFor(() => ui.elements.get("prompt").value === "test");
  const popup = ui.elements.get("cleanup-calendar"); popup.rect = { width: 256, height: 270 };
  ui.elements.get("cleanup-before").rect = { left: 250, bottom: 330, top: 300 };
  await ui.elements.get("choose-date").fire("click");
  assert.equal(popup.style.left, "107px"); assert.equal(popup.style.top, "22px");
  assert.equal(popup.style.maxHeight, "336px");
  ui.dispatch("scroll", {}); assert.equal(popup.hidden, true);
});

test("invalid hidden numeric settings are revealed and focused without sending a generation request", async () => {
  let calls = 0; const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, create: () => { calls++; return { runs: [run] }; } });
  await chooseProvider(ui); const modelInput = ui.descendants(ui.elements.get("model-list"), "input")[0]; modelInput.checked = true; await modelInput.fire("change");
  const maxTokens = ui.elements.get("max-tokens"), concurrency = ui.elements.get("concurrency");
  maxTokens.value = "-1"; await ui.elements.get("generate").fire("click");
  assert.equal(calls, 0); assert.equal(ui.elements.get("advanced-settings").open, true); assert.equal(maxTokens.focused, true); assert.equal(maxTokens.attributes["aria-invalid"], "true");
  maxTokens.value = "32000"; concurrency.value = "1.5"; await ui.elements.get("generate").fire("click");
  assert.equal(calls, 0); assert.equal(concurrency.focused, true); assert.equal(concurrency.attributes["aria-invalid"], "true");
});

test("switching provider keeps model picks and efforts for a comparison request", async () => {
  const other = { ...model, id: "other/one", provider: "other", providerName: "Other Provider" };
  const requests = [];
  const ui = await uiHarness({ bootstrap: { ...boot([]), models: [model, other] }, detail: () => run, create: async (body) => {
    requests.push(body); return { runs: [{ ...run, status: "queued", startedAt: null }] };
  } });
  await chooseProvider(ui);
  let input = ui.descendants(ui.elements.get("model-list"), "input")[0];
  input.checked = true; await input.fire("change");
  const effort = ui.descendants(ui.elements.get("selected-models"), "select")[0];
  effort.value = "low"; await effort.fire("change");
  await chooseProvider(ui, "other");
  input = ui.descendants(ui.elements.get("model-list"), "input")[0];
  input.checked = true; await input.fire("change");
  await ui.elements.get("generate").fire("click");
  assert.deepEqual(requests[0].models, [{ id: "fixture/one", effort: "low" }, { id: "other/one", effort: "" }]);
  const remove = ui.descendants(ui.elements.get("selected-models"), "button").find((button) => button.attributes["aria-label"] === "移除 fixture/one");
  assert.ok(remove, "A pick from another provider must be removable without changing provider again");
  await remove.fire("click");
  assert.equal(ui.descendants(ui.elements.get("selected-models"), "select").length, 1);
});

test("model selection has no four-model ceiling and sends freely chosen generation parameters", async () => {
  const models = Array.from({ length: 9 }, (_, index) => ({ ...model, id: `fixture/model-${index}`, name: `Model ${index}` }));
  let sent;
  const ui = await uiHarness({ bootstrap: { ...boot([]), models }, detail: () => run, create: async (body) => {
    sent = body; return { runs: [{ ...run, status: "queued", hasHTML: false }] };
  } });
  await chooseProvider(ui);
  for (const input of ui.descendants(ui.elements.get("model-list"), "input")) { input.checked = true; await input.fire("change"); }
  assert.equal(ui.descendants(ui.elements.get("selected-models"), "select").length, 9);
  const concurrency = ui.elements.get("concurrency"); assert.ok(concurrency, "The batch needs a concurrency setting");
  concurrency.value = "12"; ui.elements.get("max-tokens").value = "131072";
  await ui.elements.get("generate").fire("click");
  assert.equal(sent.models.length, 9);
  assert.equal(sent.concurrency, 12);
  assert.equal(sent.maxTokens, 131072);
});

test("history has its own tab and historical previews do not replace the current batch", async () => {
  const earlierId = "828715f8-bf8c-4669-a027-66b13e432291";
  const earlier = { ...run, id: earlierId, batchId: earlierId, createdAt: "2026-11-11T00:00:00Z" };
  const ui = await uiHarness({ bootstrap: boot([run, earlier]), detail: async value => ({ ...(value === earlierId ? earlier : run), html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const current = ui.elements.get("current-tab"), history = ui.elements.get("history-tab");
  assert.ok(current && history, "Current and history need separate tabs");
  const frame = ui.descendants(ui.elements.get("results"), "iframe")[0];
  assert.equal(ui.elements.get("current-panel").hidden, false);
  assert.equal(ui.elements.get("history-panel").hidden, true);
  await history.fire("click");
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 0, "Hidden animations release their frame");
  assert.equal(ui.elements.get("current-panel").hidden, true);
  assert.equal(ui.elements.get("history-panel").hidden, false);
  assert.equal(history.attributes["aria-selected"], "true");
  await historyRows(ui)[1].fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("history-results"), "iframe").length === 1);
  assert.equal(ui.descendants(ui.elements.get("history-results"), "article")[0].dataset.runId, earlierId);
  assert.equal(ui.descendants(ui.elements.get("results"), "article")[0].dataset.runId, id);
  await current.fire("click");
  assert.equal(ui.elements.get("current-panel").hidden, false);
  assert.equal(ui.elements.get("history-panel").hidden, true);
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe")[0].src, frame.src, "Returning reloads the same saved preview without generating again");
});

test("tab keyboard navigation disables generation in history until a test tab is chosen", async () => {
  const ui = await uiHarness({ bootstrap: boot([]), detail: () => run, create: async () => ({ runs: [{ ...run, status: "queued", hasHTML: false }] }) });
  await chooseProvider(ui);
  const current = ui.elements.get("current-tab"), history = ui.elements.get("history-tab");
  assert.ok(current && history, "The views must be keyboard operable tabs");
  await current.fire("keydown", { key: "ArrowRight" });
  assert.equal(ui.elements.get("fingerprint-tab").attributes["aria-selected"], "true");
  await ui.elements.get("fingerprint-tab").fire("keydown", { key: "ArrowRight" });
  assert.equal(ui.elements.get("candy-tab").attributes["aria-selected"], "true");
  await ui.elements.get("candy-tab").fire("keydown", { key: "ArrowRight" });
  assert.equal(ui.elements.get("favorites-tab").attributes["aria-selected"], "true");
  await ui.elements.get("favorites-tab").fire("keydown", { key: "ArrowRight" });
  assert.equal(history.attributes["aria-selected"], "true"); assert.equal(history.focused, true);
  await history.fire("keydown", { key: "Home" }); assert.equal(current.attributes["aria-selected"], "true");
  await current.fire("keydown", { key: "End" }); assert.equal(history.attributes["aria-selected"], "true");
  const input = ui.descendants(ui.elements.get("model-list"), "input")[0]; input.checked = true; await input.fire("change");
  await ui.elements.get("generate").fire("click");
  assert.equal(history.attributes["aria-selected"], "true"); assert.equal(ui.elements.get("generate").disabled, true);
  assert.equal(ui.descendants(ui.elements.get("results"), "article").length, 0);
  await history.fire("keydown", { key: "Home" }); await ui.elements.get("generate").fire("click");
  assert.equal(current.attributes["aria-selected"], "true");
  assert.equal(ui.elements.get("current-panel").hidden, false);
  assert.equal(ui.descendants(ui.elements.get("results"), "article")[0].dataset.runId, id);
});

test("history selection stays identified during updates and closes when pressed again", async () => {
  const earlierId = "828715f8-bf8c-4669-a027-66b13e432291";
  const earlier = { ...run, id: earlierId, batchId: earlierId, createdAt: "2026-11-11T00:00:00Z" };
  const ui = await uiHarness({ bootstrap: boot([run, earlier]), detail: async value => ({ ...(value === earlierId ? earlier : run), html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }) });
  await waitFor(() => historyRows(ui).length === 2);
  await historyRows(ui)[1].fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("history-results"), "iframe").length === 1);
  const frame = ui.descendants(ui.elements.get("history-results"), "iframe")[0];
  assert.equal(historyRows(ui)[1].attributes["aria-pressed"], "true", "The selected historical batch must be identified to keyboard and screen-reader users");
  assert.equal(historyRows(ui)[0].attributes["aria-pressed"], "false");
  ui.event("run", { run: { ...run, elapsedMs: 2000 } });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(historyRows(ui)[1].attributes["aria-pressed"], "true", "Live updates must keep the historical selection identified");
  assert.equal(ui.descendants(ui.elements.get("history-results"), "iframe")[0], frame);
  await historyRows(ui)[1].fire("click");
  assert.equal(ui.elements.get("history-detail").hidden, true);
  assert.equal(historyRows(ui)[1].attributes["aria-pressed"], "false");
  await historyRows(ui)[0].fire("click");
  assert.equal(historyRows(ui)[0].attributes["aria-pressed"], "true");
  assert.equal(historyRows(ui)[1].attributes["aria-pressed"], "false");
});

test("each history batch can be deleted while the current preview and other batches remain", async () => {
  const earlierId = "828715f8-bf8c-4669-a027-66b13e432291", secondId = "5aa8298a-5c64-4c90-aa42-dbe23c659b78";
  const earlier = { ...run, id: earlierId, batchId: earlierId, createdAt: "2026-11-11T00:00:00Z" };
  const second = { ...earlier, id: secondId }, calls = [];
  let release;
  const ui = await uiHarness({ bootstrap: boot([run, earlier, second]), detail: async value => ({ ...(value === id ? run : value === earlierId ? earlier : second), html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }), cleanup: async body => {
    calls.push(body); return new Promise(resolve => { release = () => resolve({ removed: [earlierId, secondId], skippedActive: 0, errors: [] }); });
  } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const frame = ui.descendants(ui.elements.get("results"), "iframe")[0];
  assert.equal(historyDeletes(ui).length, 2, "Every batch needs its own delete button");
  const remove = historyDeletes(ui)[1];
  const { completion: deleting } = await confirmClick(ui, remove); await waitFor(() => calls.length === 1);
  await remove.fire("click"); assert.equal(calls.length, 1, "A pending deletion must not be submitted twice");
  assert.deepEqual(calls[0], { mode: "batch", batchId: earlierId, runIds: [earlierId, secondId] });
  release(); await deleting;
  assert.equal(ui.elements.get("history-count").textContent, "1 批");
  assert.equal(historyDeletes(ui).length, 1);
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe")[0], frame);
  ui.event("hello", { runs: [run, earlier, second] });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ui.elements.get("history-count").textContent, "1 批", "A late snapshot cannot revive a deleted batch");
});

test("active history batches keep a disabled delete button until all members finish", async () => {
  const working = { ...run, status: "running", hasHTML: false };
  const ui = await uiHarness({ bootstrap: boot([working]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }) });
  await waitFor(() => ui.elements.get("history-count").textContent === "1 批");
  assert.equal(historyDeletes(ui).length, 1);
  assert.equal(historyDeletes(ui)[0].disabled, true);
  ui.event("run", { run });
  await waitFor(() => historyDeletes(ui)[0]?.disabled === false);
});

for (const entry of ['batch', 'clear-before', 'clear-all']) test(`${entry} explains uncertain file location only for per-record cleanup failures`, async context => {
  let outcome = { removed: [], errors: [{ id, error: '文件正被使用' }], skippedProtected: 1 };
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => run, cleanup: () => outcome, search: '?view=history' });
  context.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  await ui.elements.get('manage-history').fire('click'); ui.elements.get('cleanup-before').value = '2026-11-13T08:30';
  const status = ui.elements.get(entry === 'batch' ? 'history-status' : 'cleanup-status');
  const clean = async () => { await (await confirmClick(ui, entry === 'batch' ? historyDeletes(ui)[0] : ui.elements.get(entry))).completion; };
  await clean();
  assert.match(status.textContent, /已(删除|清除) 0/); assert.match(status.textContent, /1 (份删除|条清理)失败：文件正被使用/);
  assert.match(status.textContent, /保留 1 [份条]受保护记录/);
  assert.match(status.textContent, /可能已移入暂存区.*另存草稿.*重启插件.*可能继续删除/);
  assert.equal(status.dataset.error, 'true'); assert.equal(historyDeletes(ui).length, 1);
  outcome = { removed: [], errors: [], receiptErrors: [{}] }; await clean();
  assert.match(status.textContent, /清理凭据/); assert.doesNotMatch(status.textContent, /暂存区|继续删除/);
  outcome = { removed: [id], errors: [] }; await clean();
  assert.equal(status.dataset.error, 'false'); assert.doesNotMatch(status.textContent, /暂存区|继续删除/);
  assert.equal(historyDeletes(ui).length, 0);
});

test("history discloses incomplete startup cleanup without showing raw diagnostics or disabling deletion", async context => {
  const recovery = { cleanupErrors: [{ error: "private annotation error" }, { error: "private receipt error" }],
    bankCleanupError: "private bank error", deletionCleanupWarning: "private leftover receipt" };
  const ui = await uiHarness({ bootstrap: { ...boot([run]), recovery }, detail: () => run, search: "?view=history" });
  context.after(() => ui.closeStream());
  await waitFor(() => historyDeletes(ui).length === 1);
  const status = ui.elements.get("history-status");
  assert.match(status.textContent, /启动清理有 3 项未完成/);
  assert.match(status.textContent, /部分清理凭据已保留/);
  assert.doesNotMatch(status.textContent, /private/);
  assert.equal(status.dataset.error, "true");
  assert.equal(historyDeletes(ui)[0].disabled, false);
});

test("failed batch deletion keeps its row and exposes a retryable error", async () => {
  let calls = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }), cleanup: async () => {
    if (++calls === 1) throw new Error("disk unavailable");
    return { removed: [id], skippedActive: 0, errors: [] };
  } });
  await waitFor(() => ui.elements.get("history-count").textContent === "1 批");
  assert.equal(historyDeletes(ui).length, 1);
  await (await confirmClick(ui, historyDeletes(ui)[0])).completion;
  assert.equal(ui.elements.get("history-count").textContent, "1 批");
  assert.equal(ui.elements.get("history-status").textContent, "disk unavailable");
  assert.equal(historyDeletes(ui)[0].disabled, false);
  await (await confirmClick(ui, historyDeletes(ui)[0])).completion;
  assert.equal(ui.elements.get("history-count").textContent, "0 批");
  assert.equal(ui.descendants(ui.elements.get("results"), "article").length, 0);
});

test("a service without batch cleanup support shows delete controls without sending unsupported requests", async () => {
  let calls = 0;
  const ui = await uiHarness({ bootstrap: { ...boot([run]), batchCleanup: undefined }, detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }), cleanup: async () => { calls++; throw new Error("unsupported"); } });
  await waitFor(() => ui.elements.get("history-count").textContent === "1 批");
  assert.equal(historyDeletes(ui).length, 1);
  assert.equal(historyDeletes(ui)[0].disabled, true);
  await historyDeletes(ui)[0].fire("click");
  assert.equal(calls, 0);
  assert.match(ui.elements.get("history-status").textContent, /重新开启插件/);
});

test("history groups models into one row per batch and opens the whole batch", async () => {
  const otherId = "5aa8298a-5c64-4c90-aa42-dbe23c659b78", earlierId = "828715f8-bf8c-4669-a027-66b13e432291";
  const second = { ...run, id: otherId, model: "other/one", status: "running" };
  const earlier = { ...run, id: earlierId, batchId: earlierId, createdAt: "2026-11-11T00:00:00Z" };
  const ui = await uiHarness({ bootstrap: boot([run, second, earlier]), detail: async (id) => ({ ...(id === earlierId ? earlier : run), id, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }) });
  await waitFor(() => ui.elements.get("history-count").textContent === "2 批");
  const rows = historyRows(ui);
  assert.equal(rows.length, 2, "Each batch should appear once rather than once per model");
  assert.ok(ui.descendants(rows[0], "span").some(element => element.textContent.endsWith("2 个模型")));
  await rows[1].fire("click");
  assert.equal(ui.descendants(ui.elements.get("history-results"), "article").length, 1);
  await rows[0].fire("click");
  assert.equal(ui.descendants(ui.elements.get("history-results"), "article").length, 2);
});

test("switching a history batch returns the animation scroller to its beginning", async () => {
  const earlierId = "828715f8-bf8c-4669-a027-66b13e432291";
  const earlier = { ...run, id: earlierId, batchId: earlierId, createdAt: "2026-11-11T00:00:00Z" };
  const ui = await uiHarness({ bootstrap: boot([run, earlier]), detail: async (value) => ({ ...(value === earlierId ? earlier : run), html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }) });
  await waitFor(() => ui.elements.get("history-count").textContent === "2 批");
  const viewport = ui.elements.get("history-preview-scroll");
  assert.ok(viewport, "Historical previews need their own scroll position");
  viewport.scrollTop = 540;
  await historyRows(ui)[1].fire("click");
  assert.equal(viewport.scrollTop, 0, "A new batch must open at its first model rather than an earlier batch's scroll position");
  assert.equal(ui.descendants(ui.elements.get("history-results"), "article")[0].dataset.runId, earlierId);
  assert.equal(historyRows(ui).length, 2);
});

test("later batch members appear without restarting previews already displayed", async () => {
  const otherId = "5aa8298a-5c64-4c90-aa42-dbe23c659b78";
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async (value) => ({ ...run, id: value, html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const original = ui.descendants(ui.elements.get("results"), "iframe")[0];
  ui.event("run", { run: { ...run, id: otherId, model: "other/one", status: "queued", hasHTML: false } });
  await waitFor(() => ui.descendants(ui.elements.get("history-list"), "span").some(element => element.textContent.endsWith("2 个模型")));
  assert.equal(ui.descendants(ui.elements.get("results"), "article").length, 2, "The displayed batch must include members received after it was opened");
  assert.match(ui.elements.get("batch-note").textContent, /2 个模型 · 2 份结果$/);
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe")[0], original);
});

test("a newly received member does not restart the selected history animation", async () => {
  const other = { ...run, id: "5aa8298a-5c64-4c90-aa42-dbe23c659b78", model: "other/two", status: "queued", hasHTML: false };
  const ui = await uiHarness({ bootstrap: boot([run]), search: "?view=history", detail: () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }) });
  await waitFor(() => historyRows(ui).length === 1);
  await historyRows(ui)[0].fire("click");
  const results = ui.elements.get("history-results"), scroll = ui.elements.get("history-preview-scroll");
  const original = await waitFor(() => ui.descendants(results, "iframe")[0]);
  scroll.scrollTop = 80;
  ui.event("run", { run: other });
  await waitFor(() => ui.descendants(results, "article").length === 2);
  assert.equal(ui.descendants(results, "iframe")[0], original);
  assert.equal(scroll.scrollTop, 80);
});

test("switching history batches releases old observers and deleting records releases both views", async () => {
  const earlierId = "828715f8-bf8c-4669-a027-66b13e432291";
  const earlier = { ...run, id: earlierId, batchId: earlierId, createdAt: "2026-11-11T00:00:00Z" };
  const ui = await uiHarness({ bootstrap: boot([run, earlier]), detail: async (value) => ({ ...(value === earlierId ? earlier : run), html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await historyRows(ui)[1].fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("history-results"), "iframe").length === 1);
  const oldZone = ui.descendants(ui.elements.get("history-results")).find(element => element.className === "preview-zone");
  assert.equal(ui.observed.has(oldZone), true);
  await historyRows(ui)[0].fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("history-results"), "iframe").length === 1);
  assert.equal(ui.observed.has(oldZone), false, "Detached cards must stop retaining observer references");
  assert.equal(ui.observed.size, 3, "Current, recent, and selected history cards each retain their own observer");
  ui.event("removed", { ids: [earlierId, id] });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "article").length === 0);
  assert.equal(ui.descendants(ui.elements.get("history-results"), "article").length, 0);
  assert.equal(ui.observed.size, 0);
});

test("legacy results restore on startup and remain in history when the current batch is deleted", async () => {
  const earlierId = "828715f8-bf8c-4669-a027-66b13e432291", legacy = { ...run, batchId: undefined };
  const earlier = { ...legacy, id: earlierId, createdAt: "2026-11-11T00:00:00Z" };
  const ui = await uiHarness({ bootstrap: boot([legacy, earlier]), detail: async (value) => ({ ...(value === earlierId ? earlier : legacy), html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }) });
  await waitFor(() => ui.elements.get("history-count").textContent === "2 批");
  assert.equal(ui.descendants(ui.elements.get("results"), "article").length, 1, "Legacy records still need to open automatically");
  ui.event("removed", { ids: [id] });
  await waitFor(() => ui.elements.get("history-count").textContent === "1 批");
  assert.equal(ui.descendants(ui.elements.get("results"), "article").length, 0, "An older result must not silently become the current batch");
  await historyRows(ui)[0].fire("click");
  const card = ui.descendants(ui.elements.get("history-results"), "article")[0];
  assert.equal(card?.dataset.runId, earlierId, "The remaining legacy batch must stay accessible in history");
});

test('initial animation detail blocks replay and browser-open, and missing previews do not stay loading', async context => {
  const pending = Promise.withResolvers();
  let reads = 0, opens = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), intersection: true, detail: () => ++reads === 1 ? pending.promise : { ...run, html: FIXTURE_HTML, previewUrl: 'preview/ready' },
    open: () => { opens++; return { opened: true }; } });
  context.after(() => pending.resolve(run));
  await waitFor(() => control(ui, '重播'));
  const zone = ui.descendants(ui.elements.get('results')).find(item => item.className === 'preview-zone');
  ui.intersect(zone, true);
  await waitFor(() => reads === 1);
  const replay = control(ui, '重播'), open = control(ui, '在浏览器打开');
  assert.ok(replay.disabled && open.disabled);
  await replay.fire('click'); await open.fire('click');
  assert.equal(reads, 1); assert.equal(opens, 0);
  pending.resolve({ ...run, hasHTML: false, html: '', previewUrl: '' });
  await waitFor(() => !replay.disabled);
  const placeholder = ui.descendants(ui.elements.get('results')).find(item => item.className === 'preview-placeholder');
  assert.equal(placeholder.textContent, '暂无动画预览');
  assert.ok(open.disabled);
  await open.fire('click'); assert.equal(opens, 0);
  await replay.fire('click');
  assert.equal(open.disabled, false); assert.equal(reads, 2);
  assert.equal(ui.descendants(ui.elements.get('results'), 'iframe').length, 1);
});

for (const label of ['重播', '在浏览器打开']) test(`${label} keeps focus in its card without overriding later navigation`, async () => {
  const saved = { ...run, html: FIXTURE_HTML, previewUrl: 'preview/ready' };
  let pending;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => pending?.promise || saved, open: () => pending.promise });
  await waitFor(() => ui.descendants(ui.elements.get('results'), 'iframe').length === 1);
  const action = control(ui, label), details = control(ui, '源码与详情');
  for (const move of [false, true]) {
    pending = Promise.withResolvers(); action.focus();
    const waiting = action.fire('click');
    const held = ui.document.activeElement;
    if (move) details.focus();
    pending.resolve(label === '重播' ? saved : { opened: true }); await waiting;
    assert.ok(held !== action && ui.elements.get('results').contains(held));
    assert.ok(ui.document.activeElement === (move ? details : action));
  }
});

test("browser-open control sends only the saved result ID and keeps the preview running", async () => {
  const opened = [];
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    open: async (value) => { opened.push(value); return { opened: true }; } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const frame = ui.descendants(ui.elements.get("results"), "iframe")[0];
  const button = control(ui, "在浏览器打开"); assert.ok(button, "Every completed animation needs a browser-open action");
  await button.fire("click");
  assert.deepEqual(opened, [id]);
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe")[0], frame);
});

test("a delayed browser-open response cannot recreate a card after switching the historical batch", async () => {
  const earlierId = "828715f8-bf8c-4669-a027-66b13e432291", earlier = { ...run, id: earlierId, batchId: earlierId, createdAt: "2026-11-11T00:00:00Z" };
  let release; const ui = await uiHarness({ bootstrap: boot([run, earlier]), detail: value => ({ ...(value === earlierId ? earlier : run), html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }),
    open: () => new Promise(resolve => { release = () => resolve({ opened: true }); }) });
  await waitFor(() => historyRows(ui).length === 2); await historyRows(ui)[1].fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("history-results"), "iframe").length === 1);
  const button = ui.descendants(ui.elements.get("history-results"), "button").find(element => element.attributes["aria-label"] === "在浏览器打开");
  const opening = button.fire("click"); await waitFor(() => Boolean(release));
  await historyRows(ui)[0].fire("click"); release(); await opening;
  const cards = ui.descendants(ui.elements.get("history-results"), "article"); assert.equal(cards.length, 1); assert.equal(cards[0].dataset.runId, id);
});

test("catalog refresh resets unsupported effort while preserving the selected model", async () => {
  const stream = new ReadableStream();
  const ui = await uiHarness({ request: (path, options = {}) => {
    if (path === "api/bootstrap") return Response.json(boot([]));
    if (path === "api/events") return new Response(stream);
    if (path === "api/models") return Response.json({ models: [{ ...model, efforts: [] }] });
    if (path === "api/runs" && options.method === "POST") { assert.equal(JSON.parse(options.body).models[0].effort, ""); return Response.json({ runs: [{ ...run, status: "queued" }] }); }
    throw new Error(path);
  } });
  await chooseProvider(ui); const input = ui.descendants(ui.elements.get("model-list"), "input")[0]; input.checked = true; await input.fire("change");
  const effort = ui.descendants(ui.elements.get("selected-models"), "select")[0]; effort.value = "low"; await effort.fire("change");
  await ui.elements.get("refresh-models").fire("click"); assert.equal(ui.descendants(ui.elements.get("selected-models"), "select")[0].value, "");
  await ui.elements.get("generate").fire("click"); assert.equal(ui.descendants(ui.elements.get("results"), "article").length, 1);
});

test('calendar rollback does not freeze visible catalog or reference status refresh', async context => {
  let wall = Date.now(), mono = 0, catalogs = 0, banks = 0;
  const stream = new ReadableStream({ start(controller) { context.after(() => controller.close()); } });
  const ui = await uiHarness({ now: () => wall, monotonicNow: () => mono, request: async path => {
    if (path === 'api/bootstrap') return Response.json({ ...boot([]), fingerprintAvailable: true, bankStatus: { state: 'missing' } });
    if (path === 'api/events') return new Response(stream);
    if (path === 'api/models') { catalogs++; return Response.json({ models: [model] }); }
    if (path === 'api/fingerprint/bank') { banks++; return Response.json({ state: 'missing' }); }
    throw Error(path);
  } });
  await chooseProvider(ui);
  wall -= 86400000; mono = 29999; ui.tickIntervals();
  assert.deepEqual([catalogs, banks], [0, 0]);
  mono++; ui.tickIntervals();
  assert.deepEqual([catalogs, banks], [0, 1]);
  mono = 300000; ui.tickIntervals();
  assert.deepEqual([catalogs, banks], [1, 1]);
});

test('model catalog refresh waits five visible-page minutes, coalesces clicks and retains valid selections', async () => {
  let clock = 0, requests = 0, release;
  const ui = await uiHarness({ now: () => clock, monotonicNow: () => clock, request: async path => {
    if (path === 'api/bootstrap') return Response.json(boot([]));
    if (path === 'api/events') return new Response(new ReadableStream());
    if (path === 'api/models') { requests++; await new Promise(resolve => { release = resolve; }); return Response.json({ models: [model, { ...model, id: 'new/two', provider: 'new' }] }); }
    throw Error(path);
  } });
  await chooseProvider(ui); const pick = ui.descendants(ui.elements.get('model-list'), 'input')[0]; pick.checked = true; await pick.fire('change');
  clock = 299999; ui.tickIntervals(); assert.equal(requests, 0);
  ui.document.visibilityState = 'hidden'; clock++; ui.tickIntervals(); assert.equal(requests, 0);
  ui.document.visibilityState = 'visible'; ui.tickIntervals(); const refresh = ui.elements.get('refresh-models'); await refresh.fire('click'); assert.equal(requests, 1);
  release(); await waitFor(() => !refresh.disabled); assert.equal(ui.elements.get('provider').value, 'fixture');
  assert.ok(ui.descendants(ui.elements.get('provider'), 'option').some(option => option.value === 'new'));
  assert.equal(ui.descendants(ui.elements.get('model-list'), 'input')[0].checked, true);
});

test("thumbnail scales a full logical viewport instead of cropping a fixed-size animation", async () => {
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const frame = ui.descendants(ui.elements.get("results"), "iframe")[0];
  assert.equal(frame.style.width, "960px");
  assert.equal(frame.style.height, "600px");
  assert.equal(frame.style.transform, "translate(-50%, -50%) scale(0.2)", "A 200×120 card must contain the full 960×600 viewport");
  ui.message({ source: {}, data: { type: "pelican-preview", id, kind: "size", width: 2000, height: 1000 } });
  assert.equal(frame.style.width, "960px", "Other frames cannot change an animation's preview size");
  ui.message({ source: frame.contentWindow, data: { type: "pelican-preview", id, kind: "size", width: 2000, height: 1000 } });
  assert.equal(frame.style.width, "2000px");
  assert.equal(frame.style.transform, "translate(-50%, -50%) scale(0.1)");
});

test("preview controls unload the frame and reload without a new model request", async () => {
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, content: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click");
  const panel = ui.elements.get("drawer-content");
  const stop = ui.descendants(ui.elements.get("drawer-footer"), "button").find(button => button.getAttribute("aria-label") === "停止预览");
  assert.equal(ui.descendants(panel, "iframe").length, 1);
  await stop.fire("click");
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 0);
  assert.equal(ui.descendants(panel, "iframe").length, 0);
  assert.equal(stop.attributes["aria-label"] || stop.textContent, "播放预览");
  await stop.fire("click");
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 1);
  assert.equal(ui.descendants(panel, "iframe").length, 1);
});

test("replay obtains a current preview link instead of reusing the cached one", async () => {
  let details = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, content: FIXTURE_HTML,
    previewUrl: `preview/${id}?key=${++details === 1 ? "old" : "current"}` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "重播").fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe")[0].src, `preview/${id}?key=current`);
});

test("failed replay shows a recoverable error and a later replay loads the saved result", async () => {
  let attempts = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => {
    if (++attempts === 2) throw new Error("temporary preview failure");
    return { ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` };
  } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const replay = control(ui, "重播");
  await replay.fire("click");
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 0);
  const error = ui.descendants(ui.elements.get("results")).find(element => element.className === "error-summary");
  const errorDetail = control(ui, "查看错误详情");
  assert.ok(errorDetail);
  assert.equal(error.hidden, false);
  assert.equal(replay.disabled, false);
  assert.equal(attempts, 2, "A failed detail request must not trigger a render/request loop");
  await errorDetail.fire("click");
  assert.ok(ui.descendants(ui.elements.get("drawer-content")).some(element => element.textContent === "temporary preview failure"));
  assert.ok(!ui.descendants(ui.elements.get('drawer-footer'), 'button').some(button => !button.hidden && button.getAttribute('aria-label') === '停止预览'));
  await ui.elements.get("drawer-close").fire("click");
  await replay.fire("click");
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 1);
  assert.equal(error.hidden, true);
});

test("opening saved animation details retries an earlier failed read", async () => {
  let reads = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => {
    if (++reads === 1) throw new Error("Temporary read failure");
    return { ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=fixture` };
  } });
  await waitFor(() => control(ui, "查看错误详情")?.getClientRects().length);
  assert.equal(reads, 1);
  await control(ui, "源码与详情").fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  assert.equal(reads, 2);
});

test('closing a recovered animation error returns focus to the same card', async () => {
  let reads = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: () => {
    if (++reads === 1) throw new Error('Temporary read failure');
    return { ...run, html: FIXTURE_HTML, previewUrl: 'preview/ready' };
  } });
  const error = await waitFor(() => control(ui, '查看错误详情')?.getClientRects().length && control(ui, '查看错误详情'));
  await error.fire('click'); await ui.elements.get('drawer-close').fire('click');
  assert.ok(ui.document.activeElement === error);
  await error.fire('click'); await drawerControl(ui, '重试读取').fire('click');
  await waitFor(() => ui.descendants(ui.elements.get('drawer-content'), 'iframe').length === 1);
  assert.equal(error.getClientRects().length, 0);
  await ui.elements.get('favorite-drawer').fire('keydown', { key: 'Escape' });
  assert.ok(ui.document.activeElement === control(ui, '源码与详情'));
});

test("animation details use the shared right drawer with preview, source and original output", async () => {
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, content: "original response",
    usage: { total_tokens: 160 }, elapsedMs: 2000, previewUrl: `preview/${id}?key=test` }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const toggle = control(ui, "源码与详情");
  assert.ok(toggle, "Secondary result actions need one disclosure control");
  const drawer = ui.elements.get("favorite-drawer"), panel = ui.elements.get("drawer-content");
  assert.equal(drawer.hidden, true);
  toggle.focus();
  await toggle.fire("click");
  assert.equal(drawer.hidden, false);
  assert.equal(drawer.dataset.mode, "reading");
  assert.equal(ui.elements.get("drawer-title").textContent, "动画详情");
  assert.equal(ui.descendants(panel, "iframe")[0].getAttribute("sandbox"), "allow-scripts");
  await drawerControl(ui, "HTML 源码").fire("click");
  assert.equal(ui.descendants(panel, "pre")[0].textContent, FIXTURE_HTML);
  assert.ok(ui.descendants(panel, "span").some((element) => element.textContent === "160"));
  await drawerControl(ui, "复制源码").fire("click");
  assert.deepEqual(ui.copied, [FIXTURE_HTML]);
  await drawerControl(ui, "原始输出").fire("click");
  assert.equal(ui.descendants(panel, "pre")[0].textContent, "original response");
  assert.equal(ui.descendants(panel, "iframe").length, 0, "The large preview unloads when reading output");
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe").length, 1, "Inspecting source must keep the existing preview mounted");
  await drawer.fire("keydown", { key: "Escape" });
  assert.equal(drawer.hidden, true);
  assert.equal(ui.document.activeElement, toggle);
});

test("regenerating after copying a GIF keeps the clipboard file available", async t => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b", regeneratedId = "ea4c00a9-bc67-4b1f-94a5-ef550621425c";
  const ids = [gifId, regeneratedId], copies = [], removed = [];
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, content: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async (_path, options) => ({ id: ids.shift(), size: 12000, name: "magpie-animation-test.gif", width: 960, height: 600, fps: 25, frames: 100, durationMs: 4000, options }), gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]),
    copyGif: async (_path, body) => { copies.push(body); return { copied: true }; }, saveGif: async () => ({ path: "C:\\Users\\tester\\animation.gif" }),
    removeGif: async path => { removed.push(path); return { removed: true }; } });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click");
  const gifButton = drawerControl(ui, "生成 GIF"), copyButton = drawerControl(ui, "复制源码");
  const tools = ui.elements.get("drawer-tools").children;
  assert.ok(tools.indexOf(gifButton) < tools.indexOf(copyButton), "The one-click export sits before Copy Source");
  await waitFor(() => !gifButton.disabled);
  const generating = gifButton.fire("click");
  await generating;
  const gifPanel = ui.elements.get("drawer-content").children.find(element => element.className === "gif-panel");
  assert.equal(gifPanel.hidden, false); assert.match(ui.descendants(gifPanel, "p")[0].textContent, /最多保留 5 个/);
  assert.match(ui.descendants(gifPanel, "p")[0].textContent, /960×600/);
  assert.equal(gifButton.disabled, false);
  const actions = ui.descendants(gifPanel, "button");
  assert.equal(actions.length, 3, "Only Save, Copy to Clipboard and Cleanup remain");
  const prepare = drawerControl(ui, "复制到剪贴板"); assert.ok(prepare); await prepare.fire("click");
  assert.deepEqual(copies, [{}]);
  assert.match(ui.descendants(gifPanel, "p")[0].textContent, /GIF 文件已复制到剪贴板/);
  assert.equal(gifButton.disabled, false, "Copy completion should allow another generation");
  await ui.elements.get("drawer-close").fire("click");
  assert.deepEqual(removed, [], "Closing the drawer must not invalidate a GIF still referenced by the clipboard");
  await control(ui, "源码与详情").fire("click");
  assert.equal(drawerControl(ui, "清理临时 GIF").disabled, false, "The copied GIF is still available after reopening");
  await drawerControl(ui, "重新生成 GIF").fire("click");
  assert.equal(ids.length, 0, "Regeneration requests a new temporary file");
  assert.deepEqual(removed, [], "Regeneration must keep the earlier clipboard path available");
  assert.deepEqual(ui.revokedObjectUrls, [ui.createdObjectUrls[0]], "The second preview replaces the first preview");
  await ui.elements.get("drawer-close").fire("click");
  await waitFor(() => removed.length > 0);
  assert.deepEqual(removed, [`api/gifs/${regeneratedId}/delete`], "Closing details cleans up the new, unshared file");
});

test("GIF rendering shows frame progress and a failed generation restores its retry button", async t => {
  const pending = Promise.withResolvers();
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, content: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }), gifExport: () => pending.promise });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click");
  const generate = drawerControl(ui, "生成 GIF"); await waitFor(() => !generate.disabled);
  const generating = generate.fire("click");
  ui.event("gif-progress", { runId: id, stage: "capture", frame: 25, frames: 100, attempt: 2 });
  const panel = ui.elements.get("drawer-content").children.find(element => element.className === "gif-panel");
  await waitFor(() => ui.descendants(panel, "p")[0].textContent.includes("25/100"));
  assert.match(ui.descendants(panel, "p")[0].textContent, /重新尝试/);
  pending.reject(new Error("fixture screenshot timeout")); await generating;
  assert.equal(generate.disabled, false); assert.match(ui.descendants(panel, "p")[0].textContent, /当前无可用的 GIF，可重试/);
  assert.ok(ui.descendants(panel, "button").every(button => button.disabled));
});

test("GIF regeneration reports whether the earlier preview survived a rendering or preview-read failure", async t => {
  const first = "ea4c00a9-bc67-4b1f-94a5-ef550621425b", second = "ea4c00a9-bc67-4b1f-94a5-ef550621425c";
  let attempt = 0;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => {
      attempt++;
      if (attempt === 2) throw new Error("fixture renderer unavailable");
      return { id: attempt === 1 ? first : second, size: 5000, name: "animation.gif", removed: attempt === 4 ? [first] : [] };
    },
    gifFile: async id => id === first ? new Uint8Array([71, 73, 70, 56, 57, 97]) : new Response(null, { status: 404 }),
    copyGif: async () => ({ copied: true }),
    removeGif: async () => ({ removed: true }),
  });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click");
  const generate = drawerControl(ui, "生成 GIF"); await waitFor(() => !generate.disabled);
  await generate.fire("click");
  await drawerControl(ui, "复制到剪贴板").fire("click");
  const panel = ui.descendants(ui.elements.get("drawer-content"), "section").find(element => element.className === "gif-panel");
  const [status] = ui.descendants(panel, "p"), [preview] = ui.descendants(panel, "img");
  for (const message of [/renderer unavailable/, /已过期或被清理/]) {
    await generate.fire("click");
    assert.match(status.textContent, message);
    assert.match(status.textContent, /上次生成的 GIF 仍保留/);
    assert.equal(preview.hidden, false);
    assert.equal(drawerControl(ui, "复制到剪贴板").disabled, false);
  }
  await generate.fire("click");
  assert.match(status.textContent, /已过期或被清理。当前无可用的 GIF/);
  assert.equal(preview.hidden, true);
  assert.equal(drawerControl(ui, "复制到剪贴板").disabled, true);
  assert.equal(generate.disabled, false);
});

test("reopening details during cancelled regeneration unlocks the retained clipboard preview", async t => {
  const copiedId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b", pendingId = "ea4c00a9-bc67-4b1f-94a5-ef550621425c";
  const ids = [copiedId, pendingId], removed = [], pendingPreview = Promise.withResolvers(), gifBytes = new Uint8Array([71, 73, 70, 56, 57, 97]);
  let readingPendingPreview = false;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: ids.shift(), size: 5000, name: "animation.gif" }),
    gifFile: async gifId => {
      if (gifId === copiedId) return gifBytes;
      readingPendingPreview = true;
      return pendingPreview.promise;
    },
    copyGif: async () => ({ copied: true }), removeGif: async path => { removed.push(path); return { removed: true }; } });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click");
  const generate = drawerControl(ui, "生成 GIF"); await waitFor(() => !generate.disabled);
  await generate.fire("click");
  await drawerControl(ui, "复制到剪贴板").fire("click");
  assert.equal(generate.disabled, false);
  const generating = generate.fire("click");
  await waitFor(() => readingPendingPreview);
  await ui.elements.get("drawer-close").fire("click");
  await control(ui, "源码与详情").fire("click");
  pendingPreview.resolve(gifBytes);
  await generating;
  assert.deepEqual(removed, [`api/gifs/${pendingId}/delete`]);
  assert.equal(drawerControl(ui, "重新生成 GIF").disabled, false);
  assert.equal(drawerControl(ui, "复制到剪贴板").disabled, false);
});

async function startGIFAction(context, action, { switchRun = false, shared = action === "saveGif" || action === "removeGif" } = {}) {
  const pending = Promise.withResolvers(), removed = [], gifIds = ["ea4c00a9-bc67-4b1f-94a5-ef550621425b", "ea4c00a9-bc67-4b1f-94a5-ef550621425c"];
  const records = switchRun ? [run, { ...run, id: "70158f4b-7844-459d-85dc-3c1cdd0d0165" }] : [run];
  let started = false;
  const ui = await uiHarness({ bootstrap: boot(records), detail: async value => ({ ...run, id: value, html: FIXTURE_HTML, previewUrl: `preview/${value}?key=test` }),
    gifExport: async () => ({ id: gifIds.shift(), size: 5000, name: "animation.gif" }), gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]),
    copyGif: async () => ({ copied: true }), removeGif: async path => { removed.push(path); return { removed: true }; },
    [action]: () => { started = true; return pending.promise; } });
  context.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === records.length);
  const open = index => ui.descendants(ui.elements.get("results"), "button").filter(button => button.getAttribute("aria-label") === "源码与详情")[index].fire("click");
  await open(0); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  if (action !== "gifExport") await drawerControl(ui, "生成 GIF").fire("click");
  if (shared) await drawerControl(ui, "复制到剪贴板").fire("click");
  const label = { gifExport: "生成 GIF", copyGif: "复制到剪贴板", saveGif: "另存为 GIF", removeGif: "清理临时 GIF" }[action];
  const trigger = drawerControl(ui, label); trigger.focus();
  const completion = trigger.fire("click"); await waitFor(() => started);
  return { ui, pending, completion, removed, trigger, open };
}

async function reopenDuringGIFAction(context, action, options = {}) {
  const { ui, pending, completion, removed, open } = await startGIFAction(context, action, options);
  await ui.elements.get("favorite-drawer").fire("keydown", { key: "Escape" });
  await open(options.switchRun ? 1 : 0);
  const panel = ui.elements.get("drawer-content").querySelector(".gif-panel");
  return { ui, pending, completion, removed, panel, state: panel.querySelector(".gif-state"), feedback: panel.querySelector(".gif-copy-feedback") };
}

for (const [action, result] of [
  ["gifExport", { id: "ea4c00a9-bc67-4b1f-94a5-ef550621425b", size: 5000, name: "animation.gif" }],
  ["copyGif", { copied: true }], ["saveGif", { cancelled: true }], ["removeGif", { removed: true }],
]) {
  test(`GIF keyboard focus remains in details while ${action} is disabled and returns to a usable control`, async context => {
    const { ui, pending, completion, trigger } = await startGIFAction(context, action);
    assert.equal(trigger.disabled, true);
    assert.ok(ui.document.activeElement !== trigger && ui.elements.get("favorite-drawer").contains(ui.document.activeElement), "Escape needs focus inside the drawer, not on a disabled button");
    pending.resolve(result); await completion;
    const expected = action === "removeGif" ? drawerControl(ui, "生成 GIF") : trigger;
    assert.ok(ui.document.activeElement === expected && !expected.disabled && !expected.hidden);
  });
}

test("GIF keyboard focus moves to generation when copying an expired file", async context => {
  const { ui, pending, completion } = await startGIFAction(context, "copyGif");
  pending.reject(Object.assign(new Error("已过期"), { status: 404 })); await completion;
  assert.ok(ui.document.activeElement === drawerControl(ui, "生成 GIF"));
});

test("GIF keyboard focus chosen by the user survives a failed request", async context => {
  const { ui, pending, completion } = await startGIFAction(context, "copyGif");
  const close = ui.elements.get("drawer-close"); close.focus();
  pending.reject(new Error("复制响应中断")); await completion;
  assert.ok(ui.document.activeElement === close);
});

test("late GIF copy reports success in reopened details only after confirmation", async context => {
  const { ui, pending, completion, state, feedback, removed } = await reopenDuringGIFAction(context, "copyGif");
  assert.doesNotMatch(state.textContent, /已复制/);
  assert.match(state.textContent, /正在复制/);
  assert.equal(feedback.hidden, true);
  assert.equal(drawerControl(ui, "复制到剪贴板").disabled, true);
  pending.resolve({ copied: true }); await completion;
  assert.ok(ui.document.activeElement === ui.elements.get("drawer-title"), "Completion must not redirect focus in a reopened drawer");
  assert.match(state.textContent, /已复制到剪贴板/);
  assert.equal(feedback.hidden, false);
  assert.equal(feedback.getAttribute("data-tone"), "success");
  assert.match(feedback.textContent, /复制成功/);
  assert.equal(drawerControl(ui, "复制到剪贴板").disabled, false);
  assert.deepEqual(removed, []);
});

for (const outcome of ["interrupted", "unconfirmed"]) {
  test(`late GIF copy (${outcome}) offers retry without claiming success or deleting the file`, async context => {
    const { ui, pending, completion, state, feedback, removed } = await reopenDuringGIFAction(context, "copyGif");
    if (outcome === "interrupted") pending.reject(new Error("复制响应中断"));
    else pending.resolve({ copied: false });
    await completion;
    assert.doesNotMatch(state.textContent, /已复制/);
    assert.equal(feedback.hidden, false);
    assert.equal(feedback.getAttribute("data-tone"), "error");
    assert.equal(feedback.getAttribute("aria-live"), "assertive");
    assert.match(feedback.textContent, /复制失败/);
    assert.equal(drawerControl(ui, "复制到剪贴板").disabled, false);
    await ui.elements.get("drawer-close").fire("click");
    assert.deepEqual(removed, []);
    assert.deepEqual(ui.revokedObjectUrls, []);
  });
}

test("late GIF cleanup removes the reopened preview and stale clipboard status", async context => {
  const { ui, pending, completion, panel, state, feedback } = await reopenDuringGIFAction(context, "removeGif");
  pending.resolve({ removed: true }); await completion;
  assert.equal(panel.hidden, true);
  assert.equal(panel.querySelector("img").hidden, true);
  assert.doesNotMatch(state.textContent, /已复制/);
  assert.equal(feedback.hidden, true);
  assert.deepEqual(ui.revokedObjectUrls, ui.createdObjectUrls);
  assert.equal(drawerControl(ui, "生成 GIF").disabled, false);
});

test('incomplete GIF save receipt leaves a retryable preview without claiming success', async context => {
  const { pending, completion, state } = await reopenDuringGIFAction(context, 'saveGif');
  pending.resolve({}); await completion;
  assert.match(state.textContent, /保存.*未确认.*重试/);
});

test("late GIF save shows the destination in reopened details", async context => {
  const { pending, completion, state } = await reopenDuringGIFAction(context, "saveGif");
  pending.resolve({ path: "fixture-saved.gif" }); await completion;
  assert.match(state.textContent, /fixture-saved\.gif/);
});

test("late GIF cleanup of an unshared file cannot discard the same run's newer copied preview", async context => {
  const { ui, pending, completion } = await reopenDuringGIFAction(context, "removeGif", { shared: false });
  await drawerControl(ui, "生成 GIF").fire("click");
  await drawerControl(ui, "复制到剪贴板").fire("click");
  pending.resolve({ removed: true }); await completion;
  await ui.elements.get("drawer-close").fire("click");
  await control(ui, "源码与详情").fire("click");
  const panel = ui.elements.get("drawer-content").querySelector(".gif-panel");
  assert.equal(panel.hidden, false);
  assert.equal(panel.querySelector("img").src, ui.createdObjectUrls[1]);
  assert.deepEqual(ui.revokedObjectUrls, [ui.createdObjectUrls[0]]);
});

test("late GIF copy cannot publish feedback in another run's details", async context => {
  const { ui, pending, completion, panel, state, feedback } = await reopenDuringGIFAction(context, "copyGif", { switchRun: true });
  pending.reject(new Error("复制响应中断")); await completion;
  assert.equal(panel.hidden, true);
  assert.equal(state.textContent, "");
  assert.equal(feedback.hidden, true);
  assert.equal(drawerControl(ui, "生成 GIF").disabled, false);
  await ui.elements.get("drawer-close").fire("click");
  await control(ui, "源码与详情").fire("click");
  assert.match(ui.elements.get("drawer-content").querySelector(".gif-copy-feedback").textContent, /复制响应中断/);
});

test("GIF cleanup hides the temporary preview and its actions", async () => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b";
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: gifId, size: 5000, name: "animation.gif" }), gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]),
    removeGif: async () => ({ removed: true }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click"); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  const generate = drawerControl(ui, "生成 GIF"); await generate.fire("click");
  const panel = ui.descendants(ui.elements.get("drawer-content"), "section").find(element => element.className === "gif-panel");
  assert.equal(panel.hidden, false);
  await drawerControl(ui, "清理临时 GIF").fire("click");
  assert.equal(panel.hidden, true, "A deleted temporary GIF should leave no stale preview or disabled actions on screen");
  assert.equal(generate.disabled, false, "Generation is available again after cleanup");
});

test("GIF clipboard copy shows a prominent success notice beside its button", async () => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b";
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: gifId, size: 5000, name: "animation.gif" }), gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]),
    copyGif: async () => ({ copied: true }) });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click"); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  await drawerControl(ui, "生成 GIF").fire("click");
  const panel = ui.descendants(ui.elements.get("drawer-content"), "section").find(element => element.className === "gif-panel");
  const copyButton = drawerControl(ui, "复制到剪贴板");
  const feedback = ui.descendants(panel, "span").find(element => element.className === "gif-copy-feedback");
  assert.ok(feedback, "The copy action has a dedicated inline feedback element");
  assert.equal(feedback.hidden, true, "Feedback starts hidden before a copy attempt");
  await copyButton.fire("click");
  assert.equal(feedback.hidden, false);
  assert.equal(feedback.getAttribute("data-tone"), "success");
  assert.equal(feedback.getAttribute("aria-live"), "polite");
  assert.match(feedback.textContent, /复制成功/);
  assert.match(ui.descendants(panel, "p")[0].textContent, /GIF 文件已复制到剪贴板/, "The existing explanatory text remains available");
});

for (const focused of ['复制到剪贴板', '另存为 GIF', '清理临时 GIF', '关闭']) test(`an expired copied GIF draft releases its preview and temporary file with focus on ${focused}`, async () => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b", removed = []; let now = Date.now();
  const ui = await uiHarness({ now: () => now, bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: gifId, expiresAt: new Date(now + 5000).toISOString(), size: 5000, name: "animation.gif" }),
    gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]), copyGif: async () => ({ copied: true }),
    removeGif: async path => { removed.push(path); return { removed: true }; } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click"); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  await drawerControl(ui, "生成 GIF").fire("click"); await drawerControl(ui, "复制到剪贴板").fire("click");
  const close = ui.elements.get('drawer-close');
  (focused === '关闭' ? close : drawerControl(ui, focused)).focus();
  now += 5001; ui.tickIntervals(); await waitFor(() => removed.length === 1);
  assert.ok(ui.document.activeElement === (focused === '关闭' ? close : drawerControl(ui, '生成 GIF')));
  assert.deepEqual(removed, [`api/gifs/${gifId}/delete`]);
  assert.deepEqual(ui.revokedObjectUrls, ui.createdObjectUrls, "Expiry revokes the in-memory preview URL");
  const panel = ui.descendants(ui.elements.get("drawer-content"), "section").find(element => element.className === "gif-panel");
  assert.match(ui.descendants(panel, "p")[0].textContent, /已过期/);
  assert.equal(drawerControl(ui, "复制到剪贴板").disabled, true);
});

test("expiry waits for an in-flight clipboard copy and reclaims the GIF afterward", async () => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b", removed = [], pendingCopy = Promise.withResolvers(); let now = Date.now(), copyStarted = false;
  const ui = await uiHarness({ now: () => now, bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: gifId, expiresAt: new Date(now + 5000).toISOString(), size: 5000, name: "animation.gif" }),
    gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]), copyGif: () => { copyStarted = true; return pendingCopy.promise; },
    removeGif: async path => { removed.push(path); return { removed: true }; } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click"); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  await drawerControl(ui, "生成 GIF").fire("click");
  const copying = drawerControl(ui, "复制到剪贴板").fire("click"); await waitFor(() => copyStarted);
  now += 5001; ui.tickIntervals();
  assert.deepEqual(removed, [], "An active copy must retain its source until the helper completes");
  assert.deepEqual(ui.revokedObjectUrls, [], "The preview stays valid while the copy is in flight");
  pendingCopy.resolve({ copied: true }); await copying; await waitFor(() => removed.length === 1);
  assert.deepEqual(removed, [`api/gifs/${gifId}/delete`]);
  assert.deepEqual(ui.revokedObjectUrls, ui.createdObjectUrls);
});

test("deleting a run releases its copied GIF preview without deleting the clipboard file", async () => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b", removed = [], annotation = { protected: true, note: "keep for audit", revision: 9 };
  const ui = await uiHarness({ bootstrap: { ...boot([run]), annotations: { revision: 73, scopeRunIds: [id], runRevisions: { [id]: 9 }, byRunId: { [id]: annotation } } }, trackCollections: true,
    detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: gifId, size: 5000, name: "animation.gif" }), gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]),
    copyGif: async () => ({ copied: true }), removeGif: async path => { removed.push(path); return { removed: true }; } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const revisionCaches = ui.trackedMaps.filter(map => map.get(id) === 73 || map.get(id) === 9);
  const noteCache = ui.trackedMaps.find(map => map.get(id)?.note === annotation.note);
  assert.equal(revisionCaches.length, 2, "Both per-run annotation revisions are cached before deletion");
  assert.ok(noteCache, "The annotation projection is cached before deletion");
  await control(ui, "源码与详情").fire("click"); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  await drawerControl(ui, "生成 GIF").fire("click");
  await drawerControl(ui, "复制到剪贴板").fire("click");
  assert.equal(ui.createdObjectUrls.length, 1, "The rendered GIF preview owns a blob URL");
  ui.event("removed", { ids: [id] });
  await waitFor(() => ui.revokedObjectUrls.length === 1);
  assert.deepEqual(ui.revokedObjectUrls, ui.createdObjectUrls, "Removing its run must release the in-memory GIF preview");
  assert.ok(revisionCaches.every(map => !map.has(id)), "Both per-run annotation revision indexes must be released");
  assert.equal(noteCache.has(id), false, "The deleted run's note/protection cache must be released");
  assert.equal(ui.trackedSets.some(set => set.has(id) && set.testCreation.includes("events")), true, "The short-lived removal guard still blocks late events until the next authoritative snapshot");
  assert.deepEqual(removed, [], "Deleting the run must preserve the server file referenced by the clipboard");
});

test("GIF clipboard copy shows a prominent retryable failure notice", async () => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b";
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: gifId, size: 5000, name: "animation.gif" }), gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]),
    copyGif: async () => { throw new Error("剪贴板暂不可用"); } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click"); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  await drawerControl(ui, "生成 GIF").fire("click");
  const panel = ui.descendants(ui.elements.get("drawer-content"), "section").find(element => element.className === "gif-panel");
  const copyButton = drawerControl(ui, "复制到剪贴板");
  const feedback = ui.descendants(panel, "span").find(element => element.className === "gif-copy-feedback");
  assert.ok(feedback, "The copy action has a dedicated inline feedback element");
  await copyButton.fire("click");
  assert.equal(feedback.hidden, false);
  assert.equal(feedback.getAttribute("data-tone"), "error");
  assert.equal(feedback.getAttribute("aria-live"), "assertive");
  assert.match(feedback.textContent, /复制失败.*剪贴板暂不可用/);
  assert.equal(copyButton.disabled, false, "A failed copy can be retried");
  assert.equal(drawerControl(ui, "重新生成 GIF").disabled, false, "A failed copy still allows regeneration");
  assert.equal(panel.hidden, false, "A failed copy keeps the temporary GIF available");
});

test("GIF generation is hidden unless a completed animation has loaded", async () => {
  for (const candidate of [
    { ...run, status: "error", hasHTML: false, html: "" },
    { ...run, status: "error", hasHTML: true, html: FIXTURE_HTML },
    { ...run, status: "cancelled", hasHTML: false, html: "" },
    { ...run, status: "truncated", hasHTML: true, html: FIXTURE_HTML },
    { ...run, status: "running", hasHTML: false, html: "" },
    { ...run, status: "completed", hasHTML: false, html: "" },
  ]) {
    const ui = await uiHarness({ bootstrap: boot([candidate]), detail: () => candidate });
    await waitFor(() => ui.descendants(ui.elements.get("results"), "article").length === 1);
    await control(ui, "源码与详情").fire("click");
    const gifButton = drawerControl(ui, "生成 GIF");
    assert.ok(gifButton, "The GIF control remains available in the detail template");
    assert.equal(gifButton.hidden, true, `${candidate.status} without loaded animation HTML must not offer GIF generation`);
  }
});

test("a GIF removed by the five-file retention limit can be regenerated after a 404", async () => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b";
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: gifId, size: 5000, name: "animation.gif" }), gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]),
    copyGif: async () => { throw Object.assign(new Error("GIF 临时文件不存在"), { status: 404 }); } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click"); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  const generate = drawerControl(ui, "生成 GIF"); await generate.fire("click");
  await drawerControl(ui, "复制到剪贴板").fire("click");
  assert.match(ui.descendants(ui.elements.get("drawer-content"), "p").find(item => item.className === "help gif-state").textContent, /已过期或因保留数量限制被清理/);
  assert.equal(generate.disabled, false, "A stale copied-file reference does not block a fresh GIF");
  assert.equal(drawerControl(ui, "复制到剪贴板").disabled, true);
});

test("closing details during an uncertain clipboard handoff preserves the GIF for a later paste", async () => {
  const gifId = "ea4c00a9-bc67-4b1f-94a5-ef550621425b", removed = [];
  let finishCopy;
  const ui = await uiHarness({ bootstrap: boot([run]), detail: async () => ({ ...run, html: FIXTURE_HTML, previewUrl: `preview/${id}?key=test` }),
    gifExport: async () => ({ id: gifId, size: 5000, name: "animation.gif" }), gifFile: async () => new Uint8Array([71, 73, 70, 56, 57, 97]),
    copyGif: () => new Promise((_resolve, reject) => { finishCopy = reject; }), removeGif: async path => { removed.push(path); return { removed: true }; } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await control(ui, "源码与详情").fire("click"); await waitFor(() => !drawerControl(ui, "生成 GIF").disabled);
  await drawerControl(ui, "生成 GIF").fire("click");
  const copying = drawerControl(ui, "复制到剪贴板").fire("click"); await waitFor(() => finishCopy);
  await ui.elements.get("favorite-drawer").fire("keydown", { key: "Escape" });
  finishCopy(new Error("复制响应中断")); await copying;
  assert.deepEqual(removed, [], "The clipboard can already reference this file even if its response arrives after closing");
  await control(ui, "源码与详情").fire("click");
  assert.ok(drawerControl(ui, "清理临时 GIF"), "The retained file can be explicitly deleted");
});

test("animation details collapse the raw error unless opened from the error button", async () => {
  const raw = "Fixture: upstream request failed (HTTP 502)", failed = { ...run, status: "error", hasHTML: false, error: raw };
  const ui = await uiHarness({ bootstrap: boot([failed]), detail: () => failed });
  const drawer = ui.elements.get("favorite-drawer"), panel = ui.elements.get("drawer-content");
  const disclosure = () => ui.descendants(panel, "summary").find(item => item.textContent === "原始错误详情");
  await waitFor(() => control(ui, "查看错误详情")?.getClientRects().length);
  const errorButton = control(ui, "查看错误详情");
  await control(ui, "源码与详情").fire("click");
  assert.ok(disclosure(), "The raw error must have a disclosure");
  assert.equal(disclosure().parentElement.open, false);
  const errorText = ui.descendants(disclosure().parentElement, "pre")[0];
  assert.equal(errorText.textContent, raw);
  assert.equal(errorText.getClientRects().length, 0);
  await drawer.fire("keydown", { key: "Escape" });
  await errorButton.fire("click");
  assert.equal(disclosure().parentElement.open, true);
  assert.equal(ui.document.activeElement, disclosure());
  await drawer.fire("keydown", { key: "Escape" });
  assert.equal(ui.document.activeElement, errorButton);
});

test("replay after a host restart reloads the expired page and resumes its saved result without a model request", async (t) => {
  const upstream = await fakeGateway(t), dir = await temporary(t);
  let service = await startServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url });
  t.after(() => service.close());
  const html = await (await fetch(service.url)).text();
  const token = html.match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  let sessionReloads = 0, expiredRequests = 0, resumedUI, navigation;
  const request = async (path, options) => {
    if (path === "./") throw new Error("The opaque Magpie sandbox cannot read the public page through fetch");
    const response = await fetch(new URL(path, service.url), { ...options, headers: { ...options.headers, origin: "null" } });
    if (path.startsWith("api/") && response.status === 403) expiredRequests++;
    return response;
  };
  const ui = await uiHarness({ token, request, navigate: (target) => {
    sessionReloads++;
    navigation = (async () => {
      const url = new URL(target, service.url);
      const page = await (await fetch(url)).text();
      const currentToken = page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
      resumedUI = await uiHarness({ token: currentToken, request, search: url.search });
    })();
  } });
  await chooseProvider(ui);
  const input = ui.descendants(ui.elements.get("model-list"), "input")[0];
  input.checked = true; await input.fire("change");
  await ui.elements.get("generate").fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const originalUrl = ui.descendants(ui.elements.get("results"), "iframe")[0].src;
  const port = service.port;
  await service.close();
  service = await startServer({ port, dataDir: dir, gatewayUrl: upstream.url });
  await service.ready;
  await control(ui, "重播").fire("click");
  assert.equal(sessionReloads, 1, "An opaque sandbox must navigate to get a new session");
  await navigation;
  await waitFor(() => resumedUI.descendants(resumedUI.elements.get("results"), "iframe").length === 1);
  const frame = resumedUI.descendants(resumedUI.elements.get("results"), "iframe")[0];
  assert.equal((await fetch(new URL(frame.src, service.url))).status, 200);
  assert.equal(frame.src, originalUrl, "Saved preview capabilities should survive a restart");
  assert.equal(expiredRequests, 1, "The former API session must be rejected before it is renewed");
  assert.equal(upstream.seen.requests.length, 1);
});

test("history batch deletion through the UI removes stored files and keeps the current result available", async (t) => {
  const upstream = await fakeGateway(t), dir = await temporary(t);
  const service = await startServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  const page = await (await fetch(service.url)).text(), token = page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const headers = { "x-pelican-token": token };
  const ui = await uiHarness({ token, request: (path, options) => fetch(new URL(path, service.url), { ...options, headers: { ...options.headers, origin: "null" } }) });
  await chooseProvider(ui);
  const input = ui.descendants(ui.elements.get("model-list"), "input")[0]; input.checked = true; await input.fire("change");
  await ui.elements.get("generate").fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  const first = (await (await fetch(service.url + "api/runs", { headers })).json()).runs[0];
  await ui.elements.get("generate").fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  await waitFor(() => ui.elements.get("history-count").textContent === "2 批");
  const frame = ui.descendants(ui.elements.get("results"), "iframe")[0];
  await ui.elements.get("history-tab").fire("click");
  await historyRows(ui)[1].fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("history-results"), "iframe").length === 1);
  assert.equal(ui.descendants(ui.elements.get("history-results"), "article")[0].dataset.runId, first.id);
  assert.ok(await readFile(first.files.html, "utf8"));
  await ui.elements.get("manage-history").fire("click");
  await (await confirmClick(ui, historyDeletes(ui)[1], false)).completion;
  assert.equal(ui.elements.get("history-count").textContent, "2 批");
  assert.ok(await readFile(first.files.html, "utf8"));
  await (await confirmClick(ui, historyDeletes(ui)[1])).completion;
  assert.equal(ui.elements.get("history-count").textContent, "1 批");
  await assert.rejects(() => readFile(first.files.html), error => error.code === "ENOENT");
  await assert.rejects(() => readFile(first.files.metadata), error => error.code === "ENOENT");
  assert.equal(ui.descendants(ui.elements.get("history-results"), "article").length, 0);
  await ui.elements.get("current-tab").fire("click");
  assert.equal(ui.descendants(ui.elements.get("results"), "iframe")[0].src, frame.src);
  assert.equal((await fetch(new URL(frame.src, service.url))).status, 200);
  assert.equal((await fetch(service.url + "api/runs/" + first.id, { headers })).status, 404);
  assert.equal(upstream.seen.requests.length, 2, "History operations must not invoke another model request");
});

test("provider selection and Generate click reach the HTTP service, save HTML and offer a protected preview", async (t) => {
  const upstream = await fakeGateway(t);
  const service = await startServer({ port: 0, dataDir: await temporary(t), gatewayUrl: upstream.url });
  t.after(() => service.close());
  const html = await (await fetch(service.url)).text();
  const token = html.match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const ui = await uiHarness({ token, request: (path, options) => fetch(new URL(path, service.url), {
    ...options, headers: { ...options.headers, origin: "null" },
  }) });
  await chooseProvider(ui);
  const input = ui.descendants(ui.elements.get("model-list"), "input")[0];
  input.checked = true; await input.fire("change");
  await ui.elements.get("generate").fire("click");
  await waitFor(() => ui.descendants(ui.elements.get("results"), "iframe").length === 1);
  assert.equal(upstream.seen.requests.length, 1);
  assert.equal(upstream.seen.requests[0].model, "fixture/one");
  const headers = { "x-pelican-token": token };
  const { runs } = await (await fetch(service.url + "api/runs", { headers })).json();
  assert.equal(runs[0].status, "completed");
  assert.equal(await readFile(runs[0].files.html, "utf8"), FIXTURE_HTML);
  const frame = ui.descendants(ui.elements.get("results"), "iframe")[0];
  const preview = await fetch(new URL(frame.src, service.url));
  assert.equal(preview.status, 200);
  assert.ok(preview.headers.get("content-security-policy").includes("connect-src 'none'"));
  assert.ok((await preview.text()).includes("pelican-preview"));
});
