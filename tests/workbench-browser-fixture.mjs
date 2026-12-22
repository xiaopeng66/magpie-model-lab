import { createServer, request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FIXTURE_HTML, temporary, startTestServer, waitFor } from './helpers.mjs';
import { fingerprintGateway, numberReply, referenceFixture } from './fingerprint-helpers.mjs';
import { planRequests } from '../lib/request-plan.mjs';
import { LocalDirectTransport } from '../lib/key-accounts.mjs';

const cleanups = [], context = { after: cleanup => cleanups.push(cleanup) };
const root = await temporary(context);
const models = ['responses', 'chat', 'messages', 'long-model-name-'.repeat(5), ...Array.from({ length: 22 }, (_, index) => `model-${index + 1}`)];
const accounts = ['主账号', '仅网关', '已停用'].map((alias, index) => ({ provider: 'fixture', alias, user: `sample-${index}`, on: index !== 2, kind: 'subscription' }));
let seeded = false;
const handler = async ({ payload, complete }) => {
    if (seeded) await delay(500);
    const prompt = JSON.stringify(payload.input || payload.messages);
    complete(prompt.includes('糖果') ? '最终答案：21' : /HTML|鹈鹕/i.test(prompt) ? FIXTURE_HTML : numberReply(), 'stop', payload.stream === false);
};
const upstream = await fingerprintGateway(context, { models, accounts, bank: referenceFixture('workbench', true), handler });
const vendor = await fingerprintGateway(context, { models, handler });
const configDir = join(root, 'config');
await mkdir(configDir);
await writeFile(join(configDir, 'gateway.json'), JSON.stringify({ addr: new URL(upstream.url).host }));
await writeFile(join(configDir, 'providers.json'), JSON.stringify({ providers: [{ id: 'fixture', key: 'synthetic-browser-key',
  chat: vendor.url + '/v1', responses: vendor.url + '/v1', anthropic: vendor.url }] }));
const directTransport = new LocalDirectTransport({ url: upstream.url, configDir });
const isolated = () => ({ cancelled: true });
const service = await startTestServer({ port: 0, dataDir: join(root, 'runs'), gatewayConfigDir: join(root, 'config'), gatewayKey: 'fixture',
  gatewayUrl: upstream.url, bankSource: upstream.url + '/data/', directTransport, openPreview: isolated, openStorage: isolated, saveExport: isolated });
context.after(() => service.close());
await service.ready;
const html = await (await fetch(service.url)).text();
const headers = { 'content-type': 'application/json', 'x-pelican-token': html.match(/name="pelican-token" content="([a-f0-9]+)"/)[1] };
async function call(path, input) {
  const response = await fetch(service.url + 'api/' + path, { headers, ...(input && { method: 'POST', body: JSON.stringify(input) }) });
  const data = await response.json();
  if (!response.ok) throw new Error(`${path} ${response.status} ${data.error}`);
  return data;
}
const boot = await call('bootstrap');
const targets = models.slice(0, 3).map(name => ({ modelId: `fixture/${name}` }));
for (const name of models) {
  const { favorite } = await call('favorites/save', { modelId: `fixture/${name}` });
  if (name === 'responses') await call('schedules/save', { favoriteIds: [favorite.id], kinds: ['candy'], mode: 'times', times: ['09:00', '18:00'], days: [1, 2, 3, 4, 5], enabled: false });
}
for (const kind of [...Array(12).fill('pelican'), 'fingerprint', 'candy', 'pelican']) {
  const input = { kind, targets, clientMode: 'match', compareStandard: kind === 'fingerprint', maxTokens: 1024, concurrency: 3 };
  if (kind === 'pelican') input.prompt = boot.defaultPrompt;
  const { planDigest } = planRequests(input, boot.models);
  await call('runs/planned', { ...input, planDigest, operationId: randomUUID() });
}
const records = await waitFor(async () => {
  const { runs } = await call('runs');
  return runs.every(run => !['queued', 'running'].includes(run.status)) && runs;
}, 60000);
await call('runs/annotations', { runId: records.at(-1).id, expectedRunRevision: 0, note: '历史合成备注', protected: true });
seeded = true;
const prefix = '/site/_magpie/plugin/sample/_magpie/service/';
const target = new URL(service.url), faults = new Set(['entry', 'module', 'boot', 'empty', 'lost', 'stream']), pending = new Set(faults);
const proxy = createServer((incoming, outgoing) => {
  const host = `127.0.0.1:${proxy.address().port}`;
  if (incoming.headers.host !== host || incoming.headers.origin && incoming.headers.origin !== 'http://' + host) return outgoing.writeHead(403).end();
  const [pathname] = incoming.url.split('?');
  const scenario = pathname.split('/')[1];
  const base = faults.has(scenario) ? `/${scenario}${prefix}` : prefix;
  if (!pathname.startsWith(base)) return outgoing.writeHead(404).end();
  const path = '/' + incoming.url.slice(base.length), resource = path.split('?')[0];
  const fail = { entry: '/ui/app.js', module: '/lib/request-plan.mjs', boot: '/api/bootstrap' };
  if (resource === fail[scenario] && pending.delete(scenario)) {
    if (scenario === 'boot') return outgoing.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '模拟服务暂不可用' }));
    return outgoing.writeHead(404).end();
  }
  const forwarded = { ...incoming.headers, host: target.host };
  if (forwarded.origin) forwarded.origin = target.origin;
  const backend = request({ hostname: target.hostname, port: target.port, method: incoming.method, path, headers: forwarded }, response => {
    if (resource.startsWith('/api/') || resource.startsWith('/preview/')) console.log(incoming.method, resource.replace(/^\/preview\/.+/, '/preview/'), response.statusCode);
    if (scenario === 'lost' && resource === '/api/runs/planned') {
      response.resume(); outgoing.destroy(); return;
    }
    if (scenario === 'empty' && resource === '/api/bootstrap') {
      let data = '';
      response.setEncoding('utf8').on('data', chunk => { data += chunk; }).on('end', () => {
        outgoing.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...JSON.parse(data), models: [] }));
      });
      return;
    }
    outgoing.writeHead(response.statusCode, response.headers);
    response.pipe(outgoing);
    if (scenario === 'stream' && resource === '/api/events' && pending.delete('stream')) response.once('data', () => setTimeout(() => outgoing.destroy(), 200));
  });
  backend.on('error', () => outgoing.destroy());
  outgoing.on('close', () => backend.destroy());
  incoming.pipe(backend);
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
context.after(() => { proxy.closeAllConnections(); proxy.close(); });
const origin = `http://127.0.0.1:${proxy.address().port}`;
console.log(JSON.stringify({ root: service.url, proxy: origin + prefix, cases: [...faults].map(name => origin + '/' + name + prefix),
  completed: records.filter(run => run.status === 'completed').length, records: records.length,
  directRequests: vendor.seen.requests.length, gatewayRequests: upstream.seen.requests.length }));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  process.exit(0);
});
