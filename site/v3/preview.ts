// Local preview of the v3 landing page: `bun site/v3/preview.ts`, then open http://127.0.0.1:4894/.
//   /              the v3 page, built fresh from site/v3/ into .local/site-v3/ on each load
//   everything else as committed in website/ (assets, /pt/, /privacy/)
// Served with the production site's headers (deploy/nginx/meshrooms.conf), so anything the live
// Content-Security-Policy would block is blocked here too.

import { join } from "node:path";
import { buildV3 } from "./build";

const PORT = Number(process.env.PORT ?? 4894);
const SITE = join(import.meta.dir, "../../website");
await buildV3();
const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-cache",
};
const notFound = () => new Response(Bun.file(join(SITE, "404.html")), { status: 404, headers: HEADERS });

const V3_ROOT = new Set(["/", "/styles.css", "/main.js", "/desktop.ps1"]);

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname.includes("..")) return notFound();
    if (pathname === "/pt" || pathname === "/privacy") return Response.redirect(`${pathname}/`, 301);
    // Rebuild on each page load, so an edit in site/v3/ shows on refresh. A fresh process, because this one has
    // already loaded content.ts and page.ts and would keep rendering the old ones.
    if (pathname === "/") await Bun.spawn(["bun", join(import.meta.dir, "build.ts")], { stdout: "ignore" }).exited;
    const root = V3_ROOT.has(pathname) ? join(import.meta.dir, "../../.local/site-v3") : SITE;
    const rel = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
    const file = Bun.file(join(root, rel));
    const headers = pathname === "/desktop.ps1" ? { ...HEADERS, "Content-Type": "text/plain" } : HEADERS;
    return (await file.exists()) ? new Response(file, { headers }) : notFound();
  },
});

console.log(`v3 at /: http://127.0.0.1:${PORT}/`);
