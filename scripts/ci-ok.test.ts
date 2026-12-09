/** The ci-ok gate (scripts/ci-ok.ts) and the shape of the workflow around it: forks fail, web-perf never blocks a pull request. */
import { YAML } from 'bun';
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADVISORY_ON_PULL_REQUESTS, gate, GATED_JOBS, type Needs, PATH_FILTERED, REQUIRED } from './ci-ok';

type Job = { 'runs-on': unknown; if?: string; needs?: string | string[]; 'continue-on-error'?: string; env?: Record<string, string>; steps: Array<Record<string, unknown>> };
const workflow = YAML.parse(readFileSync(join(import.meta.dir, '../.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, Job> };
const SAME_REPO = "github.event.pull_request.head.repo.full_name == github.repository";

const flags = (value: 'true' | 'false') => ({ web: value, e2e: value, desktop: value, windows: value, deploy: value });
const all = (result: string): Needs => ({
  ...Object.fromEntries(GATED_JOBS.map(name => [name, { result }])),
  changes: { result, outputs: flags('true') },
});
const withResult = (needs: Needs, name: string, result: string): Needs => ({ ...needs, [name]: { result } });

test('every job passing, or path-filtered jobs skipped, passes the gate', () => {
  expect(gate(all('success'), 'pull_request', false).ok).toBe(true);
  let needs = all('success');
  for (const name of [...PATH_FILTERED, ...ADVISORY_ON_PULL_REQUESTS]) needs = withResult(needs, name, 'skipped');
  expect(gate(needs, 'pull_request', false).ok).toBe(false);
  needs.changes!.outputs = flags('false');
  expect(gate(needs, 'pull_request', false).ok).toBe(true);
  expect(gate(needs, 'push', false).ok).toBe(false);
});

test('tags omit just their three documented jobs; missing change flags or an omitted main job fail', () => {
  let tag = all('success');
  for (const name of ['desktop', 'desktop-windows', 'web-perf']) tag = withResult(tag, name, 'skipped');
  expect(gate(tag, 'push', false, 'refs/tags/v1').ok).toBe(true);
  expect(gate(tag, 'push', false, 'refs/heads/main').ok).toBe(false);
  expect(gate(withResult(tag, 'source', 'skipped'), 'push', false, 'refs/tags/v1').ok).toBe(false);
  const missing = all('success');
  delete missing.changes!.outputs!.deploy;
  expect(gate(missing, 'pull_request', false).ok).toBe(false);
});

test('a pull request from a fork fails the gate whatever its jobs say', () => {
  const { ok, lines } = gate(all('skipped'), 'pull_request', true);
  expect(ok).toBe(false);
  expect(lines.join('\n')).toContain('forks do not run on the self-hosted runner');
  expect(gate(all('success'), 'pull_request', true).ok).toBe(false);
});

test('a required job that is skipped, cancelled, failed or missing fails the gate', () => {
  for (const name of REQUIRED) {
    for (const result of ['skipped', 'cancelled', 'failure']) expect({ name, result, ok: gate(withResult(all('success'), name, result), 'pull_request', false).ok }).toEqual({ name, result, ok: false });
    const { [name]: _, ...missing } = all('success');
    expect(gate(missing, 'pull_request', false).ok).toBe(false);
  }
});

test('a path-filtered job that failed or was cancelled fails the gate', () => {
  for (const name of PATH_FILTERED) {
    for (const result of ['cancelled', 'failure']) expect({ name, result, ok: gate(withResult(all('success'), name, result), 'pull_request', false).ok }).toEqual({ name, result, ok: false });
  }
});

test('web-perf failing only warns on a pull request, and fails the gate on main and nightly', () => {
  const failed = withResult(all('success'), 'web-perf', 'failure');
  const pr = gate(failed, 'pull_request', false);
  expect(pr.ok).toBe(true);
  expect(pr.lines.join('\n')).toContain('::warning::Advisory job \'web-perf\' ended with \'failure\'');
  expect(gate(failed, 'push', false).ok).toBe(false);
  expect(gate(failed, 'schedule', false).ok).toBe(false);
});

test('a job the gate does not know fails it', () => {
  expect(gate({ ...all('success'), surprise: { result: 'success' } }, 'pull_request', false).ok).toBe(false);
});

test('the script exits non-zero on a fork, on a failure and on unreadable results', () => {
  const run = (env: Record<string, string>) => spawnSync(process.execPath, [join(import.meta.dir, 'ci-ok.ts')], { env: { ...process.env, ...env }, encoding: 'utf8' }).status;
  expect(run({ NEEDS: JSON.stringify(all('success')), GITHUB_EVENT_NAME: 'pull_request', FORK_PR: 'false' })).toBe(0);
  expect(run({ NEEDS: JSON.stringify(all('success')), GITHUB_EVENT_NAME: 'pull_request', FORK_PR: 'true' })).toBe(1);
  expect(run({ NEEDS: JSON.stringify(withResult(all('success'), 'check', 'failure')), GITHUB_EVENT_NAME: 'push', FORK_PR: 'false' })).toBe(1);
  expect(run({ NEEDS: 'not json', GITHUB_EVENT_NAME: 'push', FORK_PR: 'false' })).toBe(1);
});

test('ci-ok needs every other job of the workflow, exactly the jobs the gate knows, and always runs', () => {
  const ciOk = workflow.jobs['ci-ok'];
  const others = Object.keys(workflow.jobs).filter(name => name !== 'ci-ok');
  expect([...(ciOk.needs as string[])].sort()).toEqual([...others].sort());
  expect([...GATED_JOBS].sort()).toEqual([...others].sort());
  expect(ciOk.if).toBe('${{ always() }}');
  expect(ciOk.env?.NEEDS).toBe('${{ toJSON(needs) }}');
});

const dev = "github.repository == 'igorls/meshrooms-dev'";
const outsideDev = "github.repository != 'igorls/meshrooms-dev'";
const privateDev = `${dev} && github.event.repository.private == true`;
const runnerLabels = `fromJSON('["self-hosted", "linux", "meshrooms-ci"]')`;
const sameOrPush = `github.event_name != 'pull_request' || ${SAME_REPO}`;
const expression = (condition: string) => '${{ ' + condition + ' }}';

test('self-hosted steps use preinstalled system libraries; hosted Chromium can install its dependencies', () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (!String(job['runs-on']).includes('self-hosted')) continue;
    for (const step of job.steps) {
      if (/sudo|apt-get|--with-deps/.test(String(step.run))) expect({ name, when: step.if }).toEqual({ name, when: "runner.environment == 'github-hosted'" });
    }
  }
});

test('the development repository rejects fork PRs on GitHub-hosted Linux; the public mirror checks its PRs on hosted runners', () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === 'ci-ok') continue;
    expect(String(job.if)).toContain(`${outsideDev} || ${sameOrPush}`);
  }
  const ciOk = workflow.jobs['ci-ok'];
  expect(ciOk['runs-on']).toBe(expression(`${privateDev} && (${sameOrPush}) && ${runnerLabels} || 'ubuntu-latest'`));
  expect(ciOk.env?.FORK_PR).toBe(expression(`${dev} && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository`));
  const forkStep = ciOk.steps[0];
  expect(forkStep.if).toBe("${{ env.FORK_PR == 'true' }}");
  expect(String(forkStep.run)).toContain('exit 1');
  expect(ciOk.steps.slice(1).every(step => !('run' in step) || step.run === 'bun scripts/ci-ok.ts')).toBe(true);
});

test('web-perf cannot fail a pull request\'s run: continue-on-error on pull requests, and ci-ok only reports it', () => {
  expect(workflow.jobs['web-perf']['continue-on-error']).toBe("${{ github.event_name == 'pull_request' }}");
  expect(ADVISORY_ON_PULL_REQUESTS).toEqual(['web-perf']);
});

test('Linux jobs run on the self-hosted runner, the desktop app on hosted Linux (apt), the Windows jobs on hosted Windows', () => {
  const hosted: Record<string, string> = { desktop: 'ubuntu-latest', source: 'windows-latest', 'desktop-windows': 'windows-latest' };
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === 'ci-ok') continue;
    const expected = hosted[name] ?? expression(`${privateDev} && ${runnerLabels} || 'ubuntu-latest'`);
    expect({ name, runsOn: job['runs-on'] }).toEqual({ name, runsOn: expected });
  }
});
