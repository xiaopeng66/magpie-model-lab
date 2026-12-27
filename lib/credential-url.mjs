import { isIP } from 'node:net';

function hostnameWithoutBrackets(value) {
  return String(value || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
}

export function isLoopbackHostname(value) {
  const hostname = hostnameWithoutBrackets(value);
  if (hostname === 'localhost' || hostname === '::1') return true;
  if (isIP(hostname) !== 4) return false;
  const octets = hostname.split('.').map(Number);
  return octets.length === 4 && octets[0] === 127 && octets.every(octet => Number.isInteger(octet) && octet >= 0 && octet <= 255);
}

export function allowsCredentialTransport(url) {
  return url.protocol === 'https:' || url.protocol === 'http:' && isLoopbackHostname(url.hostname);
}

export function credentialTransportMessage(label) {
  return label + '携带凭据时，远程地址必须使用 HTTPS；HTTP 仅允许回环地址';
}
