import { spawn, execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import metadata from '../package.json' with { type: 'json' };
import { previousOwnerActive, readDataOwner } from './data-owner.mjs';
import { HOST_PROTOCOL, HOST_PATH, hostProof } from './host-sessions.mjs';

const STARTUP_MS = 15000;
const windowsLaunch = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$serviceCommand = $env:MAGPIE_MODEL_LAB_LAUNCH_COMMAND
$serviceDirectory = $env:MAGPIE_MODEL_LAB_LAUNCH_DIRECTORY
[Environment]::SetEnvironmentVariable('MAGPIE_MODEL_LAB_LAUNCH_COMMAND', $null, 'Process')
[Environment]::SetEnvironmentVariable('MAGPIE_MODEL_LAB_LAUNCH_DIRECTORY', $null, 'Process')
$serviceEnvironment = [string[]] ([Environment]::GetEnvironmentVariables().GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" })
$serviceStartup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16] 0; EnvironmentVariables = $serviceEnvironment }
$serviceResult = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $serviceCommand; CurrentDirectory = $serviceDirectory; ProcessStartupInformation = $serviceStartup }
if ($serviceResult.ReturnValue -ne 0) { throw "Win32_Process.Create: $($serviceResult.ReturnValue)" }
`;
const quoteWindows = value => '"' + String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const validService = value => value && value.protocol === HOST_PROTOCOL && /^[a-f0-9]{64}$/.test(value.signature || '') && Number.isInteger(value.port) && value.port > 0 && value.port < 65536;

function occupied(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(true));
    socket.once('error', error => finish(error.code !== 'ECONNREFUSED'));
    socket.setTimeout(300, () => finish(true));
  });
}

// A listener can exist briefly between bind and publishing its owner marker.
// Ask its management route before declaring an occupied port foreign; a quiet
// TCP handoff remains retryable, while an ordinary HTTP application gets a
// useful error immediately instead of consuming the whole host load budget.
function foreignHttpListener(port) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { req.destroy(); finish(false); }, 350);
    const req = request({ hostname: '127.0.0.1', port, path: HOST_PATH, method: 'GET', agent: false, timeout: 300 }, response => {
      response.resume(); response.once('end', () => finish(response.statusCode !== 403));
    });
    req.once('timeout', () => { req.destroy(); finish(false); });
    req.once('error', () => finish(false)); req.end();
  });
}

async function launch(args, remaining, cwd) {
  if (process.platform === 'win32') {
    // Magpie kills every process in a retiring host's Windows job. CIM starts
    // the shared service outside that job; authenticated sessions own its life.
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await new Promise((resolve, reject) => execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsLaunch], {
      windowsHide: true, timeout: Math.min(7000, remaining),
      env: { ...process.env, MAGPIE_MODEL_LAB_LAUNCH_COMMAND: [process.execPath, ...args].map(quoteWindows).join(' '), MAGPIE_MODEL_LAB_LAUNCH_DIRECTORY: cwd },
    }, error => error ? reject(new Error('模型实验室后台启动失败：' + error.message)) : resolve()));
  } else {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  }
}

function attach(owner, port, signature, timeoutMs, dataDir) {
  const nonce = randomBytes(16).toString('hex');
  const headers = purpose => ({ 'x-model-lab-nonce': nonce, 'x-model-lab-proof': hostProof(owner.token, purpose, nonce) });
  return new Promise((resolve, reject) => {
    let settled = false, stream, buffer = '', releasing;
    let closedResolve;
    const closed = new Promise(resolve => { closedResolve = resolve; });
    const timer = setTimeout(() => fail(new Error('模型实验室正在恢复历史，未在加载期限内就绪；请稍后重试')), timeoutMs);
    const req = request({ hostname: '127.0.0.1', port, path: HOST_PATH, method: 'POST', agent: false, headers: headers('attach') });
    const fail = error => { clearTimeout(timer); req.destroy(); stream?.destroy(); if (!settled) { settled = true; reject(error); } };
    req.once('error', fail);
    req.once('response', response => {
      stream = response;
      if (response.statusCode !== 200) { fail(new Error(`模型实验室宿主连接失败（HTTP ${response.statusCode}）`)); return; }
      response.on('data', bytes => {
        buffer += bytes.toString('utf8');
        if (buffer.length > 16384) { fail(new Error('模型实验室服务身份响应无效')); return; }
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
          let value;
          try { value = JSON.parse(line); } catch { fail(new Error('模型实验室服务身份响应无效')); return; }
          if (value.proof !== hostProof(owner.token, 'service', nonce) || value.protocol !== HOST_PROTOCOL || value.signature !== signature) {
            fail(new Error('模型实验室服务身份不匹配，已拒绝复用')); return;
          }
          if (!value.ready || settled) continue;
          settled = true; clearTimeout(timer);
          resolve({ closed, release() { return releasing ||= (async () => {
            let last = false;
            try {
              last = await new Promise((resolve, reject) => {
                const release = request({ hostname: '127.0.0.1', port, path: HOST_PATH + '/release', method: 'POST', agent: false,
                  headers: headers('release'), timeout: 1000 }, response => {
                  let text = '';
                  response.on('data', bytes => { text += bytes; if (text.length > 4096) release.destroy(); });
                  response.once('end', () => {
                    try { const value = JSON.parse(text); resolve(value.proof === hostProof(owner.token, 'released', nonce) && value.last === true); }
                    catch { resolve(false); }
                  });
                  response.once('error', reject);
                });
                release.once('timeout', () => release.destroy(new Error('宿主断开确认超时')));
                release.once('error', reject); release.end();
              });
            } catch { /* A service already draining may close the acknowledgement. */ }
            finally { req.destroy(); stream.destroy(); }
            if (last) {
              const end = performance.now() + 1400;
              while (performance.now() < end) {
                const current = await readDataOwner(dataDir);
                if (!current || current.token !== owner.token) break;
                await delay(10);
              }
            }
          })(); } });
        }
      });
      response.once('error', fail);
      response.once('close', () => { closedResolve(); if (!settled) fail(new Error('模型实验室服务在启动时关闭')); });
    });
    req.end();
  });
}

export async function connectPluginService(input = {}, options = {}) {
  const port = Number(options?.port ?? 3489);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('服务端口需为 1–65535 的整数');
  const rawConfig = resolve(input.directory || input.worktree || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie'));
  const config = await realpath(rawConfig).catch(error => { if (error.code === 'ENOENT') return rawConfig; throw error; });
  let dataDir = resolve(config, 'magpie-pelican-bench', 'runs');
  dataDir = await realpath(dataDir).catch(error => { if (error.code === 'ENOENT') return dataDir; throw error; });
  const cwd = process.cwd();
  const rawBankSource = options?.bankSource ?? process.env.MAGPIE_PELICAN_BANK_SOURCE ?? '';
  const bankSource = rawBankSource && !/^https?:\/\//i.test(rawBankSource) ? resolve(cwd, rawBankSource) : rawBankSource;
  const gateway = process.env.MAGPIE_ADDR || '127.0.0.1:3425';
  const identity = { version: metadata.version, port, dataDir: process.platform === 'win32' ? dataDir.toLowerCase() : dataDir,
    gateway: new URL(/^https?:\/\//.test(gateway) ? gateway : 'http://' + gateway).href, gatewayKey: process.env.MAGPIE_GATEWAY_KEY || 'magpie',
    bankSource, directVersion: 1, configDir: process.platform === 'win32' ? config.toLowerCase() : config };
  const signature = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const args = [fileURLToPath(new URL('../serve.mjs', import.meta.url)), '--port', String(port), '--data-dir', dataDir, '--gateway', identity.gateway, '--host-signature', signature];
  if (bankSource) args.push('--bank-source', bankSource);
  args.push('--config-dir', config);
  const deadline = performance.now() + STARTUP_MS;
  let nextLaunch = 0, lastError, taken = false, handoffUntil;
  while (performance.now() < deadline) {
    const owner = await readDataOwner(dataDir);
    if (owner?.service !== undefined && (!UUID.test(owner.token || '') || !validService(owner.service))) {
      throw new Error('结果目录的后台身份标记无效；请保留现场并离线核实 .data-owner 后再重试');
    }
    const portOwner = owner?.service?.port === port ? owner : null;
    const otherWriter = owner && !portOwner && await previousOwnerActive(dataDir, owner);
    if (portOwner?.service.signature === signature) {
      try { return await attach(owner, port, signature, deadline - performance.now(), dataDir); }
      catch (error) { lastError = error; }
    }
    taken = await occupied(port);
    if (taken && portOwner?.service.signature !== signature) {
      if (await foreignHttpListener(port)) {
        throw new Error(`端口 ${port} 已被其他程序占用；请释放该端口或在插件选项中统一改用其他端口后重试`);
      }
      // The listener binds before taking the lease and replacing a stale marker.
      // Re-read a conflicting marker briefly. Only attach() can allow reuse.
      if (otherWriter || portOwner) {
        handoffUntil ??= performance.now() + 1000;
        if (performance.now() < handoffUntil) { await delay(80); continue; }
        if (portOwner) throw new Error(`端口 ${port} 已被其他版本或配置的模型实验室占用；请正常关闭旧实例并统一插件版本与选项后重试`);
      }
    }
    if (otherWriter) {
      if (!owner.service) throw new Error('结果目录已有活动写入者；请先正常关闭旧实例后重试');
      throw new Error(`结果目录已由端口 ${owner.service.port} 的模型实验室使用；请让同一配置目录的插件使用相同端口，或正常关闭旧实例后重试`);
    }
    const now = performance.now();
    if (!taken && now >= nextLaunch && now < deadline) {
      await launch(args, Math.ceil(deadline - now), cwd);
      nextLaunch = performance.now() + 1000;
    }
    await delay(80);
  }
  throw new Error(lastError?.message || (taken
    ? `服务端口 ${port} 持续被占用，未能在加载期限内启动；请检查占用程序后重试`
    : '模型实验室后台未能在加载期限内启动；请检查运行环境与数据目录权限后重试'));
}
