import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { startTestServer, fakeGateway, temporary, waitFor, writePlanBaseline } from './helpers.mjs';
import { configDigest } from '../lib/config-transfer.mjs';
const auth=async service=>{'use strict';const html=await(await fetch(service.url)).text();return {'x-pelican-token':html.match(/name="pelican-token" content="([^"]+)"/)[1],'content-type':'application/json'};};

test('configuration preview rejects a missing document as a client error', async t => {
  const dir = await temporary(t), upstream = await fakeGateway(t);
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  const headers = await auth(service);
  const response = await fetch(service.url + 'api/config/import/preview', { method: 'POST', headers, body: '{}' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: '配置含未知字段或无效对象' });
  assert.equal(upstream.seen.requests.length, 0);
});

test('an imported schedule with repeated times and days remains editable and removable within the HTTP budgets', async context => {
  let service;
  context.after(() => service?.close());
  const dir = await temporary(context), upstream = await fakeGateway(context);
  service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url });
  const headers = await auth(service);
  const call = async (path, input, expected = 200) => {
    const response = await fetch(service.url + 'api/' + path, { headers, ...(input ? { method: 'POST', body: JSON.stringify(input) } : {}) });
    const data = await response.json();
    assert.equal(response.status, expected, `${path}: ${response.status} ${data.error ?? ''}`);
    return data;
  };
  const { favorite } = await call('favorites/save', { modelId: 'fixture/one' });
  const original = { favoriteIds: [favorite.id], kinds: ['pelican'], times: ['00:00'], days: [1], timeZone: 'UTC', enabled: false };
  const { plan } = await call('schedules/save', original);
  const { plan: other } = await call('schedules/save', { ...original, kinds: ['candy'] });
  const document = await call('config/export', {}), [entry] = document.payload.plans;
  const choices = { plans: { [entry.sourceRef]: 'overwrite' } };
  for (const field of ['times', 'days']) {
    const invalid = structuredClone(document);
    invalid.payload.plans[0][field].push({ toString: null });
    invalid.digest = configDigest(invalid.payload);
    await call('config/import/preview', { document: invalid, choices }, 400);
  }
  entry.times = Array(35000).fill('00:00');
  entry.days = Array(35000).fill(1);
  document.digest = configDigest(document.payload);
  const preview = await call('config/import/preview', { document, choices });
  await call('config/import/apply', { token: preview.token, confirm: true });
  const [imported] = (await call('favorites')).plans, expectedPlan = writePlanBaseline(imported);
  assert.equal(imported.revision, plan.revision);
  const { plan: enabled } = await call('schedules/save', { id: plan.id, expectedPlan, enabled: true });
  assert.deepEqual(imported.times, original.times);
  assert.deepEqual(imported.days, original.days);
  await call('schedules/remove', { id: plan.id, expectedPlan }, 409);
  await call('schedules/remove', { id: plan.id, expectedPlan: writePlanBaseline(enabled) });
  assert.deepEqual((await call('favorites')).plans.map(writePlanBaseline), [writePlanBaseline(other)]);
  assert.equal(upstream.seen.requests.length, 0);
});

test('bootstrap disables configuration migration when protection storage needs recovery', async t => {
  const dir = await temporary(t), upstream = await fakeGateway(t), path = join(dir, '.annotations', 'state.json');
  await mkdir(join(dir, '.annotations')); await writeFile(path, 'unreadable protection index');
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close());
  const headers = await auth(service), boot = await (await fetch(service.url + 'api/bootstrap', { headers })).json();
  assert.equal(boot.configAvailable, false); assert.equal(boot.cleanupPaused, true); assert.ok(boot.annotationsError);
  assert.equal((await fetch(service.url + 'api/config/export', { method: 'POST', headers, body: '{}' })).status, 503);
  assert.equal(await readFile(path, 'utf8'), 'unreadable protection index'); assert.equal(upstream.seen.requests.length, 0);
});

