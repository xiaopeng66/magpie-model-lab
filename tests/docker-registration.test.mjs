import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectPluginRegistration } from '../lib/docker-registration.mjs';

const projectRoot = path.resolve(import.meta.dirname, '..');
const registrationSpec = '/opt/magpie-model-lab';

test('Docker registration detection distinguishes enabled, missing, disabled, and invalid entries', () => {
  assert.equal(inspectPluginRegistration({ plugins: [{ spec: registrationSpec }] }, registrationSpec), 'enabled');
  assert.equal(inspectPluginRegistration({ plugins: [{ spec: registrationSpec, off: false }] }, registrationSpec), 'enabled');
  assert.equal(inspectPluginRegistration({ plugins: [{ spec: registrationSpec, off: true }] }, registrationSpec), 'disabled');
  assert.equal(inspectPluginRegistration({ plugins: [{ spec: registrationSpec, off: 'true' }] }, registrationSpec), 'invalid');
  assert.equal(inspectPluginRegistration({ plugins: [{ spec: registrationSpec }, { spec: registrationSpec }] }, registrationSpec), 'invalid');
  assert.equal(inspectPluginRegistration({ plugins: [{ spec: registrationSpec, off: false }, { spec: registrationSpec, off: true }] }, registrationSpec), 'invalid');
  assert.equal(inspectPluginRegistration({ plugins: [] }, registrationSpec), 'missing');
  assert.equal(inspectPluginRegistration({ plugins: [{ spec: '/opt/other' }] }, registrationSpec), 'missing');
  assert.equal(inspectPluginRegistration({ plugins: {} }, registrationSpec), 'invalid');
  assert.equal(inspectPluginRegistration(null, registrationSpec), 'invalid');
});

test('Docker registration command reports malformed configuration without leaking its contents', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'magpie-docker-registration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'plugins.json');
  const secretMarker = 'synthetic-secret-marker-must-not-be-printed';
  await writeFile(configPath, '{ broken ' + secretMarker);

  const result = spawnSync(process.execPath, [
    path.join(projectRoot, 'lib/docker-registration.mjs'),
    configPath,
    registrationSpec,
  ], { encoding: 'utf8' });

  assert.equal(result.status, 3);
  assert.equal((result.stdout + result.stderr).includes(secretMarker), false);
});

test('Docker startup rechecks existing registration and prunes only old download files', async () => {
  const script = await readFile(path.join(projectRoot, 'tools/docker-start.sh'), 'utf8');
  assert.match(script, /find \/config\/model-lab-runtime -maxdepth 1 -type f -name 'download\.\*' -mtime \+7/);
  assert.match(script, /lib\/docker-registration\.mjs/);
  assert.match(script, /Existing plugin configuration is invalid or Model Lab is disabled/);
  assert.match(script, /\/magpie plugin add \/opt\/magpie-model-lab/);
});
