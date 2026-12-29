import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fakeGateway, temporary, waitFor } from './helpers.mjs';
import { referenceFixture } from './fingerprint-helpers.mjs';
import { connectPluginService } from '../lib/plugin-service.mjs';

async function availablePort() {
  const { createServer } = await import('node:http');
  for (let attempt = 0; attempt < 16; attempt++) {
    const probe = createServer((_req, res) => res.end('fixture'));
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    try { await (await fetch(`http://127.0.0.1:${port}/`)).text(); return port; }
    catch (error) { if (error.cause?.message !== 'bad port') throw error; }
    finally { probe.closeAllConnections(); await new Promise(resolve => probe.close(resolve)); }
  }
  throw new Error('No browser-compatible fixture port');
}

test('managed backend resolves a relative local reference bank from the plugin host working directory', { timeout: 30000 }, async t => {
  const dataDir = await temporary(t), gateway = await fakeGateway(t), port = await availablePort();
  const relative = `.test-data/runtime-bank-cwd-${process.pid}-${Date.now()}`;
  const source = join(process.cwd(), relative), fixture = referenceFixture('runtime-cwd', true);
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'unified_bank.json'), fixture.bundle);
  await writeFile(join(source, 'shared_detector.bin'), fixture.detector);
  t.after(() => rm(source, { recursive: true, force: true }));
  const entry = new URL('../index.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import readline from 'node:readline';
    const plugin = (await import(${JSON.stringify(entry)})).default;
    try { await plugin.server({ directory: process.argv[1] }, { port: Number(process.argv[2]), bankSource: process.argv[3] }); console.log('fixture ready'); }
    catch (error) { console.error('fixture failed: ' + error.message); process.exit(1); }
    readline.createInterface({ input: process.stdin, terminal: false }).on('close', () => process.exit(0));
  `, dataDir, String(port), relative], {
    cwd: process.cwd(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, MAGPIE_ADDR: gateway.url, MAGPIE_GATEWAY_KEY: 'fixture-only', MAGPIE_PELICAN_BANK_SOURCE: '' },
  });
  let output = '', errors = '';
  child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.stdin.end(); await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]); if (child.exitCode === null) child.kill(); });
  await waitFor(() => { assert.equal(child.exitCode, null, errors); return output.includes('fixture ready'); }, 15000);
  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  const headers = { 'x-pelican-token': html.match(/name="pelican-token" content="([^"]+)"/)[1] };
  const response = await fetch(`http://127.0.0.1:${port}/api/fingerprint/bank/refresh`, { method: 'POST', headers });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.equal(JSON.parse(body).state, 'ready');
  child.stdin.end(); assert.equal(await exited, 0, errors);
});

test('a malformed managed-service marker is rejected before any backend launch', async t => {
  const root = await temporary(t), runs = join(root, 'magpie-pelican-bench', 'runs');
  await mkdir(join(runs, '.data-owner'), { recursive: true });
  await writeFile(join(runs, '.data-owner', 'owner.json'), JSON.stringify({ token: 'bad', service: { protocol: 'model-lab-host-v1', signature: 'bad', port: 3489 } }));
  await assert.rejects(() => connectPluginService({ directory: root }, { port: 3489 }), /后台身份标记无效/);
  const original = Date.now;
  let wall = original();
  try {
    Date.now = () => wall += 86400000;
    await assert.rejects(() => connectPluginService({ directory: root }, { port: 3489 }), /后台身份标记无效/);
  } finally { Date.now = original; }
});

test('the detached backend preserves its host working directory and environment on paths with spaces and Unicode', { timeout: 30000 }, async t => {
  let child, exited;
  t.after(async () => {
    if (!child) return;
    child.stdin.end();
    if (child.exitCode === null) await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
  });
  const gateway = await fakeGateway(t), root = await temporary(t), port = await availablePort();
  const fixture = join(root, 'plugin fixture'), cwd = join(root, 'host 工作目录'), config = join(root, 'config 配置');
  const report = join(root, 'runtime.json');
  await mkdir(join(fixture, 'lib'), { recursive: true }); await mkdir(cwd);
  for (const name of ['index.mjs', 'package.json', 'lib/plugin-service.mjs', 'lib/data-owner.mjs', 'lib/host-sessions.mjs']) {
    await cp(new URL('../' + name, import.meta.url), join(fixture, name));
  }
  await writeFile(join(fixture, 'serve.mjs'), `
    import { writeFile } from 'node:fs/promises';
    await writeFile(process.env.MODEL_LAB_RUNTIME_REPORT, JSON.stringify({
      cwd: process.cwd(), configHome: process.env.XDG_CONFIG_HOME,
      gatewayKeyPreserved: process.env.MAGPIE_GATEWAY_KEY === 'synthetic-environment-key',
      launchCommandCleared: !process.env.MAGPIE_MODEL_LAB_LAUNCH_COMMAND,
      launchDirectoryCleared: !process.env.MAGPIE_MODEL_LAB_LAUNCH_DIRECTORY,
    }));
    await import(${JSON.stringify(new URL('../serve.mjs', import.meta.url).href)});
  `);
  const entry = pathToFileURL(join(fixture, 'index.mjs')).href;
  child = spawn(process.execPath, ['--input-type=module', '-e', `
    import readline from 'node:readline';
    readline.createInterface({ input: process.stdin, terminal: false }).on('close', () => process.exit(0));
    const plugin = (await import(${JSON.stringify(entry)})).default;
    try { await plugin.server({ directory: process.argv[1] }, { port: Number(process.argv[2]) }); console.log('fixture ready'); }
    catch (error) { console.error(error.message); process.exit(1); }
  `, config, String(port)], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, MAGPIE_ADDR: gateway.url, MAGPIE_GATEWAY_KEY: 'synthetic-environment-key',
      XDG_CONFIG_HOME: join(root, 'xdg 配置'), MODEL_LAB_RUNTIME_REPORT: report, MAGPIE_PELICAN_BANK_SOURCE: '' } });
  let output = '', errors = '';
  child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; });
  exited = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
  await waitFor(() => { assert.equal(child.exitCode, null, errors); return output.includes('fixture ready'); }, 15000);
  const runtime = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(runtime.cwd, cwd);
  assert.equal(runtime.configHome, join(root, 'xdg 配置'));
  assert.equal(runtime.gatewayKeyPreserved, true);
  assert.equal(runtime.launchCommandCleared, true);
  assert.equal(runtime.launchDirectoryCleared, true);
  child.stdin.end(); assert.equal(await exited, 0, errors);
  if (process.platform === 'win32') {
    await waitFor(async () => {
      try { await rmdir(cwd); return true; }
      catch (error) { if (error.code === 'EBUSY') return false; throw error; }
    });
  }
});
