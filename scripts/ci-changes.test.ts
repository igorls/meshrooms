import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { testDirectory } from '../server/test-directory';
import { expect, test } from 'bun:test';
import { classifyChanges, pullRequestFiles, type ChangeFlags } from './ci-changes';

const ALL: ChangeFlags = { web: true, e2e: true, deploy: true, desktop: true, windows: true };
const NONE: ChangeFlags = { web: false, e2e: false, deploy: false, desktop: false, windows: false };
const pr = (...files: string[]) => classifyChanges('pull_request', files);

test('every event other than a pull request runs every lane', () => {
  for (const event of ['push', 'schedule', 'workflow_dispatch', 'workflow_call']) expect(classifyChanges(event, [])).toEqual(ALL);
  expect(classifyChanges('push', ['docs/self-hosted-runner.md'])).toEqual(ALL);
});

test('a pull request whose diff is empty or unreadable runs every lane', () => {
  expect(pr()).toEqual(ALL);
  expect(pr('', '  ')).toEqual(ALL);
});

test('only prose is skipped by every optional lane (the source tests, the privacy gate and tsc always run)', () => {
  expect(pr('docs/self-hosted-runner.md', 'internal/docs/notes.md', 'README.md', 'CONTRIBUTING.md', 'CHANGELOG.md')).toEqual(NONE);
});

test('a file no lane lists as never read runs every path-filtered lane: unknown is never skipped', () => {
  for (const file of ['DESIGN.md', 'tsconfig.json', '.gitattributes', 'LICENSES/bun.txt', 'something-new/file.txt', 'skills/meshrooms/SKILL.md', 'plugins/antigravity/x.json']) {
    expect(pr(file)).toMatchObject({ web: true, e2e: true, deploy: true, desktop: true });
  }
});

test('workflow, CI script and shell script changes run the web, e2e, deploy and desktop lanes', () => {
  for (const file of ['.github/workflows/ci.yml', 'scripts/ci-changes.ts', 'scripts/ci-local.ts', 'scripts/deploy-browser.sh', 'scripts/join-link-smoke.mjs', 'scripts/approvals-smoke.mjs']) {
    expect(pr(file)).toMatchObject({ web: true, e2e: true, deploy: true, desktop: true });
  }
  expect(pr('.github/workflows/ci.yml').windows).toBe(true);
});

test('browser and server source run every lane the desktop build and its join-link and approvals smokes depend on', () => {
  for (const file of ['src/browser/peers.ts', 'src/markdown.ts', 'server/browser/http.ts', 'server/agent-cli.ts', 'web/src/app/app.ts', 'web/angular.json', 'packages/meshrooms/package.json']) {
    expect(pr(file)).toMatchObject({ web: true, e2e: true, deploy: true, desktop: true });
  }
});

test('the Tauri app runs desktop (and Windows) but not the web build, which never reads it', () => {
  expect(pr('desktop/src-tauri/src/lib.rs')).toEqual({ web: false, e2e: false, deploy: false, desktop: true, windows: true });
  // The desktop windows' own pages: the web build does not read them, the source tests (token sync) do and always run.
  expect(pr('desktop/ui/home.css')).toEqual({ web: false, e2e: false, deploy: false, desktop: true, windows: true });
});

test('server deploy files run only the release package; the landing site runs every lane that might serve it', () => {
  expect(pr('deploy/nginx/meshrooms.conf')).toEqual({ web: false, e2e: false, deploy: true, desktop: false, windows: false });
  expect(pr('website/index.html')).toEqual({ web: false, e2e: true, deploy: true, desktop: true, windows: false });
});

test('one relevant file among prose turns its lanes on', () => {
  expect(pr('docs/browser-rooms.md', 'server/browser/http.ts')).toMatchObject({ web: true, e2e: true, deploy: true, desktop: true });
  expect(pr('README.md', 'deploy/systemd/meshrooms-backup.service')).toEqual({ web: false, e2e: false, deploy: true, desktop: false, windows: false });
});

test('Windows runs only for desktop, native, the bridge package, the workflow, toolchain pins and Windows paths', () => {
  for (const file of ['native/wormdb.lock.json', 'server/windows-path.ts', 'server/windows-confinement.ts', 'scripts/windows-release.sh',
    'scripts/test-installer.ps1', 'scripts/installer.test.ts', 'server/process-identity.ts', 'server/control-socket.ts', 'package.json', 'bun.lock', '.bun-version']) {
    expect({ file, windows: pr(file).windows }).toEqual({ file, windows: true });
  }
  for (const file of ['server/browser/http.ts', 'web/src/app/app.ts', 'src/browser/peers.ts', 'docs/windows-notes.md']) {
    expect({ file, windows: pr(file).windows }).toEqual({ file, windows: false });
  }
});

test('a runtime asset moved into docs still selects the checks that consume it', () => {
  const scratch = testDirectory('ci-changes-rename');
  try {
    const root = scratch.path;
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Meshrooms CI', '-c', 'user.email=ci@example.invalid', ...args], { cwd: root, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    mkdirSync(join(root, 'web'));
    writeFileSync(join(root, 'web', 'asset.txt'), 'an asset');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('switch', '-qc', 'change');
    mkdirSync(join(root, 'docs'));
    renameSync(join(root, 'web', 'asset.txt'), join(root, 'docs', 'asset.txt'));
    git('add', '-A');
    git('commit', '-qm', 'move asset');
    git('switch', '-q', 'main');
    git('merge', '--no-ff', '-qm', 'test merge', 'change');
    const changed = pullRequestFiles('main', root);
    expect(changed.sort()).toEqual(['docs/asset.txt', 'web/asset.txt']);
    expect(classifyChanges('pull_request', changed)).toMatchObject({ web: true, e2e: true, deploy: true, desktop: true });
    git('checkout', '-q', 'HEAD^1');
    expect(classifyChanges('pull_request', pullRequestFiles('missing-base', root))).toEqual(ALL);
  } finally {
    scratch.cleanup();
  }
});
