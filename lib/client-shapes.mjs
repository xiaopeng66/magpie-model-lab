import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeClientIdentity } from "./client-identity.mjs";

const MAX_SHAPE_BYTES = 256 * 1024;
const NEGATIVE_TTL_MS = 5000;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BLOCKED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "content-type",
  "connection",
  "transfer-encoding",
]);

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function fallbackCodexUserAgent(platform = process.platform) {
  if (platform === "win32") return "Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1209.41427)";
  if (platform === "darwin") return "Codex Desktop/0.177.4 (Mac OS 15.0.0; arm64) unknown (Codex Desktop; 26.1209.41427)";
  return "Codex Desktop/0.177.4 (Linux 6.8.0; x86_64) unknown (Codex Desktop; 26.1209.41427)";
}

export function fallbackCodexHeaders(platform = process.platform) {
  return {
    originator: "Codex Desktop",
    "user-agent": fallbackCodexUserAgent(platform),
  };
}

export function defaultConfigDir() {
  const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const modules = dirname(packageDir), plugins = dirname(modules);
  if (basename(modules) === "node_modules" && basename(plugins) === "plugins") return dirname(plugins);
  const configHome = process.env.XDG_CONFIG_HOME;
  return join(configHome && isAbsolute(configHome) ? configHome : join(homedir(), ".config"), "magpie");
}

function sanitizeCodexShape(raw) {
  if (!object(raw)) return null;
  const headers = {};
  for (const [name, rawValue] of Object.entries(raw)) {
    if (typeof name !== "string" || !HEADER_NAME.test(name)) continue;
    const lower = name.toLowerCase();
    if (BLOCKED_HEADERS.has(lower) || lower.startsWith("x-magpie-")) continue;
    const candidate = Array.isArray(rawValue) ? rawValue[0] : rawValue;
    if (typeof candidate !== "string" || /[\r\n\0]/.test(candidate)) continue;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 2048) continue;
    headers[lower] = trimmed;
  }
  const identifiesCodex = [headers.originator, headers["user-agent"]].some(
    value => typeof value === "string" && /codex/i.test(value),
  );
  return identifiesCodex ? headers : null;
}

const cache = new Map();

export async function readCodexShapeHeaders(configDir = defaultConfigDir()) {
  const filePath = join(configDir, "client-shapes.json");
  const now = Date.now();
  const cached = cache.get(filePath);
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SHAPE_BYTES) {
      return fallbackCodexHeaders();
    }
    if (cached && !cached.missing && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { ...cached.headers };
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(filePath));
    const parsed = JSON.parse(text);
    const headers = sanitizeCodexShape(parsed?.codex) || fallbackCodexHeaders();
    cache.set(filePath, { missing: false, mtimeMs: stat.mtimeMs, size: stat.size, headers });
    return { ...headers };
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (cached && cached.missing && now - cached.at < NEGATIVE_TTL_MS) {
        return fallbackCodexHeaders();
      }
      cache.set(filePath, { missing: true, at: now });
    }
    return fallbackCodexHeaders();
  }
}

export async function resolveClientIdentityHeaders(clientIdentity = "default", { configDir, session } = {}) {
  const identity = normalizeClientIdentity(clientIdentity);
  if (identity === "default") return {};
  const headers = await readCodexShapeHeaders(configDir);
  if (typeof session === "string" && session && !/[\r\n\0]/.test(session)) {
    headers.session_id = session;
  }
  return headers;
}
