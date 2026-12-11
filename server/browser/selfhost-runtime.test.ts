import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CURRENT_AGENT_VERSION } from './agent-version';
import { browserConfig } from './config';
import { browserHandler } from './http';
import { BrowserLobby } from './lobby';
import { parseReleaseEnvRevision, resolveRevision, SERVER_VERSION } from './revision';
import {
  isLoopbackHost,
  LOOPBACK_PROXIES,
  matchesTrustedProxy,
  parseBindHost,
  parseTrustedProxies,
  parseTrustedProxy,
  resolveClientAddress,
} from './trusted-proxy';
import { testOrigin as origin } from './test-client';

const REPO_ROOT = resolve(import.meta.dir, '../..');

test('#458: MESHROOMS_BROWSER_HOST defaults to 127.0.0.1 and validates IP literals or localhost', () => {
  expect(parseBindHost(undefined)).toBe('127.0.0.1');
  expect(parseBindHost('')).toBe('127.0.0.1');
  expect(parseBindHost('  ')).toBe('127.0.0.1');
  expect(parseBindHost('0.0.0.0')).toBe('0.0.0.0');
  expect(parseBindHost('192.0.2.5')).toBe('192.0.2.5');
  expect(parseBindHost('::1')).toBe('::1');
  expect(parseBindHost('::')).toBe('::');
  expect(parseBindHost('2001:db8::42')).toBe('2001:db8::42');
  expect(parseBindHost('LocalHost')).toBe('localhost');

  expect(isLoopbackHost('127.0.0.1')).toBe(true);
  expect(isLoopbackHost('127.0.0.99')).toBe(true);
  expect(isLoopbackHost('::1')).toBe(true);
  expect(isLoopbackHost('::ffff:127.0.0.1')).toBe(true);
  expect(isLoopbackHost('localhost')).toBe(true);
  expect(isLoopbackHost('0.0.0.0')).toBe(false);
  expect(isLoopbackHost('::')).toBe(false);
  expect(isLoopbackHost('192.0.2.2')).toBe(false);
  for (const bad of ['http://127.0.0.1', '127.0.0.1:4320', 'example.com', '[::1]', '0.0.0.0/0']) {
    expect(() => parseBindHost(bad)).toThrow('MESHROOMS_BROWSER_HOST');
  }
});

test('#458 & #459: browserConfig enforces safe combinations of bind host, HTTPS origin, and proxy trust', () => {
  expect(browserConfig({}).host).toBe('127.0.0.1');
  expect(browserConfig({ MESHROOMS_BROWSER_HOST: '::1' }).host).toBe('::1');

  // Non-loopback bind cannot be paired with MESHROOMS_TRUST_LOOPBACK_PROXY=1.
  expect(() => browserConfig({
    MESHROOMS_BROWSER_HOST: '0.0.0.0',
    MESHROOMS_TRUST_LOOPBACK_PROXY: '1',
  })).toThrow('MESHROOMS_TRUST_LOOPBACK_PROXY=1 cannot be combined with a non-loopback MESHROOMS_BROWSER_HOST');

  // Non-loopback bind with HTTPS requires explicit MESHROOMS_TRUSTED_PROXIES.
  expect(() => browserConfig({
    MESHROOMS_BROWSER_HOST: '0.0.0.0',
    MESHROOMS_BROWSER_ORIGIN: 'https://rooms.example',
  })).toThrow('MESHROOMS_TRUSTED_PROXIES');

  // Non-loopback bind with HTTPS and explicit MESHROOMS_TRUSTED_PROXIES succeeds and uses the proxied apiLimit default.
  const containerized = browserConfig({
    MESHROOMS_BROWSER_HOST: '0.0.0.0',
    MESHROOMS_BROWSER_ORIGIN: 'https://rooms.example',
    MESHROOMS_TRUSTED_PROXIES: '192.0.2.0/24, 2001:db8::/32',
  });
  expect(containerized.host).toBe('0.0.0.0');
  expect(containerized.trustLoopbackProxy).toBe(false);
  expect(containerized.trustedProxies).toHaveLength(2);
  expect(containerized.apiLimit).toBe(3600);

  // Loopback bind with HTTPS works with either MESHROOMS_TRUST_LOOPBACK_PROXY=1 or MESHROOMS_TRUSTED_PROXIES.
  const explicitLoopback = browserConfig({
    MESHROOMS_BROWSER_ORIGIN: 'https://rooms.example',
    MESHROOMS_TRUSTED_PROXIES: '127.0.0.1,::1',
  });
  expect(explicitLoopback.host).toBe('127.0.0.1');
  expect(explicitLoopback.trustedProxies).toHaveLength(2);
  expect(explicitLoopback.apiLimit).toBe(3600);

  // Local HTTP container test: non-loopback bind with no proxy trust is allowed (headers are never trusted).
  const localContainer = browserConfig({ MESHROOMS_BROWSER_HOST: '0.0.0.0' });
  expect(localContainer.host).toBe('0.0.0.0');
  expect(localContainer.trustedProxies).toEqual([]);
  expect(localContainer.apiLimit).toBe(240);
});

