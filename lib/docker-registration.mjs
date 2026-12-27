import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function inspectPluginRegistration(config, expectedSpec) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Array.isArray(config.plugins)) {
    return 'invalid';
  }

  const matchingPlugins = config.plugins.filter(plugin =>
    plugin && typeof plugin === 'object' && plugin.spec === expectedSpec,
  );
  if (!matchingPlugins.length) return 'missing';
  if (matchingPlugins.length !== 1) return 'invalid';
  const [plugin] = matchingPlugins;
  if (Object.hasOwn(plugin, 'off') && typeof plugin.off !== 'boolean') return 'invalid';
  return plugin.off === true ? 'disabled' : 'enabled';
}

async function main() {
  const [configPath, expectedSpec] = process.argv.slice(2);
  if (!configPath || !expectedSpec) {
    process.exitCode = 3;
    return;
  }

  let config;
  try {
    config = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    process.exitCode = 3;
    return;
  }

  const state = inspectPluginRegistration(config, expectedSpec);
  process.exitCode = state === 'enabled' ? 0 : state === 'missing' ? 1 : state === 'disabled' ? 2 : 3;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
