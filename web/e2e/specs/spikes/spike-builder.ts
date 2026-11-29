import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { shapeOutput, type ShapeOptions } from '../../../tools/shape-output';

export interface SpikeBuildResult {
  tempDir: string;
  servedDir: string;
  entries: Array<{ file: string; kind: string; rawBytes: number; gzipBytes: number }>;
  cleanup(): void;
}

/**
 * Compiles an isolated Angular 22.3 zoneless spike app in a temp workspace using the
 * workspace's `@angular/build:application` toolchain and shapes it via `shapeOutput`.
 */
export function buildAngularSpikeApp(options: {
  name: string;
  files: Record<string, string>;
  stylesCss?: string;
  includeRenderWorker?: boolean;
  allowRenderWorker?: boolean;
}): SpikeBuildResult {
  const webRoot = resolve(import.meta.dirname, '..', '..', '..');
  const tempDir = mkdtempSync(join(tmpdir(), `mr-spike-${options.name}-`));
  const srcDir = join(tempDir, 'src');
  const appDir = join(srcDir, 'app');
  mkdirSync(appDir, { recursive: true });

  // Symlink node_modules (junction on Windows avoids admin rights)
  symlinkSync(join(webRoot, 'node_modules'), join(tempDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(join(tempDir, 'public'), { recursive: true });
  copyFileSync(join(webRoot, 'public', 'favicon.svg'), join(tempDir, 'public', 'favicon.svg'));

  const indexHtml = readFileSync(join(webRoot, 'src', 'index.html'), 'utf8');
  writeFileSync(join(srcDir, 'index.html'), indexHtml, 'utf8');
  writeFileSync(join(srcDir, 'styles.css'), options.stylesCss ?? 'body { margin: 0; font-family: sans-serif; }\n', 'utf8');

  if (options.includeRenderWorker) {
    mkdirSync(join(srcDir, 'render'), { recursive: true });
    copyFileSync(join(webRoot, 'src', 'render', 'render.worker.ts'), join(srcDir, 'render', 'render.worker.ts'));
  }

  for (const [relPath, content] of Object.entries(options.files)) {
    const dest = join(srcDir, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, 'utf8');
  }

  writeFileSync(
    join(tempDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compileOnSave: false,
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'preserve',
          moduleResolution: 'bundler',
          isolatedModules: true,
          skipLibCheck: true,
          experimentalDecorators: true,
          importHelpers: true,
          lib: ['ES2024', 'DOM', 'DOM.Iterable'],
          types: [],
        },
        angularCompilerOptions: {
          enableI18nLegacyMessageIdFormat: false,
          strictTemplates: true,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    join(tempDir, 'tsconfig.app.json'),
    JSON.stringify(
      {
        extends: './tsconfig.json',
        compilerOptions: { types: [] },
        include: ['src/**/*.ts', 'src/**/*.d.ts'],
        exclude: ['src/render/**/*.ts'],
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    join(tempDir, 'tsconfig.worker.json'),
    JSON.stringify(
      {
        extends: './tsconfig.json',
        compilerOptions: {
          lib: ['ES2024', 'WebWorker'],
          types: [],
        },
        include: ['src/render/**/*.ts'],
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    join(tempDir, 'angular.json'),
    JSON.stringify(
      {
        $schema: './node_modules/@angular/cli/lib/config/schema.json',
        version: 1,
        cli: { packageManager: 'bun', analytics: false },
        newProjectRoot: 'projects',
        projects: {
          spike: {
            projectType: 'application',
            root: '',
            sourceRoot: 'src',
            prefix: 'mr',
            architect: {
              build: {
                builder: '@angular/build:application',
                options: {
                  browser: 'src/main.ts',
                  index: 'src/index.html',
                  tsConfig: 'tsconfig.app.json',
                  outputPath: { base: 'dist' },
                  styles: ['src/styles.css'],
                  preserveSymlinks: true,
                  webWorkerTsConfig: 'tsconfig.worker.json',
                  define: {
                    MR_PERF_HOOKS: 'true',
                  },
                },
                configurations: {
                  e2e: {
                    outputHashing: 'all',
                    optimization: {
                      scripts: true,
                      styles: { minify: true, inlineCritical: false },
                      fonts: false,
                    },
                    sourceMap: false,
                    extractLicenses: true,
                    subresourceIntegrity: false,
                    security: { autoCsp: false },
                  },
                },
                defaultConfiguration: 'e2e',
              },
            },
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    join(tempDir, 'package.json'),
    JSON.stringify({ name: `spike-${options.name}`, private: true, type: 'module' }),
    'utf8',
  );

  const ngEntry = join(webRoot, 'node_modules', '@angular', 'cli', 'bin', 'ng.js');
  const res = spawnSync('node', [ngEntry, 'build', '--configuration', 'e2e'], {
    cwd: tempDir,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    rmSync(tempDir, { recursive: true, force: true });
    throw new Error(`ng build failed for spike ${options.name}:\n${res.stdout}\n${res.stderr}`);
  }

  const servedDir = join(tempDir, 'dist-served');
  const shapeOpts: ShapeOptions = {
    buildDir: join(tempDir, 'dist'),
    outDir: servedDir,
    publicDir: join(tempDir, 'public'),
    licensesOut: join(tempDir, 'licenses.txt'),
    isE2e: true,
    allowRenderWorker: options.allowRenderWorker ?? false,
  };
  const shaped = shapeOutput(shapeOpts);

  return {
    tempDir,
    servedDir,
    entries: shaped.size.entries,
    cleanup() {
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}
