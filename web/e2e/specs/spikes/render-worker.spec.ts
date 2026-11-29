import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { attachGuards } from '../../fixtures/guards';
import { startStaticCspServer } from '../../fixtures/static-csp';
import { buildAngularSpikeApp } from './spike-builder';

test.describe('M0b renderer-worker bundling spike', () => {
  test('production build excludes render.worker (Decision #28), while spike/e2e bundles & runs OffscreenCanvas + MessagePort under CSP', async ({ page }) => {
    const webRoot = resolve(import.meta.dirname, '..', '..', '..');
    const prodAssetsDir = join(webRoot, 'dist-served', 'assets');
    expect(existsSync(prodAssetsDir), 'Run build:shaped before render-worker spike').toBe(true);

    const prodAssets = readdirSync(prodAssetsDir);
    expect(prodAssets.some(name => /render[.-]worker/i.test(name))).toBe(false);
    for (const name of prodAssets.filter(n => n.endsWith('.js'))) {
      const content = readFileSync(join(prodAssetsDir, name), 'utf8');
      expect(content.includes('meshrooms-render')).toBe(false);
    }

    const spike = buildAngularSpikeApp({
      name: 'render-worker',
      includeRenderWorker: true,
      allowRenderWorker: true,
      files: {
        'main.ts': `
          import { Component, ElementRef, signal, viewChild } from '@angular/core';
          import { bootstrapApplication } from '@angular/platform-browser';

          @Component({
            selector: 'mr-root',
            template: \`
              <main>
                <h1>Render Worker Spike</h1>
                <canvas #stage width="120" height="80"></canvas>
                <p data-testid="status">{{ status() }}</p>
              </main>
            \`,
          })
          class RenderSpikeApp {
            private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('stage');
            protected readonly status = signal('booting');

            ngAfterViewInit(): void {
              const worker = new Worker(new URL('./render/render.worker', import.meta.url), {
                type: 'module',
                name: 'meshrooms-render',
              });
              const offscreen = this.canvas().nativeElement.transferControlToOffscreen();
              const channel = new MessageChannel();

              const api = {
                worker,
                port: channel.port1,
                async pingAndDraw() {
                  const pong = await new Promise<unknown>((resolveMsg, rejectMsg) => {
                    worker.addEventListener('error', ev => rejectMsg(new Error(ev.message || 'worker error')));
                    worker.addEventListener('message', ev => {
                      const d = ev.data as { type?: string };
                      if (d?.type === 'pong') resolveMsg(d);
                    });
                    worker.postMessage({ type: 'ping' });
                  });
                  const ready = await new Promise<unknown>(resolveReady => {
                    worker.addEventListener('message', ev => {
                      const d = ev.data as { type?: string };
                      if (d?.type === 'canvas-ready') resolveReady(d);
                    });
                    worker.postMessage(
                      { type: 'init-canvas', canvas: offscreen, port: channel.port2, width: 120, height: 80, dpr: 2 },
                      [offscreen, channel.port2],
                    );
                  });
                  channel.port1.start();
                  const portPong = await new Promise<unknown>(resolvePort => {
                    channel.port1.onmessage = ev => {
                      if ((ev.data as { type?: string })?.type === 'port-pong') resolvePort(ev.data);
                    };
                    channel.port1.postMessage({ type: 'port-ping' });
                  });
                  const drawn = await new Promise<unknown>(resolveDraw => {
                    channel.port1.onmessage = ev => {
                      if ((ev.data as { type?: string })?.type === 'drawn') resolveDraw(ev.data);
                    };
                    channel.port1.postMessage({
                      type: 'draw',
                      seq: 1,
                      rects: [{ x: 0, y: 0, w: 40, h: 40, fill: '#285de5' }],
                    });
                  });
                  return { pong, ready, portPong, drawn };
                },
              };
              (window as unknown as { __mrRenderSpike?: typeof api }).__mrRenderSpike = api;
              this.status.set('ready');
            }
          }

          bootstrapApplication(RenderSpikeApp).catch(err => console.error(err));
        `,
      },
    });

    const srv = await startStaticCspServer({ distDir: spike.servedDir });
    try {
      const workerEntry = spike.entries.find(e => e.kind === 'worker' || /worker-[A-Za-z0-9_-]+\.js$/.test(e.file));
      expect(workerEntry).toBeTruthy();
      expect(workerEntry!.gzipBytes).toBeLessThanOrEqual(40 * 1024);
      console.log(`[render-worker-spike] worker=${workerEntry!.file} raw=${workerEntry!.rawBytes}B gzip=${workerEntry!.gzipBytes}B`);

      // Also assert that the production gate rejects a build referencing meshrooms-render
      const { shapeOutput } = await import('../../../tools/shape-output');
      expect(() =>
        shapeOutput({
          buildDir: join(spike.tempDir, 'dist'),
          outDir: join(spike.tempDir, 'dist-prod-check'),
          publicDir: join(spike.tempDir, 'public'),
          licensesOut: join(spike.tempDir, 'lic-check.txt'),
          isE2e: false,
          allowRenderWorker: false,
        }),
      ).toThrow(/renderer worker/i);

      const guards = await attachGuards(page, srv.origin);
      await page.goto(`${srv.origin}/`);
      await expect(page.getByTestId('status')).toHaveText('ready');

      const result = await page.evaluate(async () => {
        const api = (window as unknown as { __mrRenderSpike: { pingAndDraw(): Promise<unknown> } }).__mrRenderSpike;
        return api.pingAndDraw();
      });

      expect(result).toEqual({
        pong: { type: 'pong', kind: 'meshrooms-render' },
        ready: { type: 'canvas-ready', ok: true },
        portPong: { type: 'port-pong', hasContext: true },
        drawn: { type: 'drawn', seq: 1, rectCount: 1, nonZeroAlpha: 16 },
      });

      await guards.assertClean();
    } finally {
      await srv.close();
      spike.cleanup();
    }
  });
});
