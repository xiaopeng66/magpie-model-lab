import test from "node:test";
import assert from "node:assert/strict";
import { confirmClick, uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";
import { startTestServer as startServer, temporary, FIXTURE_HTML } from "./helpers.mjs";
import { fingerprintGateway, referenceFixture, numberReply } from "./fingerprint-helpers.mjs";
import { normalizeTarget } from "../lib/targets.mjs";
const favorite = { id: "f44a6b2a-416c-497a-af1f-5ba6efa5f9cc", modelId: "fixture/one", modelName: "Fixture · Supplier", provider: "fixture", providerName: "Supplier", available: true,
  effort: "", maxTokens: 32000, prompt: "animate", concurrency: { candy: 3, fingerprint: 3, pelican: 2 }, fingerprint: { api: "auto", strict: false, serviceTier: "default", account: "" }, compareKeys: { candy: "same" } };
const model = { id: favorite.modelId, name: favorite.modelName, provider: favorite.provider, providerName: favorite.providerName, efforts: ["low"] };
const plan = { id: "plan", revision: 1, favoriteIds: [favorite.id], kinds: ["candy"], enabled: true, name: "糖果", mode: "times", times: ["08:00", "08:01", "08:02"], days: [0, 1, 2, 3, 4, 5, 6], timeZone: "Asia/Shanghai",
  today: { date: "2026-11-14", slots: [0, 1, 2].map(i => ({ key: "slot-" + i, label: "08:0" + i, state: "started" })) } };
const runs = [21, 29, null].map((answer, index) => ({ id: `run-${index}`, batchId: `batch-${index}`, favoriteId: favorite.id, compareKey: "same", kind: "candy", model: model.id, modelName: model.name, provider: model.provider, providerName: model.providerName,
  plans: [{ id: plan.id, triggerKey: "slot-" + index }], createdAt: `2026-11-14T00:0${index}:00Z`, status: index === 2 ? "error" : "completed", candy: { answer, verdict: index === 2 ? "incomplete" : answer === 21 ? "match" : "mismatch", version: "shape-choice-v1" } }));
const boot = { models: [model], runs, defaultPrompt: "animate", candyPrompt: "糖果题", candyVersion: "shape-choice-v1", candyAvailable: true, favoritesAvailable: true, fingerprintAvailable: true,
  favorites: { favorites: [favorite], plans: [plan], enabled: true, concurrency: 3 }, batchCleanup: true, version: "test", dataDir: "test-dir" };

async function targetAddition(context, { manual = false, failAt, lostReply, staleList, pending, only, failedReads = {}, existing = [] } = {}) {
  const accounts = ["auto", "second", "third"].map(id => ({ id, name: `账号 ${id}` }));
  const saved = account => ({ ...favorite, ...normalizeTarget({ modelId: model.id, account }), id: account.id || favorite.id });
  const state = { ...boot.favorites, plans: [], favorites: [saved({ mode: "auto" }), ...existing.map(id => saved({ mode: "pinned", id }))] };
  const posts = [], reads = [], scrolls = [], readFailures = { ...failedReads };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [], accountsAvailable: true, favorites: state }, accounts: () => accounts,
    favorites: async (path, body) => {
      if (path === "api/favorites") {
        reads.push(posts.length);
        if (readFailures[posts.length] > 0) {
          readFailures[posts.length]--;
          throw new Error("模拟核对失败");
        }
        if (staleList && posts.length === staleList) throw new Error("模拟刷新失败");
        return state;
      }
      assert.equal(path, "api/favorites/save");
      posts.push(body.account.id);
      if (pending) await pending;
      if (posts.length === failAt) throw new Error("模拟写入失败");
      const entry = saved(body.account);
      if (!state.favorites.some(item => item.targetKey === entry.targetKey)) state.favorites.push(entry);
      if (posts.length === lostReply) throw new SyntaxError("Unexpected end of JSON input");
      return { favorite: entry };
    } });
  context.after(() => ui.closeStream());
  const get = id => ui.elements.get(id), drawer = get("drawer-content");
  const action = label => ui.descendants(drawer, "button").find(control => control.textContent === label);
  const checked = () => ui.descendants(drawer, "input").filter(control => control.dataset.accountId && control.checked).map(control => control.dataset.accountId);
  await waitFor(() => get("model-list").querySelector("input"));
  if (manual) {
    const pick = get("model-list").querySelector("input"); pick.checked = true; await pick.fire("change");
    await get("selected-models").querySelector(".account-target-button").fire("click");
  } else {
    await get("favorites-tab").fire("click"); await get("favorite-manage").fire("click");
    await action("编辑").fire("click"); await action("添加为新账号目标").fire("click");
  }
  await waitFor(() => ui.descendants(drawer, "input").some(control => control.dataset.accountId));
  const feedback = ui.descendants(drawer, "p").find(item => item.getAttribute("tabindex") === "-1");
  feedback.scrollIntoView = ({ block }) => scrolls.push(block);
  const all = ui.descendants(drawer, "input").find(control => control.getAttribute("aria-label") === "全选可用账号");
  const selection = only ? ui.descendants(drawer, "input").find(control => control.dataset.accountId === only) : all;
  selection.checked = true; await selection.fire("change");
  const apply = get("drawer-footer").querySelector(".primary"); apply.focus();
  if (manual) await apply.fire("click");
  const submit = manual ? get("favorite-selected") : apply;
  if (manual) get("favorite-selected-progress").scrollIntoView = ({ block }) => scrolls.push(block);
  submit.focus();
  return { ui, get, posts, reads, drawer, checked, submit, all, state, feedback, scrolls };
}

test("adding new account targets keeps only unfinished targets selected after a partial save", async context => {
  const { ui, get, posts, reads, drawer, checked, submit, all, feedback, scrolls } = await targetAddition(context, { failAt: 2 });
  await submit.fire("click");
  assert.deepEqual(posts, ["auto", "second"]);
  assert.equal(reads.at(-1), 2);
  assert.match(drawer.textContent, /已确认 1\/3.*模拟写入失败/);
  assert.deepEqual(checked(), ["second", "third"]);
  assert.equal(all.indeterminate, true);
  assert.equal(submit.disabled, false);
  assert.equal(ui.document.activeElement, feedback);
  assert.deepEqual(scrolls, ["nearest"]);
  await submit.fire("click");
  assert.deepEqual(posts, ["auto", "second", "second", "third"]);
  assert.equal(get("favorite-drawer").hidden, true);
  assert.equal(get("favorite-count").textContent, "4");
});

test("adding new account targets reconciles a lost reply with existing and unattempted accounts", async context => {
  const { posts, checked, submit, get } = await targetAddition(context, { existing: ["auto"], lostReply: 1 });
  await submit.fire("click");
  assert.deepEqual(posts, ["second"]);
  assert.deepEqual(checked(), ["third"]);
  await submit.fire("click");
  assert.deepEqual(posts, ["second", "third"]);
  assert.equal(get("favorite-drawer").hidden, true);
});

test("already saved accounts alone do not rewrite any target", async context => {
  const { submit, drawer, posts, get } = await targetAddition(context, { existing: ["auto", "second", "third"] });
  await submit.fire("click");
  assert.deepEqual(posts, []);
  assert.match(drawer.textContent, /已在收藏/);
  assert.equal(get("favorite-drawer").hidden, false);
});

test("retry confirms a saved account after both its reply and the list read failed", async context => {
  const { get, drawer, checked, posts, submit } = await targetAddition(context, { only: "second", lostReply: 1, failedReads: { 1: 2 } });
  await submit.fire("click");
  assert.deepEqual(posts, ["second"]);
  assert.deepEqual(checked(), ["second"]);
  assert.match(drawer.textContent, /已确认 0\/1.*未能读取保存回执.*列表刷新失败/);
  assert.doesNotMatch(drawer.textContent, /Unexpected end/);
  await submit.fire("click");
  assert.deepEqual(posts, ["second"]);
  assert.match(drawer.textContent, /无法核对.*本次未提交/);
  await submit.fire("click");
  assert.deepEqual(posts, ["second"]);
  assert.equal(get("favorite-drawer").hidden, true);
  assert.equal(get("favorite-count").textContent, "2");
});

for (const manual of [false, true]) {
  const entry = manual ? "manual selection" : "account manager";
  test(`${entry} reports a confirmed write separately from a failed refresh`, async context => {
    const { submit, posts, get } = await targetAddition(context, { manual, staleList: 3 });
    await submit.fire("click");
    assert.deepEqual(posts, ["auto", "second", "third"]);
    assert.equal(get("favorite-drawer").hidden, true);
    assert.match(get("favorite-status").textContent, /已确认 3.*刷新失败.*核对/);
    assert.doesNotMatch(get("notice").textContent, /已添加/);
  });
}

test("manual selection refreshes a partial save and rechecks the list before retrying the missing accounts", async context => {
  const { submit, posts, reads, get } = await targetAddition(context, { manual: true, failAt: 2 });
  await submit.fire("click");
  assert.deepEqual(posts, ["auto", "second"]);
  assert.equal(reads.at(-1), 2);
  assert.match(get("form-error").textContent, /已确认 1\/3.*模拟写入失败/);
  await submit.fire("click");
  assert.deepEqual(posts, ["auto", "second", "second", "third"]);
  assert.equal(get("favorites-tab").getAttribute("aria-selected"), "true");
  assert.equal(get("form-error").hidden, true);
});

test("manual selection keeps keyboard focus during saving and lands on the automatic test tab", async context => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  context.after(release);
  const { ui, submit, posts, get, scrolls } = await targetAddition(context, { manual: true, pending });
  const saving = submit.fire("click");
  try {
    await waitFor(() => posts.length === 1);
    const progress = get("favorite-selected-progress");
    assert.ok(progress && !progress.hidden, "saving has an in-place progress message");
    assert.equal(ui.document.activeElement, progress);
    assert.deepEqual(scrolls, ["nearest"]);
    assert.equal(submit.disabled, true);
  } finally { release(); await saving; }
  assert.equal(get("favorites-tab").getAttribute("aria-selected"), "true");
  assert.equal(ui.document.activeElement, get("favorites-tab"));
  assert.equal(get("favorite-selected-progress").hidden, true);
});

test("manual selection completing in the background leaves a newly opened account drawer in place", async context => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  context.after(release);
  const { ui, get, posts, submit } = await targetAddition(context, { manual: true, pending });
  const saving = submit.fire("click");
  await waitFor(() => posts.length === 1);
  await get("selected-models").querySelector(".account-target-button").fire("click");
  release(); await saving;
  assert.equal(get("current-tab").getAttribute("aria-selected"), "true");
  assert.equal(get("drawer-title").textContent, "选择账号");
  assert.equal(ui.document.activeElement, get("drawer-title"));
  assert.match(get("favorite-selected-result").textContent, /已确认 3 个.*目标/);
});

