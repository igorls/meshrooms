#!/usr/bin/env bun
/**
 * `bun scripts/ci-ok.ts`: the single status gate of `.github/workflows/ci.yml` (the `ci-ok` job), which needs every
 * other job of the workflow. It reads their results from $NEEDS (the workflow's `toJSON(needs)`) and fails when:
 *
 *   - the private development repository receives a pull request from a fork: forks never run on the self-hosted runner, so every job is skipped and a
 *     skipped run must not read as green;
 *   - a REQUIRED job did not succeed (they are never path-filtered);
 *   - a selected PATH_FILTERED job did not succeed or a lane flag is missing;
 *   - an ADVISORY job failed outside a pull request. On a pull request its result is only reported: the timing budgets
 *     say as much about the machine as about the code (CONTRIBUTING.md), so they never block a pull request.
 *   - a job of the workflow is missing from $NEEDS, or $NEEDS names a job this gate does not know.
 */

export const REQUIRED = ['changes', 'privacy', 'check', 'test-source'] as const;
export const PATH_FILTERED = ['web', 'build', 'e2e', 'package', 'desktop', 'source', 'desktop-windows'] as const;
export const ADVISORY_ON_PULL_REQUESTS = ['web-perf'] as const;
export const GATED_JOBS: readonly string[] = [...REQUIRED, ...PATH_FILTERED, ...ADVISORY_ON_PULL_REQUESTS];

const laneFor = { web: 'web', build: 'e2e', e2e: 'e2e', package: 'deploy', desktop: 'desktop', source: 'windows', 'desktop-windows': 'windows' } as const;
const skippedOnTags = new Set<string>(['desktop', 'desktop-windows', 'web-perf']);
export type Needs = Record<string, { result?: string; outputs?: Record<string, string> } | undefined>;

export function gate(needs: Needs, eventName: string, forkPullRequest: boolean, ref = ''): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  const fail = (message: string) => { ok = false; lines.push(`::error::${message}`); };
  if (forkPullRequest) {
    fail('Pull requests from forks do not run on the self-hosted runner, so nothing was checked. A maintainer reruns the change from a branch of this repository.');
    return { ok, lines };
  }
  for (const name of Object.keys(needs)) if (!GATED_JOBS.includes(name)) fail(`ci-ok needs '${name}', which scripts/ci-ok.ts does not gate.`);
  const result = (name: string) => needs[name]?.result ?? 'missing';
  for (const name of REQUIRED) {
    lines.push(`${name}: ${result(name)} (required)`);
    if (result(name) !== 'success') fail(`Required job '${name}' ended with '${result(name)}'.`);
  }
  const pullRequest = eventName === 'pull_request';
  const tag = ref.startsWith('refs/tags/');
  const flags = needs.changes?.outputs ?? {};
  for (const lane of new Set(Object.values(laneFor))) {
    if (flags[lane] !== 'true' && flags[lane] !== 'false') fail(`Missing or invalid change flag '${lane}'.`);
    else if (!pullRequest && flags[lane] !== 'true') fail(`Full run disabled lane '${lane}'.`);
  }
  const allowedSkip = (name: string, lane: string) =>
    (tag && skippedOnTags.has(name)) || (pullRequest && flags[lane] === 'false');
  for (const name of PATH_FILTERED) {
    const outcome = result(name);
    lines.push(`${name}: ${outcome}`);
    if (outcome !== 'success' && !(outcome === 'skipped' && allowedSkip(name, laneFor[name]))) {
      fail(`Job '${name}' ended with '${outcome}'.`);
    }
  }
  for (const name of ADVISORY_ON_PULL_REQUESTS) {
    const outcome = result(name);
    lines.push(`${name}: ${outcome}`);
    if (outcome === 'success' || (outcome === 'skipped' && allowedSkip(name, 'web'))) continue;
    if (pullRequest && outcome !== 'missing') lines.push(`::warning::Advisory job '${name}' ended with '${outcome}'; it is required on main.`);
    else fail(`Job '${name}' ended with '${outcome}'.`);
  }
  return { ok, lines };
}

if (import.meta.main) {
  let needs: Needs;
  try {
    needs = JSON.parse(process.env.NEEDS ?? '');
  } catch {
    console.log('::error::ci-ok could not read the results of the jobs it gates ($NEEDS).');
    process.exit(1);
  }
  const { ok, lines } = gate(needs, process.env.GITHUB_EVENT_NAME ?? '', process.env.FORK_PR === 'true', process.env.GITHUB_REF);
  for (const line of lines) console.log(line);
  process.exit(ok ? 0 : 1);
}
