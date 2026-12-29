import { mkdir, lstat, open, readFile, unlink, rmdir, readdir, rename, realpath } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const unavailable = message => Object.assign(new Error(message), { status: 503 });
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const LEASE = "win32-pipe-v1";
const LINUX_LEASE = "linux-flock-v1";
const ARTIFACT = /^\.data-owner\.(stale|released|pending)-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})-(\d{13})-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i;
const ARTIFACT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
async function plainDirectory(path, allowMissing = false) {
  for (let at = path; ; at = dirname(at)) {
    try {
      const stat = await lstat(at);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw unavailable("保存路径包含非普通目录，无法取得写入所有权");
    } catch (error) { if (!allowMissing || error.code !== "ENOENT") throw error; }
    if (dirname(at) === at) return;
  }
}

function windowsLeaseName(root) {
  // UNC shares need a cross-machine lock; retain the conservative disk-marker policy there.
  if (process.platform !== "win32" || root.startsWith("\\\\")) return null;
  return "\\\\.\\pipe\\magpie-model-lab-owner-" + createHash("sha256").update(root.toLowerCase()).digest("hex");
}

async function windowsLease(root) {
  const name = windowsLeaseName(root);
  if (!name) return null;
  const server = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    const failed = error => reject(error.code === "EADDRINUSE" ? unavailable("结果目录已有活动写入者；请关闭其他插件实例后重试") : error);
    server.once("error", failed);
    server.listen(name, () => { server.off("error", failed); server.unref(); resolve(); });
  });
  return { close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

async function linuxLease(root) {
  const path = join(root, '.data-owner.lock');
  const file = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw unavailable('结果目录的内核锁文件无效，保留现场');
    const lockId = `${stat.dev}:${stat.ino}`;
    const code = await new Promise((resolve, reject) => {
      const child = spawn('flock', ['-n', '-E', '73', '3'], { stdio: ['ignore', 'ignore', 'ignore', file.fd] });
      child.once('error', reject); child.once('exit', resolve);
    });
    if (code === 73) throw Object.assign(unavailable('结果目录已有活动写入者；请关闭其他插件实例后重试'), { leaseBusy: true });
    if (code !== 0) throw unavailable('无法取得 Linux 内核文件锁，请核对 util-linux flock 和数据卷权限');
    const current = await lstat(path);
    if (current.isSymbolicLink() || `${current.dev}:${current.ino}` !== lockId) throw unavailable('结果目录的内核锁文件已改变，保留现场');
    return { lockId, close: () => file.close() };
  } catch (error) {
    await file.close();
    if (error.code === 'ENOENT') throw unavailable('Linux 运行环境缺少 util-linux flock，无法安全取得结果目录所有权');
    throw error;
  }
}

async function inspectMarker(root, dir) {
  await plainDirectory(root);
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw unavailable("写入所有权目录已改变，保留现场");
  const names = await readdir(dir);
  if (names.length !== 1 || names[0] !== "owner.json") throw unavailable("写入所有权标记不完整或含未知文件，保留现场；请离线核实后恢复");
  const path = join(dir, "owner.json"), ownerStat = await lstat(path);
  if (!ownerStat.isFile() || ownerStat.isSymbolicLink() || ownerStat.size > 4096) throw unavailable("写入所有权文件已改变，保留现场");
  const bytes = await readFile(path, "utf8");
  let owner;
  try { owner = JSON.parse(bytes); } catch { throw unavailable("写入所有权标记损坏，保留现场；请离线核实后恢复"); }
  if (!owner || typeof owner !== "object" || Array.isArray(owner)) throw unavailable("写入所有权标记无效，保留现场");
  return { owner, bytes };
}

function checkPreviousOwner(owner, lease) {
  if (typeof owner.token !== "string" || !UUID.test(owner.token) || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || owner.pid > 0xffffffff || typeof owner.startedAt !== "string" || !Number.isFinite(Date.parse(owner.startedAt)) || (owner.lease !== undefined && owner.lease !== LEASE && owner.lease !== LINUX_LEASE)) {
    throw unavailable("无法确认旧写入所有权，保留现场；请离线核实后恢复");
  }
  if (process.platform === 'linux' || owner.lease === LINUX_LEASE) {
    if (process.platform !== 'linux' || owner.lease !== LINUX_LEASE || !/^\d+:\d+$/.test(owner.lockId || '') || lease && owner.lockId !== lease.lockId) throw unavailable('Linux 写入所有权与内核锁不匹配，保留现场；请离线核实');
    return;
  }
  if (owner.lease !== LEASE) {
    let dead = false;
    try { process.kill(owner.pid, 0); } catch (error) { dead = error.code === "ESRCH"; }
    if (!dead) throw unavailable("旧版写入进程仍在运行或无法核实，保留现场；请先正常关闭旧插件");
  }
}

// Probe only. The new backend must still take the real lease and recheck the marker.
export async function previousOwnerActive(root, owner) {
  if (process.platform === 'linux') {
    checkPreviousOwner(owner);
    let lease;
    try { lease = await linuxLease(root); checkPreviousOwner(owner, lease); return false; }
    catch (error) { if (error.leaseBusy) return true; throw error; }
    finally { await lease?.close(); }
  }
  const name = windowsLeaseName(root);
  if (!name) throw unavailable("无法确认结果目录的旧写入所有权，保留现场；请先正常关闭旧插件或离线核实");
  checkPreviousOwner(owner);
  return new Promise(resolve => {
    const socket = createConnection(name);
    const finish = active => { socket.destroy(); resolve(active); };
    socket.once('connect', () => finish(true));
    socket.once('error', error => finish(error.code !== 'ENOENT'));
    socket.setTimeout(300, () => finish(true));
  });
}

