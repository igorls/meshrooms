import { isIP } from 'node:net';
import {
  PROXY_CERT_HEADER,
  PROXY_SIGNATURE_HEADER,
  PROXY_TIMESTAMP_HEADER,
  type OrgTrustVerifier,
} from './meshguard-org';

export type TrustedProxyRule =
  | { family: 4; network: number; mask: number; prefix: number; raw: string }
  | { family: 6; network: bigint; mask: bigint; prefix: number; raw: string };

export type OrgProxyRequestContext = {
  verifier: OrgTrustVerifier;
  method: string;
  path: string;
  nowMs?: number;
};

const IPV4_MAPPED_PREFIX = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const IPV6_ALL_ONES = (1n << 128n) - 1n;

function stripZone(address: string): string {
  const index = address.indexOf('%');
  return index >= 0 ? address.slice(0, index) : address;
}

function parseIpv4(address: string): number | undefined {
  if (isIP(address) !== 4) return undefined;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return undefined;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function parseIpv6(address: string): bigint | undefined {
  const plain = stripZone(address);
  if (isIP(plain) !== 6) return undefined;
  const [headText, tailText] = plain.includes('::') ? plain.split('::') : [plain, undefined];
  const expandSide = (text?: string): number[] | undefined => {
    if (!text) return [];
    const groups: number[] = [];
    for (const part of text.split(':')) {
      if (part.includes('.')) {
        const ipv4 = parseIpv4(part);
        if (ipv4 === undefined) return undefined;
        groups.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        const value = parseInt(part, 16);
        if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined;
        groups.push(value);
      }
    }
    return groups;
  };
  const head = expandSide(headText);
  const tail = expandSide(tailText);
  if (!head || !tail) return undefined;
  const missing = tailText === undefined ? 0 : 8 - head.length - tail.length;
  if (missing < 0 || (tailText === undefined && head.length !== 8)) return undefined;
  const full = [...head, ...Array<number>(missing).fill(0), ...tail];
  let result = 0n;
  for (const group of full) result = (result << 16n) | BigInt(group);
  return result;
}

function ipv4Mask(prefix: number): number {
  return prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
}

function ipv6Mask(prefix: number): bigint {
  return prefix === 0 ? 0n : ((IPV6_ALL_ONES << BigInt(128 - prefix)) & IPV6_ALL_ONES);
}

/** Parses one IP address or CIDR entry for `MESHROOMS_TRUSTED_PROXIES`. Rejects catch-all `/0` ranges. */
export function parseTrustedProxy(raw: string): TrustedProxyRule {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('MESHROOMS_TRUSTED_PROXIES entries must not be empty.');
  const slash = trimmed.indexOf('/');
  if (slash !== -1 && trimmed.indexOf('/', slash + 1) !== -1) {
    throw new Error(`Invalid MESHROOMS_TRUSTED_PROXIES entry "${trimmed}": expected an IP address or CIDR.`);
  }
  const addr = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const prefixText = slash === -1 ? undefined : trimmed.slice(slash + 1);
  const family = isIP(addr);
  if (family === 4) {
    const ip = parseIpv4(addr);
    const prefix = prefixText === undefined ? 32 : (/^\d+$/.test(prefixText) ? Number(prefixText) : NaN);
    if (ip === undefined || !Number.isInteger(prefix) || prefix < 1 || prefix > 32) {
      throw new Error(`Invalid MESHROOMS_TRUSTED_PROXIES entry "${trimmed}": use an IPv4 address or CIDR with prefix /1 to /32 (catch-all /0 is refused).`);
    }
    const mask = ipv4Mask(prefix);
    return { family: 4, network: (ip & mask) >>> 0, mask, prefix, raw: trimmed };
  }
  if (family === 6) {
    const ip = parseIpv6(addr);
    const prefix = prefixText === undefined ? 128 : (/^\d+$/.test(prefixText) ? Number(prefixText) : NaN);
    if (ip === undefined || !Number.isInteger(prefix) || prefix < 1 || prefix > 128) {
      throw new Error(`Invalid MESHROOMS_TRUSTED_PROXIES entry "${trimmed}": use an IPv6 address or CIDR with prefix /1 to /128 (catch-all /0 is refused).`);
    }
    const mask = ipv6Mask(prefix);
    return { family: 6, network: ip & mask, mask, prefix, raw: trimmed };
  }
  throw new Error(`Invalid MESHROOMS_TRUSTED_PROXIES entry "${trimmed}": expected a valid IPv4/IPv6 address or CIDR.`);
}

/** Parses `MESHROOMS_TRUSTED_PROXIES` (comma-separated IP addresses or CIDRs). */
export function parseTrustedProxies(raw: string | undefined): TrustedProxyRule[] {
  if (!raw?.trim()) return [];
  return raw.split(',').map(part => part.trim()).filter(Boolean).map(parseTrustedProxy);
}

/** Loopback peer ranges trusted when `MESHROOMS_TRUST_LOOPBACK_PROXY=1`. */
export const LOOPBACK_PROXIES: readonly TrustedProxyRule[] = [
  parseTrustedProxy('127.0.0.0/8'),
  parseTrustedProxy('::1/128'),
];

/** Whether `host` is a loopback address (`localhost`, `127.0.0.0/8`, `::1`, or `::ffff:127.0.0.0/104`). */
export function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  if (trimmed === 'localhost') return true;
  return matchesTrustedProxy(trimmed, LOOPBACK_PROXIES);
}

