// Builds the v3 landing page, the public English home: the Meshrooms mark fills the first screen and each cap is a
// room. `bun site/v3/build.ts` writes a local copy to .local/site-v3/; `bun site/v3/preview.ts` serves it.
//
// The public site is `bun run build:site` (site/build.ts), which writes this page to website/index.html with
// styles.css and main.js at the site root. site/v2 is the previous home, kept buildable on its own.

import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { copy } from "./content";
import { renderPage } from "./page";
import { writePageAssets } from "../build-assets";

const ROOT = import.meta.dir;

/** The files the build writes, relative to the folder it builds into. */
export const V3_FILES = ["index.html", "styles.css", "main.js", "desktop.ps1"] as const;

export async function buildV3(out = join(ROOT, "../../.local/site-v3")): Promise<string> {
  await mkdir(out, { recursive: true });
  await Bun.write(join(out, "index.html"), renderPage(copy.en));
  await writePageAssets(ROOT, out);
  await copyFile(join(ROOT, "../desktop.ps1"), join(out, "desktop.ps1"));
  return out;
}

if (import.meta.main) console.log(`v3 landing built in ${await buildV3()}`);
