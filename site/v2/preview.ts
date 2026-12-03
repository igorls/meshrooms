// Local comparison of the two landing pages: `bun site/v2/preview.ts`.
//   /      the current page, as committed in website/ (not rebuilt)
//   /v2/   the v2 page, built fresh from site/v2/ into .local/site-v2/
// Both are served with the production site's headers (deploy/nginx/meshrooms.conf), so anything the live
// Content-Security-Policy would block is blocked here too.

import { join } from "node:path";
import { buildV2 } from "./build";

const PORT = Number(process.env.PORT ?? 4893);
const SITE = join(import.meta.dir, "../../website");
const V2 = await buildV2();
const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-cache",
};
const notFound = () => new Response(Bun.file(join(SITE, "404.html")), { status: 404, headers: HEADERS });

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname.includes("..")) return notFound();
    if (pathname === "/pt" || pathname === "/privacy" || pathname === "/v2") return Response.redirect(`${pathname}/`, 301);
    const inV2 = pathname.startsWith("/v2/");
    // Rebuild on each page load, so an edit in site/v2/ shows on refresh. A fresh process, because this one has
    // already loaded content.ts and page.ts and would keep rendering the old ones.
    if (pathname === "/v2/") await Bun.spawn(["bun", join(import.meta.dir, "build.ts")], { stdout: "ignore" }).exited;
    const rel = inV2 ? pathname.slice(3) : pathname;
    const file = Bun.file(join(inV2 ? V2 : SITE, rel.endsWith("/") ? `${rel}index.html` : rel));
    return (await file.exists()) ? new Response(file, { headers: HEADERS }) : notFound();
  },
});

console.log(`current page: http://127.0.0.1:${PORT}/   v2: http://127.0.0.1:${PORT}/v2/`);
