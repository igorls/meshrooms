/**
 * Dedicated static host shell for sandboxed live HTML artifacts (`docs/flows/html-artifacts.md`).
 *
 * Why a separate HTTP route instead of `<iframe srcdoc>`:
 * `about:srcdoc` inherits the embedding document's Content-Security-Policy (`script-src 'self';
 * style-src 'self' 'nonce-...'`), which blocks the artifact's inline bootstrap shim, theme
 * `<style>`, and user `<script>`/`<style>` under production CSP. Serving `/artifact-frame`
 * over HTTP with its own strict policy container keeps the main app's CSP untouched while
 * giving the iframe:
 * - HTTP `sandbox allow-scripts` (opaque `null` origin, never same-origin with the app),
 * - `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;
 *   font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none';
 *   base-uri 'none'; frame-ancestors 'self'`,
 * - a single-use `MessageChannel` loader that announces `host-ready` after the shell's own
 *   `load` event settles, receives `{ type: 'render', srcdoc }` once from `HtmlArtifactBridge`,
 *   closes the loader port, and renders `srcdoc` via `document.open()/write()/close()`.
 *
 * The frame is only safe inside a page whose `frame-src` names this shell's exact address and nothing else (every app
 * page does, pinned in their tests): that policy, not the frame's own or the sandbox, is what stops the framed document
 * from navigating itself to another site.
 * Measured in web/e2e/specs/room/card-navigation.spec.ts.
 */

/** Canonical same-origin path for the sandboxed HTML artifact host shell. */
export const ARTIFACT_FRAME_PATH = '/artifact-frame';

/** Strict HTTP Content-Security-Policy for `/artifact-frame` (independent of the main app CSP). */
export const ARTIFACT_FRAME_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

/** Exact HTTP response headers for `GET`/`HEAD /artifact-frame`. */
export const ARTIFACT_FRAME_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-cache',
  'Content-Security-Policy': ARTIFACT_FRAME_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  // Asks the browser not to look names up ahead of time. Measured, it does not stop a framed document's own link hints
  // (`dns-prefetch`, `preconnect`, and `prerender` in Chromium) from reaching an outside host, so nothing rests on it.
  'X-DNS-Prefetch-Control': 'off',
  'X-Frame-Options': 'SAMEORIGIN',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/**
 * Minimal static loader document. Waits for the shell's own `load` event + one macrotask
 * (so the parent's `<iframe>` `load` event for `/artifact-frame` has already settled), then
 * creates a one-shot `MessageChannel`, posts `{ channel: 'mr-artifact-v1', type: 'host-ready' }`
 * with `port2` to `window.parent`, receives `{ type: 'render', srcdoc }` once on `port1`,
 * closes `port1`, and renders `srcdoc`.
 */
export const ARTIFACT_FRAME_HTML =
  '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"></head><body><script>(function(){if(window.parent===window)return;window.addEventListener("load",function(){setTimeout(function(){var ch=new MessageChannel();var done=false;ch.port1.onmessage=function(e){if(done)return;var d=e&&e.data;if(!d||d.type!=="render"||typeof d.srcdoc!=="string")return;done=true;try{ch.port1.close();}catch(_){}document.open();document.write(d.srcdoc);document.close();};window.parent.postMessage({channel:"mr-artifact-v1",type:"host-ready"},"*",[ch.port2]);},0);},{once:true});})();</script></body></html>';

/**
 * The `frame-src` directive for a page that embeds the shell: the shell's exact address on each origin the page is
 * served from, and nothing else. `'self'` would let a framed document send its own frame to any path on the app's
 * origin, an API path included; this lets it go to the shell only. (A query string is not part of the match.)
 */
export function artifactFrameSrc(origins: Iterable<string>): string {
  return `frame-src ${[...origins].map(origin => `${origin}${ARTIFACT_FRAME_PATH}`).join(' ')}`;
}

const FRAMED = new Set(['iframe', 'frame', 'embed', 'object', 'fencedframe']);

/**
 * Whether a request is a browser loading something into a frame that is not the shell itself. Servers refuse these:
 * the app frames nothing but the shell, so any other framed request is a framed document trying to reach the app's
 * own origin. The browser sets `Sec-Fetch-Dest`; a page cannot change it.
 */
export function isRefusedFramedRequest(request: Request, url: URL): boolean {
  const dest = request.headers.get('sec-fetch-dest');
  if (dest === null || !FRAMED.has(dest)) return false;
  return !(url.pathname === ARTIFACT_FRAME_PATH && url.search === '' && !request.url.includes('?'));
}
