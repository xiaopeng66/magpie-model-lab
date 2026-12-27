import { failureInfo } from "../lib/diagnostics.mjs";
import { recentTrend, conditionAlerts } from "../lib/comparison.mjs";
import { experimentStats } from '../lib/experiments.mjs';

const duration = value => value === null ? "—" : `${(value / 1000).toFixed(1)} s`;
const tokens = value => value === null ? "—" : value.toLocaleString("en-US", { maximumFractionDigits: 1 });
const batchPlan = ({ repeatCount, plannedRequests } = {}) => [repeatCount, plannedRequests].every(value => Number.isSafeInteger(value) && value > 0)
  ? `整批原计划 ${repeatCount} 轮，最多 ${plannedRequests} 次物理请求。` : '';

export function createResultInsights(document, { onSource, timeZone } = {}) {
  const node = (tag, className = "", value) => { const element = document.createElement(tag); element.className = className; if (value !== undefined) element.textContent = value; return element; };
  const text = (element, value) => { if (element.textContent !== value) element.textContent = value; };
  const when = at => new Date(at).toLocaleString("zh-CN", { timeZone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const root = node("section", "result-insights"), diagnosis = node("section", "result-diagnosis"), label = node("strong", "diagnosis-label"), advice = node("p", "diagnosis-advice");
  diagnosis.hidden = true; diagnosis.setAttribute("role", "status"); diagnosis.setAttribute("aria-live", "polite"); diagnosis.append(label, advice);
  const alerts = node('section', 'condition-alert result-diagnosis'), alertLabel = node('strong', 'diagnosis-label'), alertBody = node('p', 'help'), sources = node('div', 'alert-sources');
  alerts.hidden = true; alerts.dataset.tone = 'warning'; alerts.setAttribute('role', 'status'); alerts.append(alertLabel, alertBody, sources);
  const experiment = node('details', 'experiment-statistics settings-details phase-settings-group'), experimentToggle = node('summary', 'trend-toggle', '本组重复统计');
  const experimentScope = node('p', 'help'), experimentPlan = node('p', 'help');
  const experimentCounts = node('ul', 'help'), experimentRates = node('ul', 'help'), experimentDurations = node('ul', 'help');
  const setMetrics = (list, items) => list.replaceChildren(...items.map(item => node('li', '', item)));
  experiment.hidden = true; experiment.append(experimentToggle, experimentScope, experimentCounts, experimentRates, experimentDurations, experimentPlan);
  const trend = node("details", "result-trend"), toggle = node("summary", "trend-toggle", "同模型近期趋势"), body = node("div", "trend-body"), metrics = node("div", "trend-metrics");
  const rate = node("strong", "trend-rate"), rateLabel = node("span"), elapsed = node("strong"), elapsedLabel = node("span"), total = node("strong"), totalLabel = node("span");
  for (const [value, caption] of [[rate, rateLabel], [elapsed, elapsedLabel], [total, totalLabel]]) { const metric = node("div", "trend-metric"); metric.append(value, caption); metrics.append(metric); }
  const caption = (element, name, count) => {
    element.replaceChildren(); element.textContent = `${name} · `; element.append(node('bdi', '', count));
  };
  const note = node("p", "help trend-note"), candidate = node("p", "help trend-candidates"), track = node("div", "trend-track"), help = node("p", "help trend-help");
  const pointDetail = node("p", "trend-point-detail");
  pointDetail.hidden = true; pointDetail.setAttribute("aria-hidden", "true");
  const describePoint = control => {
    text(pointDetail, control?.title || "");
    pointDetail.hidden = !control;
  };
  const focusPoint = control => {
    describePoint(control);
    if (!control.matches?.(':focus-visible')) return;
    const drawer = document.getElementById('drawer-content');
    if (!drawer?.contains(control)) return;
    const viewport = drawer.getBoundingClientRect(), margin = 4;
    const overflow = pointDetail.getBoundingClientRect().bottom - viewport.bottom + margin;
    const room = control.getBoundingClientRect().top - viewport.top - margin;
    if (overflow > 0 && room > 0) drawer.scrollTop += Math.min(Math.ceil(overflow), Math.floor(room));
  };
  track.setAttribute("role", "group"); track.setAttribute("aria-label", "同条件记录，由早到晚；点击查看对应历史");
  const scroll = node("div", "trend-table-scroll"), table = node("table", "trend-table"), head = node("thead"), row = node("tr"), rows = node("tbody");
  const tokenCell = value => {
    const [first, ...groups] = tokens(value).split(/(?<=,)/);
    const cell = node("td", "", first);
    for (const group of groups) cell.append(node("wbr"), node("span", "", group));
    return cell;
  };
  scroll.setAttribute("role", "region"); scroll.setAttribute("aria-label", "同模型近期记录"); scroll.setAttribute("tabindex", "0"); table.setAttribute("aria-label", "相同条件下的近期结果");
  for (const title of ["时间", "结果", "耗时", "总 Token"]) { const cell = node("th", "", title); cell.setAttribute("scope", "col"); row.append(cell); }
  head.append(row); table.append(head, rows); scroll.append(table); body.append(metrics, note, candidate, track, pointDetail, help, scroll); trend.append(toggle, body); root.append(diagnosis, alerts, experiment, trend);
  trend.open = false;
  let signature = ""; const controls = new Map();
  return { root, update(run, records, context = {}) {
    const cause = failureInfo(run, context); diagnosis.hidden = !cause;
    if (cause) { diagnosis.dataset.cause = cause.code; diagnosis.dataset.tone = cause.tone; text(label, cause.label); text(advice, cause.advice); }
    const values = recentTrend(run, records), warnings = conditionAlerts(run, records), stats = run.experimentId ? experimentStats(run, records) : null;
    const plan = stats && run.experiment ? batchPlan(run.experiment) : '', next = JSON.stringify([values, warnings, stats, plan]);
    if (next === signature) return; signature = next;
    const sourceFocus = sources.contains(document.activeElement) && document.activeElement.dataset.runId;
    let restoreSource;
    alerts.hidden = !warnings.consecutive && warnings.slowdown.status !== 'slower'; sources.replaceChildren();
    if (!alerts.hidden) {
      text(alertLabel, '同条件异常提示');
      text(alertBody, (warnings.consecutive ? `连续 3 次实际执行出现${({ authentication: '认证错误', 'rate-limit': '限流', timeout: '超时', mismatch: '答案不匹配' })[warnings.consecutive.code]}。` : '') + (warnings.slowdown.status === 'slower' ? `最近 5 次耗时中位数 ${duration(warnings.slowdown.recentMedianMs)}，前 10 次 ${duration(warnings.slowdown.previousMedianMs)}，超过 2 倍且增加至少 30 秒。` : '') + '仅依据当前保留的同账号、同题面与同规则历史。');
      const consecutive = warnings.consecutive?.runIds || [];
      const slower = warnings.slowdown.status === 'slower' ? warnings.slowdown.runIds : [];
      const groups = [
        ['连续异常依据', consecutive.filter(id => !slower.includes(id))],
        ['两项共同依据', consecutive.filter(id => slower.includes(id))],
        ['耗时变慢依据', slower.filter(id => !consecutive.includes(id))],
      ];
      for (const [name, ids] of groups) {
        if (!ids.length) continue;
        const group = node('div', 'alert-source-group');
        group.setAttribute('role', 'group'); group.setAttribute('aria-label', name); group.append(node('span', 'help', name));
        for (const id of ids) {
          const source = records.find(item => item.id === id), control = node('button', 'quiet', source ? when(source.createdAt) : id);
          control.type = 'button'; control.disabled = !onSource; control.dataset.runId = id;
          control.setAttribute('aria-label', '查看异常依据 ' + id); control.addEventListener('click', () => onSource?.(id));
          group.append(control);
          if (id === sourceFocus) restoreSource = control;
        }
        sources.append(group);
      }
    }
    if (sourceFocus) (restoreSource || toggle).focus();
    experiment.hidden = !stats;
    if (stats) {
      text(experimentScope, values.available ? '仅统计本实验当前保留的同条件记录。' : '原条件不完整，仅统计当前记录。');
      setMetrics(experimentCounts, [`提交 ${stats.submitted}`, `实际执行 ${stats.executed}`, `完成 ${stats.completed}`, `可判分 ${stats.gradable}`, `匹配 ${stats.matches}`, `失败 ${stats.failed}`, `取消 ${stats.cancelled}`]);
      setMetrics(experimentRates, [
        `命中/可判分：${stats.matchRate === null ? '无可用样本' : `${stats.matches}/${stats.gradable} (${stats.matchRate.toFixed(1)}%)`}`,
        `命中/已执行：${stats.executedMatchRate === null ? '无可用样本' : `${stats.matches}/${stats.executed} (${stats.executedMatchRate.toFixed(1)}%)`}`
      ]);
      setMetrics(experimentDurations, [`有效耗时 ${stats.elapsedCount} 条`, `中位数 ${duration(stats.elapsedMedian)}`, `最小 ${duration(stats.minMs)}`, `最大 ${duration(stats.maxMs)}`, `P90 ${stats.p90Ms === null ? '至少需要 10 条有效耗时' : duration(stats.p90Ms)}`]);
      text(experimentPlan, plan);
    }
    text(toggle, `同模型近期趋势 · ${values.available ? `${values.attempts} 条${values.insufficient ? " · 样本不足" : ""}` : "原条件不完整"}`);
    const denominator = run.kind === "candy" ? values.valid : values.attempts;
    text(rate, values.rate === null ? "—" : `${Math.round(values.rate)}%`); caption(rateLabel, values.rateLabel, `${values.successes}/${denominator}`);
    text(elapsed, duration(values.elapsedMedian)); caption(elapsedLabel, '耗时中位数', `${values.elapsedCount} 条`);
    text(total, tokens(values.tokenMedian)); caption(totalLabel, '总 Token 中位数', `${values.tokenCount} 条`);
    const validLabel = run.kind === "candy" ? "可判定" : run.kind === "fingerprint" ? "可评分" : "已生成";
    text(note, !values.available ? "原记录缺少完整条件，暂不汇总趋势。" : !values.attempts ? "暂无同条件的已结束记录。" :
      `${validLabel} ${values.valid} 条${run.kind === "candy" ? "（含不匹配）" : ""} · 异常 ${values.exceptions} 条${values.insufficient ? ` · 少于 3 条${validLabel}记录，仅展示现有结果` : ""}`);
    text(candidate, values.candidates.map(item => `${item.name} ${item.count}/${values.valid}`).join(" · ")); candidate.hidden = !values.candidates.length;
    text(help, "仅当前保留历史中最近 20 条同模型、同题面、同参数记录；不计进行中或已取消。耗时与用量仅统计有效结果，部分 Token 不计入中位数。色条从早到晚，先从左到右，再从上到下，点击查看原记录。" +
      (run.kind === "fingerprint" ? "指纹需同一组原题和参考库，候选不能证明模型身份。" : (run.kind || "pelican") === "pelican" ? "生成完成率不代表动画运行正确。" : ""));
    metrics.hidden = track.hidden = scroll.hidden = !values.available || !values.attempts;
    const focused = track.contains(document.activeElement) ? document.activeElement : null, retained = new Set(values.points.map(point => point.id));
    rows.replaceChildren();
    for (const [index, point] of values.points.entries()) {
      let control = controls.get(point.id);
      if (!control) {
        control = node("button", "trend-point"); controls.set(point.id, control);
        control.addEventListener("focus", () => focusPoint(control));
        control.addEventListener("blur", () => describePoint(null));
        control.addEventListener("click", () => onSource?.(point.id));
      }
      const moment = when(point.at);
      control.type = "button"; control.dataset.runId = point.id; control.dataset.tone = point.tone; control.disabled = !onSource;
      control.title = `${moment} · ${point.label} · 耗时 ${duration(point.elapsedMs)} · 总 Token ${tokens(point.tokens)}`;
      control.setAttribute("aria-label", `查看 ${control.title} 的原记录`);
      if (track.children[index] !== control) track.insertBefore(control, track.children[index] || null);
      const row = node("tr"), result = node("td", "", point.label); result.dataset.tone = point.tone; result.title = point.label;
      const timestamp = node("td", "", moment); timestamp.setAttribute("role", "rowheader");
      row.append(timestamp, result, node("td", "", duration(point.elapsedMs)), tokenCell(point.tokens)); rows.append(row);
    }
    for (const [id, control] of controls) if (!retained.has(id)) { control.remove(); controls.delete(id); }
    if (focused) {
      if (!retained.has(focused.dataset.runId)) {
        describePoint(null); toggle.focus({ preventScroll: true });
      } else {
        if (document.activeElement !== focused) focused.focus({ preventScroll: true });
        describePoint(focused);
      }
    }
  } };
}