test('#459: parseTrustedProxies validates IPv4/IPv6 addresses and CIDRs and refuses /0 catch-alls', () => {
  const rules = parseTrustedProxies('192.0.2.0/24, 198.51.100.5, 2001:db8::/32, ::1');
  expect(rules).toHaveLength(4);
  expect(matchesTrustedProxy('192.0.2.2', rules)).toBe(true);
  expect(matchesTrustedProxy('::ffff:192.0.2.2', rules)).toBe(true);
  expect(matchesTrustedProxy('192.0.2.254', rules)).toBe(true);
  expect(matchesTrustedProxy('192.0.3.1', rules)).toBe(false);
  expect(matchesTrustedProxy('198.51.100.5', rules)).toBe(true);
  expect(matchesTrustedProxy('198.51.100.6', rules)).toBe(false);
  expect(matchesTrustedProxy('2001:db8:abcd::1', rules)).toBe(true);
  expect(matchesTrustedProxy('2001:db8:abcd::1%eth0', rules)).toBe(true);
  expect(matchesTrustedProxy('2001:db9::1', rules)).toBe(false);
  expect(matchesTrustedProxy('::1', rules)).toBe(true);

  for (const bad of ['0.0.0.0/0', '::/0', '192.0.2.1/33', '::1/129', '192.0.2.1/-1', '192.0.2.1/abc', 'not-an-ip', '192.0.2.1/8/16']) {
    expect(() => parseTrustedProxy(bad)).toThrow('MESHROOMS_TRUSTED_PROXIES');
  }
});