test('authenticated configuration routes accept 2 MiB previews while ordinary APIs remain 64 KiB',async t=>{
  const dir=await temporary(t),upstream=await fakeGateway(t),service=await startTestServer({port:0,dataDir:dir,gatewayUrl:upstream.url});t.after(()=>service.close());const headers=await auth(service);
  const post=(path,body,authHeaders=headers)=>fetch(service.url+'api/'+path,{method:'POST',headers:authHeaders,body:JSON.stringify(body)});
  assert.equal((await post('config/export',{},{})).status,403);
  const response=await post('config/export',{shareMode:true});assert.equal(response.status,200);const document=await response.json();
  assert.equal(document.schema,'model-lab-config-v1');
  for(let i=0;i<12;i++)document.payload.settings.presets.push({id:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`,kind:'pelican',name:'preset '+i,parameters:{...document.payload.settings.manual.pelican,prompt:'x'.repeat(8000)},createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
  document.digest=configDigest(document.payload);
  const preview=await post('config/import/preview',{document});assert.equal(preview.status,200);const result=await preview.json();assert.ok(result.token);
  assert.equal((await post('config/import/apply',{token:result.token,confirm:true})).status,200);
  assert.equal((await post('config/export',{extra:'x'.repeat(65536)})).status,413);
  assert.equal((await post('config/import/preview',{document,extra:'x'.repeat(3*1024*1024)})).status,413);
  assert.equal(upstream.seen.requests.length,0);
});

test('near-limit config files retain bounded space for account rebinding and conflict choices', async t => {
  const dir = await temporary(t), upstream = await fakeGateway(t), service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url }); t.after(() => service.close()); const headers = await auth(service);
  const post = (path, body) => fetch(service.url + 'api/' + path, { method: 'POST', headers, body: JSON.stringify(body) });
  await post('favorites/save', { modelId: 'fixture/one' }); const document = await (await post('config/export', {})).json(), base = document.payload.favorites[0];
  document.payload.favorites = Array.from({ length: 500 }, (_, i) => ({ ...structuredClone(base), sourceRef: 'target-' + (i + 1), account: { mode: 'rebind' }, fingerprintAccount: { mode: 'rebind' } }));
  for (const favorite of document.payload.favorites) favorite.parameters.prompt = '';
  const room = Math.floor((2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(document, null, 2)) - 2048) / 500);
  for (const favorite of document.payload.favorites) favorite.parameters.prompt = 'x'.repeat(room);
  document.digest = configDigest(document.payload);
  const choices = { targets: Object.fromEntries(document.payload.favorites.map(f => [f.sourceRef, 'skip'])) }, bindings = Object.fromEntries(document.payload.favorites.map(f => [f.sourceRef, { account: { mode: 'pinned', id: 'a'.repeat(256) }, fingerprintAccount: { mode: 'pinned', id: 'b'.repeat(256) } }]));
  const input = { document, choices, bindings }; assert.ok(Buffer.byteLength(JSON.stringify(document, null, 2)) < 2 * 1024 * 1024); assert.ok(Buffer.byteLength(JSON.stringify(input)) > 2 * 1024 * 1024);
  const response = await post('config/import/preview', input); assert.equal(response.status, 200); assert.ok((await response.json()).token); assert.equal(upstream.seen.requests.length, 0);
});

test('an open save operation excludes config apply and other saves until it is cancelled', async t => {
  let finishSave;
  const dir = await temporary(t), upstream = await fakeGateway(t), service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url, saveExport: () => new Promise(resolve => { finishSave = resolve; }) }); t.after(() => service.close());
  const headers = await auth(service), post = (path, body) => fetch(service.url + 'api/' + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const document = await (await post('config/export', {})).json(), preview = await (await post('config/import/preview', { document })).json();
  const saving = post('config/save', {}); await waitFor(() => finishSave);
  for (const [path, value] of [['config/import/apply', { token: preview.token, confirm: true }], ['config/save', {}]]) assert.equal((await post(path, value)).status, 409);
  finishSave({ cancelled: true }); assert.equal((await (await saving).json()).cancelled, true);
  assert.equal((await post('config/import/apply', { token: preview.token, confirm: true })).status, 200); assert.equal(upstream.seen.requests.length, 0);
});

test('invalid startup journal preserves history and blocks configuration, cleanup and generation',async t=>{
  const dir=await temporary(t),upstream=await fakeGateway(t);
  await mkdir(join(dir,'.imports'));const path=join(dir,'.imports','journal.json');await writeFile(path,'{"schema":"unknown"}');
  const service=await startTestServer({port:0,dataDir:dir,gatewayUrl:upstream.url});t.after(()=>service.close());const headers=await auth(service);
  const boot=await(await fetch(service.url+'api/bootstrap',{headers})).json();assert.ok(boot.recovery.configError);assert.equal(boot.cleanupPaused,true);
  assert.equal((await fetch(service.url+'api/config/cleanup/retry',{method:'POST',headers,body:'{}'})).status,503);
  for(const [route,body]of [['runs',{kind:'candy',models:[{id:'fixture/one'}]}],['runs/cleanup',{mode:'all'}],['settings/save',{expectedRevision:0,patch:{progressNotice:{enabled:false}}}],['favorites/save',{modelId:'fixture/one'}]])assert.equal((await fetch(service.url+'api/'+route,{method:'POST',headers,body:JSON.stringify(body)})).status,503);
  assert.equal(await readFile(path,'utf8'),'{"schema":"unknown"}');assert.equal(upstream.seen.requests.length,0);
});

test('bootstrap reflects the latest cleanup result after startup, import and retry without pausing generation', async context => {
  const dir = await temporary(context), upstream = await fakeGateway(context), imports = join(dir, '.imports');
  await mkdir(imports); await writeFile(join(imports, `${randomUUID()}-favorites-old.json`), '{}');
  let locked = true;
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url, bankSource: dir,
    configTransferIO: { removeImportArtifact: async path => { if (locked) throw Error('locked synthetic path'); await unlink(path); } } });
  context.after(() => service.close());
  const headers = await auth(service), post = (path, body = {}) => fetch(service.url + 'api/config/' + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const boot = async () => (await fetch(service.url + 'api/bootstrap', { headers })).json();
  const apply = async () => {
    const document = await (await post('export')).json(), preview = await (await post('import/preview', { document })).json();
    const response = await post('import/apply', { token: preview.token, confirm: true });
    assert.equal(response.status, 200); return response.json();
  };
  const initial = await boot();
  assert.ok(initial.configCleanupWarning); assert.doesNotMatch(initial.configCleanupWarning, /synthetic/);
  assert.equal(initial.configAvailable, true); assert.equal(initial.cleanupPaused, false); assert.equal(initial.recovery.configError, '');
  assert.equal((await post('cleanup/retry', { extra: 1 })).status, 400);
  locked = false;
  assert.equal((await apply()).applied, true);
  assert.equal((await boot()).configCleanupWarning, ''); assert.deepEqual(await readdir(imports), []);
  locked = true;
  const result = await apply(); assert.equal(result.applied, true); assert.ok(result.cleanupWarning);
  assert.equal((await boot()).configCleanupWarning, result.cleanupWarning);
  assert.equal((await (await post('cleanup/retry')).json()).cleanupWarning, result.cleanupWarning);
  locked = false;
  assert.deepEqual(await (await post('cleanup/retry')).json(), { cleanupWarning: '' });
  assert.equal((await boot()).configCleanupWarning, ''); assert.deepEqual(await readdir(imports), []);
  assert.equal(upstream.seen.requests.length, 0);
});