test("manual selection reports a late failure without moving focus on another manual tab", async context => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  context.after(release);
  const { ui, get, posts, submit } = await targetAddition(context, { manual: true, failAt: 2, pending });
  const saving = submit.fire("click");
  await waitFor(() => posts.length === 1);
  const other = get("candy-tab"); other.focus(); await other.fire("click");
  get("notice").textContent = "其他任务的提示"; get("notice").hidden = false;
  release(); await saving;
  assert.equal(other.getAttribute("aria-selected"), "true");
  assert.equal(ui.document.activeElement, other);
  assert.equal(get("form-error").hidden, true);
  assert.equal(get("notice").textContent, "其他任务的提示");
  assert.match(get("favorite-selected-result").textContent, /已确认 1\/3.*模拟写入失败/);
  assert.equal(get("favorite-selected-result").hidden, false);
  await get("current-tab").fire("click");
  assert.equal(get("favorite-selected-result").hidden, true);
});

test("a late account target reply cannot dismiss or write feedback into another drawer", async context => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { get, posts, submit } = await targetAddition(context, { pending });
  const adding = submit.fire("click");
  await waitFor(() => posts.length);
  await get("drawer-close").fire("click"); await get("favorite-add").fire("click");
  release(); await adding;
  assert.equal(get("drawer-title").textContent, "添加自动测试模型");
  assert.equal(get("favorite-drawer").hidden, false);
  assert.equal(get("drawer-status").hidden, true);
  assert.doesNotMatch(get("notice").textContent, /已添加/);
});

test("Escape returns the add drawer to its opener, falling back to the header after the first model is saved", async t => {
  const state = { ...boot.favorites, favorites: [], plans: [] };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [], favorites: state }, favorites: async (path, body) => {
    if (path === "api/favorites/save" && body.modelId === favorite.modelId) state.favorites.push(favorite);
    return state;
  } });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  const empty = ui.elements.get("favorite-empty"), emptyAdd = ui.elements.get("favorite-empty-add"), headerAdd = ui.elements.get("favorite-add");
  empty.append(emptyAdd);
  assert.equal(empty.hidden, false);
  for (const opener of [emptyAdd, headerAdd]) {
    await opener.fire("click", { currentTarget: opener });
    assert.equal(ui.elements.get("favorite-drawer").hidden, false);
    await ui.elements.get("favorite-drawer").fire("keydown", { key: "Escape" });
    assert.equal(ui.elements.get("favorite-drawer").hidden, true);
    assert.ok(ui.document.activeElement === opener, "Escape should restore the actual add button");
  }
  await emptyAdd.fire("click", { currentTarget: emptyAdd });
  const pick = ui.descendants(ui.elements.get("drawer-content"), "input").find(control => control.type === "checkbox");
  pick.checked = true; await pick.fire("change");
  await ui.descendants(ui.elements.get("drawer-footer"), "button").find(control => control.textContent.startsWith("添加模型")).fire("click");
  assert.equal(empty.hidden, true);
  assert.equal(ui.elements.get("favorite-drawer").hidden, true);
  assert.ok(ui.document.activeElement === headerAdd, "the hidden empty-state button should fall back to the header add button");
});

async function modelEditor(context, kind, { models = [model], favorites = [], request } = {}) {
  const state = { ...boot.favorites, plans: [], favorites };
  const ui = await uiHarness({ bootstrap: { ...boot, models, runs: [], favorites: state }, favorites: request || (() => state) });
  context.after(() => ui.closeStream());
  const get = id => ui.elements.get(id);
  await waitFor(() => get("model-list").querySelector("input"));
  await get("favorites-tab").fire("click");
  await get(`favorite-${kind}`).fire("click");
  const content = get("drawer-content"), save = get("drawer-footer").querySelector(".primary");
  const picks = () => content.querySelectorAll("input").filter(control => control.type === "checkbox");
  const more = () => content.querySelectorAll("button").find(control => control.textContent === "显示更多");
  const prepare = async () => {
    if (kind === "add") {
      for (const pick of picks()) { pick.checked = true; await pick.fire("change"); }
    } else {
      const limit = content.querySelector("input"); limit.value = "4"; await limit.fire("input");
    }
    save.focus();
  };
  return { ui, get, content, save, picks, more, prepare };
}

for (const key of ["Escape", "Tab", "Shift+Tab"]) test(`drawer recovers ${key} when a disabled choice leaves focus on the body`, async context => {
  const { ui, get, picks } = await modelEditor(context, "add", { favorites: [favorite] });
  assert.equal(picks()[0].disabled, true);
  ui.document.body = ui.document.createElement("body");
  ui.document.body.focus();
  const expected = key === "Escape" ? get("favorite-add") : key === "Tab" ? get("drawer-close") : get("drawer-footer").querySelector("button");
  let prevented = false;
  ui.dispatch("keydown", { key: key === "Escape" ? key : "Tab", shiftKey: key === "Shift+Tab", target: ui.document.body, preventDefault() { prevented = true; } });
  assert.equal(get("favorite-drawer").hidden, key === "Escape");
  assert.ok(ui.document.activeElement === expected, `${key} should restore focus`);
  assert.equal(prevented, true);
});

test("drawer body shortcuts ignore composition, handled keys, other controls, confirmations and closed drawers", async context => {
  const { ui, get } = await modelEditor(context, "add", { favorites: [favorite] });
  ui.document.body = ui.document.createElement("body");
  const body = ui.document.body;
  const dispatch = details => ui.dispatch("keydown", { key: "Escape", target: body, preventDefault() { assert.fail("unexpected interception"); }, ...details });
  body.focus();
  for (const details of [{ isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }, { key: "Enter" }, { target: get("favorites-tab") }]) dispatch(details);
  get("drawer-close").focus(); dispatch({});
  get("confirm-dialog").showModal(); body.focus();
  dispatch({}); dispatch({ key: "Tab" });
  assert.equal(get("favorite-drawer").hidden, false);
  assert.ok(ui.document.activeElement === body);
  get("confirm-dialog").close();
  await get("drawer-close").fire("click");
  body.focus(); dispatch({}); dispatch({ key: "Tab" });
  assert.ok(ui.document.activeElement === body);
});

test("model editor expansion skips saved choices and keeps focus inside even if the last page is disabled", async context => {
  const models = Array.from({ length: 121 }, (_, index) => ({ ...model, id: `fixture/${index}`, name: `Model ${index}` }));
  const favorites = [60, 120].map(index => ({ ...favorite, id: `fav-${index}`, modelId: models[index].id }));
  const { ui, content, picks, more } = await modelEditor(context, "add", { models, favorites });
  assert.equal(picks().length, 60);
  const selected = picks()[0]; selected.checked = true; await selected.fire("change");
  more().focus(); await more().fire("click");
  assert.equal(picks().length, 120);
  assert.equal(picks()[0].checked, true);
  assert.equal(picks()[60].disabled, true);
  assert.ok(ui.document.activeElement === picks()[61]);
  more().focus(); await more().fire("click");
  assert.equal(picks().length, 121);
  assert.ok(content.contains(ui.document.activeElement) && !ui.document.activeElement.disabled);
});

test("model editor management moves focus to the first newly revealed edit button on each page", async context => {
  const favorites = Array.from({ length: 61 }, (_, index) => ({ ...favorite, id: `fav-${index}`, modelId: `fixture/${index}`, modelName: `Model ${index}` }));
  const { ui, get, more } = await modelEditor(context, "manage", { favorites });
  for (const name of ["编辑 Model 30", "编辑 Model 60"]) {
    more().focus(); await more().fire("click");
    assert.equal(ui.document.activeElement.getAttribute("aria-label"), name);
    assert.ok(get("favorite-drawer").contains(ui.document.activeElement));
  }
});

test("model editor exposes a clipped name and its own ID without extra stops for short names", async context => {
  const prefix = "Research-LongContext-Multilingual-Vision-Reasoning-Instruct-2026-12-Edition-Variant-";
  const siblings = [25, 26].map(number => ({ ...favorite, id: `fav-${number}`, modelId: `fixture/model-${number}`, modelName: prefix + number }));
  const { ui, content, get } = await modelEditor(context, "manage", { favorites: [favorite, ...siblings] });
  const showOverflow = heading => { heading.scrollHeight = heading.clientHeight + 16; ui.dispatch("resize"); };
  const rows = content.querySelectorAll(".editor-list-row");
  for (const [index, row] of rows.slice(1).entries()) {
    showOverflow(row.querySelector("h3"));
    const reveal = row.querySelector("summary");
    assert.ok(reveal, "clipped names must provide a keyboard and touch disclosure");
    assert.equal(reveal.textContent, prefix + (25 + index));
    assert.ok(row.querySelector("details").textContent.includes(`fixture/model-${25 + index}`));
  }
  assert.equal(rows[0].querySelector("summary"), null);
  const edit = rows[2].querySelector("button");
  assert.equal(edit.getAttribute("aria-label"), "编辑 " + prefix + "26");
  await edit.fire("click");
  showOverflow(content.querySelector("h3"));
  assert.equal(content.querySelector("summary").textContent, prefix + "26");
  assert.ok(content.querySelector("details").textContent.includes("fixture/model-26"));
  assert.equal(get("drawer-footer").querySelector(".primary").disabled, true);
});

test("model editor keeps the focused identity in view on resize and retires a redundant disclosure after blur", async context => {
  const siblings = [25, 26].map(number => ({ ...favorite, id: `fav-${number}`, modelId: `fixture/model-${number}`, modelName: `Long model ${number}` }));
  const { ui, content } = await modelEditor(context, "manage", { favorites: siblings });
  const headings = content.querySelectorAll(".favorite-model-name");
  for (const heading of headings) heading.scrollHeight = heading.clientHeight + 16;
  ui.dispatch("resize");
  const identities = content.querySelectorAll("details"), scrolled = [];
  assert.equal(identities.length, 2);
  for (const [index, identity] of identities.entries()) {
    identity.open = true;
    identity.scrollIntoView = ({ block }) => scrolled.push([index, block]);
  }
  const summary = identities[1].querySelector("summary");
  summary.focus();
  for (const heading of headings) heading.scrollHeight = heading.clientHeight;
  ui.dispatch("resize");
  assert.deepEqual(scrolled, [[1, "nearest"]]);
  assert.equal(content.querySelectorAll("summary").length, 2);
  identities[1].open = false;
  await identities[1].fire("toggle");
  assert.ok(ui.document.activeElement === summary && content.contains(summary));
  const edit = content.querySelectorAll(".editor-list-row")[1].querySelector("button");
  edit.focus(); await summary.fire("blur");
  assert.ok(ui.document.activeElement === edit);
  assert.equal(content.querySelectorAll("summary").length, 1);
  assert.ok(content.contains(headings[1]));
});

test("model editor restores both scroll containers after staging a tail edit on a short screen", async context => {
  const favorites = Array.from({ length: 26 }, (_, index) => ({ ...favorite, id: `fav-${index}`, modelId: `fixture/${index}`, modelName: `Model ${index}` }));
  const { ui, content, get } = await modelEditor(context, "manage", { favorites });
  content.scrollTop = 161;
  content.querySelector(".manager-list").scrollTop = 1119;
  await content.querySelectorAll(".editor-list-row").at(-1).querySelector("button").fire("click");
  assert.equal(content.scrollTop, 0);
  const selector = content.querySelectorAll("select").find(control => control.getAttribute("aria-label") === "糖果请求接口");
  selector.value = "chat_completions"; await selector.fire("change");
  await get("drawer-footer").querySelector(".primary").fire("click");
  assert.equal(content.scrollTop, 161);
  assert.equal(content.querySelector(".manager-list").scrollTop, 1119);
  assert.ok(content.querySelectorAll(".editor-list-row").at(-1).textContent.includes("已编辑"));
  assert.ok(ui.document.activeElement === get("drawer-title"));
});

