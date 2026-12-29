/* Shared favorites use the same saved runs and preview components as the test pages. */
"use strict";
globalThis.createFavoritesUI = function ({ $, node, text, button, iconButton, api, models, runs, modelLabel, active, makeUsage, renderUsage, mount, openResultDetail, confirmAction, isVisible, initialKind, rememberView, accountLabel = () => '', normalizeTarget, onAccountTarget, parseTimeoutSeconds, nonnegativeInteger, API_LABELS, resolveApi, apiSelectionText, CLIENT_LABELS, ROUTE_LABELS, chooseClient, clientText, planRequests, accountMismatch, candyVerdict, candyVerdictLabel, readGrade, savedPath }) {
  let clientPlans = false;
  const apiChoices = Object.entries(API_LABELS);
  const limitHint = '输出上限填 0 时 Messages 请求 max_tokens=64000；Responses／Chat／Gemini 由上游决定；生成超时填 0 不设插件侧超时。';
  function previewFavorite(favorite, kind, api, maxTokens, clientMode) {
    try {
      const plan = planRequests({ kind, targets: [{ modelId: favorite.modelId, account: favorite.account }],
        api, maxTokens, clientMode, compareStandard: false }, models, () => favorite.routes);
      return { item: plan.items[0], error: plan.error };
    } catch (error) { return { error: error.message }; }
  }
  const labels = { candy: "糖果", pelican: "动画" }, candyCards = new Map(), animationRows = new Map(), pendingActions = new WeakSet(), pendingPlans = new Set();
  let state = { favorites: [], plans: [], enabled: true, concurrency: 3 }, supported = false, kind = initialKind === "pelican" ? "pelican" : "candy", page = 0, opener = null, drawerVersion = 0, refreshTask = null, refreshAgain = false;
  let fieldNumber = 0, disposeDrawer = null, feedbackTimer, planWriteRevision = 0;
  const uncertainPlans = new Set();
  let managingModels = false, pendingManagement = null;
  let staleToggle = null, listError = false;
  let batchExportQueue = Promise.resolve();
  const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body) });
  function queueBatchExport(operation) {
    const result = batchExportQueue.then(operation);
    batchExportQueue = result.catch(() => {});
    return result;
  }
  const status = (message, panel = false, tone = "error") => {
    const target = $(panel ? "drawer-status" : "favorite-status");
    if (!panel) {
      staleToggle = null;
      listError = false;
      clearTimeout(feedbackTimer);
      if (message && tone === "success") feedbackTimer = setTimeout(() => { target.hidden = true; }, 3500);
    }
    text(target, message); target.hidden = !message; target.dataset.tone = tone;
  };
  const filtered = () => state.favorites.filter(f => !$("favorite-provider").value || f.provider === $("favorite-provider").value);
  const titleOf = favorite => modelLabel({ id: favorite.modelId, name: favorite.modelName, provider: favorite.provider, providerName: favorite.providerName }, false) + (accountLabel(favorite) ? ' · ' + accountLabel(favorite) : '');
  const targetHeading = (favorite, className = 'detail-name phase-target-title') => {
    const heading = node('h3', className, titleOf(favorite));
    heading.dataset.favoriteModelId = favorite.modelId;
    heading.title = `${titleOf(favorite)}\n${favorite.modelId}`; return heading;
  };
  const modelNameClipped = heading => heading.scrollHeight > heading.clientHeight + 1;
  function unwrapModelName(heading, details) {
    details.parentElement.insertBefore(heading, details); details.remove();
  }
  function updateModelNames() {
    const headings = [...$("drawer-content").querySelectorAll(".favorite-model-name")];
    const clipped = headings.map(modelNameClipped);
    let focused;
    for (const [index, heading] of headings.entries()) {
      const parent = heading.parentElement;
      if (parent.tagName === "SUMMARY") {
        const details = parent.parentElement;
        if (document.activeElement === parent) focused = details;
        else if (!clipped[index] && !details.open) unwrapModelName(heading, details);
      } else if (clipped[index]) {
        const details = node("details", "favorite-model-identity"), summary = node("summary");
        summary.setAttribute("aria-label", `模型名称和 ID：${heading.textContent}`);
        parent.insertBefore(details, heading); summary.append(heading);
        details.append(summary, node("p", "help", heading.dataset.favoriteModelId));
        details.addEventListener("toggle", () => {
          if (details.open) details.scrollIntoView?.({ block: "nearest" });
        });
        summary.addEventListener("blur", () => {
          if (!details.open && !modelNameClipped(heading)) unwrapModelName(heading, details);
        });
      }
    }
    focused?.scrollIntoView?.({ block: "nearest" });
  }
  addEventListener("resize", updateModelNames);
  function verdictLabel(run) {
    if (active(run)) return run.status === 'running' ? '生成中' : '排队中';
    const grade = readGrade(run);
    if (run.status === 'completed' && grade?.answer != null) return `答案 ${grade.answer}${accountMismatch(run) ? ` · ${candyVerdictLabel(run)}` : ''}`;
    return candyVerdictLabel(run);
  }
  const planOf = favorite => state.plans.find(plan => plan.favoriteIds[0] === favorite.id && plan.kinds[0] === kind);
  const phaseLabel = { waiting: "待运行", paused: "已暂停", missed: "已错过", skipped: "已跳过", started: "结果已清理", error: "请求失败" };
  function animationTarget(slots, now = Date.now()) {
    const scheduled = slots.filter(slot => Number.isFinite(Date.parse(slot.at)));
    return scheduled.find(slot => Date.parse(slot.at) <= now) || scheduled.at(-1) || slots.find(slot => slot.run) || slots[0];
  }
  function recordsFor(favorite, plan, indexed) {
    return (plan?.today?.slots || []).map(slot => {
      const candidate = (slot.runId ? runs.get(slot.runId) : null) || indexed.get(slot.key);
      const run = candidate?.favoriteId === favorite.id && candidate.kind === kind ? candidate : null;
      return { ...slot, run, verdict: run ? active(run) ? run.status : candyVerdict(run) : slot.state,
        labelText: `${slot.label} · ${run ? [verdictLabel(run), clientText(run), API_LABELS[run.api]].filter(Boolean).join(' · ') : phaseLabel[slot.state] || "待运行"}${slot.reason ? ` · ${slot.reason}` : ""}` };
    });
  }

  async function perform(control, callback, panel = false, lockField = null) {
    if (control.disabled || pendingActions.has(control)) return;
    const version = drawerVersion, hadFocus = document.activeElement === control;
    if (hadFocus) control.busyFocus?.focus({ preventScroll: true });
    pendingActions.add(control); control.disabled = true; control.setAttribute("aria-busy", "true"); status("", panel);
    const locked = lockField ? [$("drawer-tools"), $("drawer-content"), $("drawer-footer")].flatMap(root => [...root.querySelectorAll("input, select, textarea, button")]).filter(item => item !== control && lockField(item)).map(item => [item, item.disabled]) : [];
    for (const [item] of locked) item.disabled = true;
    try { await callback(version); } catch (error) { if (!panel || version === drawerVersion) status(error.message, panel); }
    finally {
      for (const [item, disabled] of locked) item.disabled = disabled;
      pendingActions.delete(control); control.removeAttribute("aria-busy"); control.disabled = false; if (!panel || version === drawerVersion) control.refreshDisabled?.();
      const dialog = $("confirm-dialog"), focused = document.activeElement;
      if (hadFocus && version === drawerVersion && !control.disabled && control.getClientRects().length && !dialog.open &&
        (focused === document.body || (control.busyFocus ? focused === control.busyFocus : dialog.contains(focused)))) control.focus({ preventScroll: true });
    }
  }
  function action(label, callback, className = "quiet", panel = true, lockField = null) {
    const control = button(label, () => perform(control, callback, panel, lockField), className); return control;
  }
  function field(label, type, value) {
    const row = node("label", "editor-field"), control = node(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") control.type = type;
    control.value = value ?? ""; if (type === "number") { control.min = "1"; control.step = "1"; }
    control.id = `favorite-field-${++fieldNumber}`; row.setAttribute("for", control.id);
    const caption = node("span", "help", label); caption.id = `${control.id}-label`; control.setAttribute("aria-labelledby", caption.id);
    const error = node("small", "inline-error"); error.id = `${control.id}-error`; error.hidden = true; control.setAttribute("aria-describedby", error.id); row.append(caption, control, error); return { row, control, error };
  }
  function selectField(label, values, value) {
    const row = node("label", "editor-field"), control = node("select"); control.setAttribute("aria-label", label);
    for (const [id, name] of values) { const option = node("option", "", name); option.value = id; control.append(option); }
    control.value = value; row.append(node("span", "help", label), control); return { row, control };
  }
  function check(label, checked, change) {
    const row = node("label", "check-row"), control = node("input"); control.type = "checkbox"; control.checked = Boolean(checked);
    control.setAttribute("aria-label", label); if (change) control.addEventListener("change", () => change(control.checked));
    row.append(control, node("span", "", label)); return { row, control };
  }
  function fieldError(item, message) { text(item.error, message); item.error.hidden = !message; item.control.setAttribute("aria-invalid", String(Boolean(message))); }
  function footer(primary, summary = "", secondary = "取消", onSecondary = closeDrawer) { $("drawer-footer").replaceChildren(node("span", "help", summary), button(secondary, onSecondary), ...(primary ? [primary] : [])); }
  function back(label, callback) { const control = $("drawer-back"); control.hidden = false; text(control, `‹ ${label}`); control.onclick = callback; }

  function closeDrawer() {
    if ($("favorite-drawer").hidden) return;
    disposeDrawer?.(); disposeDrawer = null; $("drawer-tools").replaceChildren();
    drawerVersion++; $("favorite-drawer").hidden = true; $("drawer-content").replaceChildren(); $("drawer-footer").replaceChildren(); status("", true);
    delete document.documentElement.dataset.drawerOpen;
    const app = document.querySelector("main.app"); if (app) app.inert = false;
    const fallback = opener === $("favorite-empty-add") ? $("favorite-add") : opener?.focusFallback;
    const target = [opener, fallback].find(control => control?.getClientRects().length && !control.disabled) || document.querySelector('.view-tab[aria-selected="true"]');
    target?.focus({ preventScroll: true }); opener = null;
  }
  function openDrawer(title, origin, mode = "compact", dispose = null) {
    $("drawer-content").inert = false;
    $("drawer-content").className = "drawer-content";
    if ($("favorite-drawer").hidden) opener = origin || document.activeElement || $("favorite-add");
    disposeDrawer?.(); disposeDrawer = dispose; $("drawer-tools").replaceChildren();
    drawerVersion++; $("drawer-content").scrollTop = 0;
    text($("drawer-title"), title); $("drawer-content").replaceChildren(); $("drawer-footer").replaceChildren(); $("drawer-back").hidden = true; $("drawer-back").onclick = null; status("", true); $("favorite-drawer").dataset.mode = mode; $("favorite-drawer").hidden = false;
    document.documentElement.dataset.drawerOpen = "true";
    const app = document.querySelector("main.app"); if (app) app.inert = true;
    $("drawer-title").focus({ preventScroll: true }); return $("drawer-content");
  }
  for (const id of ["drawer-close", "drawer-backdrop"]) $(id).addEventListener("click", closeDrawer);
  function drawerKeydown(event) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || $("favorite-drawer").hidden || $("confirm-dialog").open) return;
    if (event.key === "Escape") { event.preventDefault(); closeDrawer(); }
    if (event.key === "Tab") {
      const controls = [...($("favorite-drawer").querySelectorAll?.('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex]') || [])].filter(item => item.getClientRects?.().length && !item.disabled && item.getAttribute("tabindex") !== "-1");
      const first = controls[0], last = controls.at(-1);
      if (document.activeElement === $("drawer-title") || document.activeElement === document.body) { event.preventDefault(); (event.shiftKey ? last : first)?.focus(); return; }
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  }
  $("favorite-drawer").addEventListener("keydown", drawerKeydown);
  addEventListener("keydown", event => {
    if (event.target === document.body && document.activeElement === document.body) drawerKeydown(event);
  });

  async function loadList() {
    const revision = planWriteRevision, next = await api("api/favorites");
    if (!Array.isArray(next?.favorites) || next.favorites.some(item => !item?.id || !item.modelId) ||
        !Array.isArray(next.plans) || next.plans.some(plan => !validPlan(plan))) {
      throw new Error("自动测试列表不完整，请刷新页面核对。");
    }
    if (revision !== planWriteRevision) return;
    state = next;
    if (pendingManagement && managementState(null, pendingManagement) === "aligned") pendingManagement = null;
    if (listError) status("");
    else if (staleToggle) {
      const { target, targetKind, expected, title } = staleToggle;
      const result = planState(target, targetKind, null, expected);
      if (result === "aligned") status("");
      else if (result !== "unknown") status(`${title}与预期状态不一致。请核对最新列表后再操作。`, false, "note");
    }
    if (!state.readOnly && uncertainPlans.size) {
      const activeKeys = new Set(state.favorites.flatMap(item => Object.keys(labels).map(targetKind => planKey(item, targetKind))));
      for (const key of uncertainPlans) if (!activeKeys.has(key)) uncertainPlans.delete(key);
    }
    render();
  }
  async function drainRefreshes() {
    try {
      do {
        refreshAgain = false;
        try { await loadList(); }
        catch (error) { if (!refreshAgain) throw error; }
      } while (refreshAgain);
      return true;
    } finally { refreshTask = null; }
  }
  async function refresh({ reportError = true } = {}) {
    if (!supported) return false;
    if (refreshTask) refreshAgain = true;
    else refreshTask = drainRefreshes();
    try { return await refreshTask; }
    catch (error) {
      if (reportError && !staleToggle) { status(error.message); listError = true; }
      return false;
    }
  }
  function daysLabel(days) {
    const value = [...days].sort().join("");
    return value === "0123456" ? "每天" : value === "12345" ? "工作日" : value === "06" ? "周末" : `周${days.map(day => "日一二三四五六"[day]).join("、")}`;
  }
  const planKey = (favorite, targetKind) => `${favorite.id}:${targetKind}`;
  function validPlan(plan) {
    return plan?.id && Array.isArray(plan.favoriteIds) && plan.favoriteIds.length === 1 && plan.favoriteIds[0] &&
      Array.isArray(plan.kinds) && plan.kinds.length === 1 && Object.hasOwn(labels, plan.kinds[0]) &&
      typeof plan.enabled === "boolean" && Array.isArray(plan.days) && plan.days.length && plan.timeZone &&
      (plan.mode === "times" ? Array.isArray(plan.times) && plan.times.length : plan.mode === "interval" && Number.isSafeInteger(plan.intervalMinutes));
  }
  const scheduleValues = values => [...new Set(values)].sort();
  function planWriteBaseline(plan) {
    return { id: plan.id, revision: plan.revision, name: plan.name, favoriteIds: [...plan.favoriteIds], kinds: [...plan.kinds], mode: plan.mode,
      times: scheduleValues(plan.times), intervalMinutes: plan.intervalMinutes, start: plan.start, end: plan.end, allDay: plan.allDay,
      days: scheduleValues(plan.days), timeZone: plan.timeZone, enabled: plan.enabled, resumeAfter: plan.resumeAfter ?? null };
  }
  function favoriteWriteBaseline(favorite) {
    return { modelId: favorite.modelId, targetKey: favorite.targetKey, account: favorite.account, effort: favorite.effort, maxTokens: favorite.maxTokens,
      timeoutMs: favorite.timeoutMs, prompt: favorite.prompt, generationApis: favorite.generationApis, clientModes: favorite.clientModes ?? null,
      concurrency: favorite.concurrency, fingerprint: favorite.fingerprint };
  }
  function matchesPlan(plan, expected) {
    if (!validPlan(plan) || (expected.id && plan.id !== expected.id) || plan.enabled !== expected.enabled) return false;
    if (!expected.mode) return true;
    const sameValues = (first, second) => JSON.stringify(scheduleValues(first)) === JSON.stringify(scheduleValues(second));
    if (plan.mode !== expected.mode || plan.timeZone !== expected.timeZone || !sameValues(plan.days, expected.days)) return false;
    if (plan.mode === "times") return sameValues(plan.times, expected.times);
    return plan.intervalMinutes === expected.intervalMinutes && plan.allDay === expected.allDay &&
      (plan.allDay || (plan.start === expected.start && plan.end === expected.end));
  }
  function matchesParameters(current, targetKind, parameters) {
    if (!parameters) return true;
    return ["effort", "maxTokens", "timeoutMs", "prompt"].every(field => !Object.hasOwn(parameters, field) || current[field] === parameters[field]) &&
      (!Object.hasOwn(parameters, "api") || current.generationApis?.[targetKind] === parameters.api) &&
      (!Object.hasOwn(parameters, "clientMode") || (current.clientModes?.[targetKind] ?? "standard") === (parameters.clientMode ?? "standard"));
  }
  function planState(favorite, targetKind, prior, body, savedId) {
    if (state.readOnly) return "unknown";
    const targets = state.favorites.filter(item => item.id === favorite.id), current = targets[0];
    if (targets.length !== 1 || current.modelId !== favorite.modelId || current.targetKey !== favorite.targetKey) return "changed";
    const plans = state.plans.filter(item => item.favoriteIds[0] === favorite.id && item.kinds[0] === targetKind), plan = plans[0];
    if (plans.length > 1) return "unknown";
    if (body ? matchesPlan(plan, body) && !plan.migrationReason && (!savedId || plan.id === savedId) && matchesParameters(current, targetKind, body.parameters)
        : !plan && !state.plans.some(item => item.id === prior.id)) return "aligned";
    if (prior ? !matchesPlan(plan, prior) || plan.revision !== prior.revision : plan) return "changed";
    if (body?.parameters && (parametersChanged(current, favorite) || current.clientModes?.[targetKind] !== favorite.clientModes?.[targetKind])) return "changed";
    return "unchanged";
  }
  function reconcilePlan({ plan, removed }) {
    if (removed) { state.plans = state.plans.filter(item => item.id !== removed); return; }
    if (!plan?.id) return;
    const index = state.plans.findIndex(item => item.id === plan.id), prior = state.plans[index];
    if (prior?.today && prior.revision === plan.revision) {
      const slots = prior.today.slots.map(slot => {
        if (slot.state !== "waiting" && slot.state !== "paused") return slot;
        return { ...slot, state: !plan.enabled ? "paused" : Date.parse(slot.at) <= Date.now() ? "missed" : "waiting" };
      });
      plan = { ...plan, today: { ...prior.today, slots } };
    }
    if (index < 0) state.plans.push(plan); else state.plans[index] = plan;
  }
  async function writePlan(favorite, targetKind, prior, body, recheck = false) {
    const key = planKey(favorite, targetKind);
    if (pendingPlans.has(key)) throw new Error("此计划正在更新，请稍后再试。");
    pendingPlans.add(key);
    try {
      render();
      const checkOnly = recheck || uncertainPlans.has(key) || planState(favorite, targetKind, prior, body) !== "unchanged";
      let committed, failure;
      if (!checkOnly) {
        try {
          const expectedPlan = prior ? planWriteBaseline(prior) : null;
          const payload = body ? { ...body, ...(expectedPlan ? { expectedPlan } : {}), ...(body.parameters ? { expectedFavorite: favoriteWriteBaseline(favorite) } : {}) }
            : { id: prior.id, expectedPlan };
          const reply = body ? await post("api/schedules/save", payload) : await post("api/schedules/remove", payload);
          if (body ? !matchesPlan(reply?.plan, body) || reply.plan.favoriteIds[0] !== favorite.id || reply.plan.kinds[0] !== targetKind
              : reply?.removed !== prior.id) throw new Error("未能核对计划回执，请刷新后核对。");
          committed = body ? { plan: reply.plan } : { removed: prior.id };
        } catch (error) { failure = error; }
        planWriteRevision++;
      }
      const refreshed = await refresh({ reportError: false });
      const result = refreshed ? planState(favorite, targetKind, prior, body, committed?.plan?.id) : "unknown";
      if (result !== "unknown") uncertainPlans.delete(key);
      if (committed) {
        if (!refreshed && planState(favorite, targetKind, prior, body) === "unchanged") reconcilePlan(committed);
        if (result !== "aligned" && (refreshed || body?.parameters)) uncertainPlans.add(key);
        return result === "aligned" ? "saved" : result === "unknown" ? "saved-unrefreshed" : "saved-changed";
      }
      if (result === "unknown") uncertainPlans.add(key);
      if (result !== "unchanged" || checkOnly) return result;
      if (failure.name === "SyntaxError" || failure.name === "TypeError") throw new Error("未能读取计划回执，列表仍与修改前一致。请核对后再操作。");
      throw failure;
    } finally { pendingPlans.delete(key); render(); }
  }
  function cardHeading(favorite) {
    const header = node("div", "favorite-card-header"), names = node("div", "card-model"), title = node("h3", "", titleOf(favorite));
    const provider = node("p", "card-provider"), targetKind = kind; names.append(title, provider);
    const settings = iconButton("settings", `设置 ${titleOf(favorite)} 的${labels[targetKind]}计划`, () => { const current = state.favorites.find(f => f.id === favorite.id); if (current) planEditor(current, settings); });
    header.append(names, settings);
    header.update = value => {
      text(title, titleOf(value)); title.title = `${titleOf(value)}\n${value.modelId}`; text(provider, value.providerName || value.provider); provider.title = provider.textContent;
      settings.disabled = pendingPlans.has(planKey(value, targetKind));
      settings.setAttribute("aria-label", `设置 ${titleOf(value)} 的${labels[targetKind]}计划`); settings.title = settings.getAttribute("aria-label");
    }; header.update(favorite);
    return header;
  }
  function planControls(favorite, plan) {
    const row = node("div", "card-schedule"), label = node("span", "card-plan-summary"), targetKind = kind;
    const toggle = action("", async () => {
      const current = row.plan; if (!current) return;
      const enabled = !current.enabled;
      const checking = uncertainPlans.has(planKey(favorite, targetKind));
      const result = await writePlan(favorite, targetKind, current, { id: current.id, enabled });
      const title = `${titleOf(favorite)} 的${labels[targetKind]}计划`;
      if (result === "saved-unrefreshed") {
        status(`${title}已${enabled ? "启用" : "暂停"}，但自动测试列表刷新失败。请刷新页面核对。`, false, "note");
        const { id, modelId, targetKey } = favorite;
        staleToggle = { target: { id, modelId, targetKey }, targetKind, expected: { id: current.id, enabled }, title };
      } else if (checking && result === "unchanged") status(`已核对：${title}当前已${current.enabled ? "启用" : "暂停"}，本次未切换。`, false, "note");
      else if (result === "aligned") status(`已核对：${title}当前已${enabled ? "启用" : "暂停"}。`, false, "note");
      else if (result === "unknown") status(`未能确认${title}的状态。再次点击开关只核对列表，不会切换。`);
      else if (result !== "saved") status(`${title}与预期状态不一致。请核对最新列表后再操作。`, false, "note");
    }, "switch", false);
    toggle.busyFocus = $("favorite-scroll");
    toggle.append(node("span")); row.append(label, toggle);
    row.update = (current, value = favorite) => {
      favorite = value;
      row.plan = current;
      const summary = !current ? "暂无计划" : current.migrationReason ? "需要重新设置" : current.mode === "times" ? current.times.join(" · ") : `每 ${current.intervalMinutes} 分钟 · ${current.allDay ? "全天" : `${current.start}–${current.end}`}`;
      const apiLabel = API_LABELS[value.generationApis?.[targetKind] || 'auto'] + (clientPlans ? ` · ${CLIENT_LABELS[value.clientModes?.[targetKind]] || CLIENT_LABELS.standard}` : '');
      text(label, `${summary} · ${apiLabel}`); label.title = current ? `${daysLabel(current.days)} · ${current.timeZone}\n${summary} · ${apiLabel}${current.migrationReason ? `\n${current.migrationReason}` : ""}` : `${summary} · ${apiLabel}`;
      toggle.hidden = !current; toggle.disabled = !current || Boolean(current.migrationReason) || pendingPlans.has(planKey(value, targetKind)) || pendingActions.has(toggle);
      toggle.setAttribute("aria-pressed", String(Boolean(current?.enabled)));
      const recheck = uncertainPlans.has(planKey(value, targetKind));
      toggle.setAttribute("aria-label", `${recheck ? "核对" : current?.enabled ? "暂停" : "启用"} ${titleOf(favorite)} 的${labels[targetKind]}计划`);
      toggle.title = recheck ? "只核对当前计划，不会切换" : current?.enabled ? "暂停计划，已开始的请求继续完成" : "启用此模型的计划";
    };
    toggle.refreshDisabled = () => row.update(row.plan); row.update(plan);
    return row;
  }
  function candyCard(favorite) {
    const root = node("article", "favorite-candy-card"), metric = node("div", "candy-metric"), ratio = node("strong", "candy-ratio"), summary = node("span", "help");
    const schedule = planControls(favorite), bars = node("div", "candy-bars"), foot = node("div", "favorite-card-foot"), date = node("span"), stateLabel = node("span");
    metric.append(node('span', 'metric-caption', '答案命中率'), ratio, summary); foot.append(date, stateLabel);
    bars.setAttribute("role", "group"); bars.setAttribute("aria-label", `${titleOf(favorite)} 的今日糖果计划`);
    const heading = cardHeading(favorite), exceptions = node("p", "exception-summary");
    root.usage = makeUsage(); root.append(heading, schedule, metric, exceptions, bars, root.usage, foot);
    return { root, heading, ratio, summary, schedule, bars, exceptions, foot, date, stateLabel, slots: new Map() };
  }
  function updateCandyCard(card, favorite, plan, slots, current) {
    const records = slots.map(slot => slot.run).filter(Boolean), match = slots.filter(slot => slot.verdict === 'match').length, mismatch = slots.filter(slot => slot.verdict === 'mismatch').length;
    const excluded = records.filter(accountMismatch).length;
    const failedSlots = slots.filter(slot => !slot.run && slot.state === 'error').length;
    const failures = records.filter(run => run.status === 'error').length + failedSlots;
    const cancelled = records.filter(run => run.status === 'cancelled').length;
    const finished = records.filter(run => !active(run)).length + failedSlots;
    const working = records.find(run => run.status === "running") || records.find(active) || current;
    const { root, ratio, summary, schedule, bars, date, stateLabel } = card;
    const empty = !favorite.available ? "模型不可用" : !plan ? "未安排测试" : plan.migrationReason ? "待设置" : !plan.enabled ? "已暂停" : !slots.length ? "今日休息" : "等待测试";
    text(ratio, match + mismatch ? `${Math.round(match / (match + mismatch) * 100)}%` : working ? verdictLabel(working) : "—");
    ratio.className = "candy-ratio" + (!match && !mismatch && working ? " candy-progress-label" : "");
    text(summary, match + mismatch ? `${match} / ${match + mismatch} 个可判定结果` : working ? "" : records.length || failedSlots ? "暂无可判定结果" : empty); schedule.update(plan, favorite); card.heading.update(favorite);
    text(card.exceptions, `请求失败 ${failures} · 中断 ${records.filter(run => run.status === "interrupted").length}${cancelled ? ` · 已取消 ${cancelled}` : ''}${excluded ? ` · 账号不符 ${excluded}（不计入命中率）` : ''}`);
    const hourly = slots.length === 24 && slots.every((slot, index) => slot.label === `${String(index).padStart(2, "0")}:00`), now = Date.now();
    bars.dataset.empty = String(!slots.length); card.exceptions.dataset.empty = String(!records.length && !failedSlots); card.foot.dataset.empty = String(!plan?.today && !records.length && !failedSlots);
    for (const [key, entry] of card.slots) if (!slots.some(slot => slot.key === key)) { entry.bar.remove(); card.slots.delete(key); }
    for (const [index, slot] of slots.entries()) {
      let entry = card.slots.get(slot.key);
      if (!entry) {
        const bar = button("", () => { if (entry.runId) return openResultDetail(entry.runId, bar); status(entry.labelText, false, "note"); }, "candy-bar");
        bar.append(node("span", "candy-slot"));
        entry = { bar }; card.slots.set(slot.key, entry);
        bar.addEventListener("keydown", event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault(); const controls = [...bars.children], at = controls.indexOf(bar);
          const next = event.key === "Home" ? 0 : event.key === "End" ? controls.length - 1 : Math.max(0, Math.min(controls.length - 1, at + (event.key === "ArrowRight" ? 1 : -1)));
          controls[next]?.focus();
        });
      }
      entry.runId = slot.run?.id; entry.labelText = slot.labelText;
      const { bar } = entry;
      const elapsed = now - Date.parse(slot.at);
      bar.dataset.verdict = slot.verdict; bar.dataset.current = String(hourly && elapsed >= 0 && elapsed < 3600000);
      bar.title = `${bar.dataset.current === "true" ? "当前时段 · " : ""}${slot.labelText}`; bar.setAttribute("aria-label", bar.title);
      if (bar.dataset.current === "true") bar.setAttribute("aria-current", "time"); else bar.removeAttribute("aria-current");
      if (bars.children[index] !== bar) bars.insertBefore(bar, bars.children[index] || null);
    }
    const latest = working || records.at(-1);
    text(date, plan?.today ? `${plan.today.date.slice(5)} · ${slots.length} 次` : ""); stateLabel.className = working ? "running-label" : "";
    text(stateLabel, working ? match + mismatch ? verdictLabel(working) : "" : plan && !plan.enabled ? "已暂停" : records.length || failedSlots ? `已结束 ${finished} / ${slots.length}` : "");
    root.latestRunId = latest?.id; renderUsage(root.usage, latest); root.usage.dataset.empty = String(!latest); root.dataset.available = String(favorite.available);
  }
  function progress(id) {
    const run = runs.get(id); if (!run) return;
    if (isVisible()) for (const { root } of candyCards.values()) if (root.latestRunId === id) renderUsage(root.usage, run);
  }
  function render() {
    if (!isVisible()) return;
    text($("favorite-count"), String(state.favorites.length));
    const providerControl = $("favorite-provider"), provider = providerControl.value;
    const providers = new Map(state.favorites.map(f => [f.provider, f.providerName || f.provider]));
    const providerSignature = JSON.stringify([...providers]);
    if (providerControl.dataset.options !== providerSignature) {
      providerControl.replaceChildren(); const all = node("option", "", "全部供应商"); all.value = ""; providerControl.append(all);
      for (const [id, name] of providers) { const option = node("option", "", name); option.value = id; providerControl.append(option); }
      providerControl.value = providers.has(provider) ? provider : ""; providerControl.dataset.options = providerSignature;
    }
    const favorites = filtered(), isCandy = kind === "candy", pages = Math.max(1, Math.ceil(favorites.length / 24)); page = Math.min(page, pages - 1);
    const visible = favorites.slice(page * 24, (page + 1) * 24), indexed = new Map(), working = new Map();
    for (const run of runs.values()) if (run.kind === kind && run.favoriteId) {
      if (active(run)) { const prior = working.get(run.favoriteId); if (!prior || prior.status !== "running" && run.status === "running" || prior.status === run.status && run.createdAt > prior.createdAt) working.set(run.favoriteId, run); }
      for (const ref of run.plans || []) if (ref.triggerKey) indexed.set(ref.triggerKey, run);
    }
    for (const key of Object.keys(labels)) $("favorite-" + key).setAttribute("aria-pressed", String(key === kind));
    $('favorite-card-legend').hidden = !isCandy;
    $("favorite-candy-grid").hidden = !isCandy; $("favorite-results").hidden = isCandy; $("favorite-empty").hidden = favorites.length > 0;
    if (isCandy) {
      mount([]); for (const row of animationRows.values()) row.root.remove(); animationRows.clear();
      const container = $("favorite-candy-grid");
      for (const [id, cached] of candyCards) if (!visible.some(f => f.id === id)) { cached.root.remove(); candyCards.delete(id); }
      for (const [index, favorite] of visible.entries()) {
        const plan = planOf(favorite), slots = recordsFor(favorite, plan, indexed), current = working.get(favorite.id);
        let cached = candyCards.get(favorite.id);
        if (!cached) { cached = candyCard(favorite); candyCards.set(favorite.id, cached); }
        updateCandyCard(cached, favorite, plan, slots, current);
        if (cached.root.latestRunId) renderUsage(cached.root.usage, runs.get(cached.root.latestRunId));
        if (container.children[index] !== cached.root) container.insertBefore(cached.root, container.children[index] || null);
      }
    } else {
      for (const { root } of candyCards.values()) root.remove(); candyCards.clear();
      const container = $("favorite-results"), ids = [], targets = new Map();
      for (const [id, row] of animationRows) if (!visible.some(f => f.id === id)) { row.root.remove(); animationRows.delete(id); }
      for (const [index, favorite] of visible.entries()) {
        const plan = planOf(favorite), slots = recordsFor(favorite, plan, indexed).sort((first, second) =>
          Date.parse(second.at) - Date.parse(first.at) || second.label.localeCompare(first.label));
        const signature = JSON.stringify([favorite.modelId, favorite.modelName, favorite.providerName, plan?.id, plan?.migrationReason, plan?.today?.date, slots.map(s => [s.key, s.at])]);
        let row = animationRows.get(favorite.id);
        if (!row || row.signature !== signature) {
          row?.root.remove(); const root = node("section", "animation-row"), heading = node("div", "animation-model"), lane = node("div", "animation-lane");
          const schedule = planControls(favorite, plan), header = row?.header || cardHeading(favorite); heading.append(header, schedule);
          root.dataset.empty = String(slots.length === 0);
          lane.hidden = !plan && !slots.length;
          if (slots.length) {
            lane.setAttribute("tabindex", "0"); lane.setAttribute("role", "region"); lane.setAttribute("aria-label", `${titleOf(favorite)} 的动画时间长廊`);
          } else if (plan) {
            lane.append(node("p", "help animation-no-plan", plan.migrationReason || "今日没有测试时刻"));
          }
          root.append(heading, lane); row = { root, lane, header, schedule, signature, slots: new Map() }; animationRows.set(favorite.id, row); lane.addEventListener("scroll", updateGalleryButtons);
          for (const slot of slots) { const cell = node("div", "animation-slot"), time = node("div", "animation-time", slot.label), body = node("div", "animation-slot-body"); cell.append(time, body); lane.append(cell); row.slots.set(slot.key, { cell, body, placeholder: null }); }
        }
        row.header.update(favorite); row.schedule.update(plan, favorite);
        for (const slot of slots) {
          const target = row.slots.get(slot.key);
          if (slot.run) { target.placeholder?.remove(); target.placeholder = null; ids.push(slot.run.id); targets.set(slot.run.id, target.body); }
          else {
            if (!target.placeholder) { target.placeholder = node("div", "animation-placeholder"); target.body.append(target.placeholder); }
            text(target.placeholder, phaseLabel[slot.state] || "待运行"); target.placeholder.title = slot.labelText; target.placeholder.dataset.state = slot.state;
          }
        }
        if (container.children[index] !== row.root) container.insertBefore(row.root, container.children[index] || null);
        const latest = animationTarget(slots);
        const latestKey = latest ? `${latest.key}:${latest.run?.id || ""}` : "";
        row.latestKey = latestKey; row.currentKey = latest?.key;
        if (row.scrolledKey !== latestKey) {
          requestAnimationFrame(() => {
            if (!isVisible() || kind !== "pelican" || animationRows.get(favorite.id) !== row || row.latestKey !== latestKey || row.scrolledKey === latestKey) return;
            row.lane.scrollLeft = currentPeriodLeft(row);
            row.scrolledKey = latestKey; updateGalleryButtons();
          });
        }
      }
      mount(ids, targets);
    }
    $("gallery-navigation").hidden = isCandy || ![...animationRows.values()].some(row => row.slots.size);
    text($("favorite-page-info"), favorites.length ? `${favorites.length} 个模型 · ${page + 1} / ${pages}` : "");
    const previous = $("favorite-prev"), next = $("favorite-next"), focused = document.activeElement;
    previous.disabled = page === 0; next.disabled = page >= pages - 1;
    if ((focused === previous || focused === next) && focused.disabled) {
      const target = !previous.disabled ? previous : !next.disabled ? next : providerControl;
      target.focus();
    }
    requestAnimationFrame(updateGalleryButtons);
  }

  function currentPeriodLeft({ lane, slots, currentKey }) {
    const cell = slots.get(currentKey)?.cell, first = lane.firstElementChild;
    return cell && first ? Math.min(lane.scrollWidth - lane.clientWidth, cell.getBoundingClientRect().left - first.getBoundingClientRect().left) : 0;
  }
  function updateGalleryButtons() {
    if (!isVisible() || kind !== "pelican") return;
    const rows = [...animationRows.values()].filter(row => row.currentKey);
    const offsets = rows.map(row => row.lane.scrollLeft - currentPeriodLeft(row));
    const hasEarlier = offsets.some(offset => offset > 2), hasNewer = offsets.some(offset => offset < -2);
    const earlier = $("gallery-earlier"), newer = $("gallery-newer"), now = $("gallery-now");
    earlier.disabled = rows.every(({ lane }) => lane.scrollLeft >= lane.scrollWidth - lane.clientWidth - 2);
    newer.disabled = rows.every(({ lane }) => lane.scrollLeft <= 2);
    now.disabled = !rows.length;
    earlier.setAttribute("aria-pressed", String(hasEarlier && !hasNewer));
    newer.setAttribute("aria-pressed", String(hasNewer && !hasEarlier));
    now.setAttribute("aria-pressed", String(rows.length > 0 && !hasEarlier && !hasNewer));
  }

  function showJSON(group, type, origin, dispose) {
    const content = openDrawer("批次 JSON", origin, "reading", dispose), version = drawerVersion;
    const source = node("textarea", "source-view export-source");
    source.readOnly = true; source.spellcheck = false; source.setAttribute("aria-label", "批次 JSON 内容");
    const retry = button("重试读取", () => read(true)); retry.hidden = true;
    let readVersion = 0;
    const sharing = check("分享时隐藏账号与本机路径", false, () => read());
    const excluded = group.runs.filter(accountMismatch).length;
    content.append(node("h3", "detail-name", `${group.date} · ${type}${group.source === "automatic" ? "每日批次" : "批次"}`),
      node("p", "help", `${group.modelIds.length} 个模型 · ${group.runs.length} 份结果${excluded ? ` · 账号不符 ${excluded} 份，保留原始回答，不计入命中率` : ''}`), sharing.row,
      node("p", "help", "分享导出仍包含提示词、模型回复和错误内容，发送前请检查正文中的私人信息。"), source, retry);
    const options = () => sharing.control.checked ? { shareMode: true } : {};
    const copy = editorAction("复制 JSON", async copyVersion => {
      status("正在复制 JSON…", true, "note");
      try {
        await navigator.clipboard.writeText(source.value);
        if (copyVersion === drawerVersion) status("已复制 JSON", true, "success");
      } catch {
        if (copyVersion !== drawerVersion) return;
        const focused = document.activeElement;
        if (focused && focused !== document.body && focused !== $("drawer-title") && focused !== copy) {
          status("复制失败，请手动复制 JSON", true, "note"); return;
        }
        source.focus(); source.select(); status("请复制选中的 JSON", true, "note");
      }
    }, "primary", item => item === sharing.control || item === download);
    const download = editorAction("下载 JSON", async saveVersion => {
      status("请选择 JSON 保存位置…", true, "note");
      const saveOptions = options();
      const result = await queueBatchExport(() => group.source === "automatic"
        ? post("api/batches/save", { runIds: group.runs.map(run => run.id), ...saveOptions })
        : post(`api/batches/${encodeURIComponent(group.id)}/save`, saveOptions));
      if (saveVersion !== drawerVersion) return;
      const path = savedPath(result);
      status(path ? `已保存 JSON · ${path}` : "已取消保存", true, path ? "success" : "note");
    }, "quiet");
    copy.disabled = download.disabled = true;
    $("drawer-tools").append(copy);
    $("drawer-footer").append(button("关闭 JSON", closeDrawer), download);
    function read(fromRetry = false) {
      const requestVersion = ++readVersion, exportOptions = options();
      copy.disabled = download.disabled = true;
      retry.hidden = source.hidden = true;
      if (fromRetry) $("drawer-title").focus({ preventScroll: true });
      status("正在准备导出…", true, "note");
      const current = () => version === drawerVersion && requestVersion === readVersion;
      return queueBatchExport(async () => {
        if (!current()) return;
        try {
          const body = group.source === "automatic" ? await post("api/batches/export", { runIds: group.runs.map(run => run.id), ...exportOptions })
            : await api(`api/batches/${encodeURIComponent(group.id)}/export${exportOptions.shareMode ? "?shareMode=true" : ""}`);
          if (!current()) return;
          source.value = JSON.stringify(body, null, 2); source.hidden = false; copy.disabled = download.disabled = false; status("", true);
        } catch (error) {
          if (!current()) return;
          retry.hidden = false; status(error.message, true);
        }
      });
    }
    return read();
  }

  function editorAction(label, callback, className = "primary", lockField = () => true) {
    const control = action(label, callback, className, true, lockField);
    control.busyFocus = $("drawer-title");
    return control;
  }
  function savedWithoutRefresh(save, message, reason = "自动测试列表刷新失败") {
    status("", false); status(`${message}，但${reason}。请关闭面板并刷新页面核对。`, true, "note");
    footer(null, "", "关闭");
    save.refreshDisabled = () => {
      save.disabled = true;
      for (const control of $("drawer-content").querySelectorAll("input, select, textarea, button")) control.disabled = true;
    };
  }

  let recheckSelection = false;
  async function addSelected(picks, settings, { accountRetries } = {}) {
    if (!supported) throw new Error("重新开启插件以加载自动测试功能");
    const version = drawerVersion;
    const targets = picks.map(pick => {
      const body = Array.isArray(pick) ? { modelId: pick[0], effort: pick[1], ...settings }
        : { modelId: pick.modelId, effort: pick.effort, account: pick.account, ...settings };
      return { body, key: normalizeTarget(body).targetKey };
    });
    const keysOf = list => new Set(list.map(item => item.targetKey || normalizeTarget(item).targetKey));
    const confirmed = new Set();
    if (accountRetries || recheckSelection) {
      let latest;
      try { latest = await api("api/favorites"); }
      catch (error) { throw new Error(`无法核对自动测试列表，本次未提交。${error.message}`); }
      const existing = keysOf(latest.favorites);
      for (const { key } of targets) if (existing.has(key)) confirmed.add(key);
      if (accountRetries && confirmed.size === targets.length && !targets.some(({ key }) => accountRetries.has(key))) {
        throw new Error("所选账号目标已在收藏中，请选择新的账号目标");
      }
    }
    const prior = confirmed.size;
    let failure;
    try {
      for (const { body, key } of targets) {
        if (confirmed.has(key)) continue;
        await post("api/favorites/save", body);
        confirmed.add(key);
      }
    } catch (error) { failure = error; }
    const refreshed = await refresh({ reportError: false });
    if (failure && refreshed) {
      const current = keysOf(state.favorites);
      for (const { key } of targets) if (current.has(key)) confirmed.add(key);
    }
    const remaining = targets.filter(target => !confirmed.has(target.key));
    if (!accountRetries) recheckSelection = remaining.length > 0;
    if (remaining.length) {
      const reason = refreshed ? "" : "自动测试列表刷新失败，";
      const detail = failure.name === "SyntaxError" ? "未能读取保存回执" : failure.message.replace(/[。！!？?]+$/, "");
      const message = `已确认 ${targets.length - remaining.length}/${targets.length} 个目标。${detail}。${reason}请核对后重试未确认的目标。`;
      if (!accountRetries) throw new Error(message);
      accountRetries.clear();
      for (const target of remaining) accountRetries.add(target.key);
      return { remaining: remaining.map(target => target.body.account), message };
    }
    const summary = `已确认 ${targets.length} 个账号目标`;
    const message = refreshed ? `${summary}${prior ? `，其中 ${prior} 个已存在` : ""}；请分别核对计划。`
      : `${summary}，但自动测试列表刷新失败。请刷新页面核对，不必重复添加。`;
    if (version === drawerVersion) {
      if (!refreshed) status(message, false, "note");
      else if (accountRetries) status(message, false, "success");
      else status("");
    }
    return { message, refreshed };
  }

  function addEditor(origin) {
    const content = openDrawer("添加自动测试模型", origin), picked = new Set(), confirmed = new Set();
    const providers = [...new Map([...models.values()].map(m => [m.provider, m.providerName || m.provider]))];
    const provider = selectField("供应商", [["", "全部供应商"], ...providers], ""), search = field("模型", "search", ""); search.control.placeholder = "搜索模型";
    const list = node("div", "editor-model-list"); let shown = 60;
    const save = editorAction("添加模型", async version => {
      const ids = [...picked];
      save.refreshDisabled();
      let refreshed;
      try { for (const modelId of ids) { await post("api/favorites/save", { modelId }); confirmed.add(modelId); picked.delete(modelId); } }
      finally {
        refreshed = await refresh();
        if (refreshed) {
          confirmed.clear();
          for (const favorite of state.favorites) picked.delete(favorite.modelId);
        }
        if (version === drawerVersion) renderList(list.scrollTop);
      }
      if (version !== drawerVersion) return;
      if (picked.size) {
        if (!refreshed) {
          status("");
          status(`已添加 ${ids.length} 个模型，但自动测试列表刷新失败。新勾选的模型尚未提交。`, true, "note");
        }
        return;
      }
      if (!refreshed) return savedWithoutRefresh(save, `已添加 ${ids.length} 个模型`);
      closeDrawer();
    }, "primary", item => !item.dataset.modelId || item.checked); save.disabled = true;
    save.refreshDisabled = () => {
      const busy = pendingActions.has(save);
      save.disabled = !picked.size || busy;
      text(save, busy ? "正在添加…" : `添加模型${picked.size ? ` · ${picked.size}` : ""}`);
      text($("drawer-footer").querySelector(".help"), busy ? "新勾选项下次提交" : `已选 ${picked.size} 个模型`);
    };
    function renderList(scrollTop = 0) {
      const focusedId = list.contains(document.activeElement) ? document.activeElement?.dataset.modelId : null;
      list.replaceChildren(); const needle = search.control.value.toLowerCase().trim();
      const matches = [...models.values()].filter(m => (!provider.control.value || m.provider === provider.control.value) && `${m.id} ${m.name}`.toLowerCase().includes(needle));
      for (const model of matches.slice(0, shown)) {
        const exists = confirmed.has(model.id) || state.favorites.some(f => f.modelId === model.id), item = check(`${modelLabel(model, false)}${provider.control.value ? "" : ` · ${model.providerName || model.provider}`}`, exists || picked.has(model.id), value => {
          if (value) picked.add(model.id); else picked.delete(model.id); save.refreshDisabled();
        }); item.control.disabled = exists; item.row.title = model.id;
        item.control.dataset.modelId = model.id;
        const names = item.row.querySelector('span'); names.className = 'model-text'; names.replaceChildren(node('strong', 'model-name', modelLabel(model, false)));
        if (!provider.control.value) names.append(node('small', 'model-provider', model.providerName || model.provider));
        if (exists) item.row.append(node("small", "added-badge", "已添加")); list.append(item.row);
      }
      if (matches.length > shown) list.append(button("显示更多", () => {
        const first = shown; shown += 60; renderList();
        const next = [...list.querySelectorAll("input")].slice(first).find(control => !control.disabled) || list.querySelector("button");
        if (next) next.focus();
        else {
          const row = list.children[first]; row?.setAttribute("tabindex", "-1");
          (row || search.control).focus();
        }
      }, "quiet"));
      if (!matches.length) list.append(node("p", "help", "没有匹配模型"));
      list.scrollTop = scrollTop;
      if (focusedId) ([...list.querySelectorAll("input")].find(control => control.dataset.modelId === focusedId && !control.disabled) || search.control).focus();
    }
    provider.control.addEventListener("change", () => { shown = 60; renderList(); }); search.control.addEventListener("input", () => { shown = 60; renderList(); });
    content.append(provider.row, search.row, list); footer(save, "已选 0 个模型"); renderList();
  }

  const parameterValues = favorite => ({ effort: favorite.effort || "", maxTokens: String(favorite.maxTokens ?? 64000),
    timeoutSeconds: favorite.timeoutSeconds ?? String((favorite.timeoutMs ?? 600000) / 1000), prompt: favorite.prompt || "",
    generationApis: { pelican: favorite.generationApis?.pelican || 'auto', candy: favorite.generationApis?.candy || 'auto' } });
  const numericError = (value, label) => !Number.isSafeInteger(nonnegativeInteger(value))
    ? `${label}需为非负整数，0 表示${label.includes('输出') ? '不设自定义输出上限' : '不设上限'}` : '';
  const timeoutError = value => { try { parseTimeoutSeconds(value); return ''; } catch (error) { return error.message; } };
  const parameterError = value => value.prompt.length > 12000 ? "提示词最多 12000 个字符" : numericError(value.maxTokens, "输出上限") || timeoutError(value.timeoutSeconds);
  const parameterPatch = value => ({ effort: value.effort, maxTokens: nonnegativeInteger(value.maxTokens), timeoutMs: parseTimeoutSeconds(value.timeoutSeconds), prompt: value.prompt, generationApis: { ...value.generationApis } });
  const parametersChanged = (first, second) => JSON.stringify(parameterValues(first)) !== JSON.stringify(parameterValues(second));

  function managementState(draft, { edits, removeIds, concurrency }) {
    if (state.readOnly || !Number.isSafeInteger(state.concurrency) || state.concurrency < 0) return "unknown";
    const modelsById = new Map(state.favorites.map(item => [item.id, item]));
    if (modelsById.size !== state.favorites.length) return "unknown";
    const matches = expected => {
      const current = modelsById.get(expected.id);
      return current?.modelId === expected.modelId && !parametersChanged(current, expected);
    };
    const removed = new Set(removeIds);
    if (state.concurrency === concurrency && removeIds.every(id => !modelsById.has(id)) && edits.every(edit => {
      const current = modelsById.get(edit.id);
      return current?.modelId === edit.modelId && matchesParameters(current, null, edit) &&
        Object.keys(labels).every(kind => current.generationApis?.[kind] === edit.generationApis[kind]);
    }) &&
        !state.plans.some(plan => plan.favoriteIds.some(id => removed.has(id)))) return "aligned";
    const affected = new Set([...removeIds, ...edits.map(edit => edit.id)]);
    return draft && state.concurrency === draft.initialConcurrency && draft.baseline.filter(item => affected.has(item.id)).every(matches) ? "unchanged" : "changed";
  }

  async function submitManagement(draft, request) {
    if (managingModels) throw new Error("上一笔设置正在处理，请稍后核对。");
    managingModels = true;
    try {
      const checkOnly = draft.recheck || pendingManagement || managementState(draft, request) !== "unchanged";
      let failure;
      if (!checkOnly) {
        try {
          const reply = await post("api/favorites/manage", request);
          if (reply?.concurrency !== request.concurrency || JSON.stringify(reply.removed) !== JSON.stringify(request.removeIds) ||
              JSON.stringify(reply.edited) !== JSON.stringify(request.edits.map(edit => edit.id))) throw new Error("未能核对保存回执");
        } catch (error) { failure = error; }
      }
      const refreshed = await refresh({ reportError: false });
      const result = refreshed ? managementState(draft, request) : "unknown";
      if (!checkOnly && !failure) {
        pendingManagement = result === "aligned" ? null : request;
        if (result === "unknown") return "saved-unrefreshed";
        return pendingManagement ? "saved-changed" : "saved";
      }
      pendingManagement = result === "unknown" ? request : null;
      draft.recheck = result === "unchanged" ? null : request;
      if (result === "aligned") return "aligned";
      if (result === "unknown") throw new Error(`未能确认${request.removeIds.length ? "移除" : "保存"}结果。草稿已保留，请重新核对，不会重复提交。`);
      if (result === "changed") throw new Error("当前列表或设置与草稿不一致。请重新打开模型管理，核对后再操作。");
      if (checkOnly) throw new Error("列表仍与修改前一致，本次未再次提交。请核对草稿后再保存。");
      if (failure.name === "SyntaxError" || failure.name === "TypeError") throw new Error("未能读取保存回执，列表仍与修改前一致。请核对后再保存。");
      throw failure;
    } finally { managingModels = false; }
  }

  function manageEditor(draft, restore) {
    draft ||= { favorites: structuredClone(state.favorites), baseline: structuredClone(state.favorites), plans: structuredClone(state.plans),
      concurrency: String(state.concurrency), initialConcurrency: state.concurrency, parameterInputs: {}, shown: 30, scrollTop: 0 };
    const content = openDrawer("管理自动测试模型", $("favorite-manage")), list = node("div", "manager-list");
    const limit = field("自动请求并行数", "number", draft.concurrency); limit.control.min = "0"; limit.control.setAttribute("aria-label", "自动请求并行数");
    const section = node("section", "compact-limit"), caption = node("div"); caption.append(node("h3", "", "并行设置"), node("p", "help", "0 = 不设并行上限")); section.append(caption, limit.row);
    const guidance = node("p", "help", "编辑或移除后，点击保存设置统一生效。");
    content.append(guidance, list, section);
    const removed = () => draft.baseline.filter(favorite => !draft.favorites.some(current => current.id === favorite.id));
    const edited = () => draft.favorites.filter(favorite => parametersChanged(favorite, draft.baseline.find(current => current.id === favorite.id)));
    const invalidParameters = () => draft.favorites.some(favorite => draft.parameterInputs[favorite.id] && parameterError(draft.parameterInputs[favorite.id]));
    const save = editorAction("保存设置", async version => {
      if (!validate()) return;
      const request = { edits: edited().map(favorite => ({ id: favorite.id, modelId: favorite.modelId, ...parameterPatch(parameterValues(favorite)) })),
        removeIds: removed().map(favorite => favorite.id), concurrency: nonnegativeInteger(limit.control.value) };
      const affectedIds = [...new Set([...request.edits.map(edit => edit.id), ...request.removeIds])].sort();
      request.expected = { concurrency: draft.initialConcurrency, favorites: affectedIds.map(id => {
        const favorite = draft.baseline.find(item => item.id === id);
        return { id, value: favoriteWriteBaseline(favorite), plans: draft.plans.filter(plan => plan.favoriteIds.includes(id)).map(planWriteBaseline).sort((a, b) => a.id.localeCompare(b.id)) };
      }) };
      const previous = !request.edits.length && !request.removeIds.length && request.concurrency === draft.initialConcurrency && draft.recheck;
      const result = await submitManagement(draft, previous || request);
      if (version !== drawerVersion) return;
      if (result === "saved-unrefreshed" || result === "saved-changed") {
        guidance.hidden = true;
        return savedWithoutRefresh(save, "设置已保存", result === "saved-changed" ? "最新列表与本次设置不一致" : undefined);
      }
      closeDrawer();
      if (result === "aligned" && previous) status("已核对：当前设置与上次提交一致。", false, "note");
      else if (result === "aligned") status(request.removeIds.length ? "已核对：模型已移除，当前设置与草稿一致。" : "已核对：当前设置与草稿一致。", false, "note");
      else status("设置已保存", false, "success");
    }); footer(save);
    function validate() {
      draft.concurrency = limit.control.value;
      const count = nonnegativeInteger(draft.concurrency), message = numericError(draft.concurrency, "并行数");
      fieldError(limit, message);
      const removals = removed().length, invalid = invalidParameters(), dirty = removals || edited().length || count !== draft.initialConcurrency;
      draft.recheck ||= pendingManagement;
      const recheck = draft.recheck;
      save.disabled = Boolean(message) || invalid || (!dirty && !recheck) || pendingActions.has(save);
      text(save, recheck ? "重新核对" : "保存设置");
      text(guidance, recheck ? "本次只核对列表，不提交修改。" : "编辑或移除后，点击保存设置统一生效。");
      text($("drawer-footer").querySelector(".help"), invalid ? "有模型参数待修正" : recheck ? (removals ? "移除结果待核对" : "保存结果待核对") : dirty ? "有未保存修改" : "");
      return !message && !invalid;
    }
    function renderList() {
      list.replaceChildren();
      for (const favorite of draft.favorites.slice(0, draft.shown)) {
        const row = node("div", "editor-list-row"), names = node("div", "card-model");
        const invalid = draft.parameterInputs[favorite.id] && parameterError(draft.parameterInputs[favorite.id]);
        const modelTitle = targetHeading(favorite, "favorite-model-name");
        names.append(modelTitle, node("p", "card-provider", `${favorite.providerName || favorite.provider}${invalid ? " · 参数待修正" : parametersChanged(favorite, draft.baseline.find(current => current.id === favorite.id)) ? " · 已编辑" : ""}`));
        const edit = button("编辑", () => {
          draft.concurrency = limit.control.value; draft.scrollTop = list.scrollTop;
          const position = { top: content.scrollTop, index: draft.favorites.indexOf(favorite) };
          editFavorite(favorite, { label: "模型管理", values: draft.parameterInputs[favorite.id], onReturn: values => {
            draft.parameterInputs[favorite.id] = values; if (!parameterError(values)) Object.assign(favorite, parameterPatch(values)); manageEditor(draft, position);
          } });
        }, ""); edit.setAttribute("aria-label", `编辑 ${titleOf(favorite)}`);
        const remove = button("移除模型", async () => {
          const version = drawerVersion;
          if (!await confirmAction("移除模型", `保存设置后会移除 ${titleOf(favorite)} 的自动计划，已生成的结果仍保留。`, "移除模型")) return;
          if (version !== drawerVersion) return;
          draft.favorites = draft.favorites.filter(current => current.id !== favorite.id); delete draft.parameterInputs[favorite.id]; renderList(); validate(); $("drawer-title").focus();
        }, "history-delete"); remove.setAttribute("aria-label", `移除模型 ${titleOf(favorite)}`);
        row.append(names, edit, remove); list.append(row);
      }
      if (draft.favorites.length > draft.shown) list.append(button("显示更多", () => {
        const first = draft.shown; draft.shown += 30; renderList();
        list.children[first].querySelector("button").focus();
      }, "quiet"));
      if (!draft.favorites.length) list.append(node("p", "help", "暂无模型，可取消后返回添加。"));
      updateModelNames(); list.scrollTop = draft.scrollTop;
    }
    save.refreshDisabled = validate; limit.control.addEventListener("input", validate); renderList(); validate();
    if (restore) {
      content.scrollTop = restore.top;
      list.children[restore.index]?.scrollIntoView?.({ block: "nearest" });
    }
  }

  function editFavorite(favorite, parent) {
    const content = openDrawer("模型参数"), model = models.get(favorite.modelId);
    const values = parent.values || parameterValues(favorite);
    content.append(targetHeading(favorite, "detail-name phase-target-title favorite-model-name"), node("p", "help", favorite.providerName || favorite.provider));
    if (onAccountTarget) { const add = button('添加为新账号目标', () => onAccountTarget(favorite, add), 'quiet'); content.append(add, node('p', 'help', '当前账号绑定保持；新目标单独保存，需要另行设置计划。')); }
    const effort = selectField("思考档位", [["", "默认"], ...new Set([...(model?.efforts || []), ...(values.effort ? [values.effort] : [])])].map(value => Array.isArray(value) ? value : [value, value]), values.effort);
    const tokens = field("输出上限 · Token", "number", values.maxTokens); tokens.control.min = "0";
    const timeout = field("生成超时 · 秒", "number", values.timeoutSeconds); timeout.control.min = "0"; timeout.control.max = "2147483.647"; timeout.control.step = '0.001';
    const fields = node("div", "editor-columns"); fields.append(tokens.row, timeout.row); content.append(effort.row, fields);
    const hint = node("p", "help", limitHint); hint.title = "实际仍受模型、供应商和网关限制"; content.append(hint);
    const prompt = field("动画提示词", "textarea", values.prompt); prompt.control.rows = 5; prompt.control.maxLength = 12000; content.append(prompt.row);
    const pelicanApi = selectField('动画请求接口', apiChoices, values.generationApis.pelican), candyApi = selectField('糖果请求接口', apiChoices, values.generationApis.candy);
    const apiHelp = node('p', 'help api-selection-help'); content.append(pelicanApi.row, candyApi.row, apiHelp);
    const read = () => ({ effort: effort.control.value, maxTokens: tokens.control.value, timeoutSeconds: timeout.control.value, prompt: prompt.control.value, generationApis: { pelican: pelicanApi.control.value, candy: candyApi.control.value } });
    const returnToParent = () => parent.onReturn(read());
    const done = button("完成编辑", returnToParent, "primary"); back(`返回${parent.label}`, returnToParent); footer(done, "返回后由上一级统一保存", `返回${parent.label}`, returnToParent);
    function validate() {
      const current = read(), message = parameterError(current);
      fieldError(tokens, numericError(current.maxTokens, '输出上限')); fieldError(timeout, timeoutError(current.timeoutSeconds));
      fieldError(prompt, current.prompt.length > 12000 ? '提示词最多 12000 个字符' : '');
      done.disabled = Boolean(message) || JSON.stringify(current) === JSON.stringify(values);
      const explain = kind => {
        const api = current.generationApis[kind], limit = nonnegativeInteger(current.maxTokens);
        if (!clientPlans) return apiSelectionText(resolveApi(api, model, limit));
        const { item, error } = previewFavorite(favorite, kind, api, limit, favorite.clientModes?.[kind] || 'standard');
        return error || `${apiSelectionText(item.apiSelection)}${ROUTE_LABELS[item.clientSelection.route]} · ${CLIENT_LABELS[item.clientSelection.effective]}`;
      };
      text(apiHelp, `动画：${explain('pelican')}\n糖果：${explain('candy')}`);
    }
    for (const item of [effort, tokens, timeout, prompt, pelicanApi, candyApi]) { item.control.addEventListener("input", validate); item.control.addEventListener('change', validate); }
    validate(); updateModelNames();
  }

  function planEditor(favorite, origin) {
    const targetKind = kind, plan = planOf(favorite), baseline = { ...favorite };
    const form = { mode: plan?.mode || "times", times: (plan?.times || ["09:00", "12:30", "18:00"]).join(", "), interval: String(plan?.intervalMinutes || 60), start: plan?.start || "09:00", end: plan?.end || "18:00", allDay: Boolean(plan?.allDay), days: [...(plan?.days || [1, 2, 3, 4, 5])].sort(), zone: plan?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone, enabled: Boolean(plan?.enabled) };
    const content = openDrawer(`${labels[targetKind]}计划`, origin);
    content.append(targetHeading(favorite), node("p", "help", favorite.providerName || favorite.provider));
    if (plan?.migrationReason) content.append(node("p", "form-error", plan.migrationReason));
    const mode = selectField("执行方式", [["times", "指定时刻"], ["interval", "固定间隔"]], form.mode);
    const times = field("每天这些时刻 · 逗号分隔", "text", form.times);
    times.control.placeholder = "09:00, 12:30, 18:00";
    const interval = field("间隔 · 分钟", "number", form.interval), start = field("开始时间", "time", form.start), end = field("结束时间", "time", form.end);
    const intervalBox = node("div", "editor-section"), window = node("div", "editor-columns"); window.append(start.row, end.row);
    const allDay = check("全天", form.allDay), counter = node("p", "schedule-capacity"); counter.setAttribute("role", "status");
    intervalBox.append(interval.row, allDay.row, window); content.append(mode.row, times.row, intervalBox, counter);
    const weekdays = new Set(form.days), days = node("div", "weekday-picker"), dayChecks = new Map(), shortcuts = node("div", "editor-shortcuts"), shortcutButtons = [];
    for (const [label, values] of [["每天", [0, 1, 2, 3, 4, 5, 6]], ["工作日", [1, 2, 3, 4, 5]], ["周末", [0, 6]]]) {
      const pick = button(label, () => {
      weekdays.clear(); for (const day of values) weekdays.add(day); for (const [day, control] of dayChecks) control.checked = weekdays.has(day); validate();
      }, "quiet"); shortcuts.append(pick); shortcutButtons.push([pick, values.join("")]);
    }
    for (const day of [1, 2, 3, 4, 5, 6, 0]) { const pick = check("日一二三四五六"[day], weekdays.has(day), value => { if (value) weekdays.add(day); else weekdays.delete(day); validate(); }); pick.control.setAttribute("aria-label", `星期${"日一二三四五六"[day]}`); dayChecks.set(day, pick.control); days.append(pick.row); }
    const dayError = node("p", "inline-error"); dayError.hidden = true; content.append(node("p", "help", "重复日期"), shortcuts, days, dayError);
    const zone = field("时区", "text", form.zone);
    const extra = node("details", "editor-details"); extra.append(node("summary", "", "时区与运行说明"), zone.row,
      node("p", "help", "到点测试；并行数已满时排队。需保持插件运行，错过不补跑。"), node("p", "help", "跨午夜按开始日计算；结束后不再启动排队任务。")); content.append(extra);
    const enable = check("启用此模型的计划", form.enabled); content.append(enable.row);
    const readForm = () => ({ mode: mode.control.value, times: times.control.value, interval: interval.control.value, start: start.control.value, end: end.control.value, allDay: allDay.control.checked, days: [...weekdays].sort(), zone: zone.control.value, enabled: enable.control.checked });
    const parameters = node("section", "plan-parameters"), values = parameterValues(favorite);
    const effort = selectField("思考档位", [["", "默认"], ...new Set([...(models.get(favorite.modelId)?.efforts || []), ...(values.effort ? [values.effort] : [])])].map(value => Array.isArray(value) ? value : [value, value]), values.effort);
    const tokens = field("输出上限 · Token", "number", values.maxTokens); tokens.control.min = "0";
    const timeout = field("生成超时 · 秒", "number", values.timeoutSeconds); timeout.control.min = "0"; timeout.control.max = "2147483.647"; timeout.control.step = '0.001';
    const parameterFields = node("div", "editor-columns"); parameterFields.append(tokens.row, timeout.row);
    const prompt = field("动画提示词", "textarea", values.prompt); prompt.control.rows = 3; prompt.control.maxLength = 12000;
    parameters.append(node("h3", "", "模型参数"), effort.row, parameterFields, node("p", "help", limitHint));
    const requestApi = selectField('请求接口', apiChoices, values.generationApis[targetKind]), apiHelp = node('p', 'help api-selection-help'); parameters.append(requestApi.row, apiHelp);
    const currentMode = favorite.clientModes?.[targetKind] || 'standard';
    const client = clientPlans && selectField('客户端环境', Object.entries(CLIENT_LABELS), currentMode);
    const clientHelp = node('p', 'help');
    const clientChanged = () => client && client.control.value !== currentMode;
    const clientReset = client && button('改为标准 API', () => { client.control.value = 'standard'; validate(); }, 'quiet');
    const previewClient = mode => previewFavorite(favorite, targetKind, requestApi.control.value, nonnegativeInteger(tokens.control.value), mode);
    if (client) {
      clientReset.hidden = true;
      parameters.append(client.row, clientHelp, clientReset);
      client.control.addEventListener('change', validate);
    }
    if (targetKind === 'pelican') parameters.append(prompt.row);
    content.append(parameters);
    const readParameters = () => ({ effort: effort.control.value, maxTokens: tokens.control.value, timeoutSeconds: timeout.control.value, prompt: prompt.control.value, generationApis: { ...values.generationApis, [targetKind]: requestApi.control.value } });
    let recheck, removal;
    async function submit(version, control, body) {
      const result = await writePlan(favorite, targetKind, plan, body, Boolean(recheck));
      if (version !== drawerVersion) return;
      if (result === "saved-unrefreshed" || result === "saved-changed") {
        return savedWithoutRefresh(control, body ? "计划已保存" : "计划已删除", result === "saved-changed" ? "最新列表与本次操作不一致" : undefined);
      }
      if (result === "unknown" || result === "changed" || result === "unchanged") {
        recheck = result === "unchanged" ? null : { body };
        content.inert = Boolean(recheck);
        if (removal) removal.hidden = Boolean(recheck);
        text(save, recheck ? "重新核对" : "保存计划");
        if (result === "unknown") status("未能确认计划操作结果。请重新核对，只读取列表，不会重复提交。", true);
        else if (result === "changed") status("最新计划或模型参数与草稿不一致。请关闭面板，重新打开后核对。", true);
        else status("列表仍与修改前一致，本次未再次提交。请核对草稿后再操作。", true);
        return;
      }
      closeDrawer();
      if (result === "aligned") status(body ? "已核对：当前计划与提交内容一致。" : "已核对：该计划已不在列表中。", false, "note");
      else if (body) status("计划已保存", false, "success");
    }
    const save = editorAction("保存计划", async version => {
      if (recheck) return submit(version, save, recheck.body);
      if (!validate()) return;
      await submit(version, save, { ...(plan ? { id: plan.id } : {}), name: `${titleOf(favorite)} · ${labels[targetKind]}`.slice(0, 80), favoriteIds: [favorite.id], kinds: [targetKind],
        ...(parametersChanged(readParameters(), baseline) || clientChanged() ? { parameters: {
          ...(parametersChanged(readParameters(), baseline) ? { ...parameterPatch(readParameters()), api: requestApi.control.value } : {}),
          ...(clientChanged() ? { clientMode: client.control.value || null } : {}),
        } } : {}),
        mode: mode.control.value, times: mode.control.value === "times" ? readTimes() : scheduleValues(plan?.times || ["09:00"]),
        ...(mode.control.value === "interval" ? { intervalMinutes: nonnegativeInteger(interval.control.value), allDay: allDay.control.checked,
          ...(allDay.control.checked ? {} : { start: start.control.value, end: end.control.value }) } : {}),
        days: [...weekdays], timeZone: zone.control.value.trim(), enabled: enable.control.checked });
    });
    footer(save);
    if (plan) {
      removal = editorAction("删除计划", async version => {
        if (!await confirmAction("删除计划", `取消 ${titleOf(favorite)} 之后的${labels[targetKind]}计划，已生成的结果仍保留。`, "删除计划")) return;
        if (version !== drawerVersion) return;
        await submit(version, removal);
      }, "history-delete plan-delete"); $('drawer-footer').prepend(removal);
      removal.refreshDisabled = () => {
        if (!recheck) return;
        validate();
        if (document.activeElement === $("drawer-title")) save.focus({ preventScroll: true });
      };
    }
    const readTimes = () => [...new Set(times.control.value.split(/[,，;；\s]+/).filter(Boolean))].sort();
    function validate() {
      if (recheck) {
        save.disabled = pendingActions.has(save);
        text($("drawer-footer").querySelector(".help"), "本次只读列表");
        return false;
      }
      let message = '';
      if (!client) text(apiHelp, apiSelectionText(resolveApi(requestApi.control.value, models.get(favorite.modelId), nonnegativeInteger(tokens.control.value))));
      if (client) {
        const mode = client.control.value;
        const options = Array.from(client.control.children || []);
        const previews = new Map(options.map(option => [option.value, previewClient(option.value)]));
        for (const option of options) {
          const check = previews.get(option.value);
          if (!check) continue;
          option.disabled = Boolean(check.error);
          option.textContent = CLIENT_LABELS[option.value] + (option.disabled ? '（不可用）' : '');
          option.title = check.error || (option.value === 'standard' ? '使用标准 API，不模拟客户端' : '按当前计划目标的实际接口模拟客户端');
        }
        const preview = previews.get(mode) || { error: '客户端环境无效' };
        text(apiHelp, preview.item ? apiSelectionText(preview.item.apiSelection) : '无法核对计划接口，请刷新模型和账号。');
        const policy = `仅影响${labels[targetKind]}计划，独立保存，不跟随手动设置。客户端模拟已内置，不启动本机客户端。`;
        if (preview.error) {
          const standard = previews.get('standard'), canUseStandard = mode !== 'standard' && standard && !standard.error;
          clientReset.hidden = !canUseStandard;
          text(clientHelp, `当前无法按所选客户端运行。${preview.error} 已保存计划若到点时运行前核对仍不通过，本时段不会发送请求，会记为“请求失败”并显示原因。${canUseStandard ? '请选择标准 API，或调整目标条件。' : '请调整接口、账号或其他测试设置。'}${policy}`);
          message ||= preview.error;
        } else {
          clientReset.hidden = true;
          const { clientSelection } = preview.item;
          text(clientHelp, `下次预计使用${ROUTE_LABELS[clientSelection.route]} · ${API_LABELS[preview.item.apiSelection.api]} · ${CLIENT_LABELS[clientSelection.effective]}。${policy}`);
        }
      }
      const byTimes = mode.control.value === "times", cap = state.maxDailySlots || 24;
      times.row.hidden = !byTimes; intervalBox.hidden = byTimes; window.hidden = allDay.control.checked;
      let count = 0, duration = 0;
      for (const item of [times, interval, start, end, zone]) fieldError(item, "");
      const validClock = value => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value), minute = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
      if (byTimes) { const values = readTimes(); count = values.length; if (!count || values.some(value => !validClock(value))) { message = "请输入 HH:mm 格式的时刻"; fieldError(times, message); } }
      else {
        const step = nonnegativeInteger(interval.control.value), begin = minute(start.control.value), finish = minute(end.control.value);
        duration = allDay.control.checked ? 1440 : finish > begin ? finish - begin : 1440 - begin + finish;
        if (!interval.control.value.trim() || !Number.isSafeInteger(step) || step < 1) { message = "间隔需为正整数"; fieldError(interval, message); }
        else if (!allDay.control.checked && (!validClock(start.control.value) || !validClock(end.control.value) || begin === finish)) { message = "请设置不同的开始和结束时间"; fieldError(start, message); fieldError(end, message); }
        else count = Math.ceil(duration / step);
      }
      if (!message && count > cap) { message = `每天 ${count} 次，最多 ${cap} 次${duration ? `；间隔至少 ${Math.ceil(duration / cap)} 分钟` : ""}`; fieldError(byTimes ? times : interval, message); }
      text(dayError, weekdays.size ? "" : "请选择重复日期"); dayError.hidden = Boolean(weekdays.size); if (!weekdays.size) message ||= "请选择重复日期";
      const dateSignature = [...weekdays].sort().join(""); for (const [control, signature] of shortcutButtons) control.setAttribute("aria-pressed", String(signature === dateSignature));
      try { if (!zone.control.value.trim()) throw new Error(); new Intl.DateTimeFormat("en", { timeZone: zone.control.value.trim() }); } catch { const zoneMessage = "请输入有效时区，如 Asia/Shanghai"; fieldError(zone, zoneMessage); message ||= zoneMessage; }
      const currentParameters = readParameters(), invalidParameter = parameterError(currentParameters);
      fieldError(tokens, numericError(currentParameters.maxTokens, "输出上限")); fieldError(timeout, timeoutError(currentParameters.timeoutSeconds)); fieldError(prompt, currentParameters.prompt.length > 12000 ? "提示词最多 12000 个字符" : ""); message ||= invalidParameter;
      const dirty = !plan || clientChanged() || parametersChanged(currentParameters, baseline) || JSON.stringify(readForm()) !== JSON.stringify(form);
      save.disabled = Boolean(message) || !dirty || pendingActions.has(save); counter.dataset.invalid = String(Boolean(message)); text(counter, message ? "" : `每天 ${count} 次 / 最多 ${cap} 次`);
      text($("drawer-footer").querySelector(".help"), dirty ? "有未保存修改" : ""); return !message;
    }
    save.refreshDisabled = validate;
    for (const item of [mode, times, interval, start, end, zone, effort, tokens, timeout, prompt, requestApi]) { item.control.addEventListener("input", validate); item.control.addEventListener("change", validate); }
    allDay.control.addEventListener("change", validate); enable.control.addEventListener("change", validate); validate();
  }

  for (const control of [$("favorite-add"), $("favorite-empty-add")]) control.addEventListener("click", () => addEditor(control));
  $("favorite-manage").addEventListener("click", () => manageEditor());
  for (const [id, direction] of [["gallery-earlier", 1], ["gallery-newer", -1]]) $(id).addEventListener("click", () => {
    const behavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    for (const { lane } of animationRows.values()) lane.scrollBy({ left: direction * Math.max(250, lane.clientWidth * .75), behavior });
  });
  $("gallery-now").addEventListener("click", () => {
    for (const row of animationRows.values()) { row.lane.scrollLeft = currentPeriodLeft(row); row.scrolledKey = row.latestKey; }
    updateGalleryButtons();
  });
  for (const key of Object.keys(labels)) $("favorite-" + key).addEventListener("click", () => { if (kind === key) return; kind = key; page = 0; $("favorite-scroll").scrollTop = 0; rememberView({ view: "favorites", automatic: kind }); status(""); render(); });
  $("favorite-provider").addEventListener("change", () => { page = 0; $("favorite-scroll").scrollTop = 0; render(); });
  for (const [id, direction] of [["favorite-prev", -1], ["favorite-next", 1]]) {
    const control = $(id);
    control.addEventListener("click", () => {
      page = Math.max(0, page + direction); $("favorite-scroll").scrollTop = 0; render();
      if (document.activeElement === control) control.scrollIntoView({ block: "nearest" });
    });
  }
  setInterval(() => { if (isVisible()) refresh(); }, 60000);
  return {
    init(boot) {
      clientPlans = boot.requestPlanVersion === 1;
      supported = boot.favoritesAvailable === true; if (boot.favorites) state = boot.favorites;
      for (const id of ["favorite-add", "favorite-empty-add", "favorite-manage"]) $(id).disabled = !supported;
      if (!supported) status("重新开启插件以加载自动测试功能", false, "note"); render();
    },
    render, refresh, openDrawer, closeDrawer, progress, showJSON,
    resetAnimationPosition() {
      for (const row of animationRows.values()) row.scrolledKey = "";
    },
    addSelected,
  };
};
