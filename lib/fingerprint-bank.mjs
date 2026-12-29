import { mkdir, lstat, readdir, readFile, writeFile, rename, rm, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import zlib from "node:zlib";
import { createDetector, decompress } from "../vendor/lmfpd-sdk/index.js";
import { boundedBytes, invalid, safeError } from "./gateway.mjs";

export const FINGERPRINT_SDK = "0.2.0";
const DEFAULT_DATA_URLS = ["https://lm.ikale.io/data/", "https://cdn.jsdmirror.com/npm/lmfpd-data@latest/"];
const HEX = /^[a-f0-9]{64}$/;
const BANK_LIMIT = 8 * 1024 * 1024, COMPRESSED_LIMIT = 32 * 1024 * 1024, DETECTOR_LIMIT = 128 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const CHECK_INTERVAL = 12 * 60 * 60 * 1000;
const CHECK_RETRY = 5 * 60 * 1000;
const TEMP_NAME = /^(?:current\.json|[a-f0-9]{64}\.bin)\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/i;
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_LIMIT = BANK_LIMIT + DETECTOR_LIMIT + 4;
const SNAPSHOT_NAME = /^([a-f0-9]{64})\.bin$/;
const diskIdentity = stat => stat?.ino > 0n ? `${stat.ino}:${stat.birthtimeNs}` : "";
const sameDiskEntry = (before, after) => Boolean(before && after && diskIdentity(before) && before.dev === after.dev && diskIdentity(before) === diskIdentity(after));

function stableManifest(value, bankRoot = false) {
  if (Array.isArray(value)) return value.map(item => stableManifest(item));
  if (!value || typeof value !== "object") return value;
  const file = Object.hasOwn(value, "sha256");
  return Object.fromEntries(Object.keys(value).filter(name => !(bankRoot && name === "built_at") && !(file && ["bytes", "parts"].includes(name)))
    .sort().map(name => [name, stableManifest(value[name])]));
}

const manifestDigest = bank => digest(Buffer.from(JSON.stringify(stableManifest(bank, true))));

function compatibleUpdate(bank, current, expected) {
  const remoteDate = Date.parse(bank.built_at), localDate = Date.parse(current?.meta.builtAt);
  if (Number.isFinite(localDate) && (!Number.isFinite(remoteDate) || remoteDate < localDate)) throw invalid("镜像参考库版本较旧，保留当前版本", 502);
  if (expected && manifestDigest(bank) !== expected) throw invalid("参考库清单已变化，请重新检查更新后重试", 502);
}

async function localBytes(path, limit) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw invalid("参考库文件不是有效的普通文件", 502);
  return readFile(path);
}

function unpack(bytes) {
  if (bytes.length < 8) throw invalid("参考库缓存损坏", 502);
  const length = bytes.readUInt32LE(0);
  if (length > BANK_LIMIT || length + 4 >= bytes.length) throw invalid("参考库缓存长度无效", 502);
  const bundle = bytes.subarray(4, length + 4), detector = bytes.subarray(length + 4);
  const bank = JSON.parse(bundle.toString("utf8"));
  validate(bank, detector);
  return { detector, bank };
}

function validate(bank, detector) {
  if (bank?.schema !== "lmfpd-data-v1" || bank?.detector_schema !== "shared-detector-v2" || !Array.isArray(bank.models) || typeof bank.built_at !== "string") throw invalid("参考库格式与当前检测器不兼容", 502);
  const file = bank.files?.["shared_detector.bin"];
  if (!HEX.test(file?.sha256 || "") || (detector && digest(detector) !== file.sha256)) throw invalid("参考库文件哈希校验失败", 502);
}