test("model editor locks a pending selection, restores focus on failure and retries only the failed model", async context => {
  const models = [model, { ...model, id: "fixture/two", name: "Two" }], posts = [], pending = Promise.withResolvers();
  const state = { ...boot.favorites, plans: [], favorites: [] };
  const { ui, get, content, save, picks, prepare } = await modelEditor(context, "add", { models, request: async (path, body) => {
    if (path === "api/favorites") return state;
    posts.push(body.modelId);
    if (posts.length === 2) { await pending.promise; throw new Error("model unavailable"); }
    state.favorites.push({ ...favorite, id: `fav-${posts.length}`, modelId: body.modelId });
    return { favorite: state.favorites.at(-1) };
  } });
  context.after(() => pending.resolve());
  await prepare(); const waiting = save.fire("click");
  await waitFor(() => posts.length === 2);
  assert.ok(content.querySelectorAll("input, select").every(control => control.disabled));
  assert.ok(ui.document.activeElement === get("drawer-title"));
  await save.fire("click"); pending.resolve(); await waiting;
  assert.match(get("drawer-status").textContent, /model unavailable/);
  assert.ok(ui.document.activeElement === save);
  assert.equal(save.disabled, false);
  assert.deepEqual(picks().map(control => [control.checked, control.disabled]), [[true, true], [true, false]]);
  await save.fire("click");
  assert.deepEqual(posts, ["fixture/one", "fixture/two", "fixture/two"]);
  assert.equal(get("favorite-drawer").hidden, true);
});

for (const outcome of ["success", "refresh failure", "partial write", "also added elsewhere"]) test(`model editor keeps the next selection separate during ${outcome}`, async context => {
  const models = [model, { ...model, id: "fixture/two", name: "Two" }, { ...model, id: "fixture/three", name: "Three" }];
  const pending = Promise.withResolvers(), posts = [], state = { ...boot.favorites, plans: [], favorites: [] };
  const add = modelId => state.favorites.push({ ...favorite, id: `fav-${modelId}`, modelId });
  const { ui, get, content, picks, save } = await modelEditor(context, "add", { models, request: async (path, body) => {
    if (path === "api/favorites") {
      if (posts.length === 1 && outcome === "refresh failure") throw new Error("refresh failed");
      return state;
    }
    posts.push(body.modelId);
    if (posts.length === 1) await pending.promise;
    if (posts.length === 2 && outcome === "partial write") throw new Error("second write failed");
    add(body.modelId);
    if (outcome === "also added elsewhere") add(models[2].id);
    return { ok: true };
  } });
  context.after(() => pending.resolve());
  const select = async index => {
    const choice = picks()[index]; assert.equal(choice.disabled, false);
    choice.focus(); choice.checked = true; await choice.fire("change");
  };
  const partial = outcome === "partial write";
  const list = content.querySelector(".editor-model-list");
  const replace = list.replaceChildren.bind(list);
  list.replaceChildren = (...children) => { replace(...children); list.scrollTop = 0; };
  await select(0); if (partial) await select(1);
  save.focus(); const first = save.fire("click"); await waitFor(() => posts.length === 1);
  assert.equal(picks()[0].disabled, true);
  assert.equal(get("drawer-footer").querySelector(".help").textContent, "新勾选项下次提交");
  list.scrollTop = 96;
  await select(2); assert.equal(save.disabled, true); await save.fire("click");
  pending.resolve(); await first;
  assert.deepEqual(posts, partial ? [model.id, models[1].id] : [model.id]);
  if (outcome === "also added elsewhere") {
    assert.equal(get("favorite-drawer").hidden, true);
    return;
  }
  assert.equal(get("favorite-drawer").hidden, false);
  assert.ok(ui.document.activeElement === picks()[2]);
  assert.equal(list.scrollTop, 96);
  assert.ok(picks()[0].checked && picks()[0].disabled && picks()[2].checked && !picks()[2].disabled);
  assert.equal(save.disabled, false);
  assert.equal(save.textContent, partial ? "添加模型 · 2" : "添加模型 · 1");
  if (outcome === "refresh failure") assert.match(get("drawer-status").textContent, /已添加.*刷新失败.*尚未提交/);
  if (partial) assert.match(get("drawer-status").textContent, /second write failed/);
  await save.fire("click");
  assert.deepEqual(posts, partial ? [model.id, models[1].id, models[1].id, models[2].id] : [model.id, models[2].id]);
  assert.equal(get("favorite-drawer").hidden, true);
});

test("model editor does not offer a duplicate after the list confirms a write with a lost response", async context => {
  const state = { ...boot.favorites, plans: [], favorites: [] }, posts = [];
  const { get, picks, save, prepare } = await modelEditor(context, "add", { request: async (path, body) => {
    if (path === "api/favorites") return state;
    posts.push(body.modelId); state.favorites.push(favorite);
    throw new Error("response lost");
  } });
  await prepare(); await save.fire("click");
  assert.equal(get("favorite-drawer").hidden, false);
  assert.ok(picks()[0].checked && picks()[0].disabled);
  assert.equal(save.disabled, true);
  assert.match(get("drawer-status").textContent, /response lost/);
  await save.fire("click"); assert.deepEqual(posts, [model.id]);
});

test("model editor management keeps a user's changed focus when a delayed save fails", async context => {
  const pending = Promise.withResolvers(); context.after(() => pending.resolve());
  const { ui, get, content, save, prepare } = await modelEditor(context, "manage", { favorites: [favorite], request: async path => {
    if (path === "api/favorites") return boot.favorites;
    await pending.promise; throw new Error("save unavailable");
  } });
  await prepare(); const waiting = save.fire("click");
  assert.ok(ui.document.activeElement === get("drawer-title"));
  get("drawer-close").focus(); pending.resolve(); await waiting;
  assert.ok(ui.document.activeElement === get("drawer-close"));
  assert.equal(content.querySelector("input").value, "4");
  assert.equal(save.disabled, false);
  assert.match(get("drawer-status").textContent, /save unavailable/);
});

test("an uncertain concurrency change is read again before any further write", async context => {
  let writes = 0, reads = 0;
  const editor = await modelEditor(context, "manage", { request: async (path, body) => {
    if (body) { writes++; throw new SyntaxError("truncated"); }
    if (writes && ++reads === 1) throw new Error("list unavailable");
    return { ...boot.favorites, plans: [], favorites: [], concurrency: writes ? 4 : 3 };
  } });
  await editor.prepare(); await editor.save.fire("click");
  assert.equal(editor.save.textContent, "重新核对");
  await editor.save.fire("click");
  assert.equal(writes, 1); assert.equal(reads, 2);
  assert.equal(editor.get("favorite-drawer").hidden, true);
  assert.match(editor.get("favorite-status").textContent, /已核对/);
  assert.doesNotMatch(editor.get("favorite-status").textContent, /移除/);
});

async function removeFirst(editor) {
  const remove = editor.content.querySelectorAll("button").find(control => control.textContent === "移除模型");
  await (await confirmClick(editor.ui, remove)).completion;
  editor.save.focus();
}

for (const receipt of ["lost", "truncated", "incomplete"]) test(`model removal checks current settings without replaying the deletion: ${receipt} reply`, async context => {
  const posts = [];
  const editor = await modelEditor(context, "manage", { favorites: [favorite], request: async (path, body) => {
    if (path === "api/favorites") return posts.length ? { ...boot.favorites, favorites: [], plans: [] } : boot.favorites;
    posts.push(body);
    if (receipt === "lost") throw new TypeError("reply lost");
    if (receipt === "truncated") throw new SyntaxError("truncated");
    return { removed: [] };
  } });
  await removeFirst(editor); await editor.save.fire("click");
  assert.equal(editor.get("favorite-drawer").hidden, true);
  assert.equal(editor.get("favorite-count").textContent, "0");
  assert.match(editor.get("favorite-status").textContent, /已核对.*已移除/);
  assert.doesNotMatch(editor.get("favorite-status").textContent, /设置已保存/);
  assert.ok(editor.ui.document.activeElement === editor.get("favorite-manage"));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].removeIds, [favorite.id]);
  assert.equal(posts[0].expected.concurrency, 3);
  assert.equal(posts[0].expected.favorites[0].id, favorite.id);
  assert.deepEqual(posts[0].expected.favorites[0].plans, []);
});

for (const outcome of ["removed", "unchanged", "read-only", "invalid list", "missing ID", "missing plan target"]) test(`a second click only rechecks an uncertain removal: ${outcome}`, async context => {
  let posts = 0, checks = 0;
  const editor = await modelEditor(context, "manage", { favorites: [favorite], request: async path => {
    if (path !== "api/favorites") { posts++; throw new TypeError("reply lost"); }
    if (!posts) return boot.favorites;
    if (++checks === 1) throw new Error("offline");
    if (outcome === "unchanged") return boot.favorites;
    if (outcome === "invalid list") return { favorites: [] };
    if (outcome === "missing ID") return { ...boot.favorites, favorites: [{ ...favorite, id: undefined }], plans: [] };
    if (outcome === "missing plan target") return { ...boot.favorites, favorites: [], plans: [{ ...plan, favoriteIds: undefined }] };
    return { ...boot.favorites, favorites: [], plans: [], readOnly: outcome === "read-only" };
  } });
  await removeFirst(editor); await editor.save.fire("click");
  assert.equal(editor.save.textContent, "重新核对");
  assert.match(editor.get("drawer-status").textContent, /未能确认.*核对/);
  await editor.save.fire("click");
  assert.equal(posts, 1); assert.equal(checks, 2);
  assert.equal(editor.get("favorite-drawer").hidden, outcome === "removed");
  if (outcome === "unchanged") {
    assert.equal(editor.save.textContent, "保存设置");
    assert.match(editor.get("drawer-status").textContent, /未再次提交/);
  } else if (outcome !== "removed") {
    assert.equal(editor.save.textContent, "重新核对");
    assert.match(editor.get("drawer-status").textContent, /未能确认.*核对/);
    assert.doesNotMatch(editor.get("drawer-status").textContent, /已保存|已移除/);
  }
});

test("a reopened model manager cannot duplicate a pending or already applied removal", async context => {
  const pending = Promise.withResolvers(); context.after(() => pending.resolve());
  let posts = 0;
  const editor = await modelEditor(context, "manage", { favorites: [favorite], request: async path => {
    if (path === "api/favorites") return posts ? { ...boot.favorites, favorites: [], plans: [] } : boot.favorites;
    posts++; await pending.promise; throw new TypeError("reply lost");
  } });
  await removeFirst(editor); const saving = editor.save.fire("click");
  await editor.get("drawer-close").fire("click");
  await editor.get("favorite-manage").fire("click");
  editor.save = editor.get("drawer-footer").querySelector(".primary");
  await removeFirst(editor); await editor.save.fire("click");
  assert.match(editor.get("drawer-status").textContent, /正在处理/);
  pending.resolve(); await saving;
  assert.equal(editor.get("favorite-drawer").hidden, false);
  await editor.save.fire("click");
  assert.equal(editor.get("favorite-drawer").hidden, true);
  assert.match(editor.get("favorite-status").textContent, /已核对/);
  assert.equal(posts, 1);
});

