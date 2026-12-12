# Sandboxed Live HTML Artifacts

Room `.html` documents in the [Room VFS](room-vfs.md) can run as live interactive artifacts — dashboards, charts,
tables, calculators, and status reports — that read documents from their own folder without ever touching E2EE keys,
cookies, `IndexedDB`, or parent window state.

## Authoring an artifact

Write a self-contained HTML file (inline CSS and inline `<script>`) inside a dedicated Room VFS folder alongside its
data files — for example:

- `dashboards/sprint/index.html`
- `dashboards/sprint/metrics.json`

Inline SVG, Canvas 2D, `data:` / `blob:` images, inline `<style>`, inline `<script>`, and same-document `#section`
anchor links work out of the box. External scripts, stylesheets, fonts, and `fetch()` / `XMLHttpRequest` /
`WebSocket` are blocked by Content Security Policy (see [known browser boundaries](#known-browser-boundaries) below).

Meshrooms always wraps the document with a fixed `<head>` prefix containing `<meta charset="utf-8">`,
`<meta name="referrer" content="no-referrer">`, CSP, synced theme CSS custom properties, and the `window.meshrooms`
bridge shim before your markup and first `<script>` execute.

### Exact-case folder scoping

To prevent a single `.html` file from reading the entire room, the bridge is strictly **folder-scoped** using exact
case-sensitive canonical paths (matching the Documents panel):

- An artifact at `dashboards/sprint/index.html` may only read and list documents under exact `dashboards/sprint/` (and
  subfolders beneath it). Live `vfs.onChange` events are filtered to the same exact folder. Case-variant folders such
  as `Dashboards/sprint/` are outside scope, even when the underlying VFS engine resolves paths case-insensitively.
- A root-level artifact such as `calculator.html` (with no parent folder) is **self-only**: it may read only itself,
  never sibling root files or subfolders. Move an artifact into a folder to share data files with it.
- Requests outside the artifact's scope fail with error code `VFS_SCOPE_DENIED`.
- **Important:** anyone who can write files inside an artifact's folder can change what the artifact shows and does
  (for example, if a dashboard renders a folder file with `innerHTML`).

### `window.meshrooms` API

| Member | Signature / Type | Description |
| --- | --- | --- |
| `window.meshrooms.vfs.read(path)` | `Promise<{ path: string; content: string; rev: string }>` | Reads a live Room VFS document inside the artifact's exact folder by canonical relative POSIX path. |
| `window.meshrooms.vfs.readJson(path)` | `Promise<unknown>` | Convenience wrapper that reads `path` and parses its UTF-8 content with `JSON.parse`. |
| `window.meshrooms.vfs.list(prefix?)` | `Promise<Array<{ path: string; rev?: string; size?: number }>>` | Lists live (non-deleted) documents inside the artifact's exact folder, optionally narrowed to a subfolder prefix. |
| `window.meshrooms.vfs.onChange(cb)` | `(cb: (event: { paths: string[] }) => void) => () => void` | Subscribes to live updates for documents inside the artifact's exact folder and returns an unsubscribe function. |
| `window.meshrooms.theme` | `'light' \| 'dark'` | Current resolved Meshrooms UI theme. |
| `window.meshrooms.onThemeChange(cb)` | `(cb: (theme: 'light' \| 'dark') => void) => () => void` | Subscribes to live theme switches without reloading the artifact. |
| `window.meshrooms.documentPath` | `string` | Canonical Room VFS path of the currently rendered `.html` artifact. |
| `window.meshrooms.scopePrefix` | `string \| null` | Readable folder prefix (e.g. `'dashboards/sprint/'`), or `null` when root-level self-only. |

### Synced theme CSS custom properties

Meshrooms sets `color-scheme` and six `--mr-*` custom properties on `:root` and updates them live when the user
switches between light and dark themes:

- `--mr-bg` — page / canvas background
- `--mr-surface` — elevated card / panel surface
- `--mr-text` — primary foreground text
- `--mr-muted` — secondary / caption text
- `--mr-border` — hairline divider & card border
- `--mr-accent` — primary brand accent

### Example: live folder-scoped dashboard (`dashboards/sprint/index.html`)

```html
<style>
  body {
    margin: 0;
    padding: 16px;
    background: var(--mr-bg);
    color: var(--mr-text);
    font-family: system-ui, sans-serif;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 12px;
  }
  .card {
    padding: 12px;
    border: 1px solid var(--mr-border);
    border-radius: 10px;
    background: var(--mr-surface);
  }
  .label { color: var(--mr-muted); font-size: 12px; }
  .value { font-size: 24px; font-weight: 700; color: var(--mr-accent); }
</style>
<div id="grid" class="grid">Loading…</div>
<script>
  const DATA_PATH = (window.meshrooms.scopePrefix ?? '') + 'metrics.json';

  async function render() {
    const grid = document.getElementById('grid');
    try {
      const metrics = await window.meshrooms.vfs.readJson(DATA_PATH);
      grid.replaceChildren(...Object.entries(metrics).map(([key, val]) => {
        const card = document.createElement('div');
        card.className = 'card';
        const label = document.createElement('div');
        label.className = 'label';
        label.textContent = key;
        const value = document.createElement('div');
        value.className = 'value';
        value.textContent = String(val);
        card.append(label, value);
        return card;
      }));
    } catch (err) {
      grid.textContent = 'Could not load ' + DATA_PATH + ': ' + err.message;
    }
  }

  render();
  window.meshrooms.vfs.onChange(({ paths }) => {
    if (paths.includes(DATA_PATH)) render();
  });
</script>
```

## Security model & honest browser boundaries

Sandboxed artifacts are treated as untrusted room content (`web/src/app/features/room/documents/html-artifact/`):

### What Meshrooms enforces

1. **Explicit Run-on-click gate tied to signed VFS op-DAG attribution:**
   - Opening an `.html` document does **not** mount or execute the `<iframe>` automatically. Clicking **Run** on an HTML
     document from another member runs that member's code inside the sandboxed frame.
   - The gate shows structured author chips for the signed op authors from `RoomVfsApi.attributeRevision()` (walking the
     applied FugueMax op DAG in local application order, never unchecked commit metadata or writer-chosen
     `updatedAt`/`lamport` clocks): the viewer's own chip displays their real display name plus a structurally distinct
     `You` badge, while other authors show their roster avatar, short member tag (`#xxxx`), verified role (`Host` or
     `Agent · <operator>`), and a lookalike warning if their name mixes scripts or collides with another member. The
     room lobby also reserves UI viewer pronouns (`you`, `você`, etc.) and rejects confusable homoglyph duplicates.
   - Clicking **Run** approves the current revision (and preserves that approval across `View → Edit → Save → View` or
     exact-byte draft saves while still verifying signed op-DAG attribution). On any revision or content change,
     Meshrooms fails closed and re-shows the Run gate unless `attributeRevision(path, { sinceRev: approvedRevision })`
     resolves `sinceRev` from the trusted local frontier map (or a commit whose `docFrontier` cryptographically hashes
     to `sinceRev` with all ops applied), proves the full causal delta is complete, and confirms EVERY op strictly after
     the approved revision was signed by the viewer's own `memberId`.
   - Edits from another device belonging to the same viewer share that `memberId` and count as self; edits from an agent
     the viewer operates use the agent's own `memberId` and always require a fresh click. Commitless op-only edits,
     backdated or low-Lamport commits, compacted/incomplete history, and merges containing another writer's ops always
     fail closed and require a fresh click. Data-file updates in the folder deliver `vfs.onChange` live without
     re-gating.
2. **Dedicated `/artifact-frame` host shell & strict iframe sandbox (`sandbox="allow-scripts"`):**
   - Each run mounts a fresh `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="/artifact-frame">`
     (`src/browser/artifact-frame.ts`) instead of `<iframe srcdoc>`. Because `about:srcdoc` inherits the embedding app's
     CSP (`script-src 'self'; style-src 'self' 'nonce-...'`), serving `/artifact-frame` over HTTP with its own strict
     policy container lets artifacts run inline scripts/styles without loosening the main app's CSP.
   - `allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-popups-to-escape-sandbox`, `allow-forms`,
     `allow-modals`, and `allow-downloads` are **never** granted (neither on the `<iframe>` attribute nor in the HTTP
     `Content-Security-Policy: sandbox allow-scripts; ...` header). The artifact executes in an opaque `null` origin
     and cannot access parent `window`, `IndexedDB`, `localStorage`, `sessionStorage`, cookies, or `RoomSession` / E2EE
     keys.
   - Once `/artifact-frame` settles its `load` event, its minimal loader posts a one-shot `host-ready` `MessagePort` to
     the parent; `HtmlArtifactBridge` sends `{ type: 'render', srcdoc }` once over that port, closes it, and the shell
     renders the fixed-prefix `srcdoc` via `document.open()/write()/close()`.
3. **Dual HTTP + fixed-prefix Content Security Policy:**
   - `/artifact-frame` sends HTTP headers `X-Frame-Options: SAMEORIGIN` and:
     ```text
     sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'
     ```
   - The loopback service also lists `http://tauri.localhost`, `https://tauri.localhost` and `tauri://localhost`
     in `frame-ancestors`. Browsers check both the room page and the desktop window containing it.
     Hosted previews retain `frame-ancestors 'self'`.
   - In addition, Meshrooms never splices into user markup. Every rendered `srcdoc` begins with the fixed prefix
     `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="...">`
     before `</head><body>` and the artifact's markup.
   - Blocks external `<script src>`, `<link rel="stylesheet">`, external fonts, `fetch()`/`XHR`/`WebSocket`, plugins,
     form submissions, and `<base>` hijacking.
4. **Single-use `MessagePort` folder-scoped bridge, client pacing, & anti-DoS defenses:**
   - The `srcdoc` bootstrap creates a `MessageChannel` bound to that document (inaccessible to navigated pages and other
     documents — though reachable by scripts inside the artifact itself) and transfers `port2` once to the parent with a
     one-time 256-bit `initNonce` (which protects the reused-iframe path during Refresh/self-edit). The parent verifies
     strict `event.source === iframe.contentWindow`, opaque origin, and constant-time nonce match, then immediately
     removes its `window` message listener and never posts to `iframe.contentWindow`.
   - Unsolicited frame navigation and page-history tampering are detected and blocked via capture-phase `pagehide` and
     `beforeunload` (`unloading`, sent via a `postMessage` function bound once to `port` before user scripts run, with
     zero runtime `Function.prototype.call` lookup — catching Firefox blocked navigations that fire no `load`), locked
     `History.prototype.{pushState, back, forward, go}` methods, `hashchange` and untrusted non-fragment link click
     interception, parent `popstate` monitoring, any 2nd iframe `load` event, and a parent-initiated post-load
     `ping`/`pong` challenge over the private `MessagePort` (with a fresh responsive retry ping if the parent main
     thread was blocked around load, so long parent tasks do not trigger false teardowns) — tearing down the
     `MessagePort`, unmounting the iframe, rewinding any pushed history entries, and showing a stopped notice so
     navigated pages can never use the bridge.
   - Inside the bootstrap, `window.meshrooms.vfs.*` calls are queued and paced (max 24 in-flight, 120 req/s, bounded
     queue depth 1024, 512-char path pre-check, 15 s per-request timeout, and immediate rejection on bridge close) with
     2× parent request-rate headroom (256 req/s) so honest dashboards fanning out over hundreds of files settle cleanly
     across Chromium, Firefox, and WebKit without hanging or spurious rate-limit errors.
   - On the parent side, only read-only `vfs.read` and `vfs.list` operations exist, validated with
     `src/browser/vfs/path.ts` after an O(1) 512-character pre-check and restricted to the artifact's exact-case folder
     (checked both before and after engine resolution). Listings are cached between VFS change events, byte budgets
     (8 MiB/s) are checked before reading, every over-limit request receives an explicit `RATE_LIMITED` error (never
     dropped silently), and raw port floods (> 512 messages/s, > 16 malformed messages/s, or > 16 oversized paths/s)
     close the port and stop the preview with a notice.
5. **Safe chrome & modal accessibility:**
   - Uncaught errors inside the artifact show fixed trusted copy in `role="alert"` with a collapsed opt-in details panel.
   - Expanded fullscreen mode marks outside page content `inert`, traps Tab/Shift+Tab around the iframe via focus
     sentinels, and exits on trusted `Escape` keypresses from either the parent document or inside the iframe.

### Known browser boundaries

Running an HTML artifact grants it JavaScript execution inside the browser; it can still send out data it is allowed to
read:

- **Outside hosts:** Once running, an artifact can send data it read from its folder to an external host. Measured
  ways: `RTCPeerConnection` STUN and TURN requests (Chromium does not enforce `webrtc 'block'`), and the framed
  document's own link hints (`dns-prefetch`, `preconnect`, and in Chromium a full GET through
  `<link rel="prerender">`). No frame policy closes these, so the app never says a running artifact or card cannot
  reach the network. Folder scoping restricts what the artifact could read beforehand.
- **Frame self-navigation & page history:** The framed document cannot navigate itself to another site or to another
  path on the app's own origin: every app page sends a `frame-src` that names the shell's exact address and nothing
  else, and the servers refuse any other framed request carrying `Sec-Fetch-Dest: iframe|frame|embed|object|fencedframe`
  with HTTP 403 (`web/e2e/specs/room/card-navigation.spec.ts`). Known limit: a request for the shell's address with a
  query string, or with an escaped path, passes the page policy and reaches the server before being refused with 403.
  To prevent silent loops on Firefox blocked navigations (which fire no `load`) and page-history tampering
  (`history.go(-2)` / `pushState` / `location.hash`), the bootstrap locks `History.prototype.{pushState, back, forward,
  go}`, intercepts `beforeunload`, `hashchange`, and untrusted non-fragment link clicks, and the host tears down the
  frame on `popstate`.
- **Script-less alternative (not default in v1):** A document rendered with no scripts, `template`/SMIL/external-`href`
  stripping via `DOMParser` (with a tag-count cap), and `default-src 'none'; style-src 'nonce-…'; img-src data:;
  font-src data:` reaches no outside host in Chromium, Chrome, Firefox, or WebKit. v1 keeps interactive scripted
  artifacts behind the explicit Run gate with an honest disclosure; the script-less path remains the documented
  alternative.
- **Referrer overrides in WebKit and Firefox:** Fixed-head `<meta name="referrer" content="no-referrer">` stops default
  origin referrers in Firefox and WebKit, but an artifact's own later `<a referrerpolicy="unsafe-url">` can still
  override it to send the parent app origin in Firefox, and in WebKit either `<meta name="referrer" content="unsafe-url">`
  or `<a referrerpolicy="unsafe-url">` can still include the full parent app URL on navigation.
- **Firefox static `srcset` preload beacons:** On Firefox, static `<img srcset>` / `<picture><source srcset>` markup
  may fire an external preload request (exposing viewer IP and timestamp, without VFS data) before CSP cancels it.
- **Nested `srcdoc` frames:** `frame-src 'none'` does not stop `<iframe srcdoc>` inside an artifact; nested `srcdoc`
  frames inherit the strict CSP and cannot reach the VFS bridge.
- **Process sharing & CPU busy loops:** Full Chromium runs sandboxed `srcdoc` frames in a separate process (while
  bridge floods are cut off by the parent port limits), whereas Firefox and WebKit (including macOS WebView) may share
  a main thread with the parent page — a tight JS loop inside an artifact can freeze the tab so the Stop button cannot
  be clicked until the tab is closed or reloaded. The Run-on-click gate prevents untrusted artifacts from running on
  open.
