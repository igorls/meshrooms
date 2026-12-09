/** ci:local runs the CI workflow's commands: the two lists are compared here, so neither drifts from the other. */
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ciSteps, LANES, type Lane, missingSetup, missingTools, parseLanes, workflowCommand } from './ci-local';

/**
 * The workflow's commands and actions. Each line of a literal `run: |` block is a command; a folded `run: >` block is one.
 * `$RUNNER_TEMP` is written as ci-local's `{temp}`, and the quotes around it and around `$GITHUB_STEP_SUMMARY` dropped.
 */
function workflowParts(yaml: string) {
  const commands: string[] = [], actions: string[] = [];
  let block: { indent: number; folded: boolean; lines: string[] } | undefined;
  const close = () => { if (block?.folded && block.lines.length) commands.push(block.lines.join(' ')); block = undefined; };
  for (const line of yaml.split(/\r?\n/)) {
    const indent = line.length - line.trimStart().length;
    if (block && line.trim() && indent <= block.indent) close();
    if (block) {
      const text = line.trim();
      if (text && !text.startsWith('#')) (block.folded ? block.lines.push(text) : commands.push(text));
      continue;
    }
    const key = /^(\s*)(- )?(run|uses): *(.*)$/.exec(line);
    if (!key) continue;
    const value = key[4].replace(/\s+#.*$/, '').trim();
    if (key[3] === 'uses') actions.push(value.split('@')[0]);
    else if (/^[|>][-+]?$/.test(value)) block = { indent: key[1].length + (key[2] ? 2 : 0), folded: value.startsWith('>'), lines: [] };
    else commands.push(value.replace(/^(["'])(.*)\1$/, '$2'));
  }
  close();
  const plain = (command: string) => command.replace(/"\$RUNNER_TEMP\/([^"]*)"/g, '{temp}/$1').replace(/"\$GITHUB_STEP_SUMMARY"/g, '$GITHUB_STEP_SUMMARY');
  return { commands: new Set(commands.map(plain)), actions: new Set(actions) };
}
const workflow = () => workflowParts(readFileSync(join(import.meta.dir, '../.github/workflows/ci.yml'), 'utf8'));

/** CI splits the Playwright e2e projects across four 2-worker shards; ci:local runs the same two projects in one pass. */
const E2E_SHARD_FLAGS = ' --shard=${{ matrix.shard }}/4 --workers=2';
const expectedWorkflowLine = (step: ReturnType<typeof ciSteps>[number]) =>
  workflowCommand(step) + (step.name === 'e2e' ? E2E_SHARD_FLAGS : '');

/**
 * Workflow lines ci:local does not run, each written out in full with the reason. A line is matched whole, so a check
 * added inside a loop, behind a variable or in a new script block is a new line, and fails the test until it is placed.
 */
const NOT_IN_CI_LOCAL: Record<string, string[]> = {
  'setup, done once (CONTRIBUTING.md)': ['bun install --frozen-lockfile', 'bun run web:install'],
  'picks the optional lanes a pull request needs (scripts/ci-changes.ts); ci:local runs on the checkout, lanes by flag': ['bun scripts/ci-changes.ts'],
  'the workflow\'s status gate over its own jobs (scripts/ci-ok.ts), and its refusal of a pull request from a fork': [
    'bun scripts/ci-ok.ts',
    'echo "::error::Pull requests from forks do not run on the self-hosted runner, so nothing was checked. A maintainer reruns the change from a branch of this repository."',
    'exit 1',
  ],
  'these files are in test:source': ['bun test ./scripts/check-public.test.ts ./scripts/export-public.test.ts'],
  'installs the pinned gitleaks on the runner; --tools asks for gitleaks on PATH instead': [
    'archive={temp}/gitleaks.tar.gz',
    'curl -fsSL -o "$archive" "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz"',
    'echo "${GITLEAKS_SHA256}  $archive" | sha256sum -c -',
    'mkdir -p {temp}/bin',
    'tar -xzf "$archive" -C {temp}/bin gitleaks',
    'echo {temp}/bin >> "$GITHUB_PATH"',
  ],
  'chooses the privacy gate\'s flags by repository; ci:local chooses by whether internal/ exists': ['if [[ $DEV_REPO == true ]]; then', 'else', 'fi'],
  'copies the export manifest to the job summary': ["sed -n '1,10p' {temp}/public-export/MANIFEST.md >> $GITHUB_STEP_SUMMARY"],
  'packs and unpacks the e2e build the four Playwright shards share': [
    'tar -czf {temp}/e2e-build.tar.gz web/dist-served dist/agent',
    'tar -xzf {temp}/e2e-build/e2e-build.tar.gz',
  ],
  'installs Playwright\'s Chromium on the runner (CONTRIBUTING.md: `bunx playwright install chromium`); its system libraries are installed on the runner (docs/self-hosted-runner.md)': [
    'bunx playwright install chromium',
  ],
  'the hosted Linux desktop job installs Playwright\'s Chromium and the app\'s system packages with apt (CONTRIBUTING.md: `bunx playwright install chromium`)': [
    'bunx playwright install --with-deps chromium',
    'sudo apt-get -o Acquire::Retries=3 update',
    'sudo apt-get -o Acquire::Retries=3 install -y --no-install-recommends libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev xvfb dbus',
  ],
  'the Linux desktop job\'s link, notification and approval smokes: they need Xvfb and a D-Bus session': [
    'mkdir -p .impeccable/review',
    'data=$(mktemp -d)',
    'MESHROOMS_RELAY_ENABLED=1 MESHROOMS_RELAY_SECRET="$(openssl rand -hex 32)" \\',
    'coordinator=$!',
    'trap \'kill "$coordinator" 2>/dev/null || true\' EXIT',
    ...[['14336', 'join-link'], ['14337', 'notifications'], ['14338', 'approvals']].flatMap(([port, smoke]) => [
      `MESHROOMS_BROWSER_PORT=${port} MESHROOMS_BROWSER_DATA="$data" bun run server/browser/main.ts > .impeccable/review/coordinator-${smoke}.log 2>&1 &`,
      `for _ in $(seq 1 40); do curl -fsS http://127.0.0.1:${port}/api/lobby/health && break; sleep 0.5; done`,
      `MESHROOMS_BROWSER_TEST_ORIGIN=http://127.0.0.1:${port} dbus-run-session -- xvfb-run -a node scripts/${smoke}-smoke.mjs`,
    ]),
  ],
  'the Windows job\'s ignored tests write the Run key of the user running them; ci:local runs the others': ['cargo test --locked -- --include-ignored'],
  'the Windows installer build, made for download and hashed; not a check of the code': [
    'bun run desktop:bridge',
    'Remove-Item -LiteralPath desktop/src-tauri/target/release/bundle -Recurse -Force -ErrorAction SilentlyContinue',
    'bun run desktop:build',
    "if ($LASTEXITCODE -ne 0) { throw 'The installer build failed.' }",
    '$changed = git status --porcelain --untracked-files=no',
    "if ($changed) { $changed; throw 'Building the app changed tracked files.' }",
    "$dir = 'desktop/src-tauri/target/release/bundle/nsis'",
    "$setup = @(Get-ChildItem -LiteralPath $dir -Filter '*-setup.exe')",
    'if ($setup.Count -ne 1) { throw "Expected one installer in $dir, found $($setup.Count)." }',
    "$line = (Get-FileHash -LiteralPath $setup[0].FullName -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + $setup[0].Name",
    '[IO.File]::WriteAllText((Join-Path $dir \'SHA256SUMS.txt\'), "$line`n", [Text.UTF8Encoding]::new($false))',
    '"Windows installer: ``$line``" >> $env:GITHUB_STEP_SUMMARY',
  ],
};
/** The actions the workflow uses, and why none of them is a check ci:local must run. */
const ACTIONS: Record<string, string> = {
  'actions/checkout': 'the checkout ci:local runs in',
  'oven-sh/setup-bun': 'Bun from .bun-version (CONTRIBUTING.md)',
  'actions/setup-node': 'Node for the Angular CLI (CONTRIBUTING.md)',
  'Swatinem/rust-cache': 'a build cache for the desktop jobs',
  'actions/upload-artifact': 'keeps a job\'s files for download',
  'actions/download-artifact': 'fetches the e2e build made once by the build job',
};

const allLanes = new Set<Lane>(['default', ...LANES]);
const localCommands = () => new Set([true, false].flatMap(devRepo => ciSteps(allLanes, devRepo).map(expectedWorkflowLine)));

test('every ci:local command is a command of the CI workflow', () => {
  const { commands } = workflow();
  for (const devRepo of [true, false]) {
    for (const step of ciSteps(allLanes, devRepo)) expect({ step: step.name, inWorkflow: commands.has(expectedWorkflowLine(step)) }).toEqual({ step: step.name, inWorkflow: true });
  }
});

test('every line of the CI workflow is a ci:local command or listed whole with the reason it is not, and so is every action', () => {
  const { commands, actions } = workflow();
  const listed = new Set(Object.values(NOT_IN_CI_LOCAL).flat());
  const local = localCommands();
  expect([...commands].filter(command => !local.has(command) && !listed.has(command))).toEqual([]);
  expect([...listed].filter(line => !commands.has(line))).toEqual([]);
  expect([...actions].filter(action => !(action in ACTIONS))).toEqual([]);
});

test('the workflow reader sees literal and folded blocks, quoted commands and actions, so neither hides a check', () => {
  const parts = workflowParts([
    'jobs:', '  a:', '    steps:',
    '      - uses: some/action@abc123 # v1',
    '      - run: bun run check',
    '      - run: "bun run build"',
    '      - run: |', '          # a comment', '          for f in a b; do bun test "$f"; done', '          bun scripts/x.ts "$RUNNER_TEMP/out" | tee -a "$GITHUB_STEP_SUMMARY"',
    '      - name: folded', '        run: >-', '          bun run e2e', '          --project=one',
    '      - run: bun run last',
  ].join('\n'));
  expect([...parts.commands]).toEqual(['bun run check', 'bun run build', 'for f in a b; do bun test "$f"; done',
    'bun scripts/x.ts {temp}/out | tee -a $GITHUB_STEP_SUMMARY', 'bun run e2e --project=one', 'bun run last']);
  expect([...parts.actions]).toEqual(['some/action']);
});

test('the source tests\' output goes to a log, and the retried tests are listed from it even after a failure', () => {
  const steps = ciSteps(new Set(['default']), true);
  const at = steps.findIndex(step => step.name === 'test:source');
  expect(workflowCommand(steps[at])).toBe('bun run test:source 2>&1 | tee {temp}/test-source.log');
  expect(steps[at + 1]).toMatchObject({ cmd: ['bun', 'scripts/test-retries.ts', '{temp}/test-source.log'], always: true });
  expect(workflowCommand(steps[at + 1])).toBe('bun scripts/test-retries.ts {temp}/test-source.log | tee -a $GITHUB_STEP_SUMMARY');
  expect(ciSteps(new Set(['default', 'perf']), true).at(-1)!.cmd.join(' ')).toBe('bun run web:perf -- --runs=3');
});

test('the default lane is what CONTRIBUTING.md lists, the fast lane\'s commands first, and needs no tool but Node', () => {
  const steps = ciSteps(new Set(['default']), true);
  expect(steps.map(step => step.cmd.join(' '))).toEqual([
    'bun run check', 'bun run test:source', 'bun scripts/test-retries.ts {temp}/test-source.log', 'bun run web:test', 'bun scripts/check-public.ts --require-terms',
    'bun run web:check', 'bun run build', 'bun run build:agent',
  ]);
  const contributing = readFileSync(join(import.meta.dir, '../CONTRIBUTING.md'), 'utf8');
  for (const step of steps.filter(step => step.cmd[1] === 'run')) expect(contributing).toContain(step.cmd.join(' '));
  expect(new Set(steps.map(step => step.cmd[0]))).toEqual(new Set(['bun']));
  expect(missingTools(steps, tool => tool === 'node' ? 'node' : null, () => 24)).toEqual([]);
  expect(missingTools(steps, () => null, () => 0)).toEqual(['node (22 or newer)']);
  expect(missingTools(steps, () => 'found', () => 20)).toEqual(['node 22 or newer (found 20)']);
});

test('a lane\'s missing tools are named', () => {
  const steps = ciSteps(new Set(['default', 'tools', 'desktop']), true);
  expect(missingTools(steps, tool => tool === 'node' ? 'node' : null, () => 24).sort()).toEqual(['bash', 'cargo', 'gitleaks', 'shellcheck']);
  expect(ciSteps(new Set(['default', 'tools']), true).find(step => step.name === 'privacy gate')?.cmd.join(' '))
    .toBe('bun scripts/check-public.ts --require-terms --require-gitleaks');
});

test('an install CONTRIBUTING.md asks for and this checkout lacks is named with its command', () => {
  const root = mkdtempSync(join(tmpdir(), 'meshrooms-ci-local-'));
  try {
    expect(missingSetup(root)).toEqual(['node_modules (bun install --frozen-lockfile)', 'web/node_modules (bun run web:install)']);
    mkdirSync(join(root, 'node_modules')); mkdirSync(join(root, 'web/node_modules'), { recursive: true });
    expect(missingSetup(root)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lanes come from flags', () => {
  expect([...parseLanes([]).lanes]).toEqual(['default']);
  expect([...parseLanes(['--all']).lanes]).toEqual(['default', ...LANES]);
  expect(parseLanes(['--e2e', '--list'])).toEqual({ lanes: new Set(['default', 'e2e']), list: true });
  expect(() => parseLanes(['--default'])).toThrow(/Unknown option/);
  expect(() => parseLanes(['e2e'])).toThrow(/Unknown option/);
});
