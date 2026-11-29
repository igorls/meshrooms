import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startCoordinator } from '../fixtures/coordinator';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const reactDist = resolve(repoRoot, 'dist');
if (!existsSync(resolve(reactDist, 'index.html'))) {
  throw new Error('Build React UI first (`bun run build`) so dist/ exists.');
}

const scratchData = mkdtempSync(join(tmpdir(), 'mr-react-golden-coord-'));
// server/browser/store.ts reads MESHROOMS_BROWSER_DATA
process.env['MESHROOMS_BROWSER_DATA'] = scratchData;

const port = Number(process.env['MR_REACT_GOLDEN_PORT'] || 4560);
const coord = await startCoordinator({ port, distDir: reactDist, relay: false });

try {
  const res = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${repoRoot}:/work`,
      '-w',
      '/work',
      '-e',
      `MR_REACT_GOLDEN_PORT=${port}`,
      'mcr.microsoft.com/playwright:v1.65.1-noble',
      'node',
      '/work/web/e2e/visual/capture-react-goldens.mjs',
    ],
    {
      cwd: repoRoot,
      stdio: 'inherit',
    },
  );
  if (res.status !== 0) {
    throw new Error(`Docker golden capture exited with status ${res.status}`);
  }
} finally {
  await coord.stop();
  rmSync(scratchData, { recursive: true, force: true });
}
