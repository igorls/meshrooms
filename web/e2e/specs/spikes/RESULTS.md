# M0b Baselines, Compatibility & Blocking Spikes — Measured Results

Captured on the `swarm-m0b-perf-spikes-5ebe3513` share workspace (based on integrated `main`).

---

## 1. 5,000-Row `@tanstack/angular-virtual` Zoneless Spike

**Spec:** `web/e2e/specs/spikes/virtualizer.spec.ts` (`@cross @mobile`, compiled via `web/e2e/specs/spikes/spike-builder.ts` on Angular `22.3.0` zoneless + `@tanstack/angular-virtual` `6.1.14`, served under strict CSP via `startStaticCspServer`).

### Measured Results (`web/test-results/virtualizer-spike-{chromium,webkit}.json`)

| Metric / Assertion | Chromium (`chromium-desktop` + `chromium-mobile`) | Playwright WebKit (`webkit-desktop` + `webkit-mobile`) |
| --- | --- | --- |
| Bounded ~600-row window (`bounded-600`) | `domNodes: 384`, `jsHeapUsedMB: 3.17` | Pass (CDP metrics N/A on WebKit) |
| Unbounded 5,000-row projection (`unbounded-5000`) | `domNodes: 207`, `jsHeapUsedMB: 3.98` (+0.81 MB heap) | Pass |
| Prepend 200 older rows (`prependDriftPx < 3`) | `0 px` drift | `0 px` drift |
| Detached send (`followOnAppend: false`, `newerUnread`) + jump out of window + back to live end | `windowStart: 4401`, `windowEnd: 5001`, `virtualItems: 16`, `isAtEnd: true` | `windowStart: 4401`, `windowEnd: 5001`, `virtualItems: 16`, `isAtEnd: true` |
| `NG0600` (`Writing to signals inside computed()`) count | `0` | `0` |
| `afterRenderEffect({ read })` across 5 scrolls | `RecalcStyleCount: 10`, `LayoutCount: 5` | N/A |
| `afterRenderEffect({ mixedReadWrite })` across 5 scrolls | `RecalcStyleCount: 5`, `LayoutCount: 5` | N/A |

### Architectural Conclusions

1. **Bounded ~600-row window (`WINDOW_CAP = 600`) wins on heap + projection cost:** Projecting 600 rows vs 5,000 `ProjectedRow` objects saved ~0.81 MB JS heap on synthetic rows (and scales proportionally with real `TimelineRowView` AST + attachments). Keeping `boundedMode` around ~600 rows with `PAGE_SIZE = 200` prepends keeps memory flat regardless of room age.
2. **Use `afterRenderEffect({ mixedReadWrite })`:** Calling `v.measureElement(el)` during `afterRenderEffect({ read })` caused **10** `RecalcStyleCount` events across 5 scrolls (2 per scroll), whereas `afterRenderEffect({ mixedReadWrite })` halved this to **5** `RecalcStyleCount` events (1 per scroll) with the same 5 `LayoutCount` passes.
3. **Initial bottom scroll (`anchorTo: 'end'`):** Requires `afterNextRender(() => this.v.scrollToEnd({ behavior: 'auto' }))` on mount so the viewport starts pinned at the live bottom; `NG0600` did not occur when reading `v.range()` / `v.getTotalSize()` inside `effect()` (never inside `computed()`).
4. **WebKit console note:** `web/src/index.html` emits `"Viewport argument key \"interactive-widget\" not recognized and ignored."` on WebKit (allowlisted in `virtualizer.spec.ts` only; safe informational meta viewport tag difference).
5. **Hardware Gate (Owner Action Required):** Playwright WebKit desktop/mobile passed (`4 passed (7.7s)` across all 4 projects), **but an explicit physical-hardware pass on real iPhone (Safari) and mid-range Android (Chrome) remains an open hardware gate for the repository owner** to validate touch momentum scrolling, `interactive-widget=resizes-content`, and WebKit scroll-anchoring on real devices.

---

## 2. Renderer-Worker Bundling Spike (Decision #28)

**Files:** `web/src/render/render.worker.ts`, `web/e2e/specs/spikes/render-worker.spec.ts`.