test("a valid removal receipt followed by a stale list requires a read before any new deletion", async context => {
  let posts = 0, checks = 0;
  const editor = await modelEditor(context, "manage", { favorites: [favorite], request: async path => {
    if (path !== "api/favorites") { posts++; return { removed: [favorite.id], edited: [], concurrency: 3 }; }
    if (posts && ++checks > 1) return { ...boot.favorites, favorites: [], plans: [] };
    return boot.favorites;
  } });
  await removeFirst(editor); await editor.save.fire("click");
  assert.match(editor.get("drawer-status").textContent, /已保存.*列表.*核对/);
  await editor.get("drawer-close").fire("click");
  await editor.get("favorite-manage").fire("click");
  editor.save = editor.get("drawer-footer").querySelector(".primary");
  await removeFirst(editor);
  assert.equal(editor.save.textContent, "重新核对");
  await editor.save.fire("click");
  assert.equal(posts, 1); assert.equal(checks, 2);
  assert.equal(editor.get("favorite-count").textContent, "0");
});

for (const recovery of ["before reopening", "after reopening", "using the button"]) test(`manager recovery: reconcile a confirmed removal ${recovery}`, async context => {
  let posts = 0, reads = 0;
  const editor = await modelEditor(context, "manage", { favorites: [favorite], request: async path => {
    if (path !== "api/favorites") { posts++; return { removed: [favorite.id], edited: [], concurrency: 3 }; }
    if (!posts) return boot.favorites;
    if (++reads === 1) throw new Error("offline");
    return { ...boot.favorites, favorites: [], plans: [] };
  } });
  const recover = async () => {
    editor.ui.event("favorites", {});
    await waitFor(() => editor.get("favorite-count").textContent === "0");
  };
  await removeFirst(editor); await editor.save.fire("click");
  assert.match(editor.get("drawer-status").textContent, /已保存.*刷新失败/);
  await editor.get("drawer-close").fire("click");
  if (recovery === "before reopening") await recover();
  await editor.get("favorite-manage").fire("click");
  editor.save = editor.get("drawer-footer").querySelector(".primary");
  if (recovery === "before reopening") {
    assert.equal(editor.save.textContent, "保存设置");
    assert.equal(editor.save.disabled, true);
    assert.equal(editor.get("drawer-footer").querySelector(".help").textContent, "");
    const limit = editor.content.querySelector("input"); limit.value = "4"; await limit.fire("input");
    assert.equal(editor.save.textContent, "保存设置");
    assert.equal(editor.save.disabled, false);
  } else {
    if (recovery === "after reopening") {
      const limit = editor.content.querySelector("input"); limit.value = "4"; await limit.fire("input");
      await recover();
    }
    assert.equal(editor.save.textContent, "重新核对");
    assert.equal(editor.save.disabled, false);
    await editor.save.fire("click");
    assert.equal(editor.get("favorite-count").textContent, "0");
    if (recovery === "using the button") assert.equal(editor.get("favorite-drawer").hidden, true);
  }
  assert.equal(posts, 1);
  assert.equal(reads, recovery === "after reopening" ? 3 : 2);
});

for (const difference of ["some remain", "stale plan", "concurrency", "other edit"]) test(`model removal cannot infer a complete save from missing IDs alone: ${difference}`, async context => {
  const other = { ...favorite, id: "ad663108-760d-4005-837e-8d2845ae347d", modelId: "fixture/two", modelName: "Two" };
  const favorites = [favorite, other], posts = [];
  const editor = await modelEditor(context, "manage", { favorites, request: async (path, body) => {
    if (path !== "api/favorites") { posts.push(body); throw new TypeError("reply lost"); }
    if (!posts.length) return { ...boot.favorites, favorites };
    return { ...boot.favorites, favorites: [other], plans: difference === "stale plan" ? [plan] : [], concurrency: difference === "concurrency" ? 7 : 3 };
  } });
  await removeFirst(editor);
  if (difference === "some remain") await removeFirst(editor);
  if (difference === "other edit") {
    await editor.content.querySelectorAll("button").find(control => control.textContent === "编辑").fire("click");
    const tokens = editor.content.querySelector("input"); tokens.value = "123"; await tokens.fire("input");
    await editor.get("drawer-footer").querySelector(".primary").fire("click");
    editor.save = editor.get("drawer-footer").querySelector(".primary");
  }
  await editor.save.fire("click");
  assert.equal(editor.get("favorite-drawer").hidden, false);
  assert.match(editor.get("drawer-status").textContent, /不一致.*重新打开/);
  assert.doesNotMatch(editor.get("drawer-status").textContent, /已保存/);
  await editor.save.fire("click");
  assert.equal(posts.length, 1);
  if (difference === "other edit") assert.equal(posts[0].edits[0].maxTokens, 123);
});

test("a delayed removal check cannot close or write into another drawer", async context => {
  const pending = Promise.withResolvers(); context.after(() => pending.resolve());
  let posts = 0;
  const editor = await modelEditor(context, "manage", { favorites: [favorite], request: async path => {
    if (path !== "api/favorites") { posts++; throw new TypeError("reply lost"); }
    if (!posts) return boot.favorites;
    await pending.promise;
    return { ...boot.favorites, favorites: [], plans: [] };
  } });
  await removeFirst(editor); const waiting = editor.save.fire("click");
  await editor.get("favorite-drawer").fire("keydown", { key: "Escape" });
  await editor.get("favorite-add").fire("click");
  const search = editor.content.querySelector("input"); search.focus();
  pending.resolve(); await waiting;
  assert.equal(posts, 1); assert.equal(editor.get("favorite-count").textContent, "0");
  assert.ok(editor.ui.document.activeElement === search);
  assert.equal(editor.get("drawer-status").hidden, true);
  assert.equal(editor.get("drawer-title").textContent, "添加自动测试模型");
});

for (const kind of ["add", "manage"]) test(`model editor ${kind} reports a committed write separately from a failed list refresh without resubmitting`, async context => {
  const posts = [];
  const { get, content, save, prepare } = await modelEditor(context, kind, { request: async path => {
    if (path !== "api/favorites") { posts.push(path); return kind === "add" ? { ok: true } : { edited: [], removed: [], concurrency: 4 }; }
    if (posts.length) throw new Error("list unavailable");
    return { ...boot.favorites, plans: [], favorites: [] };
  } });
  await prepare(); await save.fire("click");
  assert.equal(get("favorite-drawer").hidden, false);
  assert.match(get("drawer-status").textContent, kind === "add" ? /已添加.*刷新失败/ : /设置已保存.*刷新失败/);
  assert.equal(get("favorite-status").hidden, true);
  assert.equal(save.disabled, true);
  assert.ok(content.querySelectorAll("input, select, button").every(control => control.disabled));
  assert.ok(!content.querySelectorAll(".help").some(item => !item.hidden && item.textContent.includes("点击保存设置")));
  await save.fire("click");
  assert.deepEqual(posts, [kind === "add" ? "api/favorites/save" : "api/favorites/manage"]);
});

test("model editor keeps a confirmed addition disabled if both the next write and refresh fail", async context => {
  const models = [model, { ...model, id: "fixture/two", name: "Two" }], posts = [];
  const { get, picks, save, prepare } = await modelEditor(context, "add", { models, request: async (path, body) => {
    if (path === "api/favorites") {
      if (posts.length) throw new Error("list unavailable");
      return { ...boot.favorites, plans: [], favorites: [] };
    }
    posts.push(body.modelId);
    if (posts.length === 2) throw new Error("second failed");
    return { favorite };
  } });
  await prepare(); await save.fire("click");
  assert.match(get("drawer-status").textContent, /second failed/);
  assert.deepEqual(picks().map(control => [control.checked, control.disabled]), [[true, true], [true, false]]);
  assert.equal(save.disabled, false);
  await save.fire("click");
  assert.deepEqual(posts, ["fixture/one", "fixture/two", "fixture/two"]);
  assert.equal(save.disabled, true);
});

test("model editor late refresh failure cannot replace or lock a newly opened drawer", async context => {
  const pending = Promise.withResolvers(); context.after(() => pending.resolve());
  let committed = false;
  const { ui, get, content, save, prepare } = await modelEditor(context, "manage", { request: async path => {
    if (path === "api/favorites/manage") { await pending.promise; committed = true; return { edited: [], removed: [], concurrency: 4 }; }
    if (committed) throw new Error("list unavailable");
    return { ...boot.favorites, plans: [], favorites: [] };
  } });
  await prepare(); const waiting = save.fire("click");
  await get("favorite-drawer").fire("keydown", { key: "Escape" });
  await get("favorite-add").fire("click");
  const search = content.querySelector("input"); search.focus();
  pending.resolve(); await waiting;
  assert.ok(ui.document.activeElement === search);
  assert.equal(search.disabled, false);
  assert.equal(get("drawer-status").hidden, true);
  assert.equal(get("drawer-title").textContent, "添加自动测试模型");
});

for (const cancel of ['button', 'Escape']) test(`canceling plan deletion with ${cancel} returns focus to the enabled delete control`, async t => {
  const calls = [], ui = await uiHarness({ bootstrap: boot, favorites: async (path, body) => { calls.push([path, body]); return boot.favorites; } });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length);
  await ui.elements.get('favorites-tab').fire('click');
  const settings = ui.descendants(ui.elements.get('favorite-candy-grid'), 'button').find(control => control.getAttribute('aria-label') === '设置 Fixture 的糖果计划');
  await settings.fire('click');
  const removal = ui.descendants(ui.elements.get('drawer-footer'), 'button').find(control => control.textContent === '删除计划');
  removal.focus(); const completion = removal.fire('click');
  assert.equal(ui.elements.get('confirm-dialog').open, true);
  if (cancel === 'button') await ui.elements.get('confirm-cancel').fire('click');
  else await ui.elements.get('confirm-dialog').fire('cancel');
  await completion;
  assert.equal(ui.elements.get('favorite-drawer').hidden, false);
  assert.equal(removal.disabled, false);
  assert.equal(ui.document.activeElement, removal);
  assert.equal(calls.filter(([path]) => path === 'api/schedules/remove').length, 0);
});

test('composition Escape preserves the open plan and draft until an ordinary Escape', async t => {
  const ui = await uiHarness({ bootstrap: boot }); t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get('model-list'), 'input').length);
  await ui.elements.get('favorites-tab').fire('click');
  const settings = ui.descendants(ui.elements.get('favorite-candy-grid'), 'button').find(control => control.getAttribute('aria-label') === '设置 Fixture 的糖果计划');
  await settings.fire('click');
  const field = ui.descendants(ui.elements.get('drawer-content'), 'input')[0]; field.value = '10:00'; field.focus();
  for (const event of [{ key: 'Escape', isComposing: true }, { key: 'Escape', keyCode: 229 }]) {
    await ui.elements.get('favorite-drawer').fire('keydown', event);
    assert.equal(ui.elements.get('favorite-drawer').hidden, false);
    assert.equal(field.isConnected, true); assert.equal(field.value, '10:00');
  }
  await ui.elements.get('favorite-drawer').fire('keydown', { key: 'Escape' });
  assert.equal(ui.elements.get('favorite-drawer').hidden, true);
  assert.equal(ui.document.activeElement, settings);
});

