# Contributing

This repository is a read-only mirror. Meshrooms is developed in a separate repository, and each update here is a
snapshot of the reviewed tree; development history is not published.

- **Issues are welcome:** bugs, questions and proposals. Report security issues privately, through
  [SECURITY.md](SECURITY.md).
- **Pull requests are welcome too,** but they are not merged here. The maintainers apply accepted changes upstream,
  and they land in the next snapshot. Keep a pull request to one observable behavior so it is easy to carry over.

Meshrooms is in active beta preview, focused on hosted browser rooms (`src/browser/`, `server/browser/`), the
`@wormdb/meshrooms` agent bridge (`packages/meshrooms/`), and the Tauri desktop shell (`desktop/`). The separate
native WormDB local node is experimental and frozen during the beta. A room never authorizes execution of another
participant's tools or sharing of their private context.

## Checks

Use the Bun version in `.bun-version` and install with `bun install --frozen-lockfile`, then
`bun run web:install` for the browser UI (`web/`, an Angular app whose CLI needs Node 22 or newer).
Before every push, run `bun run test:fast`: tsc, then the source tests your changes since this branch left
`origin/main` can affect, then the web unit tests if anything under `web/` or `src/` changed (the web app imports
`src/` as `@domain/*`). When every changed file is a JS or TS module it runs the tests that import one (Bun follows
the imports) and the tests that read the source tree as text; when any changed file is something else, such as a
workflow, a doc or a shell script, it runs the whole source suite, because tests read those files as data and no
import leads to them. `--base <commit>` compares with another commit.

CI is the full gate. To run what a pull request must pass before opening it, run `bun run ci:local`, which calls the
same commands as the workflow and stops at the first failure:

```sh
bun run check
bun run test:source           # its output also goes to a log, which the next line reads
bun scripts/test-retries.ts   # lists the tests that passed only on a retry, even after a failure
bun run web:test
bun scripts/check-public.ts   # the privacy gate, with --require-terms where internal/ exists
bun run web:check
bun run build
bun run build:agent
```

The rest of CI needs more than this section lists, so `ci:local` runs it only when asked: `--e2e` (the Playwright run;
`bunx playwright install chromium` in `web/` first), `--tools` (gitleaks, shellcheck and the deploy and export dry
runs), `--desktop` (the Rust toolchain) and `--perf` (the web performance budgets, advisory on pull requests), or
`--all`. It names any tool it cannot find before it starts.
`bun run e2e:smoke` (from `web/`) runs the quick Playwright set; `bun run verify:full` runs the whole milestone gate.

`bun run test:source` runs the test files in parallel worker processes (`scripts/test-source.ts`): one per CPU core,
at most 8 (set `MESHROOMS_TEST_WORKERS` to change it), each file stopped after 300 s
(`MESHROOMS_TEST_FILE_TIMEOUT_SECONDS`). It starts the slowest files first, from the per-file times in
`scripts/test-source.timings.json`; refresh them with `bun run test:source:timings` after adding or slowing down a
test file. The few files in the runner's `SERIAL` list, whose tests wait on real time and miss their window under
load, run one after another once the parallel pass is done. A test file under `server/`, `src/` or `scripts/` must be
in the suite (`scripts/test-source.files`) or in the runner's `EXCLUDED` list with a reason, or the run fails. To chase
a failure that depends on test order or on sharing one process, run the same files one after another with
`bun run test:source:serial`. Tests on real WebRTC channels need a network interface other than loopback (ICE skips
loopback addresses): in a container without one they wait out their timeouts and fail.

The unit tests check behaviour, never timing. The web app's performance budgets run on their own, one spec at a time,
with `bun run web:perf` (`web/tools/perf-bench.ts`): run it when you change the data plane or projection. CI runs it in
its own job, advisory on pull requests and required on `main`.

When changing the agent bridge or desktop shell, also run:

```sh
bun run build:bridge
cargo test --manifest-path desktop/src-tauri/Cargo.toml --locked
node scripts/desktop-home-smoke.mjs
node scripts/desktop-control-smoke.mjs
```

The full `bun run test` suite additionally requires the compatible native WormDB library described in
[the native adapter documentation](docs/wormdb-adapter.md) for the frozen experimental local node. Source-only checks
do not qualify live WebRTC delivery or native persistence on their own.

### CI jobs

The public snapshot uses GitHub-hosted runners for every job, including fork pull requests. In the private development repository,
`.github/workflows/ci.yml` runs its Linux jobs on the [self-hosted runner](docs/self-hosted-runner.md)
(`[self-hosted, linux, meshrooms-ci]`), except `desktop`, which runs on hosted Linux, and its two Windows jobs on hosted
Windows. A new push to a pull request cancels
its run in progress; pushes to `main`, the nightly run and tag checks always finish. `scripts/ci-changes.ts` picks the
optional lanes a pull request needs, and skips a lane only when every changed file is one the lane never reads.

| Job | Pull request | `main`, nightly |
| --- | --- | --- |
| `privacy`, `check`, `test-source` | Always (the source tests read docs, the workflow and the whole tree as data) | Always |
| `web` (`web:check`, `web:test`, `build`) | Unless every change is prose, `desktop/`, `native/`, `deploy/` or the landing site | Always |
| `web-perf` (`web:perf`) | With `web`; advisory: a failure is reported, never blocks | Required (not on tag checks) |
| `build` + `e2e` (4 Chromium shards) | Unless every change is prose, `desktop/`, `native/` or `deploy/` | Always |
| `package` (deploy scripts, release tarball) | Unless every change is prose, `desktop/` or `native/` | Always |
| `desktop` (Linux app build and smokes, hosted Linux) | Unless every change is prose or `deploy/` | Always (not on tag checks) |
| `source`, `desktop-windows` (hosted Windows) | When `desktop/`, `native/`, `packages/meshrooms/`, the workflow, the toolchain pins or a Windows-specific path changes | Always (`desktop-windows` not on tag checks) |
| `ci-ok` | Always: the status to require. Rejects fork pull requests in the private repository | Always |

## Working safely

Use a temporary data directory (`MESHROOMS_BROWSER_DATA` / scratch `HOME`) and loopback port for integration work. Do
not reset a real machine daemon, reuse personal credentials in fixtures, or run tests against real room history.
Never commit runtime data, credentials, one-time connect links, browser access tickets, local screenshots, or private
coordination logs. Preserve original request IDs for uncertain retries.

Use conventional commit/PR titles such as `fix: preserve a pending room on retry`.
Explain the problem, resulting behavior, and checks performed. Document visible limits; a storage receipt confirms
storage on a receiving device, never that someone has read a message.
