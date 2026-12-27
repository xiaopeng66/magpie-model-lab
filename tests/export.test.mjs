import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { copyFile, cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { temporary } from './helpers.mjs';

const exports = await import('../lib/export.mjs').catch(() => ({}));
const data = { schema: 'pelican-batch-v1', runs: [{ content: '答案 21 · "quote" · $literal' }] };
const filename = 'magpie-model-lab-2026-11-19-candy-12345678.json';

function launcher(result = { code: 0, output: '' }) {
  const calls = [];
  const launch = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    queueMicrotask(() => { child.stdout.end(result.output); child.emit('close', result.code); }); return child;
  };
  return { launch, calls };
}

test('saving JSON waits for a native picker and returns the path only after writing complete Unicode JSON', async t => {
  const dir = await temporary(t), path = join(dir, "saved & ' $literal.json");
  assert.equal(typeof exports.saveJSON, 'function', 'JSON export needs a confirmed local save');
  const { launch, calls } = launcher({ code: 0, output: path });
  const result = await exports.saveJSON(data, filename, { platform: 'win32', launch });
  assert.deepEqual(result, { path }); assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), data);
  assert.equal(calls.length, 1); assert.match(calls[0].command, /[/\\]WindowsPowerShell[/\\]v1\.0[/\\]powershell\.exe$/i);
  assert.equal(calls[0].options.shell, undefined); assert.equal(calls[0].options.windowsHide, true);
  const script = calls[0].args[5];
  assert.match(script, /[/\\]vendor[/\\]json-save[/\\]SaveFile\.ps1$/);
  assert.deepEqual(calls[0].args, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-File', script, filename, String(process.ppid)]);
  assert.ok(!calls[0].args.some(argument => argument.includes(path) || argument.includes(data.runs[0].content)));
});

test('cancelling the native picker creates no file and does not report a completed download', async t => {
  const dir = await temporary(t); assert.equal(typeof exports.saveJSON, 'function');
  const { launch } = launcher();
  assert.deepEqual(await exports.saveJSON(data, filename, { platform: 'win32', launch }), { cancelled: true });
  assert.deepEqual(await readdir(dir), []);
});

test('saving rejects invalid picker targets and preserves an existing file on invalid or failed exports', async t => {
  const dir = await temporary(t), path = join(dir, 'existing.json'); await writeFile(path, 'keep original');
  assert.equal(typeof exports.saveJSON, 'function');
  for (const target of ['relative.json', '\\\\example.invalid\\share\\file.json', join(dir, 'wrong.txt'), dir]) {
    const { launch } = launcher({ code: 0, output: target }); await assert.rejects(() => exports.saveJSON(data, filename, { platform: 'win32', launch }));
  }
  const { launch } = launcher({ code: 1, output: '' }); await assert.rejects(() => exports.saveJSON(data, filename, { platform: 'win32', launch }), /保存/);
  const cyclic = {}; cyclic.self = cyclic;
  await assert.rejects(() => exports.saveJSON(cyclic, filename, { platform: 'win32', launch: launcher({ code: 0, output: path }).launch }));
  assert.equal(await readFile(path, 'utf8'), 'keep original');
  assert.deepEqual(await readdir(dir), ['existing.json']);
});

test('a confirmed overwrite replaces the JSON atomically without leaving temporary files', async t => {
  const dir = await temporary(t), path = join(dir, 'existing.json'); await writeFile(path, 'previous content');
  assert.equal(typeof exports.saveJSON, 'function');
  await exports.saveJSON(data, filename, { platform: 'win32', launch: launcher({ code: 0, output: path }).launch });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), data); assert.deepEqual(await readdir(dir), ['existing.json']);
  const folder = join(dir, 'folder.json'); await mkdir(folder);
  await assert.rejects(() => exports.saveJSON(data, filename, { platform: 'win32', launch: launcher({ code: 0, output: folder }).launch }));
  assert.deepEqual(await readdir(folder), []);
});

test('Windows helpers must match the package checksums before launching', async t => {
  const dir = await temporary(t);
  await cp(new URL('../lib/', import.meta.url), join(dir, 'lib'), { recursive: true });
  await copyFile(new URL('../package.json', import.meta.url), join(dir, 'package.json'));
  const vendor = join(dir, 'vendor');
  await cp(new URL('../vendor/', import.meta.url), vendor, { recursive: true });
  const { verifiedWindowsHelper } = await import(pathToFileURL(join(dir, 'lib/windows-helpers.mjs')).href);
  const { saveJSON } = await import(pathToFileURL(join(dir, 'lib/export.mjs')).href);
  for (const helper of ['json-save/SaveFile.ps1', 'gifenc/CopyGif.ps1']) {
    const path = await verifiedWindowsHelper(helper);
    assert.equal(path, join(vendor, helper));
    await writeFile(path, 'damaged fixture');
    await assert.rejects(verifiedWindowsHelper(helper), { status: 502, message: /组件校验失败/ });
  }
  const { launch, calls } = launcher();
  await assert.rejects(saveJSON(data, filename, { platform: 'win32', launch }), { status: 502, message: /组件校验失败/ });
  assert.equal(calls.length, 0);
});

test('aborting a native JSON save waits for the picker to exit', async () => {
  const controller = new AbortController(), started = Promise.withResolvers();
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const launch = (_command, _args, { signal }) => {
    signal.addEventListener('abort', () => child.emit('error', signal.reason), { once: true });
    started.resolve();
    return child;
  };
  let settled = false;
  const saving = exports.saveJSON(data, filename, { platform: 'win32', launch, signal: controller.signal });
  saving.catch(() => { settled = true; });
  await started.promise; controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  child.emit('close', 1);
  await assert.rejects(saving, { status: 409, message: /保存已取消/ });
});
