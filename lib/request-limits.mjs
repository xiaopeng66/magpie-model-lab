const KIB = 1024;
export const KEEPALIVE_BYTES = 64 * KIB;
const RETEST_BYTES = 256 * KIB;
const operationBytes = JSON.stringify({ operationId: '0'.repeat(36) }).length - 1;
const limits = new Map([
  ['api/settings/save', 1024 * KIB],
  ['api/favorites/save', 128 * KIB],
  ['api/favorites/manage', 2048 * KIB],
  ['api/schedules/save', 256 * KIB],
  ['api/retests/preview', RETEST_BYTES - operationBytes],
  ['api/retests', RETEST_BYTES],
]);

export const requestBodyLimit = path => limits.get(path.split('?', 1)[0]);

export function assertBodySize(size, limit) {
  if (size <= limit) return;
  const units = limit % (1024 * KIB) === 0 ? `${limit / (1024 * KIB)} MiB` : limit % KIB === 0 ? `${limit / KIB} KiB` : `${limit.toLocaleString('en-US')} 字节`;
  const message = limit === 65792 ? `计划请求体超过 ${units}` : limit === RETEST_BYTES - operationBytes ? '复测选择连同操作号超过 256 KiB，请减少所选记录或从单条详情复测' : `请求体超过 ${units}`;
  throw Object.assign(new Error(message), { status: 413 });
}

export function checkRequestBody(path, body) {
  const limit = requestBodyLimit(path);
  if (limit && typeof body === 'string') assertBodySize(new TextEncoder().encode(body).byteLength, limit);
}