/** Validates `MESHROOMS_BROWSER_HOST` (default `127.0.0.1`). Accepts `localhost` or any IPv4/IPv6 literal. */
export function parseBindHost(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return '127.0.0.1';
  if (trimmed.toLowerCase() === 'localhost') return 'localhost';
  if (isIP(trimmed) !== 0) return trimmed;
  throw new Error(`MESHROOMS_BROWSER_HOST must be an IP address (e.g. 127.0.0.1, 0.0.0.0, ::1, ::) or "localhost" (got "${trimmed}").`);
}

/** Whether TCP peer `address` matches any rule in `rules` (normalizing IPv4-mapped IPv6 addresses). */
export function matchesTrustedProxy(address: string, rules: readonly TrustedProxyRule[]): boolean {
  if (!rules.length) return false;
  const plain = stripZone(address.trim());
  const mapped = IPV4_MAPPED_PREFIX.exec(plain);
  const ipv4 = mapped ? parseIpv4(mapped[1]) : parseIpv4(plain);
  const ipv6 = isIP(plain) === 6 ? parseIpv6(plain) : undefined;
  for (const rule of rules) {
    if (rule.family === 4 && ipv4 !== undefined && ((ipv4 & rule.mask) >>> 0) === rule.network) return true;
    if (rule.family === 6 && ipv6 !== undefined && (ipv6 & rule.mask) === rule.network) return true;
  }
  return false;
}

/** Whether the request carries any MeshGuard cryptographic proxy proof header. */
export function hasMeshguardProxyHeaders(headers: Headers): boolean {
  return headers.has(PROXY_CERT_HEADER)
    || headers.has(PROXY_TIMESTAMP_HEADER)
    || headers.has(PROXY_SIGNATURE_HEADER);
}

/**
 * Extracts candidate client IPs asserted by a reverse proxy for cryptographic verification:
 * `X-Real-IP` first (if a valid single IP), followed by the rightmost `X-Forwarded-For` hop
 * (if a valid IP) so a proxy that appends to XFF without stripping a client-injected X-Real-IP
 * still succeeds only for the exact IP its node key signed.
 */
function candidateForwardedIps(headers: Headers): string[] {
  const candidates: string[] = [];
  const realIp = headers.get('x-real-ip')?.trim();
  if (realIp && isIP(realIp) !== 0) candidates.push(realIp);
  const xff = headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map(part => part.trim()).filter(Boolean);
    const rightmost = hops.at(-1);
    if (rightmost && isIP(rightmost) !== 0 && !candidates.includes(rightmost)) {
      candidates.push(rightmost);
    }
  }
  return candidates;
}

/**
 * Verifies MeshGuard org-cert reverse-proxy proof headers and returns the signed client IP,
 * or `undefined` when missing, malformed, expired, revoked, untrusted, or mis-signed (fail closed).
 */
export function resolveOrgProxyClientAddress(
  headers: Headers,
  orgProxy: OrgProxyRequestContext,
): string | undefined {
  const candidates = candidateForwardedIps(headers);
  if (!candidates.length) return undefined;
  const verdict = orgProxy.verifier.verifyProxyRequest({
    headers,
    method: orgProxy.method,
    path: orgProxy.path,
    candidateIps: candidates,
    nowMs: orgProxy.nowMs,
  });
  return verdict.ok ? verdict.ip : undefined;
}

/**
 * Resolves the effective client address for rate limiting and admission caps.
 *
 * Trust evaluation order:
 * 1. When `orgProxy` is configured and MeshGuard proxy proof headers are present, verify the
 *    org-certified proxy signature over `(method, path, forwardedIp, timestamp)` within ±60s.
 *    If valid, return the signed client IP; if invalid (expired, revoked, untrusted org, stale
 *    timestamp, tampered IP/method/path, or bad signature), fail closed immediately to `remoteAddress`.
 * 2. Otherwise, consult forwarding headers ONLY when the TCP peer (`remoteAddress`) matches `trustedProxies`:
 *    - `X-Real-IP`: single IP address overwritten by the reverse proxy (takes precedence for Nginx compatibility).
 *    - `X-Forwarded-For`: walked right-to-left, skipping trusted intermediate proxies until the first untrusted IP.
 *      If any encountered hop is not a valid IP, falls back to `remoteAddress` (fail closed).
 */
export function resolveClientAddress(
  remoteAddress: string,
  headers: Headers,
  trustedProxies: readonly TrustedProxyRule[],
  orgProxy?: OrgProxyRequestContext,
): string {
  if (orgProxy && hasMeshguardProxyHeaders(headers)) {
    return resolveOrgProxyClientAddress(headers, orgProxy) ?? remoteAddress;
  }
  if (!trustedProxies.length || !matchesTrustedProxy(remoteAddress, trustedProxies)) {
    return remoteAddress;
  }
  const realIp = headers.get('x-real-ip')?.trim();
  if (realIp && isIP(realIp) !== 0) {
    return realIp;
  }
  const xff = headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map(part => part.trim()).filter(Boolean);
    if (hops.length > 0) {
      for (let i = hops.length - 1; i >= 0; i--) {
        const hop = hops[i];
        if (isIP(hop) === 0) return remoteAddress;
        if (!matchesTrustedProxy(hop, trustedProxies)) return hop;
      }
      return hops[0];
    }
  }
  return remoteAddress;
}