test("candy and favorites tabs disable global generation while history stays separate", async () => {
  const requests = [];
  const ui = await uiHarness({ bootstrap: boot, detail: id => ({ ...runs.find(run => run.id === id), content: "最终答案：21" }), create: body => { requests.push(body); return { runs: [{ ...runs[0], id: "new", batchId: "new" }] }; } });
  assert.ok(ui.elements.get("candy-tab"), "Missing candy tab"); assert.ok(ui.elements.get("favorites-tab"), "Missing favorites tab");
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0]; pick.checked = true; await pick.fire("change");
  await ui.elements.get("candy-tab").fire("click"); assert.equal(ui.elements.get("concurrency").value, "3");
  await ui.elements.get("generate").fire("click"); assert.equal(requests[0].kind, "candy"); assert.equal(requests[0].prompt, undefined);
  await ui.elements.get("favorites-tab").fire("click"); assert.equal(ui.elements.get("generate").disabled, true);
  await ui.elements.get("generate").fire("click"); assert.equal(requests.length, 1);
  await ui.elements.get("history-tab").fire("click"); assert.equal(ui.elements.get("generate").disabled, true);
  assert.equal(ui.elements.get("setup-sidebar").hidden, true);
});

test("favorite candy cards exclude failures from success rate and open each recorded answer", async () => {
  const details = [];
  const ui = await uiHarness({ bootstrap: boot, detail: id => { details.push(id); return { ...runs.find(run => run.id === id), content: "最终答案：29", prompt: "糖果题" }; } });
  assert.ok(ui.elements.get("favorites-tab"), "Missing favorites tab");
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  const grid = ui.elements.get("favorite-candy-grid");
  assert.ok(ui.descendants(grid).some(element => element.textContent === "50%"));
  const bars = ui.descendants(grid, "button").filter(button => button.className.includes("candy-bar"));
  assert.equal(bars.length, 3); assert.deepEqual(bars.map(bar => bar.dataset.verdict), ["match", "mismatch", "incomplete"]);
  const headings = ui.descendants(grid, "h3"); assert.equal(headings[0].textContent, "Fixture");
  await bars[1].fire("click"); assert.equal(ui.elements.get("favorite-drawer").hidden, false);
  assert.ok(details.includes("run-1"));
  assert.ok(ui.descendants(ui.elements.get("drawer-content")).some(element => element.textContent === "最终答案：29"));
  await ui.elements.get("drawer-close").fire("click"); assert.equal(ui.elements.get("favorite-drawer").hidden, true);
});

test("favorite candy cards identify cancellations without counting them as failures or graded results", async t => {
  const active = { ...runs[2], status: "running" };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [runs[0], runs[1], active] } });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  const grid = ui.elements.get("favorite-candy-grid");
  const summary = () => grid.querySelector(".exception-summary").textContent;
  assert.equal(summary(), "请求失败 0 · 中断 0");
  ui.event("run", { run: { ...active, status: "cancelled" } });
  await waitFor(() => grid.querySelectorAll(".candy-bar")[2].getAttribute("aria-label").includes("已取消"));
  assert.equal(summary(), "请求失败 0 · 中断 0 · 已取消 1");
  assert.equal(grid.querySelector(".candy-ratio").textContent, "50%");
  assert.match(grid.querySelector(".candy-metric").textContent, /1 \/ 2 个可判定结果/);
  assert.match(grid.querySelector(".favorite-card-foot").textContent, /已结束 3 \/ 3/);
});

test("each model toggle changes only its own plan and leaves the other enabled", async () => {
  const calls = [], state = structuredClone(boot.favorites), second = { ...favorite, id: "second", modelId: "fixture/two", modelName: "Second" };
  state.favorites.push(second); state.plans.push({ ...plan, id: "plan-two", favoriteIds: [second.id], times: ["10:00"] });
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [], favorites: state }, favorites: async (path, body) => {
    calls.push([path, body]); if (path.endsWith("save")) { state.plans = state.plans.map(p => p.id === body.id ? { ...p, ...body } : p); return { plan: body }; } return state;
  } });
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length); await ui.elements.get("favorites-tab").fire("click");
  const toggle = ui.descendants(ui.elements.get("favorite-candy-grid"), "button").find(e => e.attributes["aria-label"] === "暂停 Fixture 的糖果计划");
  await toggle.fire("click"); assert.equal(state.plans[0].enabled, false); assert.equal(state.plans[1].enabled, true);
  assert.equal(calls.filter(([path]) => path.endsWith("save")).length, 1);
});

async function planActions(context, { enabled = true, kind = "candy", schedule, request }) {
  const current = { ...structuredClone(plan), ...schedule, enabled, kinds: [kind] };
  current.today.slots.push({ key: "future", label: "16:00", at: "2099-11-14T08:00:00Z", state: enabled ? "waiting" : "paused" });
  const favorites = { ...boot.favorites, plans: [current] };
  const posts = [];
  const ui = await uiHarness({ bootstrap: { ...boot, favorites }, favorites: (path, body) => {
    if (body) posts.push([path, body]);
    return posts.length ? request(path, body, current) : favorites;
  } });
  context.after(() => ui.closeStream());
  const get = id => ui.elements.get(id);
  await waitFor(() => get("model-list").querySelector("input"));
  await get("favorites-tab").fire("click");
  if (kind === "pelican") await get("favorite-pelican").fire("click");
  await new Promise(resolve => setImmediate(resolve));
  const cards = get(kind === "candy" ? "favorite-candy-grid" : "favorite-results");
  const gear = () => cards.querySelectorAll("button").find(control => control.getAttribute("aria-label")?.startsWith("设置 Fixture"));
  const toggle = cards.querySelector(".switch");
  const edit = async () => {
    await gear().fire("click");
    const checkbox = get("drawer-content").querySelectorAll("input").find(control => control.getAttribute("aria-label") === "启用此模型的计划");
    checkbox.checked = !enabled; await checkbox.fire("change");
    return { checkbox, save: get("drawer-footer").querySelector(".primary"), remove: get("drawer-footer").querySelector(".plan-delete") };
  };
  return { ui, get, cards, posts, gear, toggle, edit };
}

test('plan toggles send one compact edit baseline even when the old list contains repeated entries', async context => {
  const schedule = { times: Array(35000).fill('08:00'), days: Array(35000).fill(1) };
  const { toggle, posts } = await planActions(context, { schedule, request: (path, body, current) => {
    const paused = { ...current, times: ['08:00'], days: [1], enabled: false };
    return body ? { plan: paused } : { ...boot.favorites, plans: [paused] };
  } });
  await toggle.fire('click');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0][1].expectedPlan.times, ['08:00']);
  assert.deepEqual(posts[0][1].expectedPlan.days, [1]);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
});

for (const operation of ["save", "remove"]) for (const applied of [true, false]) test(`plan receipt: ${operation} only rechecks after a failed read, applied=${applied}`, async context => {
  let reads = 0;
  const { ui, get, posts, edit } = await planActions(context, { request: (path, body, current) => {
    if (body) throw new SyntaxError("truncated");
    if (++reads === 1) throw new Error("list unavailable");
    const plans = !applied ? [current] : operation === "remove" ? [] : [{ ...current, enabled: false }];
    return { ...boot.favorites, plans };
  } });
  const { save, remove, checkbox } = await edit();
  if (operation === "remove") await (await confirmClick(ui, remove)).completion;
  else await save.fire("click");
  assert.match(get("drawer-status").textContent, /核对/);
  const check = get("drawer-footer").querySelector(".primary");
  assert.equal(check.textContent, "重新核对");
  assert.equal(check.disabled, false);
  await check.fire("click");
  assert.equal(posts.length, 1); assert.equal(reads, 2);
  assert.equal(get("favorite-drawer").hidden, applied);
  if (applied) assert.match(get("favorite-status").textContent, /已核对/);
  else {
    assert.match(get("drawer-status").textContent, /未再次提交/);
    assert.equal(checkbox.checked, false);
    assert.equal(save.disabled || remove.disabled || checkbox.disabled, false);
    assert.equal(save.textContent, "保存计划");
  }
});

for (const difference of ["parameters", "replacement", "time", "days"]) test(`plan receipt: matching switch alone does not confirm changed ${difference}`, async context => {
  const { get, edit, posts } = await planActions(context, { request: (path, body, current) => {
    if (body) throw new TypeError("response lost");
    const other = { ...current, enabled: false };
    if (difference === "replacement") other.id = "another-plan";
    if (difference === "time") other.times = ["07:00"];
    if (difference === "days") other.days = [1, 2];
    return { ...boot.favorites, plans: [other] };
  } });
  const { save } = await edit();
  if (difference === "parameters") {
    const tokens = get("drawer-content").querySelector(".plan-parameters").querySelector("input");
    tokens.value = "5000"; await tokens.fire("input");
  }
  await save.fire("click");
  assert.equal(get("favorite-drawer").hidden, false);
  assert.match(get("drawer-status").textContent, /不一致|已变/);
  assert.doesNotMatch(get("drawer-status").textContent, /已保存/);
  await save.fire("click");
  assert.equal(posts.length, 1);
});

test("plan receipt: a missing toggle reply and failed list cannot reverse a committed pause", async context => {
  let reads = 0;
  const { get, toggle, posts } = await planActions(context, { request: (path, body, current) => {
    if (body) return { plan: { ...current, id: "wrong" } };
    if (++reads === 1) throw new Error("list unavailable");
    return { ...boot.favorites, plans: [{ ...current, enabled: false }] };
  } });
  await toggle.fire("click");
  assert.match(get("favorite-status").textContent, /未能确认.*核对/);
  assert.match(toggle.getAttribute("aria-label"), /核对/);
  await toggle.fire("click");
  assert.equal(posts.length, 1);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.match(toggle.getAttribute("aria-label"), /启用/);
});

test("plan receipt: a background refresh cannot silently turn a check into a second toggle", async context => {
  let reads = 0;
  const { ui, toggle, posts } = await planActions(context, { request: (path, body, current) => {
    if (body) throw new TypeError("reply lost");
    if (++reads === 1) throw new Error("list unavailable");
    return { ...boot.favorites, plans: [{ ...current, enabled: false }] };
  } });
  await toggle.fire("click");
  ui.event("favorites", {});
  await waitFor(() => toggle.getAttribute("aria-pressed") === "false");
  await toggle.fire("click");
  assert.equal(posts.length, 1);
  assert.equal(reads, 3);
  assert.match(toggle.getAttribute("aria-label"), /启用/);
});

