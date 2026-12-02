import { describe, expect, test } from 'bun:test';
import {
  DIAGNOSTICS_SCHEMA_VERSION,
  REDACTED,
  buildDiagnostics,
  deriveConnectionRoute,
  formatDiagnosticsJson,
  formatDiagnosticsText,
  sanitizeDiagnosticErrorCode,
  type DiagnosticBundle,
  type DiagnosticErrorInput,
} from './diagnostics';
import { domainError } from './errors';

const ROOM_UUID = '11111111-2222-4333-8444-555555555555';
const FIXED_NOW = Date.parse('2026-12-01T21:30:00.000Z');

describe('buildDiagnostics', () => {
  test('collects only safe diagnostic fields and never emits roomId', () => {
    const bundle = buildDiagnostics({
      appVersion: '0.2.0-beta.18',
      bridgeVersion: '0.2.0-beta.18',
      roomId: ROOM_UUID,
      connectionRoute: 'direct',
      peerCount: 3.9,
      memberCount: 5,
      vfsEnabled: true,
      recentErrors: [
        { code: 'room-service-unreachable', at: FIXED_NOW - 60_000 },
        { error: domainError('rate-limited', 'Too many requests for alice@example.com'), at: new Date(FIXED_NOW - 10_000) },
        { code: 'http-503', at: '2026-12-01T21:29:55.000Z' },
      ],
      now: FIXED_NOW,
    });

    expect(bundle).toEqual({
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      generatedAt: '2026-12-01T21:30:00.000Z',
      appVersion: '0.2.0-beta.18',
      bridgeVersion: '0.2.0-beta.18',
      connectionRoute: 'direct',
      peerCount: 3,
      memberCount: 5,
      vfsEnabled: true,
      recentErrors: [
        { code: 'room-service-unreachable', at: '2026-12-01T21:29:00.000Z' },
        { code: 'rate-limited', at: '2026-12-01T21:29:50.000Z' },
        { code: 'http-503', at: '2026-12-01T21:29:55.000Z' },
      ],
    });
    expect('roomId' in bundle).toBe(false);
    expect(formatDiagnosticsJson(bundle)).not.toContain(ROOM_UUID);
    expect(formatDiagnosticsText(bundle)).not.toContain(ROOM_UUID);
  });

  test('handles remote sessions (no bridgeVersion), 7-12 hex commit metadata, and defaults safely', () => {
    const bundle = buildDiagnostics({
      appVersion: '0.2.0-beta.18+1a2b3c4',
      peerCount: -4,
      memberCount: Number.NaN,
      vfsEnabled: false,
      now: FIXED_NOW,
    });

    expect(bundle).toEqual({
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      generatedAt: '2026-12-01T21:30:00.000Z',
      appVersion: '0.2.0-beta.18+1a2b3c4',
      bridgeVersion: null,
      connectionRoute: 'offline',
      peerCount: 0,
      memberCount: 0,
      vfsEnabled: false,
      recentErrors: [],
    });
  });

  test('derives connectionRoute from peerPaths when explicit route is omitted', () => {
    expect(deriveConnectionRoute(undefined)).toBe('offline');
    expect(deriveConnectionRoute({})).toBe('offline');
    expect(deriveConnectionRoute({ p1: 'relay' })).toBe('relay');
    expect(deriveConnectionRoute({ p1: 'relay', p2: 'turn' })).toBe('turn');
    expect(deriveConnectionRoute({ p1: 'relay', p2: 'turn', p3: 'direct' })).toBe('direct');

    const bundle = buildDiagnostics({
      appVersion: '0.2.0-beta.18',
      peerPaths: { peerA: 'relay', peerB: 'turn' },
      now: FIXED_NOW,
    });
    expect(bundle.connectionRoute).toBe('turn');
  });

  test('caps recentErrors to maxErrors (keeping the most recent entries)', () => {
    const errors = Array.from({ length: 25 }, (_, i) => ({
      code: `http-${500 + (i % 10)}`,
      at: FIXED_NOW + i * 1000,
    }));

    const defaultCapped = buildDiagnostics({ recentErrors: errors, now: FIXED_NOW });
    expect(defaultCapped.recentErrors).toHaveLength(20);
    expect(defaultCapped.recentErrors[0]?.at).toBe(new Date(FIXED_NOW + 5_000).toISOString());
    expect(defaultCapped.recentErrors.at(-1)?.at).toBe(new Date(FIXED_NOW + 24_000).toISOString());

    const customCapped = buildDiagnostics({ recentErrors: errors, maxErrors: 3, now: FIXED_NOW });
    expect(customCapped.recentErrors.map(e => e.code)).toEqual(['http-502', 'http-503', 'http-504']);

    const zeroCapped = buildDiagnostics({ recentErrors: errors, maxErrors: 0, now: FIXED_NOW });
    expect(zeroCapped.recentErrors).toEqual([]);
  });

  test('handles out-of-range timestamps, sparse recentErrors arrays, and throwing getters without throwing', () => {
    const sparse = new Array(6) as DiagnosticErrorInput[];
    sparse[1] = { code: 'rate-limited', at: 1e20 };
    sparse[3] = { code: 'http-502', at: -1e20 };
    sparse[4] = { code: 'timeout', at: new Date(Number.NaN) };
    sparse[5] = {
      get code(): string {
        throw new Error('secret getter explosion');
      },
      at: FIXED_NOW,
    };

    const throwingAt: DiagnosticErrorInput = {
      code: 'rate-limited',
      get at(): number {
        throw new Error('bad timestamp getter');
      },
    };

    const bundle = buildDiagnostics({
      appVersion: '0.2.0-beta.18',
      recentErrors: [...sparse, throwingAt],
      now: 1e20,
    });

    expect(Number.isFinite(Date.parse(bundle.generatedAt))).toBe(true);
    expect(bundle.recentErrors.map(e => e.code)).toEqual([
      'rate-limited',
      'http-502',
      'timeout',
      'other-error',
      'other-error',
    ]);
    for (const err of bundle.recentErrors) {
      expect(err.at).toBe(bundle.generatedAt);
    }

    const sparseBundle = {
      ...bundle,
      generatedAt: 'not-a-valid-date',
      recentErrors: sparse as unknown as DiagnosticBundle['recentErrors'],
    };
    expect(() => formatDiagnosticsText(sparseBundle)).not.toThrow();
    expect(() => formatDiagnosticsJson(sparseBundle)).not.toThrow();
  });

  test('is idempotent when passed an already-built DiagnosticBundle', () => {
    const first = buildDiagnostics({
      appVersion: '0.2.0-beta.18',
      bridgeVersion: '0.2.0-beta.17',
      connectionRoute: 'relay',
      peerCount: 2,
      memberCount: 4,
      vfsEnabled: true,
      recentErrors: [{ code: 'storage-quota-exceeded', at: FIXED_NOW }],
      now: FIXED_NOW,
    });

    const second = buildDiagnostics({ ...first, now: first.generatedAt });
    expect(second).toEqual(first);
  });
});