test('#459: resolveClientAddress honors X-Real-IP and right-to-left X-Forwarded-For only from trusted peers', () => {
  const rules = parseTrustedProxies('192.0.2.0/24, 203.0.113.2');

  // Untrusted peer: headers are completely ignored.
  expect(resolveClientAddress('203.0.113.5', new Headers({ 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '198.51.100.2' }), rules)).toBe('203.0.113.5');

  // Trusted peer with X-Real-IP (takes precedence over X-Forwarded-For).
  expect(resolveClientAddress('192.0.2.2', new Headers({ 'x-real-ip': '198.51.100.10', 'x-forwarded-for': '198.51.100.20' }), rules)).toBe('198.51.100.10');
  expect(resolveClientAddress('::ffff:192.0.2.2', new Headers({ 'x-real-ip': '2001:db8::9' }), rules)).toBe('2001:db8::9');

  // Appended X-Real-IP (invalid single IP) is ignored and falls through to X-Forwarded-For / remoteAddress.
  expect(resolveClientAddress('192.0.2.2', new Headers({ 'x-real-ip': '198.51.100.1, 198.51.100.2' }), rules)).toBe('192.0.2.2');

  // Right-to-left X-Forwarded-For: ignores client-spoofed leftmost IP, skips trusted intermediate proxy.
  expect(resolveClientAddress('192.0.2.2', new Headers({ 'x-forwarded-for': '1.2.3.4, 198.51.100.42, 203.0.113.2' }), rules)).toBe('198.51.100.42');
  expect(resolveClientAddress('192.0.2.2', new Headers({ 'x-forwarded-for': 'garbage, 198.51.100.42' }), rules)).toBe('198.51.100.42');

  // Malformed rightmost hop fails closed to remoteAddress.
  expect(resolveClientAddress('192.0.2.2', new Headers({ 'x-forwarded-for': '198.51.100.42, not-an-ip' }), rules)).toBe('192.0.2.2');

  // All-trusted X-Forwarded-For chain returns leftmost hop.
  expect(resolveClientAddress('192.0.2.2', new Headers({ 'x-forwarded-for': '203.0.113.2, 192.0.2.5' }), rules)).toBe('203.0.113.2');

  // Loopback compatibility.
  expect(resolveClientAddress('127.0.0.1', new Headers({ 'x-real-ip': '198.51.100.7' }), LOOPBACK_PROXIES)).toBe('198.51.100.7');
  expect(resolveClientAddress('::ffff:127.0.0.1', new Headers({ 'x-forwarded-for': '198.51.100.8' }), LOOPBACK_PROXIES)).toBe('198.51.100.8');
});

test('#459: browserHandler separates rate-limit buckets per client behind a non-loopback trusted proxy', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  const trustedProxies = parseTrustedProxies('192.0.2.0/24');
  const handler = browserHandler(lobby, origin, '.', { apiLimit: 2, trustedProxies, log: () => {} });
  try {
    const req = (headers: Record<string, string>, peer: string) =>
      handler(new Request(`${origin}/api/lobby/rooms/${crypto.randomUUID()}`, { headers }), peer);

    // Two clients behind container proxy 192.0.2.2 via X-Real-IP get separate buckets.
    expect((await req({ 'x-real-ip': '198.51.100.1' }, '192.0.2.2')).status).toBe(404);
    expect((await req({ 'x-real-ip': '198.51.100.1' }, '192.0.2.2')).status).toBe(404);
    expect((await req({ 'x-real-ip': '198.51.100.1' }, '192.0.2.2')).status).toBe(429);
    expect((await req({ 'x-real-ip': '198.51.100.2' }, '192.0.2.2')).status).toBe(404);

    // Two clients behind container proxy ::ffff:192.0.2.3 via X-Forwarded-For get separate buckets.
    expect((await req({ 'x-forwarded-for': '1.1.1.1, 198.51.100.3' }, '::ffff:192.0.2.3')).status).toBe(404);
    expect((await req({ 'x-forwarded-for': '2.2.2.2, 198.51.100.3' }, '::ffff:192.0.2.3')).status).toBe(404);
    expect((await req({ 'x-forwarded-for': '3.3.3.3, 198.51.100.3' }, '::ffff:192.0.2.3')).status).toBe(429);
    expect((await req({ 'x-forwarded-for': '198.51.100.4' }, '::ffff:192.0.2.3')).status).toBe(404);

    // Untrusted direct peer cannot spoof headers to evade its own bucket.
    expect((await req({ 'x-real-ip': '198.51.100.50' }, '203.0.113.9')).status).toBe(404);
    expect((await req({ 'x-real-ip': '198.51.100.51' }, '203.0.113.9')).status).toBe(404);
    expect((await req({ 'x-forwarded-for': '198.51.100.52' }, '203.0.113.9')).status).toBe(429);
  } finally { lobby.close(); }
});