function decode(bytes) {
  let cursor = 0, total = 0, count = 0; const frames = [];
  const requireBytes = (at, size) => { if (at + size > bytes.length) throw invalid("参考库压缩数据不完整", 502); };
  while (cursor < bytes.length) {
    // Bound parsing and decoder calls as well as the compressed/decompressed byte limits.
    if (++count > 4096) throw invalid("参考库压缩帧过多", 502);
    requireBytes(cursor, 4); const start = cursor, magic = bytes.readUInt32LE(cursor); cursor += 4;
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      requireBytes(cursor, 4); const size = bytes.readUInt32LE(cursor); cursor += 4;
      requireBytes(cursor, size); cursor += size; continue;
    }
    if (magic !== 0xfd2fb528) throw invalid("参考库压缩格式无效", 502);
    requireBytes(cursor, 1); const flag = bytes[cursor++], single = Boolean(flag & 32), field = flag >> 6, dict = flag & 3;
    if (flag & 24) throw invalid("参考库压缩头保留位无效", 502);
    if (!single) {
      requireBytes(cursor, 1); const descriptor = bytes[cursor++], base = 2 ** (10 + (descriptor >> 3)), window = base + base / 8 * (descriptor & 7);
      if (window > DETECTOR_LIMIT) throw invalid("参考库解压窗口过大", 502);
    }
    const dictWidth = dict === 3 ? 4 : dict; requireBytes(cursor, dictWidth); cursor += dictWidth;
    const width = field ? 2 ** field : single ? 1 : 0;
    if (!width) throw invalid("参考库压缩头未声明完整长度", 502);
    requireBytes(cursor, width);
    const size = width === 8 ? Number(bytes.readBigUInt64LE(cursor)) : bytes.readUIntLE(cursor, width) + (field === 1 ? 256 : 0); cursor += width;
    if (!Number.isSafeInteger(size) || size < 0 || size > DETECTOR_LIMIT) throw invalid("参考库检测器大小无效", 502);
    total += size;
    if (total > DETECTOR_LIMIT) throw invalid("参考库检测器总长度过大", 502);
    let last = false;
    while (!last) {
      requireBytes(cursor, 3); const block = bytes.readUIntLE(cursor, 3); cursor += 3;
      last = Boolean(block & 1); const type = (block >> 1) & 3, length = block >> 3;
      if (type === 3 || length > 128 * 1024) throw invalid("参考库压缩块无效", 502);
      const stored = type === 1 ? 1 : length; requireBytes(cursor, stored); cursor += stored;
    }
    if (flag & 4) { requireBytes(cursor, 4); cursor += 4; }
    frames.push({ start, end: cursor, size });
  }
  if (total < 8) throw invalid("参考库检测器大小无效", 502);
  const output = Buffer.alloc(total); let offset = 0;
  for (const { start, end, size } of frames) {
    const frame = bytes.subarray(start, end), decoded = typeof zlib.zstdDecompressSync === "function" ? zlib.zstdDecompressSync(frame, { maxOutputLength: Math.max(1, size) }) : decompress(frame, new Uint8Array(size));
    if (decoded.length !== size) throw invalid("参考库解压长度校验失败", 502);
    Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength).copy(output, offset); offset += size;
  }
  return output;
}

export class FingerprintBank {
  constructor({ dir, source = DEFAULT_DATA_URLS, monoNow = () => performance.now() } = {}) {
    this.monoNow = monoNow; this.lastCheckedMono = -Infinity;
    this.dir = resolve(dir); this.source = source; this.current = null; this.loading = null;
    this.abort = new AbortController(); this.lastError = ""; this.initialized = false;
    this.updateAvailable = false; this.checkingUpdate = null; this.lastCheckedAt = 0;
    this.lastSuccessfulCheckAt = 0; this.checkError = ""; this.pendingManifest = null;
    this.installing = new Set(); this.snapshotReads = new Map(); this.collecting = null;
    this.local = typeof source === "string" && !/^https?:\/\//i.test(source);
  }

  status() { return { state: this.current ? "ready" : this.loading ? "loading" : "missing", updating: Boolean(this.loading), meta: this.current?.meta || null, local: this.local, updateAvailable: this.updateAvailable, checkingUpdate: Boolean(this.checkingUpdate), lastCheckedAt: this.lastCheckedAt, lastSuccessfulCheckAt: this.lastSuccessfulCheckAt, checkError: this.checkError, error: this.lastError }; }

