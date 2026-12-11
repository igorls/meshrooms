import { describe, expect, test } from 'bun:test';
import {
  ARTIFACT_FRAME_CSP,
  ARTIFACT_FRAME_HEADERS,
  ARTIFACT_FRAME_HTML,
  ARTIFACT_FRAME_PATH,
  artifactFrameSrc,
  isRefusedFramedRequest,
} from './artifact-frame';

describe('artifact-frame host shell security (#415)', () => {
  test('artifactFrameSrc pins exact shell URLs per origin instead of broad self', () => {
    expect(artifactFrameSrc(['https://app.meshrooms.example'])).toBe(
      'frame-src https://app.meshrooms.example/artifact-frame',
    );
    expect(artifactFrameSrc(['http://127.0.0.1:4310', 'http://localhost:4310'])).toBe(
      'frame-src http://127.0.0.1:4310/artifact-frame http://localhost:4310/artifact-frame',
    );
    expect(artifactFrameSrc(['https://app.meshrooms.example'])).not.toContain("'self'");
  });

  test('isRefusedFramedRequest blocks non-shell paths, query strings, and escaped shell paths for framed destinations', () => {
    const origin = 'https://app.meshrooms.example';
    const framedDests = ['iframe', 'frame', 'embed', 'object', 'fencedframe'] as const;

    for (const dest of framedDests) {
      // Exact shell without query is allowed.
      const shellUrl = new URL(`${origin}${ARTIFACT_FRAME_PATH}`);
      expect(
        isRefusedFramedRequest(new Request(shellUrl, { headers: { 'Sec-Fetch-Dest': dest } }), shellUrl),
        `${dest} exact shell`,
      ).toBe(false);

      // Shell with query string, escaped path, API route, and root page are all refused.
      for (const badPath of [
        `${ARTIFACT_FRAME_PATH}?leak=1`,
        `${ARTIFACT_FRAME_PATH}?`,
        '/artifact-fram%65',
        '/api/lobby/health',
        '/api/local/rooms',
        '/rooms',
        '/',
      ]) {
        const badUrl = new URL(`${origin}${badPath}`);
        expect(
          isRefusedFramedRequest(new Request(badUrl, { headers: { 'Sec-Fetch-Dest': dest } }), badUrl),
          `${dest} ${badPath}`,
        ).toBe(true);
      }
    }

    // Non-framed requests (document, empty, absent header) are not refused by this check.
    for (const dest of ['document', 'empty', null] as const) {
      const apiUrl = new URL(`${origin}/api/lobby/health`);
      const headers: Record<string, string> = dest === null ? {} : { 'Sec-Fetch-Dest': dest };
      expect(isRefusedFramedRequest(new Request(apiUrl, { headers }), apiUrl)).toBe(false);
    }
  });

  test('ARTIFACT_FRAME_HEADERS enforce strict opaque sandbox CSP and defense-in-depth headers', () => {
    expect(ARTIFACT_FRAME_CSP).toContain('sandbox allow-scripts');
    expect(ARTIFACT_FRAME_CSP).not.toContain('allow-same-origin');
    expect(ARTIFACT_FRAME_CSP).not.toContain('allow-top-navigation');
    expect(ARTIFACT_FRAME_CSP).not.toContain('allow-popups');
    expect(ARTIFACT_FRAME_CSP).not.toContain('allow-forms');
    expect(ARTIFACT_FRAME_CSP).toContain("default-src 'none'");
    expect(ARTIFACT_FRAME_CSP).toContain("connect-src 'none'");
    expect(ARTIFACT_FRAME_CSP).toContain("frame-src 'none'");
    expect(ARTIFACT_FRAME_CSP).toContain("object-src 'none'");
    expect(ARTIFACT_FRAME_CSP).toContain("form-action 'none'");
    expect(ARTIFACT_FRAME_CSP).toContain("base-uri 'none'");
    expect(ARTIFACT_FRAME_CSP).toContain("frame-ancestors 'self'");

    expect(ARTIFACT_FRAME_HEADERS['Content-Security-Policy']).toBe(ARTIFACT_FRAME_CSP);
    expect(ARTIFACT_FRAME_HEADERS['X-Frame-Options']).toBe('SAMEORIGIN');
    expect(ARTIFACT_FRAME_HEADERS['Referrer-Policy']).toBe('no-referrer');
    expect(ARTIFACT_FRAME_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    expect(ARTIFACT_FRAME_HEADERS['X-DNS-Prefetch-Control']).toBe('off');
    expect(ARTIFACT_FRAME_HEADERS['Cross-Origin-Resource-Policy']).toBe('same-origin');
    expect(ARTIFACT_FRAME_HTML).toContain('host-ready');
  });
});