test('#464: resolveRevision resolves env, release.env, git tag/sha, and falls back to v<version> instead of "development"', async () => {
  expect(SERVER_VERSION).toBe(CURRENT_AGENT_VERSION);
  expect(parseReleaseEnvRevision('# comment\nMESHROOMS_REVISION="abc123def456"\n')).toBe('abc123def456');
  expect(parseReleaseEnvRevision("MESHROOMS_REVISION='tag-v1'\n")).toBe('tag-v1');
  expect(parseReleaseEnvRevision('OTHER=1\n')).toBeUndefined();

  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-rev-'));
  try {
    // 1. Explicit env wins over everything.
    writeFileSync(join(dir, 'release.env'), 'MESHROOMS_REVISION=from-file\n');
    expect(resolveRevision({ MESHROOMS_REVISION: '  from-env  ' }, { root: dir, git: () => 'from-git' })).toBe('from-env');

    // 2. release.env wins over git when env is unset.
    expect(resolveRevision({}, { root: dir, git: () => 'from-git' })).toBe('from-file');

    // 3. Exact git tag wins when no release.env exists.
    rmSync(join(dir, 'release.env'));
    expect(resolveRevision({}, {
      root: dir,
      git: args => (args[0] === 'describe' ? 'bridge-v0.2.0-beta.23' : 'abcdef123456'),
    })).toBe('bridge-v0.2.0-beta.23');

    // 4. Short git SHA formats as v<version>+<sha> when not on an exact tag.
    expect(resolveRevision({}, {
      root: dir,
      git: args => (args[0] === 'rev-parse' ? 'abcdef123456' : undefined),
    })).toBe(`v${SERVER_VERSION}+abcdef123456`);

    // 5. No env, no release.env, no git -> v<version>, never "development".
    const fallback = resolveRevision({}, { root: dir, git: () => undefined });
    expect(fallback).toBe(`v${SERVER_VERSION}`);
    expect(fallback).not.toBe('development');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Health endpoint without explicit revision option reports v<version>, never "development".
  const lobby = new BrowserLobby(':memory:', { origin });
  const handler = browserHandler(lobby, origin, '.', { log: () => {} });
  try {
    const res = await handler(new Request(`${origin}/api/lobby/health`));
    const body = await res.json() as { revision: string };
    expect(body.revision).toBe(`v${SERVER_VERSION}`);
    expect(body.revision).not.toBe('development');
  } finally { lobby.close(); }
});

test('#457: Dockerfile and compose.yml stay pinned to .bun-version and enforce container runtime defaults', () => {
  const bunVersion = readFileSync(join(REPO_ROOT, '.bun-version'), 'utf8').trim();
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const compose = readFileSync(join(REPO_ROOT, 'compose.yml'), 'utf8');
  const envExample = readFileSync(join(REPO_ROOT, 'deploy/docker.env.example'), 'utf8');

  expect(dockerfile).toContain(`ARG BUN_VERSION=${bunVersion}`);
  expect(dockerfile).toContain('bun run web:install');
  expect(dockerfile).toContain('bun run build && bun run build:agent');
  expect(dockerfile).toContain('scripts/release-files.ts');
  expect(dockerfile).toContain('USER bun');
  expect(dockerfile).toContain('ENV MESHROOMS_BROWSER_HOST=0.0.0.0');
  expect(dockerfile).toContain('ENV MESHROOMS_BROWSER_DATA=/data');
  expect(dockerfile).toContain('HEALTHCHECK');
  expect(dockerfile).toContain('CMD ["bun", "run", "server/browser/main.ts"]');

  expect(compose).toContain('dockerfile: Dockerfile');
  expect(compose).toContain('meshrooms-data:/data');
  expect(compose).toContain('MESHROOMS_BROWSER_DATA: /data');
  expect(compose).toContain('read_only: true');

  expect(envExample).toContain('MESHROOMS_BROWSER_ORIGIN=');
  expect(envExample).toContain('MESHROOMS_BROWSER_HOST=');
  expect(envExample).toContain('MESHROOMS_TRUSTED_PROXIES=');
});