1. **Production exclusion (Decision #28):** Verified `web/dist-served/assets/` contains zero `render.worker` chunks and zero references to `meshrooms-render`. Verified `shapeOutput(..., { isE2e: false, allowRenderWorker: false })` throws `/renderer worker/i` if a production build bundles `meshrooms-render`.
2. **`e2e`/spike bundling & CSP runtime:** Compiled `render.worker.ts` as a hashed module worker (`worker-PW3B77DM.js`, **1,288 B raw / 636 B gzip**, well under the 40 KB gzip cap). Executed under strict CSP via `startStaticCspServer`:
   - `worker.postMessage({ type: 'ping' })` -> `{ type: 'pong', kind: 'meshrooms-render' }`
   - `canvas.transferControlToOffscreen()` + `MessageChannel` `port2` transfer -> `{ type: 'canvas-ready', ok: true }`
   - `port1.postMessage({ type: 'port-ping' })` -> `{ type: 'port-pong', hasContext: true }`
   - `port1.postMessage({ type: 'draw', seq: 1, rects: [...] })` -> `{ type: 'drawn', seq: 1, rectCount: 1, nonZeroAlpha: 16 }`
   - Zero page errors, zero console errors, zero CSP violations (`guards.assertClean()`).

---

## 3. CDP Worker Metrics Path & React Baseline (`web/e2e/perf/baseline-react.json`)

**Harness & Spec:** `web/e2e/fixtures/perf.ts`, `web/e2e/perf/baseline-react.perf.spec.ts` (Chromium `HeadlessChrome/159.0.8154.6`, 3s warmup + 3×5s median windows).

- **CDP `workerMetricsProbe` result (`04-performance.md` §8.1):**
  - `cdpAutoAttachSupported: true` (`workerTargetCount: 1`)
  - `workerCdpPerformanceSupported: false` — Chromium CDP `Performance.getMetrics` is **not** available on dedicated Web Worker sessions. `PerfHarness` cleanly degrades without throwing, so worker script timing should use in-worker `performance.now()` counters alongside `SystemInfo.getProcessInfo` (`rendererCpuPct`).
- **Key React baseline metrics (`baseline-react.json`, zero hostnames/paths/user names):**
  - `idle_visible_50_relay_off`: `1,972` DOM nodes, `5.97 MB` heap, `4.32 ms/s` main thread (`0.82%` renderer CPU), `0` LoAFs > 50ms.
  - `cold_open_1500`: `437 ms` to first rows, `1,357.52 ms` main-thread task in first 5s, `37,016` DOM nodes, `23.05 MB` heap, `14` LoAFs > 50ms (`103.4 ms` max).
  - `idle_visible_1500_relay_off`: `35,032` DOM nodes, `6,332` listeners, `23.19 MB` heap, `78.56 ms/s` main thread (`12.19%` CPU), `4` LoAFs > 50ms.
  - `composer_typing_1500` (72 chars): `13,497.27 ms` total task (`187.46 ms/keystroke`), `144 ms` INP p75, `81` LoAFs > 50ms (vs `9.2 ms/keystroke` at 50 messages).
  - `idle_visible_5000_relay_off`: `114,839` DOM nodes, `50,486` listeners, `63.88 MB` heap, `330.4 ms/s` main thread (`50.62%` CPU), `5` LoAFs > 50ms (`325 ms` max).
  - `mobile_4x_1500` (4x CPU throttle): `1,000.3 ms/s` main thread (`100.03%` busy, `126.49%` renderer CPU), `7` LoAFs > 50ms (`3,253.85 ms` max!).
  - `leader_10bg_relay_off` (1 fg + 7 hosted bg + 3 peer-joined bg = 10 background rooms): `67.25 MB` leader heap vs `2.76 MB` non-leader (`+64.48 MB`), `275.43 ms/s` main thread (`32.35%` CPU), `7.397` `localStorage.getItem`/s.
  - `leader_10bg_relay_on`: `67.99 MB` leader heap (`+65.23 MB`), `0.45 ms/s` main thread (`0.1%` CPU), `0` LoAFs.
  - `local_visible` / `local_hidden`: `153` / `145` DOM nodes, `2.04` / `2.07 MB` heap, `0.05` / `0.07 ms/s` main thread (`0.02%` CPU).
- **Note on hosted room cap & M0a `coordinator.ts`:** A single browser device can host at most 8 rooms (`server/browser/http.ts`), so `leader_10bg` joins 3 peer-hosted rooms alongside 7 self-hosted background rooms + 1 foreground room. Note also that M0a `web/e2e/fixtures/coordinator.ts` sets `MESHROOMS_BROWSER_DATA_DIR` while `server/browser/store.ts` reads `MESHROOMS_BROWSER_DATA` (and `server/browser/main.ts` serves `resolve('dist')`); `baseline-react.perf.spec.ts` explicitly sets `MESHROOMS_BROWSER_DATA` around `startCoordinator()` until M0a `coordinator.ts` is updated.

---

## 4. React Visual Goldens & Computed-Style Snapshots

- **Scripts:** `web/e2e/visual/capture-react-goldens.mjs`, `web/e2e/visual/run-react-goldens.ts` (runs inside pinned `mcr.microsoft.com/playwright:v1.65.1-noble` Docker image).
- **Outputs:**
  - **32 PNGs** in `web/e2e/visual/__baseline__/react/` covering all 15 reference viewports (`1796`, `1440`, `1280`, `1151`, `1150`, `1100`, `900`, `761`, `760`, `700`, `640`, `600`, `390`, `360`, `844x390` landscape) plus home, lobby, details tabs, work pane, task board, decisions, invite tabs/mobile, and collapsed rail.
  - **`web/e2e/visual/__baseline__/react/computed-styles.json`**: **86** element style snapshots (`45` fine-pointer + `41` coarse-pointer).

---

## 5. Initial `verify` / `verify:full` & Web Check Timings

| Command | Scope / Outcome | Measured Time |
| --- | --- | --- |
| `bun run check` | TS7 root typecheck (`tsc --noEmit`) — pass | `0.8s` |
| `bun run test:source` | 1,427 pass, 62 skip, 0 fail (38,510 expects, 129 files) | `590.3s` |
| `bun run verify:react` | `tsc --noEmit` + Vite React build (`dist/`, 9 files) — pass | `1.26s` |
| `bun run verify` / `verify:full` | `check && test:source && build` (dominated by `test:source`) | `~592s` (component sum) |
| `bun run --cwd web build:shaped` | `ng build --configuration production` (`2.25s`) + `shape-output` (13 files, `108.0 KB` init JS gzip, `4.2 KB` CSS gzip) | `3.10s` |
| `bun run --cwd web test` | Angular Vitest node (5 files, 6 tests) — pass | `8.7s` |
| `bun run --cwd web test:browser` | Angular Vitest Chromium browser (5 files, 5 tests) — pass | `7.8s` |
| `bun run --cwd web eslint .` | ESLint across `web/` — 0 errors | `6.87s` |
| `bun run --cwd web stylelint "src/**/*.css"` | Stylelint — 0 errors | `0.62s` |
| `bun run --cwd web i18n:check` | `i18n-catalog --check` + ATS advisory scan — pass | `0.43s` |
| `bun test --cwd web ./tools/*.test.ts` (all 5 tool test files) | 9 pass, 0 fail (31 expects, includes `output-contract.test.ts`) | `8.88s` |
| `bun run --cwd web e2e:smoke` | `chromium-desktop` + `chromium-mobile` `@smoke` (`1 passed`) | `1.08s` |
| `bun run --cwd web e2e --project=chromium-desktop specs/compat/storage-contract.spec.ts specs/spikes/render-worker.spec.ts` | Compat + renderer-worker spikes (`2 passed`) | `2.9s` |
| `bun run --cwd web e2e --project=chromium-desktop --project=chromium-mobile --project=webkit-desktop --project=webkit-mobile specs/spikes/virtualizer.spec.ts` | 5,000-row virtualizer spike (`4 passed`) | `7.7s` |
| `bun run --cwd web e2e --project=perf perf/baseline-react.perf.spec.ts` | Full React perf baseline (`1 passed`) | `5.4m` (`~324s`) |
| `bun run --cwd web check` | `ng build` + `eslint` + `stylelint` + tool tests + `i18n:check` pass; `tsc -p tsconfig.worker.json` has pre-existing DOM-type errors in `../src/browser/{peers,protocol,storage}.ts` (`src/render/render.worker.ts` has 0 errors) | `4.24s` |
