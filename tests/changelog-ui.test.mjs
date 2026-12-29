import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { uiHarness } from './ui-harness.mjs';
import { waitFor } from './helpers.mjs';

test('the initial page version agrees with the installed package before bootstrap completes', async () => {
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.equal(html.match(/id="header-version">([^<]+)</)[1], `v${metadata.version}`);
  assert.equal(html.match(/id="version">([^<]+)</)[1], metadata.version);
  assert.ok(html.includes(`aria-label="查看 ${metadata.version} 更新日志"`));
});

const current = '1.1.7';
async function setup(t, version = current) {
  const ui = await uiHarness({ bootstrap: { version, models: [], runs: [], defaultPrompt: 'test' } });
  await waitFor(() => !ui.elements.get('generate').disabled);
  t.after(() => ui.closeStream());
  const entry = ui.elements.get('release-notes');
  assert.ok(entry, 'The plugin needs a visible update-log entry');
  return { ui, entry, body: ui.elements.get('drawer-content') };
}

test('the version entry opens all versions with only the installed version expanded', async t => {
  const { ui, entry, body } = await setup(t);
  assert.equal(entry.hidden, false);
  assert.equal(entry.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(ui.elements.get('header-version').textContent, `v${current}`);
  await entry.fire('click');
  assert.equal(ui.elements.get('drawer-title').textContent, '更新日志');
  const versions = ui.descendants(body, 'details');
  assert.deepEqual(versions.map(item => item.dataset.version), [current, '1.1.6', '1.1.5', '1.1.4', '1.1.3', '1.1.2', '1.1.1', '1.1.0', '1.0.9', '1.0.8', '1.0.7', '1.0.6', '1.0.5', '1.0.4', '1.0.3', '1.0.2', '1.0.1', '1.0.0']);
  assert.deepEqual(versions.filter(item => item.open).map(item => item.dataset.version), [current]);
  assert.equal(ui.descendants(body).filter(item => item.textContent === '本地未发布').length, 0);
  for (const version of versions) {
    const links = ui.descendants(version, 'a').filter(item => item.textContent === 'GitHub 发行说明');
    assert.deepEqual(links.map(item => item.href), [`https://github.com/xiaopeng66/magpie-model-lab/releases/tag/v${version.dataset.version}`]);
  }
});

test('the bootstrap version determines the expanded release instead of array position', async t => {
  const { ui, entry, body } = await setup(t, '1.0.5');
  await entry.fire('click');
  assert.equal(ui.elements.get('header-version').textContent, 'v1.0.5');
  assert.deepEqual(ui.descendants(body, 'details').filter(item => item.open).map(item => item.dataset.version), ['1.0.5']);
});

test('the plugin shows update content while GitHub-only installation and validation sections stay out', async t => {
  const { ui, entry, body } = await setup(t);
  await entry.fire('click');
  for (const release of ui.descendants(body, 'details')) {
    const headings = ui.descendants(release, 'h3').map(item => item.textContent);
    if (release.dataset.version === '1.1.3') assert.deepEqual(headings, ['修复']);
    else if ([current, '1.1.5', '1.1.2'].includes(release.dataset.version)) assert.deepEqual(headings, ['优化', '修复']);
    else if (['1.1.6', '1.1.4', '1.1.1', '1.1.0'].includes(release.dataset.version)) assert.deepEqual(headings, ['更新', '优化', '修复']);
    else assert.ok(headings.includes('更新内容'), release.dataset.version + ' must keep its update content');
    assert.ok(!headings.some(heading => ['验证', '安装与升级', '使用说明'].includes(heading)), release.dataset.version + ' exposes a GitHub-only section');
    assert.equal(ui.descendants(release, 'pre').length, 0, 'Installation commands belong on GitHub');
    assert.ok(ui.descendants(release, 'li').length > 0, 'Filtering must not leave empty releases');
  }
});

test('closing the log restores entry focus and reopening resets release disclosures', async t => {
  const { ui, entry, body } = await setup(t);
  entry.focus(); await entry.fire('click');
  assert.equal(ui.document.activeElement, ui.elements.get('drawer-title'));
  const versions = ui.descendants(body, 'details');
  versions[0].open = false; versions[1].open = true;
  await ui.elements.get('favorite-drawer').fire('keydown', { key: 'Escape' });
  assert.equal(ui.elements.get('favorite-drawer').hidden, true);
  assert.equal(ui.document.activeElement, entry);
  await entry.fire('click');
  assert.deepEqual(ui.descendants(body, 'details').filter(item => item.open).map(item => item.dataset.version), [current]);
  const close = ui.descendants(ui.elements.get('drawer-footer'), 'button').find(item => item.textContent === '关闭');
  assert.ok(close); await close.fire('click');
  assert.equal(ui.document.activeElement, entry);
});

test('collapsed release links stay outside the drawer keyboard cycle', async t => {
  const { ui, entry, body } = await setup(t);
  await entry.fire('click');
  const versions = ui.descendants(body, 'details');
  assert.ok(ui.descendants(versions[0], 'summary')[0].getClientRects().length);
  for (const release of versions.slice(1)) {
    const link = ui.descendants(release, 'a')[0];
    if (link) assert.equal(link.getClientRects().length, 0);
    assert.ok(ui.descendants(release, 'summary')[0].getClientRects().length);
  }
  const footerClose = ui.descendants(ui.elements.get('drawer-footer'), 'button')[0];
  footerClose.focus();
  await ui.elements.get('favorite-drawer').fire('keydown', { key: 'Tab' });
  assert.equal(ui.document.activeElement, ui.elements.get('drawer-close'));
});

test('opening the bundled log does not fetch GitHub, save settings or start a test', async t => {
  const paths = [];
  const ui = await uiHarness({ request: async path => {
    paths.push(path);
    if (path === 'api/bootstrap') return Response.json({ version: '1.0.6', models: [], runs: [], defaultPrompt: 'test' });
    if (path === 'api/events') return new Response(new ReadableStream());
    throw Error('Unexpected request while reading update log: ' + path);
  } });
  await waitFor(() => !ui.elements.get('generate').disabled);
  const before = [...paths], entry = ui.elements.get('release-notes');
  assert.ok(entry, 'The plugin needs a bundled update-log entry');
  await entry.fire('click');
  await ui.elements.get('drawer-close').fire('click');
  assert.deepEqual(paths, before);
});