  checkForUpdate({ force = false } = {}) {
    if (this.checkingUpdate) return this.checkingUpdate;
    const check = async () => {
      await this.init();
      if (this.local || !this.current || this.loading) return;
      const mono = this.monoNow();
      if (!force && mono - this.lastCheckedMono < (this.checkError || this.lastError ? CHECK_RETRY : CHECK_INTERVAL)) return;
      this.lastCheckedAt = Date.now(); this.lastCheckedMono = mono;
      const current = this.current;
      const sources = Array.isArray(this.source) ? this.source : [this.source], failures = []; let candidate = null;
      for (const value of sources) {
        try {
          const source = new URL(value);
          if (!["https:", "http:"].includes(source.protocol) || source.username || source.password || source.search || source.hash) throw invalid("参考库来源地址无效");
          if (!source.pathname.endsWith("/")) source.pathname += "/";
          const response = await fetch(new URL("bundle.json", source), { signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10000)]), redirect: "error" });
          if (!response.ok) { await response.body?.cancel(); throw invalid(`参考库检查 HTTP ${response.status}`, 502); }
          const bundle = await boundedBytes(response, BANK_LIMIT), bank = JSON.parse(bundle.toString("utf8"));
          validate(bank);
          if (this.current !== current) return;
          compatibleUpdate(bank, current);
          const date = Date.parse(bank.built_at), previous = Date.parse(candidate?.built_at);
          const newer = Number.isFinite(date) && (!Number.isFinite(previous) || date > previous), sameDate = date === previous || (!Number.isFinite(date) && !Number.isFinite(previous));
          if (!candidate || newer || (sameDate && manifestDigest(candidate) === current.meta.manifestSha256 && manifestDigest(bank) !== current.meta.manifestSha256)) candidate = bank;
        } catch (error) {
          if (this.abort.signal.aborted) return;
          failures.push(safeError(error));
        }
      }
      if (this.current !== current || this.loading) return;
      if (candidate) {
        const manifest = manifestDigest(candidate);
        this.updateAvailable = manifest !== current.meta.manifestSha256;
        this.pendingManifest = this.updateAvailable ? manifest : null;
        this.lastSuccessfulCheckAt = Date.now(); this.checkError = "";
      } else this.checkError = failures.join("；") || "没有可用参考库来源";
    };
    const task = (async () => {
      try { await check(); }
      finally { if (this.checkingUpdate === task) this.checkingUpdate = null; }
      return this.status();
    })();
    this.checkingUpdate = task;
    return task;
  }

  async root() {
    await mkdir(this.dir, { recursive: true }); const stat = await lstat(this.dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid("参考库保存目录不是普通目录");
  }

  async sweepTemporaryFiles() {
    const directory = await lstat(this.dir, { bigint: true });
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw invalid("参考库保存目录不是普通目录");
    const names = await readdir(this.dir);
    const now = Date.now();
    for (const name of names) {
      if (!TEMP_NAME.test(name)) continue;
      const pointer = name.startsWith("current.json.");
      const maxBytes = pointer ? 65536 : SNAPSHOT_LIMIT;
      const path = join(this.dir, name);
      const stat = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(maxBytes) || Number(stat.mtimeMs) > now - TEMP_MAX_AGE_MS) continue;
      const currentDirectory = await lstat(this.dir, { bigint: true });
      if (!sameDiskEntry(directory, currentDirectory)) throw invalid("参考库目录在临时文件清理期间发生变化，现场已保留");
      const current = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (sameDiskEntry(stat, current) && stat.mtimeNs === current.mtimeNs && current.isFile() && !current.isSymbolicLink() && current.nlink === 1n && current.size <= BigInt(maxBytes) && Number(current.mtimeMs) <= now - TEMP_MAX_AGE_MS) {
        await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    }
  }

  async init() {
    if (this.initialized) return;
    await this.root(); await this.sweepTemporaryFiles(); this.initialized = true;
    try {
      const pointer = JSON.parse((await localBytes(join(this.dir, "current.json"), 65536)).toString("utf8"));
      if (!HEX.test(pointer.sha256 || "")) throw new Error("Invalid reference pointer");
      const bytes = await localBytes(join(this.dir, `${pointer.sha256}.bin`), SNAPSHOT_LIMIT);
      if (digest(bytes) !== pointer.sha256) throw invalid("参考库快照哈希校验失败", 502);
      this.current = await this.install(bytes, false);
    } catch (error) { if (error.code !== "ENOENT") this.lastError = safeError(error); }
  }

  async install(bytes, persist = true) {
    await this.root(); await this.waitForCollection(); const { detector, bank } = unpack(bytes);
    const instance = createDetector(bank, detector);
    const meta = { sdkVersion: FINGERPRINT_SDK, builtAt: bank.built_at, modelCount: bank.models.length, sha256: digest(bytes), detectorSha256: digest(detector), manifestSha256: manifestDigest(bank) };
    if (persist) {
      const target = join(this.dir, `${meta.sha256}.bin`);
      this.installing.add(meta.sha256);
      try {
        try {
          const existing = await localBytes(target, SNAPSHOT_LIMIT);
          if (digest(existing) !== meta.sha256) await this.atomic(target, bytes);
        } catch (error) { if (error.code !== "ENOENT") throw error; await this.atomic(target, bytes); }
        await this.atomic(join(this.dir, "current.json"), JSON.stringify(meta));
      } finally { this.installing.delete(meta.sha256); }
    }
    return { detector: instance, meta };
  }

  async atomic(path, bytes) {
    const temp = `${path}.${randomUUID()}.tmp`;
    try { await writeFile(temp, bytes, { mode: 0o600 }); await rename(temp, path); }
    finally { await rm(temp, { force: true }).catch(() => {}); }
  }

  async load() {
    await this.init(); if (this.current) return this.current;
    return this.refresh();
  }

  async snapshotBytes(sha256) {
    if (!HEX.test(sha256 || "")) throw invalid("原参考库标识无效");
    await this.waitForCollection();
    this.snapshotReads.set(sha256, (this.snapshotReads.get(sha256) || 0) + 1);
    try {
      const bytes = await this.readSnapshotFile(sha256);
      if (digest(bytes) !== sha256) throw invalid("原参考库快照哈希校验失败", 409);
      unpack(bytes); return bytes;
    } catch (error) {
      throw invalid(error.code === "ENOENT" ? "原参考库快照已不存在，无法按原条件复测" : `原参考库不可用：${safeError(error)}`, 409);
    } finally {
      const reads = this.snapshotReads.get(sha256) || 0;
      if (reads <= 1) this.snapshotReads.delete(sha256); else this.snapshotReads.set(sha256, reads - 1);
    }
  }

  async readSnapshotFile(sha256) { return localBytes(join(this.dir, `${sha256}.bin`), SNAPSHOT_LIMIT); }

  async waitForCollection() {
    while (this.collecting) await this.collecting.catch(() => {});
  }

  collectGarbage(records) {
    const prior = this.collecting || Promise.resolve();
    const task = prior.catch(() => {}).then(() => this.sweepSnapshots(records));
    this.collecting = task;
    task.finally(() => { if (this.collecting === task) this.collecting = null; }).catch(() => {});
    return task;
  }

  async currentPointerHash() {
    try {
      const pointer = JSON.parse((await localBytes(join(this.dir, "current.json"), 65536)).toString("utf8"));
      if (!HEX.test(pointer.sha256 || "")) throw invalid("参考库当前指针无效");
      return pointer.sha256;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw invalid("参考库当前指针无法验证，已停止快照回收", 409);
    }
  }

  async sweepSnapshots(records) {
    const retained = new Set();
    let values;
    try { values = [...records]; } catch { throw invalid("参考库引用清单无效，已停止快照回收", 409); }
    for (const run of values) {
      if (run?.kind !== "fingerprint") continue;
      if (!HEX.test(run.bank?.sha256 || "")) throw invalid("指纹记录的参考库引用无效，已停止快照回收", 409);
      retained.add(run.bank.sha256);
    }
    await this.root();
    const directory = await lstat(this.dir, { bigint: true });
    const pointerHash = await this.currentPointerHash();
    const protectedHashes = () => new Set([
      ...retained,
      ...(pointerHash ? [pointerHash] : []),
      ...(this.current?.meta.sha256 ? [this.current.meta.sha256] : []),
      ...this.installing,
      ...this.snapshotReads.keys(),
    ]);
    const removed = [];
    for (const name of await readdir(this.dir)) {
      const match = SNAPSHOT_NAME.exec(name);
      if (!match || protectedHashes().has(match[1])) continue;
      const path = join(this.dir, name);
      const before = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (!before?.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(SNAPSHOT_LIMIT)) continue;
      const currentDirectory = await lstat(this.dir, { bigint: true });
      if (!sameDiskEntry(directory, currentDirectory)) throw invalid("参考库目录在快照回收期间发生变化，现场已保留", 409);
      const latestPointerHash = await this.currentPointerHash();
      const current = await lstat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (protectedHashes().has(match[1]) || latestPointerHash === match[1]) continue;
      if (!sameDiskEntry(before, current) || before.mtimeNs !== current.mtimeNs || before.size !== current.size || !current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || current.size > BigInt(SNAPSHOT_LIMIT)) continue;
      await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      removed.push(match[1]);
    }
    return { removed };
  }

  async loadSnapshot(sha256) {
    const bytes = await this.snapshotBytes(sha256);
    // Retesting an old snapshot must never replace the reference used by current schedules.
    return this.current?.meta.sha256 === sha256 ? this.current : this.install(bytes, false);
  }

  refresh() {
    if (this.loading) return this.loading;
    const task = this.download(this.pendingManifest).then(value => { this.current = value; this.lastError = ""; this.updateAvailable = false; this.pendingManifest = null; this.checkError = ""; this.lastCheckedAt = this.lastSuccessfulCheckAt = Date.now(); this.lastCheckedMono = this.monoNow(); return value; })
      .catch(error => { this.lastError = safeError(error); throw invalid(`参考库更新失败：${this.lastError}`, 502); })
      .finally(() => { if (this.loading === task) this.loading = null; });
    this.loading = task; return task;
  }

  async download(expectedManifest) {
    await this.init(); this.abort.signal.throwIfAborted();
    if (this.local) {
      const source = resolve(this.source), stat = await lstat(source);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid("本地参考库目录无效", 502);
      const bundle = await localBytes(join(source, "unified_bank.json"), BANK_LIMIT);
      const detector = await localBytes(join(source, "shared_detector.bin"), DETECTOR_LIMIT);
      return this.install(this.pack(bundle, detector));
    }
    const sources = Array.isArray(this.source) ? this.source : [this.source]; const failures = [];
    for (const value of sources) {
      try {
        const source = new URL(value);
        if (!["https:", "http:"].includes(source.protocol) || source.username || source.password || source.search || source.hash) throw invalid("参考库来源地址无效");
        if (!source.pathname.endsWith("/")) source.pathname += "/";
        const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(180000)]);
        const get = async (path, limit, timeout) => {
          const response = await fetch(new URL(path, source), { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), redirect: "error" });
          if (!response.ok) { await response.body?.cancel(); throw invalid(`参考库下载 HTTP ${response.status}`, 502); }
          return boundedBytes(response, limit);
        };
        const bundle = await get("bundle.json", BANK_LIMIT, 10000), bank = JSON.parse(bundle.toString("utf8")); validate(bank);
        compatibleUpdate(bank, this.current, expectedManifest);
        const file = bank.files["shared_detector.bin"];
        if (!Array.isArray(file.parts) || !file.parts.length || file.parts.some(part => typeof part !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.zst$/.test(part) || part.includes(".."))) throw invalid("参考库分块路径无效", 502);
        let total = 0; const parts = [];
        for (const part of file.parts) { const bytes = await get(`chunks/${part}`, COMPRESSED_LIMIT - total, 120000); total += bytes.length; parts.push(bytes); }
        if (file.bytes != null && file.bytes !== total) throw invalid("参考库下载长度校验失败", 502);
        const detector = decode(Buffer.concat(parts, total));
        return await this.install(this.pack(bundle, detector));
      } catch (error) { if (this.abort.signal.aborted) throw error; failures.push(safeError(error)); }
    }
    throw invalid(failures.join("；") || "没有可用参考库来源", 502);
  }

  pack(bundle, detector) { const prefix = Buffer.alloc(4); prefix.writeUInt32LE(bundle.length); return Buffer.concat([prefix, bundle, detector]); }
  async close() { this.abort.abort(); await Promise.allSettled([this.loading, this.checkingUpdate, this.collecting]); }
}
