import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join, resolve } from 'node:path';

const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

export interface StaticCspServer {
  readonly origin: string;
  close(): Promise<void>;
}

export async function startStaticCspServer(options: {
  distDir?: string;
  isLocal?: boolean;
} = {}): Promise<StaticCspServer> {
  const distDir =
    options.distDir ??
    process.env['MESHROOMS_E2E_UI_DIR'] ??
    resolve(import.meta.dirname, '..', '..', 'dist-served');
  const indexRaw = readFileSync(join(distDir, 'index.html'), 'utf8');

  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;

    if (path === '/manifest.webmanifest' || path === '/sw.js') {
      const filePath = join(distDir, path.slice(1));
      if (!existsSync(filePath)) {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type':
          path === '/sw.js'
            ? 'text/javascript; charset=utf-8'
            : 'application/manifest+json; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...(path === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      });
      res.end(readFileSync(filePath));
      return;
    }

    if (path.startsWith('/icons/')) {
      const name = path.slice('/icons/'.length);
      if (!/^[A-Za-z0-9_-]+\.png$/.test(name)) {
        res.writeHead(404).end('Not found');
        return;
      }
      const filePath = join(distDir, 'icons', name);
      if (!existsSync(filePath)) {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      });
      res.end(readFileSync(filePath));
      return;
    }

    if (path.startsWith('/assets/')) {
      const name = path.slice('/assets/'.length);
      if (!/^[A-Za-z0-9._-]{1,200}$/.test(name)) {
        res.writeHead(404).end('Not found');
        return;
      }
      const filePath = join(distDir, 'assets', name);
      if (!existsSync(filePath)) {
        res.writeHead(404).end('Not found');
        return;
      }
      const ext = name.slice(name.lastIndexOf('.'));
      res.writeHead(200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      });
      res.end(readFileSync(filePath));
      return;
    }

    const nonce = randomBytes(16).toString('base64');
    let html = indexRaw.replaceAll('__MESHROOMS_CSP_NONCE__', nonce);
    if (options.isLocal) {
      html = html.replace('<head>', '<head>\n    <meta name="meshrooms-source" content="local" />');
    }

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        `default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self' 'nonce-${nonce}'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    });
    res.end(html);
  });

  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind static CSP server');
  }
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    close: () => new Promise<void>(r => server.close(() => r())),
  };
}