describe('formatDiagnosticsText and formatDiagnosticsJson', () => {
  test('formats compact plain text ready for 1-click copy (without roomId)', () => {
    const bundle = buildDiagnostics({
      appVersion: '0.2.0-beta.18',
      bridgeVersion: '0.2.0-beta.18',
      roomId: ROOM_UUID,
      connectionRoute: 'turn',
      peerCount: 2,
      memberCount: 3,
      vfsEnabled: true,
      recentErrors: [
        { code: 'room-service-unreachable', at: FIXED_NOW - 5000 },
        { code: 'rate-limited', at: FIXED_NOW },
      ],
      now: FIXED_NOW,
    });

    expect(formatDiagnosticsText(bundle)).toBe(
      [
        'Meshrooms Diagnostics (v1)',
        'Generated: 2026-12-01T21:30:00.000Z',
        'App: 0.2.0-beta.18',
        'Bridge: 0.2.0-beta.18',
        'Route: turn',
        'Peers: 2 | Members: 3',
        'VFS: enabled',
        'Errors (2):',
        '- 2026-12-01T21:29:55.000Z room-service-unreachable',
        '- 2026-12-01T21:30:00.000Z rate-limited',
      ].join('\n'),
    );
  });

  test('formats empty/remote bundle cleanly in text and JSON', () => {
    const bundle = buildDiagnostics({
      appVersion: '0.2.0-beta.18',
      now: FIXED_NOW,
    });

    expect(formatDiagnosticsText(bundle)).toBe(
      [
        'Meshrooms Diagnostics (v1)',
        'Generated: 2026-12-01T21:30:00.000Z',
        'App: 0.2.0-beta.18',
        'Bridge: none',
        'Route: offline',
        'Peers: 0 | Members: 0',
        'VFS: disabled',
        'Errors: none',
      ].join('\n'),
    );

    const json = formatDiagnosticsJson(bundle, false);
    expect(JSON.parse(json)).toEqual(bundle);
  });
});

