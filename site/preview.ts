// Local preview of meshrooms.ai: `bun site/preview.ts`. Builds into website/, then serves website/ on loopback with the
// production site's headers (deploy/nginx/meshrooms.conf), so a font, style or script the live Content-Security-Policy
// would block is blocked here too.

import { join } from "node:path";
import { buildSite } from "./build";

const PORT = Number(process.env.PORT ?? 4892);
const SITE = await buildSite();
const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
};
const notFound = () => new Response(Bun.file(join(SITE, "404.html")), { status: 404, headers: HEADERS });

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname.includes("..")) return notFound();
    if (pathname === "/pt" || pathname === "/privacy") return Response.redirect(`${pathname}/`, 301);
    const file = Bun.file(join(SITE, pathname.endsWith("/") ? `${pathname}index.html` : pathname));
    return (await file.exists()) ? new Response(file, { headers: HEADERS }) : notFound();
  },
});

console.log(`meshrooms.ai on http://127.0.0.1:${PORT}`);
