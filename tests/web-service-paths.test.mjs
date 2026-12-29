import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { fakeGateway, startTestServer, temporary } from './helpers.mjs';

const servicePrefix = '/_magpie/plugin/sample/_magpie/service/';
for (const prefix of ['/', servicePrefix, '/site' + servicePrefix]) {
  test(`browser scripts and imports stay inside ${prefix}`, async context => {
    const upstream = await fakeGateway(context);
    const service = await startTestServer({ port: 0, dataDir: await temporary(context), gatewayUrl: upstream.url });
    context.after(() => service.close());
    await service.ready;
    const base = new URL(prefix, service.url);
    const forward = url => url.href.startsWith(base.href) ? fetch(service.url + url.href.slice(base.href.length)) : new Response('', { status: 404 });
    const visited = new Set();
    for (const entry of ['', 'index.html']) {
      const documentURL = new URL(entry, base);
      const html = await (await forward(documentURL)).text();
      for (const link of html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)) {
        const response = await forward(new URL(link[1], documentURL));
        assert.equal(response.status, 200, link[1]);
        assert.match(response.headers.get('content-type'), /text\/css/);
        await response.text();
      }
      const pending = [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map(match => new URL(match[1], documentURL));
      assert.equal(pending.length, 1);
      while (pending.length) {
        const url = pending.shift();
        if (visited.has(url.href)) continue;
        visited.add(url.href);
        const response = await forward(url);
        assert.equal(response.status, 200, url.pathname);
        assert.match(response.headers.get('content-type'), /javascript/);
        const source = await response.text();
        for (const match of source.matchAll(/(?:^\s*(?:import|export)\s+(?:[^;'"]*?\bfrom\s*)?|\bimport\(\s*)['"]([^'"]+)['"]/gm)) pending.push(new URL(match[1], url));
      }
    }
    assert.ok(visited.has(new URL('lib/history-groups.mjs', base).href));
    assert.ok(visited.has(new URL('lib/request-limits.mjs', base).href));
    assert.ok(visited.has(new URL('ui/favorites.js', base).href));
    assert.ok(visited.has(new URL('ui/app.js', base).href));
    assert.equal(upstream.seen.requests.length, 0);
  });
}

test('Magpie web under Bun starts without secondary script requests and keeps per-document CSP', async context => {
  const upstream = await fakeGateway(context);
  const service = await startTestServer({ port: 0, dataDir: await temporary(context), gatewayUrl: upstream.url });
  context.after(() => service.close());
  await service.ready;
  const nonces = new Set();
  for (const entry of ['', 'index.html']) {
    const response = await fetch(service.url + entry + '?web=1&_o=https%3A%2F%2Flab.example');
    assert.equal(response.status, 200);
    const html = await response.text();
    const policy = response.headers.get('content-security-policy').match(/script-src [^;]+/)[0];
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|lab\.example/);
    if (!globalThis.Bun) {
      assert.match(html, /src="ui\/app\.js"/);
      continue;
    }
    assert.equal(/<script\b[^>]*\bsrc=/.test(html), false, 'the web document must not need a JS or MJS response');
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1);
    const nonce = scripts[0][1].match(/nonce="([a-f0-9]{32})"/)?.[1];
    assert.ok(nonce && policy.includes(`'nonce-${nonce}'`));
    assert.ok(!nonces.has(nonce));
    nonces.add(nonce);
    const source = scripts[0][2];
    assert.ok(source.includes('api/bootstrap') && source.includes('favorite-next'));
    assert.doesNotThrow(() => new Script(source));
  }
  assert.equal(upstream.seen.requests.length, 0);
});
