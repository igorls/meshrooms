import { join } from "node:path";

// Include the Windows build panel in both home pages without extra CSS or JS requests.
export async function writePageAssets(src: string, out: string) {
  for (const [file, shared] of [["styles.css", "desktop.css"], ["main.js", "desktop.js"]] as const) {
    const page = await Bun.file(join(src, file)).text();
    const panel = await Bun.file(join(import.meta.dir, shared)).text();
    await Bun.write(join(out, file), page + panel);
  }
}