for (const update of ["matching", "different", "other message", "repeated failure"]) test(`toggle recovery: supersede only the stale notice (${update})`, async context => {
  let reads = 0;
  const { ui, get, toggle, posts, cards } = await planActions(context, { request: (path, body, current) => {
    if (body) return { plan: { ...current, enabled: false } };
    if (++reads === 1 || (update === "repeated failure" && reads === 2)) throw new Error("offline");
    return { ...boot.favorites, plans: [{ ...current, enabled: update === "different" }] };
  } });
  const notice = get("favorite-status");
  await toggle.fire("click");
  assert.match(notice.textContent, /已暂停.*刷新失败/);
  if (update === "other message") await cards.querySelectorAll(".candy-bar").at(-1).fire("click");
  const previous = notice.textContent;
  ui.event("favorites", {});
  await waitFor(() => reads === 2);
  await new Promise(resolve => setImmediate(resolve));
  if (update === "repeated failure") {
    assert.match(notice.textContent, /已暂停.*刷新失败/);
    ui.event("favorites", {});
    await waitFor(() => reads === 3);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(posts.length, 1);
  assert.equal(toggle.getAttribute("aria-pressed"), String(update === "different"));
  if (update === "other message") {
    assert.match(previous, /已暂停/);
    assert.doesNotMatch(previous, /刷新失败/);
    assert.equal(notice.textContent, previous);
  } else if (update === "different") assert.match(notice.textContent, /不一致/);
  else assert.equal(notice.hidden, true);
});

test("list recovery: a successful event refresh retires an earlier list failure", async context => {
  let failing = false;
  const editor = await modelEditor(context, "manage", { favorites: [favorite], request: async () => {
    if (failing) throw new Error("list unavailable");
    return boot.favorites;
  } });
  await editor.get("drawer-close").fire("click");
  const notice = editor.get("favorite-status");
  failing = true;
  editor.ui.event("favorites", {});
  await waitFor(() => !notice.hidden && notice.textContent === "list unavailable");
  failing = false;
  editor.ui.event("favorites", {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notice.hidden, true);
});

test("plan receipt: closing a read-only check does not lock the next drawer", async context => {
  const { get, edit } = await planActions(context, { request: () => { throw new TypeError("offline"); } });
  const { save } = await edit(); await save.fire("click");
  assert.equal(save.textContent, "重新核对");
  await get("drawer-close").fire("click");
  await get("favorite-add").fire("click");
  assert.equal(get("drawer-title").textContent, "添加自动测试模型");
  assert.ok(!get("drawer-content").inert);
  assert.equal(get("drawer-content").querySelector("input").disabled, false);
});

test("plan receipt: a different plan ID returned for a new draft cannot silently confirm that draft", async context => {
  const initial = { ...boot.favorites, plans: [] };
  let sent;
  const ui = await uiHarness({ bootstrap: { ...boot, favorites: initial }, favorites: (path, body) => {
    if (body) { sent = body; return { plan: { ...body, revision: 1, id: "created" } }; }
    return sent ? { ...initial, plans: [{ ...sent, revision: 1, id: "later" }] } : initial;
  } });
  context.after(() => ui.closeStream());
  const get = id => ui.elements.get(id);
  await waitFor(() => get("model-list").querySelector("input"));
  await get("favorites-tab").fire("click");
  await get("favorite-candy-grid").querySelectorAll("button").find(item => item.getAttribute("aria-label")?.startsWith("设置 ")).fire("click");
  await get("drawer-footer").querySelector(".primary").fire("click");
  assert.equal(Object.hasOwn(sent, "expectedPlan"), false);
  assert.match(get("drawer-status").textContent, /已保存.*不一致/);
  assert.equal(get("drawer-footer").querySelector(".primary"), null);
});

test("plan receipt: a conflicting create keeps the draft and does not replay the save", async context => {
  const initial = { ...boot.favorites, plans: [] };
  let current = initial, writes = 0;
  const ui = await uiHarness({ bootstrap: { ...boot, favorites: initial }, favorites: (path, body) => {
    if (body) {
      writes++;
      assert.equal(Object.hasOwn(body, "expectedPlan"), false);
      current = { ...initial, plans: [{ ...plan, revision: 2, times: ["07:30"] }] };
      throw Object.assign(new Error("计划已被其他操作修改"), { status: 409 });
    }
    return current;
  } });
  context.after(() => ui.closeStream());
  const get = id => ui.elements.get(id);
  await waitFor(() => get("model-list").querySelector("input"));
  await get("favorites-tab").fire("click");
  await get("favorite-candy-grid").querySelectorAll("button").find(item => item.getAttribute("aria-label")?.startsWith("设置 ")).fire("click");
  const times = get("drawer-content").querySelector("input");
  times.value = "09:30"; await times.fire("input");
  const save = get("drawer-footer").querySelector(".primary");
  await save.fire("click");
  assert.equal(writes, 1);
  assert.equal(times.value, "09:30");
  assert.match(get("drawer-status").textContent, /不一致/);
  assert.match(get("favorite-candy-grid").querySelector(".card-plan-summary").textContent, /07:30/);
  assert.equal(save.textContent, "重新核对");
  await save.fire("click");
  assert.equal(writes, 1);
  assert.equal(times.value, "09:30");
  assert.equal(get("favorite-drawer").hidden, false);
});

test("plan receipt: a delayed pause reply cannot restore a removed plan after a newer event", async context => {
  const waiting = Promise.withResolvers(); context.after(() => waiting.resolve());
  let reads = 0;
  const { ui, toggle, get, posts } = await planActions(context, { request: async (path, body, current) => {
    if (body) {
      await waiting.promise;
      return { plan: { ...current, enabled: false } };
    }
    if (++reads === 1) return { ...boot.favorites, plans: [] };
    throw new Error("list unavailable");
  } });
  const pause = toggle.fire("click");
  await waitFor(() => posts.length === 1);
  ui.event("favorites", {});
  await waitFor(() => toggle.hidden);
  waiting.resolve(); await pause;
  assert.equal(reads, 2);
  assert.equal(toggle.hidden, true);
  assert.match(get("favorite-status").textContent, /核对/);
});

test("plan receipt: a changed schedule reported before saving cannot be overwritten from the old drawer", async context => {
  let current = structuredClone(boot.favorites);
  const writes = [];
  const ui = await uiHarness({ bootstrap: boot, favorites: (path, body) => {
    if (body) writes.push(body);
    return current;
  } });
  context.after(() => ui.closeStream());
  const get = id => ui.elements.get(id), grid = get("favorite-candy-grid");
  await waitFor(() => get("model-list").querySelector("input"));
  await get("favorites-tab").fire("click");
  await grid.querySelectorAll("button").find(item => item.getAttribute("aria-label")?.startsWith("设置 ")).fire("click");
  const times = get("drawer-content").querySelector("input"); times.value = "09:30"; await times.fire("input");
  current = { ...current, plans: [{ ...plan, revision: 2, times: ["07:30"] }] };
  ui.event("favorites", {});
  await waitFor(() => grid.querySelector(".card-plan-summary").textContent.includes("07:30"));
  await get("drawer-footer").querySelector(".primary").fire("click");
  assert.deepEqual(writes, []);
  assert.equal(times.value, "09:30");
  assert.match(get("drawer-status").textContent, /不一致/);
});

test("plan receipt: a queued update event survives an earlier failed list request", async context => {
  const pending = Promise.withResolvers(); context.after(() => pending.resolve(boot.favorites));
  let reads = 0;
  const ui = await uiHarness({ bootstrap: boot, favorites: async () => {
    if (++reads === 1) return pending.promise;
    return { ...boot.favorites, plans: [] };
  } });
  context.after(() => ui.closeStream());
  const get = id => ui.elements.get(id);
  await waitFor(() => get("model-list").querySelector("input"));
  await get("favorites-tab").fire("click");
  await waitFor(() => reads === 1);
  ui.event("favorites", {});
  await new Promise(resolve => setImmediate(resolve));
  pending.reject(new Error("old read failed"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(get("favorite-candy-grid").querySelector(".switch").hidden, true);
  assert.equal(get("favorite-status").hidden, true);
});

for (const enabled of [true, false]) test(`plan writes: a committed ${enabled ? "pause" : "enable"} survives a failed refresh and retains finished slots`, async context => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { ui, get, cards, posts, gear, toggle } = await planActions(context, { enabled, request: async (path, body, current) => {
    if (path === "api/favorites") throw new Error("refresh failed");
    await pending;
    return { plan: { ...current, today: undefined, enabled: body.enabled } };
  } });
  toggle.focus(); const changing = toggle.fire("click");
  assert.equal(gear().disabled, true, "cannot submit an obsolete enabled value through the editor");
  assert.equal(toggle.disabled, true);
  await toggle.fire("click"); release(); await changing;
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], "api/schedules/save");
  assert.equal(posts[0][1].id, plan.id);
  assert.equal(posts[0][1].enabled, !enabled);
  assert.equal(posts[0][1].expectedPlan.id, plan.id);
  assert.equal(posts[0][1].expectedPlan.revision, plan.revision);
  assert.equal(posts[0][1].expectedPlan.enabled, enabled);
  assert.equal(toggle.getAttribute("aria-pressed"), String(!enabled));
  assert.equal(toggle.disabled, false); assert.equal(gear().disabled, false);
  assert.ok(ui.document.activeElement === toggle);
  assert.match(get("favorite-status").textContent, enabled ? /已暂停.*刷新失败/ : /已启用.*刷新失败/);
  const bars = cards.querySelectorAll(".candy-bar");
  assert.match(bars[0].getAttribute("aria-label"), /答案 21/);
  assert.match(bars.at(-1).getAttribute("aria-label"), enabled ? /已暂停/ : /待运行/);
});

test("plan writes: a list request that predates a pause cannot undo it when the subsequent refresh fails", async context => {
  let release, reads = 0;
  const first = new Promise(resolve => { release = resolve; });
  const ui = await uiHarness({ bootstrap: boot, favorites: async (path, body) => {
    if (path === "api/schedules/save") return { plan: { ...plan, enabled: body.enabled } };
    if (++reads === 1) return first;
    throw new Error("refresh failed");
  } });
  context.after(() => ui.closeStream());
  await waitFor(() => ui.elements.get("model-list").querySelector("input"));
  await ui.elements.get("favorites-tab").fire("click");
  const toggle = ui.elements.get("favorite-candy-grid").querySelector(".switch");
  const pausing = toggle.fire("click");
  await new Promise(resolve => setImmediate(resolve));
  release(boot.favorites); await pausing;
  assert.equal(reads, 2);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
});

for (const operation of ["save", "remove"]) test(`plan writes: ${operation} locks both actions, preserves focus and distinguishes a committed write from failed refresh`, async context => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { ui, get, posts, toggle, edit } = await planActions(context, { request: async (path, body, current) => {
    if (path === "api/favorites") throw new Error("refresh failed");
    await pending;
    return operation === "save" ? { plan: { ...current, today: undefined, enabled: body.enabled } } : { removed: body.id };
  } });
  const { checkbox, save, remove } = await edit();
  const control = operation === "save" ? save : remove;
  control.focus(); const saving = control.fire("click");
  if (control === remove) await get("confirm-accept").fire("click");
  await waitFor(() => posts.length === 1);
  assert.equal(save.disabled && remove.disabled && checkbox.disabled, true);
  assert.ok(ui.document.activeElement === get("drawer-title"));
  release(); await saving;
  assert.match(get("drawer-status").textContent, operation === "save" ? /计划已保存.*刷新失败/ : /计划已删除.*刷新失败/);
  assert.equal(checkbox.disabled, true);
  assert.deepEqual(get("drawer-footer").querySelectorAll("button").map(button => button.textContent), ["关闭"]);
  assert.ok(ui.document.activeElement === get("drawer-title"));
  await get("favorite-drawer").fire("keydown", { key: "Escape" });
  assert.equal(get("favorite-drawer").hidden, true);
  if (operation === "save") assert.equal(toggle.getAttribute("aria-pressed"), "false");
  else assert.equal(toggle.hidden, true);
  assert.deepEqual(posts.map(([path]) => path), [`api/schedules/${operation}`]);
});

