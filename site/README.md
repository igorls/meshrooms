# meshrooms.ai home page

The source of the meshrooms.ai home page: English at `/`, Portuguese at `/pt/`. It builds into `website/`, which the
deploy publishes as it is (`scripts/deploy-browser.sh` copies the committed `website/` folder to the site release).

- `bun run build:site` writes `website/index.html`, `website/pt/index.html`, `website/styles.css`, `website/main.js`
  and `website/assets/bentokit-mark.svg`. Commit what it writes. `scripts/site.test.ts` fails while the committed pages
  differ from a fresh build.
- Rebuild after changing anything here, and after every bridge release: the connect command names the version in
  `packages/meshrooms/package.json`.
- `bun site/preview.ts` builds and serves `website/` on loopback (port 4892, or `PORT`) with the production site's
  headers, Content-Security-Policy included.
- The privacy page, `404.html`, `robots.txt` and `sitemap.xml` in `website/` are written by hand; the build leaves them
  alone. They use `website/style.css`.
- Copy lives in `content.ts` (EN and PT, both written by hand), markup in `page.ts`, styles in `styles.css`, behaviour
  in `main.js` (room rotation, connect demo, copy button, admit approve, scroll-spy).
- The page must stay inside the site's Content-Security-Policy (`deploy/nginx/meshrooms.conf`): styles, scripts, fonts
  and images from the site itself only, and no inline `style` attributes, `<style>` or inline scripts.
  - Manrope is `website/assets/manrope-latin.woff2`, the same file the privacy page uses.
  - Monospace text uses the system's monospace font.
- The Meshrooms mark is `website/assets/mark.svg`; `bentokit-mark.svg` is the BentoKit logo for the "home for your
  agents" section.
