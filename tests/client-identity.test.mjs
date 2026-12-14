import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveClientIdentityHeaders } from "../lib/client-shapes.mjs";
import { normalizeClientIdentity, readClientIdentity } from "../lib/client-identity.mjs";
import { normalizeParameters } from "../lib/test-parameters.mjs";
import { Gateway } from "../lib/gateway.mjs";
import { sampleFingerprint } from "../lib/fingerprint-sample.mjs";
import { RunStore } from "../lib/store.mjs";
import { Runner } from "../lib/runner.mjs";
import { Favorites, comparisonKey, restoreFavoritesState } from "../lib/favorites.mjs";
import { ConfigTransfer, configDigest } from "../lib/config-transfer.mjs";
import { originalConditions } from "../lib/retest.mjs";
import { conditionProfile, recentTrend } from "../lib/comparison.mjs";
import { enhancementSetup } from "./enhancement-helpers.mjs";
import { fingerprintGateway, numberReply } from "./fingerprint-helpers.mjs";
import { uiHarness } from "./ui-harness.mjs";
import { temporary, waitFor, FIXTURE_HTML } from "./helpers.mjs";

test("resolveClientIdentityHeaders reads client-shapes.json, blocks unsafe headers, and falls back when missing", async t => {
  const dir = await temporary(t);
  assert.deepEqual(await resolveClientIdentityHeaders("default", { configDir: dir, session: "sess-1" }), {});
  assert.throws(() => normalizeClientIdentity("invalid"), error => error.status === 400);

  const fallback = await resolveClientIdentityHeaders("codex", { configDir: dir, session: "sess-fallback" });
  assert.equal(fallback.originator, "Codex Desktop");
  assert.match(fallback["user-agent"], /^Codex Desktop\//);
  assert.equal(fallback.session_id, "sess-fallback");

  await writeFile(join(dir, "client-shapes.json"), JSON.stringify({
    codex: {
      Originator: ["Codex Desktop"],
      "User-Agent": ["Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1209.41427)"],
      "X-Codex-Beta-Features": ["remote_compaction_v2"],
      "X-Codex-Exclude": ["tools,usage.attribution"],
      Authorization: ["Bearer should-never-pass"],
      "X-Magpie-Account": ["evil-override"],
      "X-Bad-Value": ["line1\r\nEvil: 1"],
    },
  }));
  const loaded = await resolveClientIdentityHeaders("codex", { configDir: dir, session: "sess-live" });
  assert.equal(loaded.originator, "Codex Desktop");
  assert.equal(loaded["user-agent"], "Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1209.41427)");
  assert.equal(loaded["x-codex-beta-features"], "remote_compaction_v2");
  assert.equal(loaded["x-codex-exclude"], "tools,usage.attribution");
  assert.equal(loaded.session_id, "sess-live");
  assert.equal(loaded.authorization, undefined);
  assert.equal(loaded["x-magpie-account"], undefined);
  assert.equal(loaded["x-bad-value"], undefined);
});

test("Gateway.generate and sampleFingerprint replace user-agent cleanly without duplication when clientIdentity is codex", async t => {
  const configDir = await temporary(t);
  const shapeUA = "Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1209.41427)";
  await writeFile(join(configDir, "client-shapes.json"), JSON.stringify({
    codex: {
      Originator: ["Codex Desktop"],
      "User-Agent": [shapeUA],
      "X-Codex-Beta-Features": ["remote_compaction_v2"],
    },
  }));
  const upstream = await fingerprintGateway(t, {
    handler: ({ payload, complete }) => {
      const prompt = payload.messages?.[0]?.content || payload.input?.[0]?.content || "";
      complete(prompt.includes("pelican") ? FIXTURE_HTML : numberReply(320));
    },
  });
  const gateway = new Gateway({ url: upstream.url, configDir });

  // 1. Default generation preserves plugin User-Agent and omits Codex headers.
  await gateway.generate({ model: "fixture/chat", messages: [{ role: "user", content: "pelican" }], stream: true });
  const defaultGen = upstream.seen.requests.at(-1).headers;
  assert.match(defaultGen["user-agent"], /^magpie-pelican-bench\//);
  assert.equal(defaultGen.originator, undefined);
  assert.equal(defaultGen.session_id, undefined);

  // 2. Codex generation replaces User-Agent (single value, no comma concatenation) and sets Originator/X-Codex/session_id.
  await gateway.generate(
    { model: "fixture/chat", messages: [{ role: "user", content: "pelican" }], stream: true },
    { clientIdentity: "codex", session: "session-gen-1" },
  );
  const codexGen = upstream.seen.requests.at(-1).headers;
  assert.equal(codexGen["user-agent"], shapeUA);
  assert.ok(!codexGen["user-agent"].includes("magpie-pelican-bench"));
  assert.equal(codexGen.originator, "Codex Desktop");
  assert.equal(codexGen["x-codex-beta-features"], "remote_compaction_v2");
  assert.equal(codexGen.session_id, "session-gen-1");

  // 3. Fingerprint sampling replaces User-Agent cleanly under codex and keeps default under default.
  await sampleFingerprint(
    gateway,
    { model: "fixture/responses", api: "responses", effort: "", maxTokens: 1024, strict: false, serviceTier: "default", account: "", clientIdentity: "codex" },
    { prompt: "list 320 numbers", expected_count: 320 },
  );
  const codexFp = upstream.seen.requests.at(-1).headers;
  assert.equal(codexFp["user-agent"], shapeUA);
  assert.ok(!codexFp["user-agent"].includes("magpie-pelican-bench"));
  assert.equal(codexFp.originator, "Codex Desktop");
  assert.equal(codexFp["x-codex-beta-features"], "remote_compaction_v2");
  assert.ok(codexFp.session_id);

  await sampleFingerprint(
    gateway,
    { model: "fixture/responses", api: "responses", effort: "", maxTokens: 1024, strict: false, serviceTier: "default", account: "" },
    { prompt: "list 320 numbers", expected_count: 320 },
  );
  const defaultFp = upstream.seen.requests.at(-1).headers;
  assert.match(defaultFp["user-agent"], /^magpie-pelican-bench\//);
  assert.equal(defaultFp.originator, undefined);
});

test("normalizeParameters canonicalizes default clientIdentity by omission and preserves codex", () => {
  assert.deepEqual(normalizeParameters("candy", { maxTokens: 0, timeoutMs: 0, concurrency: 0, clientIdentity: "default" }), {
    maxTokens: 0, timeoutMs: 0, concurrency: 0, api: "auto",
  });
  assert.deepEqual(normalizeParameters("candy", { maxTokens: 0, timeoutMs: 0, concurrency: 0, clientIdentity: "codex" }), {
    maxTokens: 0, timeoutMs: 0, concurrency: 0, api: "auto", clientIdentity: "codex",
  });
  assert.throws(() => normalizeParameters("pelican", { clientIdentity: "claude" }), error => error.status === 400);
});

test("runner, retest, comparison, favorites, and config-transfer preserve codex clientIdentity end-to-end", async t => {
  const configDir = await temporary(t);
  await writeFile(join(configDir, "client-shapes.json"), JSON.stringify({
    codex: { Originator: ["Codex Desktop"], "User-Agent": ["Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64)"] },
  }));
  const upstream = await fingerprintGateway(t, {
    handler: ({ payload, complete }) => {
      const prompt = payload.messages?.[0]?.content || payload.input?.[0]?.content || "";
      complete(prompt.includes("不放回") ? "最终答案：21" : FIXTURE_HTML);
    },
  });
  const dir = await temporary(t);
  const store = new RunStore(dir); await store.init();
  const gateway = new Gateway({ url: upstream.url, configDir });
  const runner = new Runner({ store, gateway });
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  t.after(async () => { await favorites.close(); await runner.close(); });

  // Run with codex and verify retest preserves clientIdentity
  const [created] = await runner.submit({ kind: "candy", maxTokens: 128, clientIdentity: "codex", models: [{ id: "fixture/chat", effort: "" }] });
  await waitFor(() => runner.get(created.id).status === "completed");
  const finished = runner.get(created.id);
  assert.equal(finished.clientIdentity, "codex");
  assert.equal(upstream.seen.requests.at(-1).headers.originator, "Codex Desktop");

  const catalogModel = (await runner.models()).find(m => m.id === "fixture/chat");
  const cond = originalConditions(finished, catalogModel);
  assert.equal(cond.clientIdentity, "codex");

  const retestRes = await runner.retest({ runIds: [finished.id], operationId: randomUUID() });
  await waitFor(() => runner.get(retestRes.runs[0].id).status === "completed");
  assert.equal(runner.get(retestRes.runs[0].id).clientIdentity, "codex");
  assert.equal(upstream.seen.requests.at(-1).headers.originator, "Codex Desktop");

  // Condition profiles & trend separate codex vs default
  const defaultRecord = { ...finished, id: randomUUID(), clientIdentity: undefined };
  assert.equal(conditionProfile(finished).clientIdentity, "codex");
  assert.equal(conditionProfile(defaultRecord).clientIdentity, "default");
  assert.equal(recentTrend(finished, [finished, defaultRecord]).attempts, 1);

  // Favorites, savePlan, comparisonKey & dispatch
  const fav = await favorites.save({ modelId: "fixture/chat", maxTokens: 128, clientIdentities: { candy: "codex" } });
  assert.deepEqual(fav.clientIdentities, { pelican: "default", candy: "codex" });
  assert.notEqual(
    comparisonKey(fav, "candy", catalogModel),
    comparisonKey({ ...fav, clientIdentities: undefined }, "candy", catalogModel),
  );
  await favorites.savePlan({ favoriteIds: [fav.id], kinds: ["pelican"], parameters: { clientIdentity: "codex" } });
  const restored = restoreFavoritesState(structuredClone(favorites.state));
  assert.deepEqual(restored.favorites[0].clientIdentities, { pelican: "codex", candy: "codex" });

  const dispatched = await favorites.run({ ids: [fav.id], kinds: ["candy"] });
  await waitFor(() => runner.get(dispatched.runs[0].id).status === "completed");
  assert.equal(readClientIdentity(runner.get(dispatched.runs[0].id)), "codex");
  assert.equal(upstream.seen.requests.at(-1).headers.originator, "Codex Desktop");
});

test("ConfigTransfer exports and imports clientIdentities and rejects invalid clientIdentity values", async t => {
  const env = await enhancementSetup(t), config = new ConfigTransfer(env);
  const fav = await env.favorites.save({
    modelId: "fixture/one",
    clientIdentities: { candy: "codex", pelican: "default" },
    fingerprint: { clientIdentity: "codex" },
  });
  const doc = config.export({ shareMode: true });
  assert.deepEqual(doc.payload.favorites[0].parameters.clientIdentities, { pelican: "default", candy: "codex" });
  assert.equal(doc.payload.favorites[0].fingerprint.clientIdentity, "codex");

  await env.favorites.save({ id: fav.id, modelId: fav.modelId, clientIdentities: { candy: "default", pelican: "default" }, fingerprint: { clientIdentity: "default" } });
  assert.equal(env.favorites.state.favorites[0].clientIdentities, undefined);
  assert.equal(env.favorites.state.favorites[0].fingerprint.clientIdentity, undefined);

  const preview = await config.preview({ document: doc, choices: { targets: { "target-1": "overwrite" } } });
  await config.apply({ token: preview.token, confirm: true });
  assert.deepEqual(env.favorites.state.favorites[0].clientIdentities, { pelican: "default", candy: "codex" });
  assert.equal(env.favorites.state.favorites[0].fingerprint.clientIdentity, "codex");

  doc.payload.favorites[0].parameters.clientIdentities.candy = "invalid";
  doc.digest = configDigest(doc.payload);
  assert.throws(() => config.validate(doc), error => error.status === 400);
});

test("UI client-identity control omits default and sends codex across pelican, fingerprint, and candy", async t => {
  const created = [];
  const model = { id: "fixture/one", name: "Fixture One", provider: "fixture", providerName: "Fixture", efforts: [] };
  const boot = { models: [model], runs: [], defaultPrompt: "animate", candyAvailable: true, fingerprintAvailable: true, favoritesAvailable: true, favorites: { favorites: [], plans: [], concurrency: 3 } };
  const ui = await uiHarness({
    bootstrap: boot,
    create: body => {
      created.push(body);
      return { runs: [{ id: randomUUID(), batchId: randomUUID(), kind: body.kind || "pelican", model: model.id, modelName: model.name, status: "queued", createdAt: new Date().toISOString(), ...(body.clientIdentity ? { clientIdentity: body.clientIdentity } : {}) }] };
    },
  });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0];
  pick.checked = true; await pick.fire("change");

  // Default omits clientIdentity
  assert.equal(ui.elements.get("client-identity").value, "default");
  assert.equal(ui.elements.get("client-identity-help").hidden, true);
  await ui.elements.get("generate").fire("click");
  assert.equal(Object.hasOwn(created.at(-1), "clientIdentity"), false);

  // Switching to codex shows help and sends clientIdentity: "codex" across all 3 modes
  ui.elements.get("client-identity").value = "codex";
  await ui.elements.get("client-identity").fire("change");
  assert.equal(ui.elements.get("client-identity-help").hidden, false);
  await ui.elements.get("generate").fire("click");
  assert.equal(created.at(-1).clientIdentity, "codex");

  await ui.elements.get("fingerprint-tab").fire("click");
  await ui.elements.get("generate").fire("click");
  assert.equal(created.at(-1).kind, "fingerprint");
  assert.equal(created.at(-1).clientIdentity, "codex");

  await ui.elements.get("candy-tab").fire("click");
  await ui.elements.get("generate").fire("click");
  assert.equal(created.at(-1).kind, "candy");
  assert.equal(created.at(-1).clientIdentity, "codex");
});
