import fs, { mkdir, lstat, readdir, readFile, open, unlink } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { invalid, safeError } from "./gateway.mjs";

const PRIVATE_TEMP_NAME = /^state\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/i;
const PRIVATE_TEMP_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const diskIdentity = stat => stat?.ino > 0n ? `${stat.ino}:${stat.birthtimeNs}` : "";
const sameDiskEntry = (before, after) => Boolean(before && after && diskIdentity(before) && before.dev === after.dev && diskIdentity(before) === diskIdentity(after));

export function parsePrivateJSON(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw invalid('本地文件不是有效的 UTF-8 JSON', 503); }
}

// RYP: the two small private state files share durable replacement, not RunStore's multi-file writes.
export class StateFile {
  constructor(dataDir, name, initial, validate, { maxBytes = 1024 * 1024, label, compact = false } = {}) {
    this.root = resolve(dataDir); this.dir = join(this.root, name); this.path = join(this.dir, "state.json");
    this.data = initial; this.validate = validate; this.pending = Promise.resolve(); this.closed = false; this.recoveryError = "";
    this.compact = compact; this.maxBytes = maxBytes; this.label = label || (name === '.settings' ? '设置' : name === '.favorites' ? '收藏配置' : '记录保护');
  }
  async directory(path) {
    for (let current = path; ; current = dirname(current)) {
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid("配置路径不是普通目录", 503);
      if (dirname(current) === current) return;
    }
  }
  async regular(path, allowMissing = false) {
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > this.maxBytes) throw invalid("配置不是允许大小内的普通文件", 503);
      return true;
    } catch (error) { if (allowMissing && error.code === "ENOENT") return false; throw error; }
  }
  async sweepTemporaryFiles(namePattern = PRIVATE_TEMP_NAME) {
    const root = await lstat(this.root, { bigint: true });
    const directory = await lstat(this.dir, { bigint: true });
    if (!root.isDirectory() || root.isSymbolicLink() || !directory.isDirectory() || directory.isSymbolicLink()) throw invalid("配置路径不是普通目录", 503);
    let names;
    try { names = await readdir(this.dir); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    const now = Date.now();
    for (const name of names) {
      if (!namePattern.test(name)) continue;
      const path = join(this.dir, name);
      let stat;
      try { stat = await lstat(path, { bigint: true }); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(this.maxBytes) || Number(stat.mtimeMs) > now - PRIVATE_TEMP_MIN_AGE_MS) continue;
      await this.directory(this.root);
      const currentRoot = await lstat(this.root, { bigint: true }), currentDirectory = await lstat(this.dir, { bigint: true });
      if (!sameDiskEntry(root, currentRoot) || !sameDiskEntry(directory, currentDirectory)) throw invalid("配置目录在临时文件清理期间发生变化，现场已保留", 503);
      const current = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (sameDiskEntry(stat, current) && stat.mtimeNs === current.mtimeNs && current.isFile() && !current.isSymbolicLink() && current.nlink === 1n && current.size <= BigInt(this.maxBytes) && Number(current.mtimeMs) <= now - PRIVATE_TEMP_MIN_AGE_MS) {
        await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    }
  }
  async init() {
    try {
      await this.directory(this.root);
      let existed = true;
      try { await lstat(this.dir); } catch (error) { if (error.code !== "ENOENT") throw error; existed = false; }
      if (!existed) { await mkdir(this.dir); await this.replace(this.path, this.data); }
      await this.directory(this.dir); await this.regular(this.path);
      const value = parsePrivateJSON(await readFile(this.path)); this.validate(value);
      if (existed) await this.sweepTemporaryFiles();
      this.data = value;
    } catch (error) { this.pause(error); }
  }
  pause(error) { this.recoveryError = `本地${this.label}恢复失败，相关写入已暂停：${safeError(error)}；原文件已保留，请备份后离线恢复`; }
  snapshot() { return structuredClone(this.data); }
  enqueue(task) {
    if (this.closed || this.recoveryError) return Promise.reject(invalid(this.recoveryError || "配置正在关闭", 503));
    const accepted = this.pending.catch(() => {}).then(() => { if (this.recoveryError) throw invalid(this.recoveryError, 503); return task(); }); this.pending = accepted; return accepted;
  }
  async assertUnchanged() {
    await this.regular(this.path);
    const bytes = await readFile(this.path), current = JSON.stringify(this.data);
    if (this.compact && bytes.equals(Buffer.from(current))) return;
    const disk = parsePrivateJSON(bytes); this.validate(disk);
    if (JSON.stringify(disk) !== current) throw invalid("配置文件在服务外发生变化，请重启核对后再保存", 409);
  }
  encode(value) {
    const text = JSON.stringify(value, null, this.compact ? 0 : 2);
    if (Buffer.byteLength(text) > this.maxBytes) throw invalid(`本地${this.label}总大小超出 ${this.maxBytes / 1024 / 1024} MiB`, 413);
    return text;
  }
  async replace(path, value, verifyCurrent = false, text = this.encode(value)) {
    await this.directory(this.root); await this.directory(this.dir); await this.regular(path, true);
    const temp = join(this.dir, `state.${randomUUID()}.tmp`), file = await open(temp, "wx", 0o600);
    try {
      try { await file.writeFile(text, "utf8"); await file.sync(); } finally { await file.close(); }
      // RYP: apply the existing history-write retry window to Windows private-state replacement too.
      for (let attempt = 0; ; attempt++) {
        try {
          if (verifyCurrent) await this.assertUnchanged();
          else await this.regular(path, true);
          await fs.rename(temp, path); break;
        }
        catch (error) {
          if (process.platform !== 'win32' || error.code !== 'EPERM' || attempt === 5) throw error;
          await delay(50);
        }
      }
    } catch (error) {
      await unlink(temp).catch(cleanup => { if (cleanup.code !== "ENOENT") console.error(`[model-lab] temporary state: ${safeError(cleanup)}`); });
      throw error;
    }
  }
  async commit(next, { previousTransform } = {}) {
    this.validate(next);
    const text = this.encode(next);
    try {
      await this.assertUnchanged();
      const previous = previousTransform ? previousTransform(this.snapshot()) : this.data;
      this.validate(previous);
      await this.replace(join(this.dir, "state.previous.json"), previous);
      await this.replace(this.path, next, true, text); this.data = next;
    } catch (error) { this.pause(error); throw invalid(this.recoveryError, error.status || 503); }
  }
  async close() { this.closed = true; await this.pending.catch(() => {}); }
}
