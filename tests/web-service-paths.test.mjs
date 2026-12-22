import test from 'node:test';
import assert from 'node:assert/strict';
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
      assert.equal(pending.length, 2);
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
    assert.equal(upstream.seen.requests.length, 0);
  });
}
