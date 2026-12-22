import { parseArgs } from "node:util";
import { startServer } from "./lib/server.mjs";
import { HostSessions } from './lib/host-sessions.mjs';
import { LocalDirectTransport } from './lib/key-accounts.mjs';
import metadata from './package.json' with { type: 'json' };

const { values } = parseArgs({ options: {
  port: { type: "string", default: "3489" }, "data-dir": { type: "string" }, gateway: { type: "string" }, "bank-source": { type: "string" },
  "parent-stdin": { type: "boolean", default: false },
  'host-signature': { type: 'string' },
  'config-dir': { type: 'string' },
} });
if (values['host-signature'] && !/^[a-f0-9]{64}$/.test(values['host-signature'])) throw new Error('宿主服务签名无效');
let closing;
const close = () => closing ||= pending.then(service => service.close()).then(() => process.exit(0), error => { console.error(error.message); process.exit(1); });
const sessions = values['host-signature'] ? new HostSessions({ signature: values['host-signature'], version: metadata.version, port: Number(values.port), onEmpty: close }) : null;
const configDir = values['config-dir'];
const directTransport = configDir ? new LocalDirectTransport({ url: values.gateway || 'http://127.0.0.1:3425', configDir }) : undefined;
const pending = startServer({ port: Number(values.port), dataDir: values["data-dir"], gatewayUrl: values.gateway, bankSource: values["bank-source"],
  gatewayConfigDir: configDir, directTransport,
  ...(sessions ? { hostSessions: sessions, startupTimeoutMs: 1 } : {}) });
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, close);
if (values["parent-stdin"]) { process.stdin.once("end", close); process.stdin.resume(); }
const service = await pending;
const port = await service.ready;
if (port && !sessions) console.log(`Model Lab http://127.0.0.1:${port}/\nResults: ${service.dataDir}`);
