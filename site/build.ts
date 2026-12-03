// Builds the meshrooms.ai home page into website/: English at /, Portuguese at /pt/. The privacy page, 404, robots.txt
// and sitemap.xml in website/ are written by hand and left alone. Run `bun run build:site` after changing site/ or
// releasing a bridge (the connect command names the bridge's version): scripts/site.test.ts fails while the committed
// pages differ from a fresh build.

import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { copy } from "./content";
import { renderPage } from "./page";

const ROOT = import.meta.dir;

/** The files the build writes, relative to the folder it builds into. */
export const SITE_FILES = ["index.html", "pt/index.html", "styles.css", "main.js", "assets/bentokit-mark.svg"] as const;

export async function buildSite(out = join(ROOT, "../website")): Promise<string> {
  await mkdir(join(out, "pt"), { recursive: true });
  await mkdir(join(out, "assets"), { recursive: true });
  await Bun.write(join(out, "index.html"), renderPage(copy.en));
  await Bun.write(join(out, "pt/index.html"), renderPage(copy.pt));
  await copyFile(join(ROOT, "styles.css"), join(out, "styles.css"));
  await copyFile(join(ROOT, "main.js"), join(out, "main.js"));
  // The BentoKit mark for the "home for your agents" section; the Meshrooms mark is website/assets/mark.svg.
  await copyFile(join(ROOT, "bentokit-mark.svg"), join(out, "assets/bentokit-mark.svg"));
  return out;
}

if (import.meta.main) console.log(`meshrooms.ai built in ${await buildSite()}`);
