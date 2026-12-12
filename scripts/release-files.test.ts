import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { releaseFiles, unitScriptTargets, verifyReleaseStage, verifyUnitScripts } from './release-files';

test('the coordinator release carries its import closure and runtime assets only', () => {
  const files = releaseFiles(resolve(import.meta.dir, '..'));
  expect(files).toContain('server/browser/main.ts');
  expect(files).toContain('server/browser/lobby.ts');
  expect(files).toContain('server/browser/http.ts');
  expect(files).toContain('server/browser/agent-join.md');
  expect(files).toContain('server/browser/admin-main.ts');
  expect(files).toContain('deploy/backup/backup-admission.ts');
  // The admin service is an API only: beta access is managed in the BentoKit control plane.
  expect(files.some(file => file.startsWith('server/browser/admin/'))).toBe(false);
  expect(files).toContain('src/browser/protocol.ts');
  expect(files).toContain('server/instance.ts');
  // Type-only imports are erased at runtime and must not widen the package.
  expect(files).not.toContain('src/room.ts');
  expect(files.some(file => file.endsWith('.test.ts'))).toBe(false);
});

test('a package import or a missing asset fails loudly', () => {
  const root = mkdtempSync(join(tmpdir(), 'meshrooms-release-files-'));
  try {
    mkdirSync(join(root, 'server/browser'), { recursive: true });
    // An asset directory beside helper.ts must never shadow the imported source module.
    mkdirSync(join(root, 'server/browser/helper'));
    writeFileSync(join(root, 'server/browser/main.ts'), "import { x } from 'left-pad';\nimport './helper';\nconsole.log(x);\n");
    writeFileSync(join(root, 'server/browser/helper.ts'), "export const page = new URL('./missing.md', import.meta.url);\n");
    expect(() => releaseFiles(root, 'server/browser/main.ts')).toThrow(/package "left-pad"[\s\S]*missing "\.\/missing\.md"|missing "\.\/missing\.md"[\s\S]*package "left-pad"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('every operator command the coordinator ships is in the release', () => {
  const root = resolve(import.meta.dir, '..');
  const files = releaseFiles(root);
  const dir = join(root, 'server/browser');
  const commands = readdirSync(dir).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts')
    && readFileSync(join(dir, name), 'utf8').includes('import.meta.main')).map(name => `server/browser/${name}`);
  expect(commands).toContain('server/browser/rooms.ts');
  for (const command of commands) expect(files).toContain(command);
});

test('#468: every shipped systemd unit ExecStart script target is included in the release', () => {
  const root = resolve(import.meta.dir, '..');
  const files = releaseFiles(root);
  const targets = unitScriptTargets(root);
  expect(targets.map(t => ({ unit: t.unit, target: t.target }))).toEqual([
    { unit: 'deploy/systemd/meshrooms-admin.service', target: 'server/browser/admin-main.ts' },
    { unit: 'deploy/systemd/meshrooms-backup.service', target: 'deploy/backup/backup-admission.ts' },
    { unit: 'deploy/systemd/meshrooms-browser.service', target: 'server/browser/main.ts' },
  ]);
  expect(verifyUnitScripts(root, files)).toEqual(targets);
});

test('#468: verifyUnitScripts and verifyReleaseStage fail loudly when a unit ExecStart target is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-release-stage-'));
  try {
    mkdirSync(join(dir, 'deploy/systemd'), { recursive: true });
    writeFileSync(
      join(dir, 'deploy/systemd/meshrooms-backup.service'),
      '[Service]\nExecStart=/opt/meshrooms/bin/bun /opt/meshrooms/backup/backup-admission.ts backup\n',
    );
    expect(() => verifyUnitScripts(dir, ['server/browser/main.ts'])).toThrow(/meshrooms-backup\.service.*deploy\/backup\/backup-admission\.ts/);
    expect(() => verifyReleaseStage(dir)).toThrow(/meshrooms-backup\.service.*deploy\/backup\/backup-admission\.ts/);

    // Once the script is present in the stage directory, verification passes.
    mkdirSync(join(dir, 'deploy/backup'), { recursive: true });
    writeFileSync(join(dir, 'deploy/backup/backup-admission.ts'), "import { existsSync } from 'node:fs';\nconsole.log(existsSync('.'));\n");
    expect(verifyReleaseStage(dir).map(t => t.target)).toEqual(['deploy/backup/backup-admission.ts']);

    // If the script imports a missing local module, stage verification still fails.
    writeFileSync(join(dir, 'deploy/backup/backup-admission.ts'), "import './missing-helper';\n");
    expect(() => verifyReleaseStage(dir)).toThrow(/missing "\.\/missing-helper"/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#468: release tarball archive contains every systemd unit ExecStart target and deploy-browser.sh verifies the stage', () => {
  const root = resolve(import.meta.dir, '..');
  const deployScript = readFileSync(join(root, 'scripts/deploy-browser.sh'), 'utf8');
  expect(deployScript).toContain('bun "$repo/scripts/release-files.ts" --verify-stage "$stage"');

  const files = releaseFiles(root);
  const targets = unitScriptTargets(root);
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-release-tar-'));
  try {
    const tarPath = join(dir, 'release.tar');
    const stageDir = join(dir, 'stage');
    mkdirSync(stageDir);
    const archived = spawnSync(
      'git',
      ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar', '-o', tarPath, 'HEAD', '--', ...files, 'website', 'deploy', '.bun-version'],
      { cwd: root, encoding: 'utf8' },
    );
    expect(archived.status).toBe(0);

    // GNU tar treats the colon in a Windows drive letter as a remote host separator.
    const listed = spawnSync('tar', ['-tf', 'release.tar'], { cwd: dir, encoding: 'utf8' });
    expect(listed.status).toBe(0);
    const tarEntries = new Set(listed.stdout.split(/\r?\n/).map(line => line.replace(/^\.\//, '').trim()).filter(Boolean));
    for (const { target } of targets) {
      expect(tarEntries.has(target)).toBe(true);
    }

    const extracted = spawnSync('tar', ['-xf', 'release.tar', '-C', 'stage'], { cwd: dir, encoding: 'utf8' });
    expect(extracted.status).toBe(0);
    expect(verifyReleaseStage(stageDir).map(t => t.target)).toEqual(targets.map(t => t.target));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