describe('adversarial redaction and strict allowlisting', () => {
  // Synthetic secret fixtures (constructed dynamically so static secret scanners like gitleaks never trip)
  const synthAlphaNum = (length: number, salt: number) => {
    const out: string[] = [];
    for (let i = 0; i < length; i++) {
      const idx = (i * 11 + salt) % 62;
      const code = idx < 26 ? 65 + idx : idx < 52 ? 97 + (idx - 26) : 48 + (idx - 52);
      out.push(String.fromCharCode(code));
    }
    return out.join('');
  };
  const b64u = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
  const fakeBearer = ['Bearer ', synthAlphaNum(24, 1), '_synthetic'].join('');
  const fakeJwt = [b64u('{"alg":"ES256"}'), b64u('{"sub":"user123"}'), b64u('signature_synthetic')].join('.');
  const fakeApiToken = ['sk-', 'synthetic', synthAlphaNum(16, 2)].join('');
  const fakeMeshroomsToken = ['mr_', 'synthetic', synthAlphaNum(16, 3)].join('');
  const fakeBetaInvite4x4 = ['ABCD', 'EFGH', 'JKLM', 'NPQR'].join('-');
  const fakeOfferCode5x5 = ['ABCD2', 'EFGH3'].join('-');
  const fakeUnhyphenatedPairing = ['ABCD2', 'EFGH3'].join('');
  const fakeCompanionHex16 = ['a1b2', 'c3d4', 'e5f6', '0708'].join('');
  const fakePairingSecret = synthAlphaNum(43, 5);
  const fakeAccessTicket = ['#access=', 'synthetic', synthAlphaNum(16, 7)].join('');
  const fakeHexDeviceKey = 'a1b2c3d4'.repeat(8);
  const fakeP256PubKey = 'B' + synthAlphaNum(86, 11) + '=';
  const fakePemKey = [
    '-----BEGIN ',
    'PRIVATE KEY-----',
    '\n',
    synthAlphaNum(48, 13),
    'SYNTHETICKEYDATA',
    '\n',
    '-----END ',
    'PRIVATE KEY-----',
  ].join('');
  const fakePairUri = `meshrooms://pair?v=3&origin=https%3A%2F%2Fmeshrooms.ai&secret=${fakePairingSecret}&sync=${fakePairingSecret}`;
  const fakePhoneFragment = `#pair=p1.${fakePairingSecret}.${fakePairingSecret}.${b64u('Alice')}.${'1234567890'.repeat(2)}12`;
  const fakeEmail = 'alice@example.com';
  const fakeMessageBody = 'Hey team, please do not share this private chat message body!';

  test('strips roomId and all non-allowlisted secret fields from input and error objects', () => {
    const bundle = buildDiagnostics({
      appVersion: '0.2.0-beta.18',
      bridgeVersion: '0.2.0-beta.18',
      roomId: ROOM_UUID,
      connectionRoute: 'direct',
      peerCount: 1,
      memberCount: 2,
      vfsEnabled: true,
      // Adversarial extra top-level fields
      token: fakeApiToken,
      authorization: fakeBearer,
      jwt: fakeJwt,
      inviteCode: fakeBetaInvite4x4,
      offerCode: fakeOfferCode5x5,
      accessTicket: fakeAccessTicket,
      secret: fakePairingSecret,
      privateKey: fakePemKey,
      publicKey: fakeP256PubKey,
      deviceId: fakeHexDeviceKey,
      email: fakeEmail,
      pairLink: fakePairUri,
      phoneHash: fakePhoneFragment,
      messages: [{ id: 'm1', text: fakeMessageBody, author: fakeEmail }],
      messageBody: fakeMessageBody,
      recentErrors: [
        {
          code: 'invite-invalid',
          at: FIXED_NOW,
          message: `Invite ${fakeBetaInvite4x4} failed for ${fakeEmail}: ${fakeMessageBody}`,
          stack: `Error: ${fakeBearer}\n at connect (${fakePairUri})`,
          token: fakeMeshroomsToken,
          body: fakeMessageBody,
        },
        Object.assign(new Error(`Leaked ${fakeMessageBody} with ${fakeBearer}`), {
          code: 'local-request-failed',
        }),
      ],
      now: FIXED_NOW,
    });

    const json = formatDiagnosticsJson(bundle);
    const text = formatDiagnosticsText(bundle);
    const combined = `${json}\n${text}`;

    const forbiddenValues = [
      ROOM_UUID,
      fakeBearer,
      fakeJwt,
      fakeApiToken,
      fakeMeshroomsToken,
      fakeBetaInvite4x4,
      fakeOfferCode5x5,
      fakeAccessTicket,
      fakePairingSecret,
      fakeHexDeviceKey,
      fakeP256PubKey,
      'SYNTHETICKEYDATA',
      fakePairUri,
      fakePhoneFragment,
      fakeEmail,
      fakeMessageBody,
    ];

    for (const secret of forbiddenValues) {
      expect(combined).not.toContain(secret);
    }

    expect(Object.keys(bundle).sort()).toEqual([
      'appVersion',
      'bridgeVersion',
      'connectionRoute',
      'generatedAt',
      'memberCount',
      'peerCount',
      'recentErrors',
      'schemaVersion',
      'vfsEnabled',
    ]);
    expect(bundle.recentErrors.map(e => e.code)).toEqual(['invite-invalid', 'local-request-failed']);
  });

  test('strictly rejects non-allowlisted error codes (invites, pairing/companion codes, names, hostnames, IPv6, filenames)', () => {
    expect(sanitizeDiagnosticErrorCode('room-service-unreachable')).toBe('room-service-unreachable');
    expect(sanitizeDiagnosticErrorCode('ECONNREFUSED')).toBe('ECONNREFUSED');
    expect(sanitizeDiagnosticErrorCode('http-503')).toBe('http-503');
    expect(sanitizeDiagnosticErrorCode('http-429')).toBe('http-429');
    expect(sanitizeDiagnosticErrorCode(undefined)).toBe('unknown-error');
    expect(sanitizeDiagnosticErrorCode('')).toBe('unknown-error');

    const rejectedCodes = [
      fakeBetaInvite4x4,
      fakeOfferCode5x5,
      fakeUnhyphenatedPairing,
      fakeCompanionHex16,
      'Ada-Lovelace',
      'laptop.example.net',
      '2001:db8::1',
      'secrets.json',
      'banana',
      'http-999',
      fakeMessageBody,
      fakePairingSecret,
      fakeHexDeviceKey,
      fakeEmail,
      fakeAccessTicket,
    ];

    for (const candidate of rejectedCodes) {
      expect(sanitizeDiagnosticErrorCode(candidate)).toBe('other-error');
    }
  });

  test('hardens semver parsing against 16-hex companion codes, secrets, hostnames, and oversized version strings', () => {
    expect(buildDiagnostics({ appVersion: '0.2.0', now: FIXED_NOW }).appVersion).toBe('0.2.0');
    expect(buildDiagnostics({ appVersion: '0.2.0-alpha.1', now: FIXED_NOW }).appVersion).toBe('0.2.0-alpha.1');
    expect(buildDiagnostics({ appVersion: '0.2.0-beta.18', now: FIXED_NOW }).appVersion).toBe('0.2.0-beta.18');
    expect(buildDiagnostics({ appVersion: '0.2.0-rc.2+deadbeef', now: FIXED_NOW }).appVersion).toBe(
      '0.2.0-rc.2+deadbeef',
    );
    expect(buildDiagnostics({ appVersion: '0.2.0-beta.18+a1b2c3d4e5f6', now: FIXED_NOW }).appVersion).toBe(
      '0.2.0-beta.18+a1b2c3d4e5f6',
    );

    const badVersions = [
      `0.2.0-beta.18+${fakeCompanionHex16}`,
      `1.0.0-${fakeHexDeviceKey}`,
      '0.2.0-beta.18+someones-laptop.example',
      '0.2.0-beta.18+g1a2b3c4',
      '1.0.0-secret',
      '0.2.0-beta.18+' + 'a'.repeat(13),
      fakeApiToken,
      fakeEmail,
      fakeBetaInvite4x4,
      fakePairUri,
      fakeAccessTicket,
    ];

    for (const bad of badVersions) {
      const bundle = buildDiagnostics({ appVersion: bad, bridgeVersion: bad, now: FIXED_NOW });
      expect(bundle.appVersion).toBe(REDACTED);
      expect(bundle.bridgeVersion).toBe(REDACTED);
      expect(formatDiagnosticsText(bundle)).not.toContain(bad);
    }
  });

  test('formatters re-sanitize manually forged DiagnosticBundle objects', () => {
    const forged = {
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      generatedAt: '2026-12-01T21:30:00.000Z',
      appVersion: fakeApiToken,
      bridgeVersion: fakeEmail,
      roomId: ROOM_UUID,
      connectionRoute: 'direct',
      peerCount: 1,
      memberCount: 1,
      vfsEnabled: false,
      recentErrors: [
        { code: fakeMessageBody, at: '2026-12-01T21:30:00.000Z' },
        { code: fakeJwt, at: '2026-12-01T21:30:00.000Z' },
        { code: fakeBetaInvite4x4, at: '2026-12-01T21:30:00.000Z' },
        { code: fakeAccessTicket, at: '2026-12-01T21:30:00.000Z' },
      ],
    } as unknown as DiagnosticBundle;

    const text = formatDiagnosticsText(forged);
    const json = formatDiagnosticsJson(forged);

    for (const output of [text, json]) {
      expect(output).not.toContain(ROOM_UUID);
      expect(output).not.toContain(fakeApiToken);
      expect(output).not.toContain(fakeEmail);
      expect(output).not.toContain(fakeMessageBody);
      expect(output).not.toContain(fakeJwt);
      expect(output).not.toContain(fakeBetaInvite4x4);
      expect(output).not.toContain(fakeAccessTicket);
    }
    expect(text).toContain(`App: ${REDACTED}`);
    expect(text).toContain(`Bridge: ${REDACTED}`);
    expect(text).toContain('other-error');
  });
});