test("plan writes: deleting an animation plan returns to its own settings button after the lane is rebuilt", async context => {
  const { ui, gear, edit } = await planActions(context, { kind: "pelican", request: (path, body) => body ? { removed: body.id } : { ...boot.favorites, plans: [] } });
  const { remove } = await edit(); remove.focus();
  await (await confirmClick(ui, remove)).completion;
  assert.ok(ui.document.activeElement === gear());
});

test("an available candy model without a plan is not shown as waiting for a scheduled test", async context => {
  const { ui, cards, edit } = await planActions(context, { request: (path, body) => body ? { removed: body.id } : { ...boot.favorites, plans: [] } });
  const { remove } = await edit();
  await (await confirmClick(ui, remove)).completion;
  assert.match(cards.querySelector(".card-plan-summary").textContent, /暂无计划/);
  assert.match(cards.querySelector(".candy-metric").textContent, /未安排测试/);
  assert.doesNotMatch(cards.querySelector(".candy-metric").textContent, /等待测试/);
});

test("the animation gallery keeps the plan entry but hides empty lanes and timing controls", async t => {
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [], favorites: { ...boot.favorites, plans: [] } } });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  await ui.elements.get("favorite-pelican").fire("click");
  const gallery = ui.elements.get("favorite-results");
  assert.equal(ui.elements.get("gallery-navigation").hidden, true);
  assert.ok(ui.descendants(gallery, "button").some(control => control.getAttribute("aria-label") === "设置 Fixture 的动画计划"));
  assert.equal(ui.descendants(gallery).filter(element => element.className === 'card-plan-summary' && element.textContent.startsWith('暂无计划')).length, 1);
});

test("changing only an animation plan API updates the retained gallery summary without rebuilding its lane", async t => {
  const animationFavorite = { ...favorite, generationApis: { candy: "auto", pelican: "chat_completions" } };
  const animationPlan = { ...plan, kinds: ["pelican"], name: "动画", times: ["09:00"], today: { date: "2026-12-08", timeZone: "UTC", slots: [
    { key: "unchanged-slot", label: "09:00", state: "waiting", at: "2026-12-08T09:00:00Z" },
  ] } };
  let state = { ...boot.favorites, favorites: [animationFavorite], plans: [animationPlan] }, saved;
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [], favorites: state }, search: "?view=favorites&automatic=pelican", favorites: async (path, body) => {
    if (path === "api/schedules/save") {
      saved = body;
      state = { ...state, favorites: [{ ...state.favorites[0], generationApis: { ...state.favorites[0].generationApis, pelican: body.parameters.api } }] };
      return { plan: animationPlan };
    }
    return state;
  } });
  t.after(() => ui.closeStream());
  const gallery = ui.elements.get("favorite-results");
  const summary = () => ui.descendants(gallery).find(element => element.className === "card-plan-summary");
  await waitFor(summary); const row = gallery.children[0], lane = ui.descendants(row).find(element => element.className === "animation-lane");
  ui.flushFrames(); lane.scrollLeft = 123;
  assert.equal(summary().textContent, "09:00 · Chat Completions");
  const settings = () => ui.descendants(gallery, "button").find(control => control.getAttribute("aria-label") === "设置 Fixture 的动画计划");
  await settings().fire("click");
  const api = ui.descendants(ui.elements.get("drawer-content"), "select").find(control => control.getAttribute("aria-label") === "请求接口");
  api.value = "responses"; await api.fire("change");
  await ui.descendants(ui.elements.get("drawer-footer"), "button").find(control => control.textContent === "保存计划").fire("click");
  assert.equal(saved.parameters.api, "responses");
  assert.equal(summary().textContent, "09:00 · Responses");
  assert.equal(gallery.children[0], row);
  assert.equal(ui.descendants(row).find(element => element.className === "animation-lane"), lane);
  assert.equal(lane.scrollLeft, 123);
  await settings().fire("click");
  assert.equal(ui.descendants(ui.elements.get("drawer-content"), "select").find(control => control.getAttribute("aria-label") === "请求接口").value, "responses");
});

test("a saved plan updates its card and reports when refreshing favorites fails", async t => {
  const state = structuredClone(boot.favorites);
  let failRefresh = false;
  let saves = 0;
  const ui = await uiHarness({ bootstrap: boot, favorites: async (path, body) => {
    if (path === "api/schedules/save") {
      saves++;
      state.plans = state.plans.map(current => current.id === body.id ? { ...current, ...body } : current);
      return { plan: state.plans[0] };
    }
    if (path === "api/favorites" && failRefresh) {
      failRefresh = false;
      throw new Error("favorite refresh unavailable");
    }
    return state;
  } });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  const grid = ui.elements.get("favorite-candy-grid");
  const settings = ui.descendants(grid, "button").find(control => control.getAttribute("aria-label") === "设置 Fixture 的糖果计划");
  await settings.fire("click");
  const content = ui.elements.get("drawer-content");
  const times = ui.descendants(content, "label").find(row => row.children[0]?.textContent === "每天这些时刻 · 逗号分隔").children[1];
  const save = ui.descendants(ui.elements.get("drawer-footer"), "button").find(control => control.textContent === "保存计划");
  times.value = "08:15";
  await times.fire("input");
  assert.equal(save.disabled, false);
  failRefresh = true;

  await save.fire("click");
  assert.equal(saves, 1);
  assert.equal(state.plans[0].times[0], "08:15");
  assert.equal(ui.elements.get("favorite-drawer").hidden, false);
  assert.match(ui.elements.get("drawer-status").textContent, /计划已保存.*刷新失败/);
  assert.equal(ui.elements.get("favorite-status").hidden, true);
  assert.equal(save.disabled, true);
});

test("a failed plan POST preserves its draft and offers a usable retry", async t => {
  let failSave = true;
  let saves = 0;
  const state = structuredClone(boot.favorites);
  const ui = await uiHarness({ bootstrap: boot, favorites: async (path, body) => {
    if (path === "api/schedules/save") {
      saves++;
      if (failSave) { failSave = false; throw new Error("schedule save unavailable"); }
      state.plans = state.plans.map(current => current.id === body.id ? { ...current, ...body } : current);
      return { plan: state.plans[0] };
    }
    return state;
  } });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  const grid = ui.elements.get("favorite-candy-grid");
  await ui.descendants(grid, "button").find(control => control.getAttribute("aria-label") === "设置 Fixture 的糖果计划").fire("click");
  const content = ui.elements.get("drawer-content");
  const times = ui.descendants(content, "label").find(row => row.children[0]?.textContent === "每天这些时刻 · 逗号分隔").children[1];
  const save = ui.descendants(ui.elements.get("drawer-footer"), "button").find(control => control.textContent === "保存计划");
  times.value = "08:16";
  await times.fire("input");

  await save.fire("click");
  assert.equal(saves, 1);
  assert.equal(ui.elements.get("favorite-drawer").hidden, false);
  assert.equal(ui.elements.get("drawer-status").textContent, "schedule save unavailable");
  assert.equal(times.value, "08:16");
  assert.equal(save.disabled, false);

  await save.fire("click");
  assert.equal(saves, 2);
  assert.equal(ui.elements.get("favorite-drawer").hidden, true);
  assert.equal(ui.elements.get("favorite-status").textContent, "计划已保存");
  assert.equal(state.plans[0].times[0], "08:16");
});

test("automatic models paginate without a model ceiling and preserve cards during unrelated updates", async () => {
  const favorites = Array.from({ length: 61 }, (_, index) => ({ ...favorite, id: `favorite-${index}`, modelId: `fixture/${index}`, modelName: `Model ${index}` }));
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [], favorites: { ...boot.favorites, favorites } } });
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  const grid = ui.elements.get("favorite-candy-grid"), first = ui.descendants(grid, "article")[0];
  assert.equal(ui.descendants(grid, "article").length, 24);
  ui.event("run", { run: { ...runs[0], favoriteId: "unrelated", id: "unrelated" } }); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ui.descendants(grid, "article")[0] === first, true, "Unrelated work must keep focus targets stable");
  const next = ui.elements.get("favorite-next"), previous = ui.elements.get("favorite-prev");
  const scrolled = [];
  for (const id of ["favorite-next", "favorite-prev"]) ui.elements.get(id).scrollIntoView = options => scrolled.push([id, options.block]);
  next.focus(); await next.fire("click");
  assert.ok(ui.document.activeElement === next);
  await next.fire("click");
  assert.equal(ui.descendants(grid, "article").length, 13); assert.match(ui.elements.get("favorite-page-info").textContent, /61 个模型/);
  assert.ok(next.disabled && !previous.disabled && ui.document.activeElement === previous);
  await previous.fire("click");
  assert.ok(ui.document.activeElement === previous);
  assert.deepEqual(scrolled, [["favorite-next", "nearest"], ["favorite-prev", "nearest"]], "Returning from a short last page should keep the focused pager visible");
  await previous.fire("click");
  assert.ok(previous.disabled && !next.disabled && ui.document.activeElement === next);
  const provider = ui.elements.get("favorite-provider"); provider.focus();
  await next.fire("click"); await next.fire("click");
  assert.ok(ui.document.activeElement === provider);
  assert.equal(scrolled.length, 2, "Do not scroll back to a pager that no longer has focus");
});

test("offscreen animations load on demand, unload when hidden, and replay the same saved URL", async () => {
  let calls = 0;
  const animation = { ...runs[0], kind: "pelican", hasHTML: true };
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [animation] }, intersection: true, detail: () => { calls++; return { ...animation, html: FIXTURE_HTML, previewUrl: "preview/test?key=saved" }; } });
  await waitFor(() => ui.descendants(ui.elements.get("results"), "article").length);
  const zone = ui.descendants(ui.elements.get("results")).find(element => element.className === "preview-zone");
  assert.equal(calls, 0); ui.intersect(zone, true);
  await waitFor(() => ui.descendants(zone, "iframe").length === 1); const url = ui.descendants(zone, "iframe")[0].src;
  ui.intersect(zone, false); assert.equal(ui.descendants(zone, "iframe").length, 0);
  ui.intersect(zone, true); assert.equal(ui.descendants(zone, "iframe")[0].src, url); assert.equal(calls, 1);
  await ui.elements.get("favorites-tab").fire("click"); assert.equal(ui.descendants(zone, "iframe").length, 0);
});

test("canceling a slot from its detail drawer does not cancel another model", async () => {
  const second = { ...favorite, id: "second", modelId: "fixture/two", modelName: "Second" };
  const working = [{ ...runs[0], status: "running", roundId: "shared" }, { ...runs[1], favoriteId: second.id, model: second.modelId, plans: [{ triggerKey: "second-slot" }], status: "running", roundId: "shared" }];
  const calls = [];
  const ui = await uiHarness({ bootstrap: { ...boot, runs: working, favorites: { ...boot.favorites, favorites: [favorite, second] } }, detail: id => { calls.push(id); return { ...working.find(run => run.id === id), status: calls.length === 1 ? "running" : "cancelled" }; } });
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  const bar = ui.descendants(ui.elements.get("favorite-candy-grid"), "button").find(e => e.className === "candy-bar");
  await bar.fire("click");
  const cancel = ui.descendants(ui.elements.get("drawer-footer"), "button").find(e => e.textContent === "取消本次");
  assert.ok(cancel); await cancel.fire("click"); assert.ok(calls.every(id => id === working[0].id));
});

