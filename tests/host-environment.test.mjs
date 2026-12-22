import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary } from './helpers.mjs';
import { hostEnvironment } from './host-environment.mjs';

test('web fixture keeps agent writes and inherited configuration inside its own home', async context => {
  const root = await temporary(context), personal = await temporary(context);
  const sentinel = join(personal, '.codex', 'magpie-models.json');
  await mkdir(join(personal, '.codex'));
  await writeFile(sentinel, '{"models":[{"slug":"keep-personal"}]}');
  const inherited = { ...process.env, HOME: personal, USERPROFILE: personal, CODEX_HOME: join(personal, '.codex'),
    CODEX_SQLITE_HOME: personal, CLAUDE_CONFIG_DIR: personal, OPENCLAW_CONFIG_PATH: join(personal, 'openclaw.json'),
    APPDATA: personal, LOCALAPPDATA: personal, OPENAI_API_KEY: 'private-fixture-key', MAGPIE_ADDR: 'remote.invalid:3425' };
  const env = hostEnvironment(inherited, { root, bun: process.execPath, gatewayUrl: 'http://127.0.0.1:43210', webKey: 'fixture-web' });
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { homedir } from 'node:os';
    import { mkdir, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    const directory = process.env.CODEX_HOME || join(homedir(), '.codex');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'magpie-models.json'), '{"models":[]}');
    console.log(JSON.stringify({ home: homedir(), directory }));
  `], { env, windowsHide: true, encoding: 'utf8' });
  assert.equal(await readFile(sentinel, 'utf8'), '{"models":[{"slug":"keep-personal"}]}');
  const paths = JSON.parse(output);
  assert.equal(paths.home, join(root, 'home'));
  assert.equal(paths.directory, join(root, 'home', '.codex'));
  for (const name of ['CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_CONFIG_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENAI_API_KEY']) assert.equal(env[name], undefined, name);
  assert.equal(env.APPDATA, join(root, 'home', 'AppData', 'Roaming'));
  assert.equal(env.LOCALAPPDATA, join(root, 'home', 'AppData', 'Local'));
  assert.equal(env.MAGPIE_NO_ACCOUNTS, '1');
  assert.equal(env.MAGPIE_ADDR, '127.0.0.1:43210');
  assert.equal(env.MAGPIE_WEB_KEY, 'fixture-web');
});
