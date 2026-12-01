import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { invalid } from "./gateway.mjs";
import hashes from "../vendor/windows-helpers.json" with { type: "json" };

export async function verifiedWindowsHelper(name) {
  if (!Object.hasOwn(hashes, name)) throw invalid("Windows 文件操作组件未登记", 502);
  const path = fileURLToPath(new URL(`../vendor/${name}`, import.meta.url));
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size > 64 * 1024) throw new Error("Invalid helper file");
    const hash = createHash("sha256").update(await readFile(path)).digest("hex");
    if (hash === hashes[name]) return path;
  } catch {
    // Unavailable or unreadable helpers use the same recovery message.
  }
  throw invalid("Windows 文件操作组件校验失败，请重新安装模型实验室", 502);
}