async function recoverMarker(root, dir, lease) {
  try { await lstat(dir); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  const before = await inspectMarker(root, dir);
  checkPreviousOwner(before.owner, lease);
  if ((await inspectMarker(root, dir)).bytes !== before.bytes) throw unavailable("写入所有权标记已改变，保留现场");
  await rename(dir, join(root, `.data-owner.stale-${before.owner.token}-${Date.now()}-${randomUUID()}`));
}

async function pruneArtifacts(root, lease, now = Date.now()) {
  let names;
  try { names = await readdir(root); }
  catch { return; }
  for (const name of names) {
    const match = ARTIFACT.exec(name);
    if (!match) continue;
    const createdAt = Number(match[3]);
    if (!Number.isSafeInteger(createdAt) || createdAt > now || now - createdAt < ARTIFACT_RETENTION_MS) continue;
    const dir = join(root, name);
    let stat;
    try {
      stat = await lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !Number.isFinite(stat.mtimeMs) || now - stat.mtimeMs < ARTIFACT_RETENTION_MS) continue;
      const before = await inspectMarker(root, dir);
      if (before.owner.token !== match[2]) continue;
      if (process.platform === 'linux' && (before.owner.lease !== LINUX_LEASE || !lease || before.owner.lockId !== lease.lockId)) continue;
      if (process.platform === 'win32' && before.owner.lease === LINUX_LEASE) continue;
      checkPreviousOwner(before.owner, lease);
      if ((await inspectMarker(root, dir)).bytes !== before.bytes) continue;
      await unlink(join(dir, 'owner.json'));
      await rmdir(dir);
    } catch {
      // A changed, active or malformed artifact is evidence to preserve, not a
      // reason to block a new owner from starting.
    }
  }
}

async function writeMarker(dir, owner) {
  const path = join(dir, "owner.json");
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(JSON.stringify(owner)); await file.sync(); }
  finally { await file.close(); }
}

// The private service descriptor shares the existing atomic ownership marker.
// Reading it never retires or replaces another process's marker.
export async function readDataOwner(dataDir) {
  const root = resolve(dataDir);
  try { return (await inspectMarker(root, join(root, '.data-owner'))).owner; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function acquireDataOwner(dataDir, { service } = {}) {
  let root = resolve(dataDir); await plainDirectory(root, true); await mkdir(root, { recursive: true }); await plainDirectory(root);
  root = await realpath(root);
  const dir = join(root, ".data-owner"), path = join(dir, "owner.json"), token = randomUUID();
  const lease = process.platform === 'linux' ? await linuxLease(root) : await windowsLease(root);
  let created = false, staging;
  const owner = { token, pid: process.pid, startedAt: new Date().toISOString(), ...(lease ? { lease: lease.lockId ? LINUX_LEASE : LEASE, ...(lease.lockId ? { lockId: lease.lockId } : {}) } : {}), ...(service ? { service } : {}) };
  try {
    if (lease) {
      await recoverMarker(root, dir, lease);
      await pruneArtifacts(root, lease);
      staging = join(root, `.data-owner.pending-${token}-${Date.now()}-${randomUUID()}`);
      await mkdir(staging, { mode: 0o700 }); created = true;
      await writeMarker(staging, owner);
      // Publish a complete marker atomically; a crash cannot leave a half-created active marker.
      await rename(staging, dir); created = false;
    } else {
      try { await mkdir(dir); }
      catch (error) { if (error.code === "EEXIST") throw unavailable("结果目录已有写入所有者或异常退出残留；请先停止插件并备份，核实无写者后离线处理 .data-owner"); throw error; }
      created = true; await writeMarker(dir, owner); created = false;
    }
  } catch (error) {
    if (created) { const own = staging || dir; await unlink(join(own, "owner.json")).catch(() => {}); await rmdir(own).catch(() => {}); }
    await lease?.close(); throw error;
  }
  let released = false, releasing;
  async function releaseMarker() {
    if (released) return;
    try { await lstat(dir); } catch (error) { if (error.code === "ENOENT") { await lease?.close(); released = true; return; } throw error; }
    const marker = await inspectMarker(root, dir);
    if (marker.owner.token !== token) throw unavailable("写入所有权 token 已改变，保留现场");
    if (lease) {
      const retired = join(root, `.data-owner.released-${token}-${Date.now()}-${randomUUID()}`);
      // Remove the active name atomically too, so interrupted cleanup cannot strand an empty lock.
      for (let attempt = 0; ; attempt++) {
        try { await rename(dir, retired); break; }
        catch (error) {
          if (process.platform !== "win32" || error.code !== "EPERM" || attempt === 5) throw error;
          await delay(50);
          if ((await inspectMarker(root, dir)).bytes !== marker.bytes) throw unavailable("写入所有权标记已改变，保留现场");
        }
      }
      try { await unlink(join(retired, "owner.json")); await rmdir(retired); }
      finally { await lease.close(); released = true; }
    } else { await unlink(path); await rmdir(dir); released = true; }
  }
  return { owner, release() {
    return releasing ??= releaseMarker().finally(() => { releasing = undefined; });
  } };
}
