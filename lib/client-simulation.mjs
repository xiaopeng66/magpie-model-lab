import { randomBytes, randomUUID } from 'node:crypto';

const deviceId = randomBytes(32).toString('hex');
const claudeBeta = 'claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24';
export const simulatedClients = apis => [apis.includes('responses') && 'codex', apis.includes('messages') && 'claude', apis.includes('gemini') && 'antigravity'].filter(Boolean);

export function simulateClient({ url, headers, body }, { api, client, session = randomUUID() }) {
  if (client === 'standard') return { url, headers, body };
  if (!simulatedClients([api]).includes(client)) throw Object.assign(Error('客户端模拟与请求接口不匹配，未发送'), { status: 409 });
  const output = new Headers(headers);
  if (client === 'antigravity') {
    const agent = 'google-genai-sdk/1.79.1 gl-go/go1.28-20261102-RC01 cl/1012564305 +298f53e483 X:fieldtrack,boringcrypto,nogolistexportnewformat';
    output.set('user-agent', agent);
    output.set('x-goog-api-client', agent);
    const identity = '<identity>\nYou are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.\n</identity>';
    const parts = Array.isArray(body.systemInstruction?.parts) ? body.systemInstruction.parts : [];
    return { url, headers: output, body: { ...body, systemInstruction: { role: 'user', parts: [{ text: identity }, ...parts] } } };
  }
  if (client === 'codex') {
    output.set('user-agent', 'Codex Desktop/0.169.0-alpha.11.1 (Windows 10.0.26220; x86_64) unknown (Codex Desktop; 26.1111.21308)');
    output.set('originator', 'Codex Desktop');
    output.set('x-codex-turn-metadata', JSON.stringify({ turn_id: randomUUID(), sandbox: 'none' }));
    for (const name of ['x-client-request-id', 'session-id', 'thread-id']) output.set(name, session);
    output.set('x-codex-beta-features', 'remote_compaction_v2');
    return { url, headers: output, body: { ...body,
      instructions: ['You are Codex, a coding agent based on GPT-5.', body.instructions].filter(Boolean).join('\n\n'),
      store: false,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: session,
    } };
  }
  const features = { 'user-agent': 'claude-cli/2.1.325 (external, cli)', 'x-claude-code-session-id': session,
    'x-stainless-arch': 'x64', 'x-stainless-lang': 'js', 'x-stainless-os': 'Windows', 'x-stainless-package-version': '0.128.0',
    'x-stainless-retry-count': '0', 'x-stainless-runtime': 'node', 'x-stainless-runtime-version': 'v26.12.1', 'x-stainless-timeout': '900',
    'anthropic-dangerous-direct-browser-access': 'true', 'x-app': 'cli' };
  for (const [name, value] of Object.entries(features)) output.set(name, value);
  output.set('anthropic-beta', [...new Set([...(output.get('anthropic-beta') || '').split(','), ...claudeBeta.split(',')].map(value => value.trim()).filter(Boolean))].join(','));
  const endpoint = new URL(url); endpoint.searchParams.set('beta', 'true');
  const system = Array.isArray(body.system) ? body.system : typeof body.system === 'string' ? [{ type: 'text', text: body.system }] : [];
  return { url: endpoint.href, headers: output, body: { ...body,
    system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }, ...system],
    metadata: { ...body.metadata, user_id: JSON.stringify({ device_id: deviceId, account_uuid: '', session_id: session }) } } };
}
