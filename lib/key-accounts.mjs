import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulateClient, simulatedClients } from './client-simulation.mjs';
import { geminiEndpoint } from './gemini.mjs';
import { allowsCredentialTransport } from './credential-url.mjs';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validKey = value => typeof value === 'string' && Boolean(value.trim());
const empty = () => ({ accounts: [], warning: '' });

function defaultConfigDir() {
  const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const modules = dirname(packageDir), plugins = dirname(modules);
  if (basename(modules) === 'node_modules' && basename(plugins) === 'plugins') return dirname(plugins);
  const configHome = process.env.XDG_CONFIG_HOME;
  return join(configHome && isAbsolute(configHome) ? configHome : join(homedir(), '.config'), 'magpie');
}

function localAddress(value, listening = false) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
    if (listening && ['0.0.0.0', '[::]'].includes(url.hostname.toLowerCase())) url.hostname = '127.0.0.1';
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())) return null;
    return `${url.protocol}//loopback:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
  } catch { return null; }
}

export async function readJSON(file, limit, allowEmpty = false, openFile = open) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw Error('Config is not a regular file');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
  const handle = await openFile(file, flags), chunks = []; let size = 0;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || stat.ino === 0n || opened.dev !== stat.dev || opened.ino !== stat.ino) throw Error('Config changed while opening');
    if (opened.size > BigInt(limit)) throw Error('Config too large');
    for (;;) {
      const buffer = Buffer.alloc(Math.min(65536, limit + 1 - size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      size += bytesRead; if (size > limit) throw Error('Config too large');
      chunks.push(buffer.subarray(0, bytesRead));
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    return allowEmpty && !text.trim() ? {} : JSON.parse(text);
  } finally { await handle.close(); }
}

function displayName(value, fallback, secrets) {
  let name = typeof value === 'string' ? value : '';
  for (const secret of secrets) name = name.replaceAll(secret, '[已隐藏凭据]');
  return name.replace(/\b(?:Bearer\s+|sk-)[A-Za-z0-9._-]+/gi, '[已隐藏凭据]').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 256) || fallback;
}

const containsCredential = (text, secrets) => secrets.some(key => text.includes(key)) || /\b(?:Bearer\s+|sk-)[A-Za-z0-9._-]+/i.test(text);
const sensitiveHeaderName = /auth|key|token|secret|cookie|credential|passw|session/i;
function maskedPrefix(key, secrets) {
  const prefix = key.slice(0, Math.max(0, Math.min(8, key.length - 4)));
  return /^[\x21-\x7e]+$/.test(prefix) && !secrets.some(secret => prefix.includes(secret)) ? prefix + '…' : '…';
}
const safeModelID = (value, secrets) => typeof value === 'string' && Boolean(value.trim()) && !/[\x00-\x1f\x7f]/.test(value) && !containsCredential(value, secrets);

async function modelAliases(configDir, secrets) {
  let settings;
  try { settings = await readJSON(join(configDir, 'settings.json'), 8 * 1024 * 1024, true); }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
  if (!object(settings) || settings.modelIDs != null && !object(settings.modelIDs)) throw Error('Invalid model aliases');
  const aliases = new Map();
  for (const [ref, value] of Object.entries(settings.modelIDs || {})) {
    if (!safeModelID(ref, secrets) || !safeModelID(value, secrets)) throw Error('Invalid model alias');
    const slash = ref.indexOf('/'), provider = ref.slice(0, slash), model = ref.slice(slash + 1), own = value.trim();
    if (slash <= 0 || !model || model === own) continue;
    if (!aliases.has(provider)) aliases.set(provider, new Map());
    const previous = aliases.get(provider).get(own);
    if (!previous || model < previous) aliases.get(provider).set(own, model);
  }
  return aliases;
}

async function readAccounts({ url, configDir = defaultConfigDir(), onRedact, redactOnly = false }, onConfig) {
  const address = localAddress(url);
  if (!address || !isAbsolute(configDir)) return empty();
  let descriptor;
  try { descriptor = await readJSON(join(configDir, 'gateway.json'), 65536); }
  catch { return empty(); }
  const servingAddress = typeof descriptor?.addr === 'string' ? descriptor.addr : '';
  if (localAddress(/^https?:\/\//.test(servingAddress) ? servingAddress : 'http://' + servingAddress, true) !== address) return empty();
  try {
    const config = await readJSON(join(configDir, 'providers.json'), 8 * 1024 * 1024);
    if (!object(config) || !Array.isArray(config.providers)) throw Error('Invalid provider config');
    const secrets = [...new Set(config.providers.flatMap(provider => [provider?.key, ...(Array.isArray(provider?.keys) ? provider.keys.map(key => key?.key) : []),
      ...Object.entries(object(provider?.headers) ? provider.headers : {}).filter(([name]) => sensitiveHeaderName.test(name)).map(([, value]) => value)]).filter(validKey))].sort((a, b) => b.length - a.length);
    // The server receives a private redactor, never the credential list or a serializable credential field.
    onRedact?.(value => { for (const secret of secrets) value = value.replaceAll(secret, '[已隐藏凭据]'); return value; });
    if (redactOnly) return empty();
    const aliases = await modelAliases(configDir, secrets), providerIDs = new Map();
    onConfig?.(config, aliases);
    for (const provider of config.providers) if (typeof provider?.id === 'string') providerIDs.set(provider.id, (providerIDs.get(provider.id) || 0) + 1);
    const accounts = [];
    for (const provider of config.providers) {
      if (!object(provider) || typeof provider.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(provider.id) || containsCredential(provider.id, secrets)) continue;
      const records = [{ key: provider.key, name: provider.keyName, primary: true }, ...(Array.isArray(provider.keys) ? provider.keys : []).map(key => ({ ...key, primary: false }))];
      const distinct = new Map();
      for (const record of records) {
        if (!validKey(record.key)) continue;
        const hash = createHash('sha256').update(record.key).digest('hex');
        const previous = distinct.get(hash);
        if (!previous || !previous.primary && previous.off === true && record.off !== true) distinct.set(hash, record);
      }
      const multiple = [...distinct.values()].filter(record => record.off !== true).length > 1;
      const shortIDs = new Map();
      for (const hash of distinct.keys()) shortIDs.set(hash.slice(0, 10), (shortIDs.get(hash.slice(0, 10)) || 0) + 1);
      for (const [hash, record] of distinct) {
        const hint = hash.slice(0, 10), enabled = provider.off !== true && record.off !== true;
        const invalidRules = provider.accountModels != null && !object(provider.accountModels);
        const models = object(provider.accountModels) ? provider.accountModels[hint] : undefined;
        let reason = providerIDs.get(provider.id) > 1 ? '供应商标识冲突，请在 Magpie 检查供应商配置' : shortIDs.get(hint) > 1 ? '宿主 Key 短标识冲突，请在 Magpie 更换冲突 Key' : provider.off === true ? '供应商已停用' : record.off === true ? 'Key 已停用' : '';
        if (invalidRules || models != null && (!Array.isArray(models) || models.some(model => !safeModelID(model, secrets)))) reason ||= '此 Key 的模型限制配置无效，请在 Magpie 修复';
        const allowed = Array.isArray(models) && models.length && !reason ? new Set(models.map(model => model.trim())) : null;
        if (allowed) {
          const originalModels = new Set(allowed);
          for (const [own, model] of aliases.get(provider.id) || []) if (originalModels.has(own)) allowed.add(model);
        }
        accounts.push({ provider: provider.id, id: 'key:' + hash, name: displayName(record.name, record.primary ? '主 Key' : '附加 Key', secrets),
          kind: 'key', primary: record.primary, keyHint: hint, keyPrefix: maskedPrefix(record.key, secrets), enabled, available: reason ? false : null, ...(reason ? { unavailableReason: reason } : {}),
          routingId: multiple ? provider.id + '#' + hint : provider.id,
          modelIds: allowed ? [...allowed].map(model => provider.id + '/' + model) : null });
      }
    }
    return { accounts, warning: '' };
  } catch { return { accounts: [], warning: '本机 API Key 配置暂不可读，请在 Magpie 检查供应商配置后刷新。' }; }
}

export async function readKeyAccounts(options) { return readAccounts(options); }

const directChanged = () => Object.assign(Error('直连配置或账号已变化，未发送，请刷新并重新确认'), { status: 409 });
const directPaths = { chat_completions: ['chat', '/chat/completions'], responses: ['responses', '/responses'], messages: ['anthropic', '/messages'], gemini: ['gemini'] };

function providerHeaders(value) {
  return object(value) ? Object.entries(value).filter(([, item]) => typeof item === 'string')
    .map(([name, item]) => [name.toLowerCase(), item]).sort(([left], [right]) => left.localeCompare(right)) : [];
}

function directEndpoint(value, path, model) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !allowsCredentialTransport(url)) return null;
    if (!path) return geminiEndpoint(url, model);
    const base = url.pathname.replace(/\/+$/, '');
    const root = path === '/messages' ? base.replace(/\/v1$/, '') + '/v1' : base || '/v1';
    url.pathname = base.endsWith(path) ? base : root + path;
    return url.href;
  } catch { return null; }
}

export class LocalDirectTransport {
  #index = new Map();
  #reasons = new Map();
  #models = [];
  constructor({ url, configDir }) { this.url = url; this.configDir = configDir; }

  async #read(onReason = () => {}) {
    if (!localAddress(this.url) || !isAbsolute(this.configDir || '')) throw directChanged();
    let config, aliases;
    const accounts = await readAccounts({ url: this.url, configDir: this.configDir }, (snapshot, names) => { config = snapshot; aliases = names; });
    if (accounts.warning || !accounts.accounts.length) return new Map();
    if (!Array.isArray(config?.providers)) return new Map();
    const index = new Map();
    for (const provider of config.providers) {
      if (!object(provider) || provider.off === true) continue;
      const headers = providerHeaders(provider?.headers);
      const enabled = accounts.accounts.filter(account => account.provider === provider.id && account.enabled === true && account.available !== false);
      const records = [{ key: provider.key }, ...(Array.isArray(provider.keys) ? provider.keys.filter(record => object(record) && record.off !== true) : [])];
      const keys = new Map(records.filter(record => validKey(record.key))
        .map(record => ['key:' + createHash('sha256').update(record.key).digest('hex'), record]));
      const modelNames = new Map([...(aliases.get(provider.id) || [])].map(([own, model]) => [model, own]));
      for (const model of this.#models) {
        const localModel = model.id.slice(provider.id.length + 1);
        const ownModel = modelNames.get(localModel) || localModel;
        if (model.provider !== provider.id || !model.id.startsWith(provider.id + '/') || !safeModelID(ownModel, [...keys.values()].map(record => record.key))) continue;
        const apis = Object.fromEntries(Object.entries(directPaths).flatMap(([api, [field, path]]) => {
          const endpoint = directEndpoint(provider[field], path, ownModel);
          return endpoint ? [[api, endpoint]] : [];
        }));
        if (!Object.keys(apis).length) { onReason(model.id, 'endpoint'); continue; }
        // Magpie's per-Key picks guide automatic selection, not which models a
        // local endpoint can be tested with. Keep every enabled Key for pinning.
        const candidates = enabled.filter(account => keys.has(account.id)).map(account => {
          const record = keys.get(account.id);
          const authHeader = provider.authHeader || '';
          const outsideModelList = !!account.modelIds && !account.modelIds.includes(model.id);
          const bindingFields = [1, model.id, account.id, Object.entries(apis).sort(), headers];
          if (apis.messages) bindingFields.push(authHeader || 'both');
          if (ownModel !== localModel) bindingFields.push(['model', ownModel]);
          // Invalidate queued requests when selection changes, preserving old
          // bindings for Keys that already matched the model in 1.1.4.
          if (outsideModelList) bindingFields.push(['outsideModelList', true]);
          return { accountId: account.id, key: record.key, ownModel, apis, headers, authHeader, outsideModelList,
            binding: createHash('sha256').update(JSON.stringify(bindingFields)).digest('hex') };
        });
        index.set(model.id, candidates);
      }
    }
    return index;
  }

  async refresh(models) {
    this.#models = models;
    const reasons = new Map(); let index;
    try { index = await this.#read((id, reason) => reasons.set(id, reason)); } catch { index = new Map(); }
    this.#reasons = reasons;
    this.#index = new Map([...index].map(([id, candidates]) => [id, candidates.map(({ key, ...candidate }) => candidate)]));
  }

  #select(index, modelId, account) {
    const candidates = index.get(modelId) || [];
    if (account?.mode === 'pinned') return candidates.find(candidate => candidate.accountId === account.id);
    return candidates.find(candidate => !candidate.outsideModelList) ?? candidates[0];
  }

  capabilities(modelId, account) {
    const candidate = this.#select(this.#index, modelId, account);
    if (!candidate) return null;
    const apis = Object.keys(candidate.apis);
    return { verified: true, gateway: account?.mode !== 'pinned' || !candidate.outsideModelList,
      ...(candidate.outsideModelList ? { outsideModelList: true } : {}),
      apis, clients: simulatedClients(apis), binding: candidate.binding, accountId: candidate.accountId };
  }

  reason(modelId, account) {
    const candidates = this.#index.get(modelId);
    return this.#reasons.get(modelId) || this.#reasons.get('') || (candidates ? 'account' : 'unverified');
  }

  async prepare({ modelId, account, api, client, body, signal, binding, session, headers: sdkHeaders = {} }) {
    let index;
    try { index = await this.#read(); } catch { throw directChanged(); }
    const candidate = this.#select(index, modelId, account);
    if (!candidate || client !== 'standard' && !simulatedClients([api]).includes(client) || !candidate.apis[api] || candidate.binding !== binding) throw directChanged();
    let headers;
    try {
      headers = new Headers({ 'content-type': 'application/json',
        ...Object.fromEntries(Object.entries(sdkHeaders).filter(([name]) => ['accept', 'anthropic-beta', 'openai-beta'].includes(name.toLowerCase()))) });
      if (api === 'messages') {
        headers.set('anthropic-version', '2023-06-01');
        const nativeAnthropic = new URL(candidate.apis[api]).hostname.endsWith('anthropic.com');
        if (nativeAnthropic || candidate.authHeader !== 'bearer') headers.set('x-api-key', candidate.key);
        if (!nativeAnthropic && candidate.authHeader !== 'x-api-key') headers.set('authorization', 'Bearer ' + candidate.key);
      } else if (api === 'gemini') headers.set('x-goog-api-key', candidate.key);
      else headers.set('authorization', 'Bearer ' + candidate.key);
      for (const [name, value] of candidate.headers) headers.set(name, value);
    } catch { throw Object.assign(Error('直连请求头配置无效，未发送，请检查供应商请求头'), { status: 400 }); }
    const payload = api === 'gemini' ? body : { ...body, model: candidate.ownModel };
    const request = simulateClient({ url: candidate.apis[api], headers, body: payload }, { api, client, session });
    const serialized = JSON.stringify(request.body);
    signal?.throwIfAborted();
    return () => fetch(request.url, { method: 'POST', headers: request.headers, body: serialized, signal, redirect: 'error' });
  }

  async send(request) { return (await this.prepare(request))(); }
}