async function automaticCancellation() {
  const run = { ...runs[0], source: 'automatic', scheduledAt: runs[0].createdAt, status: 'running' };
  const pending = Promise.withResolvers(), posts = [];
  const ui = await uiHarness({ search: '?view=history', request: async (path, options) => {
    if (path === 'api/bootstrap') return Response.json({ ...boot, batchCancel: true, runs: [run] });
    if (path === 'api/events') return new Response(new ReadableStream());
    if (path === 'api/favorites') return Response.json(boot.favorites);
    if (path === 'api/runs') return Response.json({ runs: [run] });
    if (path === `api/runs/${run.id}`) return Response.json(run);
    if (options.method === 'POST') {
      posts.push(path);
      const response = posts.length === 1 ? await pending.promise : Response.json({ ...run, status: 'cancelled' });
      if (response.ok) run.status = 'cancelled';
      return response;
    }
    throw new Error(`Unexpected request: ${path}`);
  } });
  const get = id => ui.elements.get(id);
  const row = await waitFor(() => ui.descendants(get('history-list')).find(element => element.className === 'history-row'));
  await row.fire('click');
  const open = async () => {
    await get('favorites-tab').fire('click');
    const slot = ui.descendants(get('favorite-candy-grid'), 'button').find(element => element.className === 'candy-bar');
    await slot.fire('click');
    return ui.descendants(get('drawer-footer'), 'button').find(button => button.textContent === '取消本次');
  };
  return { ui, get, run, pending, posts, open, batch: get('history-cancel') };
}

test('automatic cancellation from daily history locks a subsequently opened slot until the request settles', async () => {
  const { batch, open, pending, posts, get } = await automaticCancellation();
  const waiting = batch.fire('click');
  const cancel = await open();
  assert.equal(cancel.disabled, true);
  await cancel.fire('click');
  assert.deepEqual(posts, ['api/batches/cancel']);
  pending.resolve(Response.json({ error: '请重试' }, { status: 503 }));
  await waiting;
  assert.equal(cancel.disabled, false);
  await cancel.fire('click');
  assert.equal(get('favorite-drawer').hidden, true);
});

test('automatic cancellation keeps keyboard focus and failure feedback during a slot refresh, then allows retry', async () => {
  const { ui, get, batch, open, pending, posts, run } = await automaticCancellation();
  const cancel = await open();
  cancel.focus();
  const waiting = cancel.fire('click');
  assert.ok(ui.document.activeElement === get('drawer-title'));
  assert.equal(cancel.disabled, true);
  assert.equal(batch.disabled, true);
  pending.resolve(Response.json({ error: '未能取消，请重试' }, { status: 503 }));
  await waiting;
  assert.ok(ui.document.activeElement === cancel);
  assert.equal(cancel.disabled, false);
  assert.equal(batch.disabled, false);
  await ui.descendants(get('drawer-content'), 'button').find(button => button.textContent === '参数').fire('click');
  assert.match(get('favorite-drawer').textContent, /未能取消，请重试/);
  await cancel.fire('click');
  assert.deepEqual(posts, Array(2).fill(`api/runs/${run.id}/cancel`));
  assert.equal(get('favorite-drawer').hidden, true);
  assert.equal(batch.hidden, true);
});

test('automatic cancellation survives Escape without closing or stealing focus from a reopened slot', async () => {
  const { ui, get, batch, open, pending, posts, run } = await automaticCancellation();
  const cancel = await open();
  cancel.focus();
  const waiting = cancel.fire('click');
  await get('favorite-drawer').fire('keydown', { key: 'Escape' });
  await get('history-tab').fire('click');
  assert.equal(batch.disabled, true);
  await batch.fire('click');
  const reopened = await open();
  assert.equal(reopened.disabled, true);
  get('drawer-close').focus();
  pending.resolve(Response.json({ ...run, status: 'cancelled' }));
  await waiting;
  assert.deepEqual(posts, [`api/runs/${run.id}/cancel`]);
  assert.equal(get('favorite-drawer').hidden, false);
  assert.equal(reopened.hidden, true);
  assert.ok(ui.document.activeElement === get('drawer-close'));
});

test("a delayed plan save cannot replace a result drawer opened more recently", async t => {
  let release; const pending = new Promise(resolve => { release = resolve; }); t.after(() => release({ plan: {} }));
  const ui = await uiHarness({ bootstrap: boot, detail: id => ({ ...runs.find(run => run.id === id), content: "保存期间打开的回答" }), favorites: async path => path === "api/schedules/save" ? pending : boot.favorites });
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click"); await ui.descendants(ui.elements.get("favorite-candy-grid"), "button").find(e => e.attributes["aria-label"] === "设置 Fixture 的糖果计划").fire("click");
  const times = ui.descendants(ui.elements.get("drawer-content"), "label").find(row => row.children[0]?.textContent === "每天这些时刻 · 逗号分隔").children[1];
  times.value = "10:00"; await times.fire("input");
  const saving = ui.descendants(ui.elements.get("drawer-footer"), "button").find(button => button.textContent === "保存计划").fire("click");
  await ui.elements.get("drawer-close").fire("click");
  await ui.descendants(ui.elements.get("favorite-candy-grid"), "button").find(button => button.className === "candy-bar").fire("click");
  release({ plan: {} }); await saving;
  assert.equal(ui.elements.get("drawer-title").textContent, "糖果结果");
  assert.ok(ui.descendants(ui.elements.get("drawer-content")).some(element => element.textContent === "保存期间打开的回答"));
});

test("automatic UI adds models, saves independent disabled plans without invoking models, and removes their plans", async t => {
  let service; t.after(() => service?.close());
  const upstream = await fingerprintGateway(t, { models: ["chat"] });
  service = await startServer({ port: 0, dataDir: await temporary(t), gatewayUrl: upstream.url });
  const token = (await (await fetch(service.url)).text()).match(/name="pelican-token" content="([a-f0-9]+)"/)[1];
  const ui = await uiHarness({ token, request: (path, options) => fetch(new URL(path, service.url), options) });
  const drawer = () => ui.elements.get("drawer-content"), findButton = label => [drawer(), ui.elements.get("drawer-footer")].flatMap(root => ui.descendants(root, "button")).find(button => button.textContent === label);
  const findField = label => ui.descendants(drawer(), "label").find(row => row.children[0]?.textContent === label)?.children[1];
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length === 1);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0]; pick.checked = true; await pick.fire("change");
  ui.elements.get("generation-timeout").value = "1200";
  await ui.elements.get("favorite-selected").fire("click"); assert.equal(ui.elements.get("favorites-tab").attributes["aria-selected"], "true");
  await ui.descendants(ui.elements.get("favorite-candy-grid"), "button").find(e => e.attributes["aria-label"] === "设置 chat 的糖果计划").fire("click");
  findField("每天这些时刻 · 逗号分隔").value = "18:00,09:00,18:00"; await findField("每天这些时刻 · 逗号分隔").fire("input");
  await findButton("保存计划").fire("click");
  const headers = { "x-pelican-token": token }, config = await (await fetch(service.url + "api/favorites", { headers })).json();
  assert.deepEqual(config.plans[0].times, ["09:00", "18:00"]); assert.equal(config.plans[0].enabled, false); assert.equal(config.favorites[0].maxTokens, 64000);
  assert.equal(config.favorites[0].timeoutMs, 1200000);
  assert.equal(upstream.seen.requests.length, 0, "Adding or saving a disabled plan must never invoke the model");
  await ui.elements.get("favorite-manage").fire("click"); await findButton("编辑").fire("click");
  const tokens = findField("输出上限 · Token"); tokens.value = "0"; await tokens.fire("input");
  const timeout = findField("生成超时 · 秒"); assert.equal(timeout.value, "1200"); timeout.value = "0"; await timeout.fire("input");
  await findButton("完成编辑").fire("click"); await findButton("保存设置").fire("click");
  const changed = await (await fetch(service.url + "api/favorites", { headers })).json(); assert.equal(changed.favorites[0].maxTokens, 0);
  assert.equal(changed.favorites[0].timeoutMs, 0);
  await ui.elements.get("favorite-manage").fire("click");
  await (await confirmClick(ui, findButton("移除模型"))).completion; await findButton("保存设置").fire("click");
  const final = await (await fetch(service.url + "api/favorites", { headers })).json(); assert.equal(final.favorites.length, 0); assert.equal(final.plans.length, 0);
});

test("invalid scheduled times show one field error without duplicating it in the capacity status", async t => {
  const ui = await uiHarness({ bootstrap: boot }); t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  const grid = ui.elements.get("favorite-candy-grid");
  await ui.descendants(grid, "button").find(control => control.getAttribute("aria-label") === "设置 Fixture 的糖果计划").fire("click");
  const content = ui.elements.get("drawer-content");
  const times = ui.descendants(content, "label").find(row => row.children[0]?.textContent === "每天这些时刻 · 逗号分隔").children[1];
  times.value = "25:00"; await times.fire("input");
  const message = "请输入 HH:mm 格式的时刻";
  assert.equal(ui.descendants(content).filter(element => element.textContent === message).length, 1);
  assert.equal(ui.descendants(content).find(element => element.className === "schedule-capacity").textContent, "");
});

test("hidden automatic candy slots release deleted runs and open only their replacement", async context => {
  const first = { ...runs[0], source: "automatic", scheduledAt: runs[0].createdAt };
  const replacement = { ...first, id: "new-attempt", candy: runs[1].candy };
  const reads = [];
  const ui = await uiHarness({ bootstrap: { ...boot, runs: [first] }, trackCollections: true, detail: id => {
    reads.push(id); return { ...(id === first.id ? first : replacement), content: `output-${id}` };
  } });
  context.after(() => ui.closeStream());
  const index = await waitFor(() => ui.trackedMaps.find(map => map.get(first.id)?.id === first.id));
  await ui.elements.get("favorites-tab").fire("click");
  const grid = ui.elements.get("favorite-candy-grid"), bar = grid.querySelector(".candy-bar"), key = plan.today.slots[0].key;
  const slots = ui.trackedMaps.find(map => map.get(key)?.bar === bar);
  const saved = index.get(first.id);
  await bar.fire("click"); assert.equal(saved.content, `output-${first.id}`);
  await ui.elements.get("drawer-close").fire("click"); await ui.elements.get("history-tab").fire("click");
  ui.event("removed", { ids: [first.id] }); await waitFor(() => !index.has(first.id));
  assert.ok(!Object.values(slots.get(key) || {}).some(value => value === saved || value?.run === saved),
    "Hidden schedule buttons must not hold removed records or their loaded outputs");
  await ui.elements.get("favorites-tab").fire("click"); await bar.fire("click");
  assert.match(ui.elements.get("favorite-status").textContent, /结果已清理/);
  assert.equal(ui.elements.get("favorite-drawer").hidden, true);
  ui.event("run", { run: replacement }); await waitFor(() => bar.dataset.verdict === "mismatch");
  assert.ok(grid.querySelector(".candy-bar") === bar);
  await bar.fire("click"); assert.deepEqual(reads, [first.id, replacement.id]);
  assert.match(ui.elements.get("drawer-content").textContent, /output-new-attempt/);
});
