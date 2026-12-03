// Builds the v2 landing page for local comparison: `bun site/v2/build.ts`.
//
// It writes to .local/site-v2/ (git-ignored), never to website/: the deploy publishes the committed website/ folder,
// and v2 stays off the public site until its owner approves it. `bun site/v2/preview.ts` serves it at /v2/ beside the
// current page.

import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { copy } from "./content";
import { renderPage } from "./page";

const ROOT = import.meta.dir;

/** The files the build writes, relative to the folder it builds into. */
export const V2_FILES = ["index.html", "styles.css", "main.js"] as const;

export async function buildV2(out = join(ROOT, "../../.local/site-v2")): Promise<string> {
  await mkdir(out, { recursive: true });
  await Bun.write(join(out, "index.html"), renderPage(copy.en));
  await copyFile(join(ROOT, "styles.css"), join(out, "styles.css"));
  await copyFile(join(ROOT, "main.js"), join(out, "main.js"));
  return out;
}

if (import.meta.main) console.log(`v2 landing built in ${await buildV2()}`);
