import { expect, type Page } from '@playwright/test';

export interface GuardOptions {
  allowStatuses?: RegExp[];
  allowConsoleErrors?: RegExp[];
  /** Tolerated in-page CSP violations, matched against <directive>: <blockedURI> (the compat specs use it for React-only defects). */
  allowCspViolations?: RegExp[];
}

export interface PageGuard {
  assertClean(): Promise<void>;
}

export async function attachGuards(page: Page, origin: string, options: GuardOptions = {}): Promise<PageGuard> {
  const isWebkit = page.context().browser()?.browserType().name() === 'webkit';
  const cspViolations: string[] = [];
  const errors: string[] = [];
  const failedRequests: string[] = [];
  const thirdPartyRequests: string[] = [];
  // A command sent on a connection that has just been replaced is answered 409 `session-stale`, and the page reconnects.
  // That is the designed recovery, so each one is forgiven, with the one console line the browser prints for it.
  const STALE_CONSOLE = 'console.error: Failed to load resource: the server responded with a status of 409 (Conflict)';
  const staleChecks: Promise<void>[] = [];
  let staleSessions = 0;

  await page.addInitScript(() => {
    const w = window as unknown as { __mrCspViolations?: string[] };
    w.__mrCspViolations = [];
    document.addEventListener('securitypolicyviolation', ev => {
      w.__mrCspViolations?.push(`${ev.violatedDirective}: ${ev.blockedURI || '(inline)'}`);
    });
  });

  page.on('pageerror', err => {
    errors.push(`pageerror: ${err.message}`);
  });

  page.on('console', msg => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (isWebkit && /Viewport argument key "interactive-widget" not recognized and ignored\./.test(text)) return;
    if (options.allowConsoleErrors?.some(re => re.test(text))) return;
    errors.push(`console.error: ${text}`);
  });

  page.on('worker', worker => {
    worker.on('console', msg => {
      if (msg.type() === 'error') {
        errors.push(`worker console.error: ${msg.text()}`);
      }
    });
  });

  page.on('request', req => {
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) return;
    try {
      const parsed = new URL(url);
      const expected = new URL(origin);
      if (parsed.host !== expected.host) {
        thirdPartyRequests.push(url);
      }
    } catch {
      // ignore non-URL requests
    }
  });

  page.on('response', res => {
    const url = res.url();
    if (!url.startsWith(origin)) return;
    const path = new URL(url).pathname;
    if ((path.startsWith('/assets/') || path.startsWith('/api/')) && res.status() >= 400) {
      const key = `${res.status()} ${path}`;
      if (options.allowStatuses?.some(re => re.test(key))) return;
      if (res.status() !== 409 || path !== '/api/lobby') {
        failedRequests.push(key);
        return;
      }
      staleChecks.push(
        res
          .json()
          .then(
            (body: { code?: unknown }) => body.code === 'session-stale',
            () => false
          )
          .then(stale => {
            if (stale) staleSessions++;
            else failedRequests.push(key);
          })
      );
    }
  });

  return {
    async assertClean() {
      const domViolations = await page.evaluate(() => {
        const w = window as unknown as { __mrCspViolations?: string[] };
        return w.__mrCspViolations ?? [];
      }).catch(() => [] as string[]);

      const allViolations = [...cspViolations, ...domViolations].filter(v => !options.allowCspViolations?.some(re => re.test(v)));
      expect(allViolations, 'CSP violations detected').toEqual([]);
      await Promise.all(staleChecks);
      for (let left = staleSessions; left > 0; left--) {
        const at = errors.indexOf(STALE_CONSOLE);
        if (at < 0) break;
        errors.splice(at, 1);
      }
      expect(errors, 'Page/console/worker errors detected').toEqual([]);
      expect(failedRequests, 'Failed same-origin requests detected').toEqual([]);
      expect(thirdPartyRequests, 'Third-party requests detected').toEqual([]);
    },
  };
}
