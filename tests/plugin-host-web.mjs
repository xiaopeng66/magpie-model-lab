import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startTestServer, waitFor } from './helpers.mjs';
import { fingerprintGateway, referenceFixture } from './fingerprint-helpers.mjs';
import { hostEnvironment } from './host-environment.mjs';
import { PREVIEW_EVENTS_HTML } from './preview-events.mjs';

const { values } = parseArgs({ options: { magpie: { type: 'string' }, bun: { type: 'string' }, output: { type: 'string' },
  listen: { type: 'string' }, 'public-url': { type: 'string' } } });
assert.ok(values.magpie && values.bun && values.output, 'Pass --magpie, --bun and --output');
const executable = resolve(values.magpie);
if (process.platform === 'win32') assert.match(executable, /magpie\.exe$/i, 'Use the host executable, not the console launcher');
const root = await mkdtemp(join(resolve(values.output), 'web-'));
const config = join(root, 'config', 'magpie'), dataDir = join(config, 'magpie-pelican-bench', 'runs');
await mkdir(config, { recursive: true });
await mkdir(join(root, 'cache'));
const cleanups = [], context = { after: cleanup => cleanups.push(cleanup) };
const models = Array.from({ length: 26 }, (_, index) => `sample-${String(index + 1).padStart(2, '0')}`);
let ready = false;
const gateway = await fingerprintGateway(context, { models, bank: referenceFixture('web', true), accounts: [],
  async handler({ complete }) {
    if (ready) await delay(1800);
    complete(PREVIEW_EVENTS_HTML);
  },
});

async function reserve() {
  const listener = createServer((_request, response) => response.end());
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await (await fetch(`http://127.0.0.1:${port}/`)).text();
  return { port, close: () => new Promise(resolve => listener.close(resolve)) };
}

async function seed() {
  const service = await startTestServer({ port: 0, dataDir, gatewayConfigDir: config, gatewayUrl: gateway.url, gatewayKey: 'fixture', bankSource: gateway.url + '/data/' });
  try {
    await service.ready;
    const page = await (await fetch(service.url)).text();
    const headers = { 'x-pelican-token': page.match(/name="pelican-token" content="([a-f0-9]+)"/)[1], 'content-type': 'application/json' };
    async function call(path, body) {
      const response = await fetch(service.url + 'api/' + path, { headers, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
      const data = await response.json();
      assert.ok(response.ok, data.error);
      return data;
    }
    for (const name of models) {
      const modelId = 'fixture/' + name;
      await call('favorites/save', { modelId });
      await call('runs', { kind: 'pelican', models: [{ id: modelId }], prompt: 'Synthetic HTML animation' });
    }
    await waitFor(async () => (await call('runs')).runs.every(run => run.status === 'completed'), 30000);
    assert.equal(gateway.seen.requests.length, models.length);
  } finally { await service.close(); }
}

try {
  const env = hostEnvironment(process.env, { root, bun: values.bun, gatewayUrl: gateway.url, webKey: randomUUID() });
  await Promise.all(['HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'XDG_DATA_HOME', 'XDG_STATE_HOME'].map(name => mkdir(env[name], { recursive: true })));
  await writeFile(join(config, 'settings.json'), JSON.stringify({ noWSLAgents: true }));
  const paths = execFileSync(executable, ['data'], { env, cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.ok(paths.replaceAll('\\', '/').includes(config.replaceAll('\\', '/')), 'Host ignored isolated configuration');
  await seed();
  const web = await reserve(), plugin = await reserve();
  await writeFile(join(config, 'providers.json'), '{"providers":[],"noAutoGroups":true}');
  await writeFile(join(config, 'plugins.yml'), 'preset: essentials\nsettled: 1\nplugins: []\n');
  const spec = resolve(fileURLToPath(new URL('../', import.meta.url)));
  await writeFile(join(config, 'plugins.json'), JSON.stringify({ plugins: [{ spec, options: { port: plugin.port } }] }));
  await Promise.all([web.close(), plugin.close()]);
  const address = values.listen || `127.0.0.1:${web.port}`;
  const publicURL = new URL(values['public-url'] || `http://${address}/`);
  assert.ok(['http:', 'https:'].includes(publicURL.protocol) && !publicURL.username && !publicURL.password && !publicURL.search && !publicURL.hash);
  if (values.listen) assert.match(address, /^(?:127\.0\.0\.1|0\.0\.0\.0):\d{2,5}$/);
  const host = spawn(executable, ['web', '--addr', address, '--no-open'], { env, cwd: root, windowsHide: true, stdio: 'ignore' });
  const exited = new Promise((resolve, reject) => host.once('exit', resolve).once('error', reject));
  try {
    const probe = new URL(`http://${address}/`); if (probe.hostname === '0.0.0.0') probe.hostname = '127.0.0.1';
    await waitFor(() => fetch(probe).then(response => response.text(), () => false), 15000);
    ready = true;
    publicURL.searchParams.set('k', env.MAGPIE_WEB_KEY);
    console.log(`Isolated Magpie web ${publicURL.href} · ${models.length} synthetic batches · press Enter to stop`);
    await Promise.race([exited, new Promise(resolve => {
      process.stdin.once('data', resolve);
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, resolve);
    })]);
    process.stdin.pause();
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill();
    await exited;
    const counts = { batchesSeeded: models.length, subsequentRequests: gateway.seen.requests.length - models.length, directoryReads: gateway.seen.reads.length };
    await writeFile(join(root, 'result.json'), JSON.stringify(counts));
    console.log(counts);
  }
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}
