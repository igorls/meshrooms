// Local preview of the public site layout: `bun site/v2/preview.ts`.
//   /              the v2 page, built fresh from site/v2/ into .local/site-v2/
//   /pt/ and others, as committed in website/ (run `bun run build:site` so /pt/styles.css exists)
//   /v2/           redirects to /
// Served with the production site's headers (deploy/nginx/meshrooms.conf), so anything the live
// Content-Security-Policy would block is blocked here too.

import { join } from "node:path";
import { buildV2 } from "./build";

const PORT = Number(process.env.PORT ?? 4893);
const SITE = join(import.meta.dir, "../../website");
await buildV2();
const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-cache",
};
const notFound = () => new Response(Bun.file(join(SITE, "404.html")), { status: 404, headers: HEADERS });

const V2_ROOT = new Set(["/", "/styles.css", "/main.js", "/desktop.ps1"]);

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname.includes("..")) return notFound();
    if (pathname === "/v2" || pathname === "/v2/") return Response.redirect("/", 301);
    if (pathname === "/pt" || pathname === "/privacy") return Response.redirect(`${pathname}/`, 301);
    // Rebuild on each page load, so an edit in site/v2/ shows on refresh. A fresh process, because this one has
    // already loaded content.ts and page.ts and would keep rendering the old ones.
    if (pathname === "/") await Bun.spawn(["bun", join(import.meta.dir, "build.ts")], { stdout: "ignore" }).exited;
    const root = V2_ROOT.has(pathname) ? join(import.meta.dir, "../../.local/site-v2") : SITE;
    const rel = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
    const file = Bun.file(join(root, rel));
    const headers = pathname === "/desktop.ps1" ? { ...HEADERS, "Content-Type": "text/plain" } : HEADERS;
    return (await file.exists()) ? new Response(file, { headers }) : notFound();
  },
});

console.log(`v2 at /: http://127.0.0.1:${PORT}/`);
