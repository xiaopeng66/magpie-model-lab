import { randomUUID } from "node:crypto";
import { invalid, safeError } from "./gateway.mjs";

export const MAX_DAILY_SLOTS = 24;

const formatters = new Map();
function wallTime(at, timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) { formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }); formatters.set(timeZone, formatter); }
  const parts = Object.fromEntries(formatter.formatToParts(at).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}
const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
const shiftDate = (date, offset) => new Date(Date.parse(`${date}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);

export function dailyTimes(plan) {
  if (plan.mode === "times") {
    const times = [...new Set(plan.times)].sort();
    if (times.length > MAX_DAILY_SLOTS) throw invalid(`每天 ${times.length} 次，最多 ${MAX_DAILY_SLOTS} 次`);
    return times.map(time => ({ time, offset: 0 }));
  }
  const start = plan.allDay ? 0 : minutes(plan.start), end = plan.allDay ? 1440 : minutes(plan.end);
  const duration = end > start ? end - start : 1440 - start + end;
  const count = Math.ceil(duration / plan.intervalMinutes);
  if (!Number.isSafeInteger(count) || count < 1) throw invalid("间隔需为正整数");
  if (count > MAX_DAILY_SLOTS) throw invalid(`每天 ${count} 次，最多 ${MAX_DAILY_SLOTS} 次；间隔至少 ${Math.ceil(duration / MAX_DAILY_SLOTS)} 分钟`);
  return Array.from({ length: count }, (_, index) => {
    const value = start + index * plan.intervalMinutes, clock = value % 1440;
    return { time: `${String(Math.floor(clock / 60)).padStart(2, "0")}:${String(clock % 60).padStart(2, "0")}`, offset: Math.floor(value / 1440) };
  });
}

function wallInstants(date, time, timeZone) {
  const target = Date.parse(`${date}T${time}:00Z`), offsets = new Set();
  // Sample both sides of a timezone transition; a repeated clock time still has one slot.
  for (const hours of [-36, -12, 0, 12, 36]) {
    const instant = target + hours * 3600000, local = wallTime(new Date(instant), timeZone);
    offsets.add(Date.parse(`${local.date}T${local.time}:00Z`) - instant);
  }
  return [...offsets].map(offset => target - offset).filter(instant => {
    const local = wallTime(new Date(instant), timeZone); return local.date === date && local.time === time;
  }).sort((a, b) => a - b);
}

export function localSlots(plan, at, cache) {
  const wall = reuse(cache, `wall:${plan.timeZone}:${at.getTime()}`, () => wallTime(at, plan.timeZone));
  const overnight = plan.mode === "interval" && !plan.allDay && minutes(plan.end) < minutes(plan.start) && wall.minute < minutes(plan.end);
  const date = overnight ? shiftDate(wall.date, -1) : wall.date;
  const times = plan.days.includes(new Date(`${date}T00:00:00Z`).getUTCDay()) ? dailyTimes(plan) : [];
  const slots = times.map(({ time, offset }) => {
    const localDate = offset ? shiftDate(date, offset) : date;
    return { key: `${plan.id}:${plan.revision}:${localDate}:${time}`, time, label: `${offset ? "次日 " : ""}${time}`, localDate };
  });
  return { date, timeZone: plan.timeZone, slots };
}

export function dailySlots(plan, at = new Date(), cache = new Map()) {
  const today = localSlots(plan, at, cache);
  for (const slot of today.slots) {
    const instant = reuse(cache, `slot:${plan.timeZone}:${slot.localDate}:${slot.time}`, () => wallInstants(slot.localDate, slot.time, plan.timeZone)[0]);
    slot.at = instant === undefined ? null : new Date(instant).toISOString();
    slot.state = !slot.at ? "skipped" : !plan.enabled ? "paused" : instant > at.getTime() ? "waiting" : "missed";
    if (!slot.at) slot.reason = "夏令时跳过了这个时刻";
  }
  return today;
}
function windowEnd(at, wall, remaining, timeZone) {
  const target = Date.parse(`${wall.date}T00:00:00Z`) + (wall.minute + remaining) * 60000;
  const first = Math.floor(at.getTime() / 60000) * 60000 + 60000;
  for (let time = first; time <= first + 2 * 86400000; time += 60000) {
    const local = wallTime(new Date(time), timeZone);
    if (Date.parse(`${local.date}T00:00:00Z`) + local.minute * 60000 >= target) return new Date(time).toISOString();
  }
  throw new Error("无法确定计划时间窗");
}

function reuse(cache, key, calculate) {
  if (!cache.has(key)) cache.set(key, calculate());
  return cache.get(key);
}

export function occurrence(plan, at, cache = new Map()) {
  if (!plan.enabled) return null;
  const wall = reuse(cache, `wall:${plan.timeZone}`, () => wallTime(at, plan.timeZone)), day = new Date(`${wall.date}T00:00:00Z`);
  let remaining = 1440 - wall.minute;
  if (plan.mode === "interval") {
    const start = plan.allDay ? 0 : minutes(plan.start), end = plan.allDay ? 1440 : minutes(plan.end);
    const duration = end > start ? end - start : 1440 - start + end;
    let elapsed = wall.minute - start;
    if (elapsed < 0 && end <= start) { elapsed += 1440; day.setUTCDate(day.getUTCDate() - 1); }
    if (elapsed < 0 || elapsed >= duration || elapsed % plan.intervalMinutes !== 0) return null;
    remaining = duration - elapsed;
  } else if (!plan.times.includes(wall.time)) return null;
  if (!plan.days.includes(day.getUTCDay())) return null;
  const minute = reuse(cache, `instant:${plan.timeZone}`, () => wallInstants(wall.date, wall.time, plan.timeZone)[0]);
  // The repeated clock minute is a missed first slot, never a catch-up opportunity.
  if (minute !== Math.floor(at.getTime() / 60000) * 60000) return null;
  if(plan.resumeAfter&&minute<=Date.parse(plan.resumeAfter))return null;
  return { key: `${plan.id}:${plan.revision}:${wall.date}:${wall.time}`, at: new Date(minute).toISOString(),
    expiresAt: reuse(cache, `end:${plan.timeZone}:${remaining}`, () => windowEnd(at, wall, remaining, plan.timeZone)), local: `${wall.date} ${wall.time}`, plan };
}

export class Scheduler {
  constructor(favorites, now = () => new Date()) {
    this.favorites = favorites; this.now = now; this.lastMinute = Math.floor(now().getTime() / 60000); this.pending = Promise.resolve(); this.closed = false;
  }
  start() { this.timer = setInterval(() => this.tick().catch(error => this.favorites.runner.emit("schedule-error", { error: safeError(error) })), 5000); this.timer.unref?.(); }
  tick(time) {
    const task = this.pending.catch(() => {}).then(async () => {
      const at = time ?? this.now(), minute = Math.floor(at.getTime() / 60000);
      if (this.closed || this.paused || minute < this.lastMinute || (minute === this.lastMinute && minute !== this.retryMinute)) return;
      const missed = minute - this.lastMinute > 1;
      this.favorites.runner.pump();
      this.lastMinute = minute;
      this.retryMinute = null;
      if (missed || !this.favorites.state.enabled) return;
      const cache = new Map(), due = this.favorites.state.plans.map(plan => occurrence(plan, at, cache)).filter(Boolean);
      if (!due.length) return;
      this.retryMinute = minute;
      const claimed = await this.favorites.claim(due, at.toISOString()), targets = new Map(), roundId = randomUUID();
      this.retryMinute = null;
      for (const item of claimed) for (const id of item.plan.favoriteIds) for (const kind of item.plan.kinds) {
        const key = `${id}:${kind}`;
        if (!targets.has(key)) targets.set(key, { ids: [id], kinds: [kind], plans: [], expiresAt: item.expiresAt, scheduledAt: item.at });
        const target = targets.get(key); target.plans.push({ id: item.plan.id, revision: item.plan.revision, name: item.plan.name, triggerKey: item.key, expiresAt: item.expiresAt });
        if (item.expiresAt > target.expiresAt) target.expiresAt = item.expiresAt;
      }
      for (const target of targets.values()) {
        let outcome;
        try {
          const result = await this.favorites.run(target, { source: "automatic", roundId, plans: target.plans, expiresAt: target.expiresAt, scheduledAt: target.scheduledAt });
          const error = result.errors.map(error => error.error).join("；");
          const run = result.runs[0] || result.linked[0];
          outcome = run ? { state: "started", runId: run.id } : { state: "error", reason: error || "未能创建测试" };
          if (error && run) this.favorites.runner.emit("schedule-error", { error });
        } catch (error) {
          outcome = { state: "error", reason: safeError(error) };
        }
        if (outcome.reason) this.favorites.runner.emit("schedule-error", { error: outcome.reason });
        try { await this.favorites.setClaimOutcome(target.plans, outcome); }
        catch (error) {
          this.favorites.runner.emit("schedule-error", { error: `自动测试状态未保存，请核对历史记录：${safeError(error)}` });
        }
      }
    });
    this.pending = task; return task;
  }
  async close() { this.closed = true; clearInterval(this.timer); await this.pending.catch(() => {}); }
}
