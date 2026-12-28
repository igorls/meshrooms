// The Meshrooms mark, made addressable: the same geometry as website/assets/mark.svg (read from that file, so there is
// one source for the logo), with each cap wrapped so the page can light it, dim it and make it sprout.
//
// In the file the caps come back to front: coral (top), amber (left), teal (right), cobalt (front). Each cap's mask does
// two jobs: it trims the cap's own edge, and it cuts the cap along the outline of the caps in front of it.
//
// Here those two jobs are separate masks, because the page moves the caps:
// - the cut made by the caps in front stays where it is (on the outer `.cap` group), so a moving cap never shows a notch;
// - the trim of the cap's own edge sits inside `.cap-rise` and moves with the cap, so a cap that lifts or grows keeps a
//   clean edge. With one mask for both, a lit cap grew past its own trim and showed as a thin arc outside a dark ring.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cap } from "./content";

const RAW = readFileSync(join(import.meta.dir, "../../website/assets/mark.svg"), "utf8");
const ORDER: Cap[] = ["coral", "amber", "teal", "cobalt"];
const CAP_PATH = "M-29 0 C-29 -35 29 -35 29 0 Q29 5 10 3 L10 25 Q0 30 -10 25 L-10 3 Q-29 5 -29 0Z";
const SHEEN_PATH = "M-26 -2 C-26 -22 -5 -29 12 -22 C-5 -19 -13 -9 -12 2 Q-22 3 -26 -2Z";

let count = 0;

/** Call at the start of a page render so ids restart at lm1 and a rebuild is byte-identical. */
export function resetLiveMarkIds(): void {
  count = 0;
}


/**
 * The whole mark, each cap a `.cap.cap-{name}` group holding a `.cap-rise` group the page animates.
 *
 * `backed` puts the four cap outlines, uncut, under the caps as `.mark-back`. Painted in the colour of the surface
 * behind, they close the gaps the masks leave between the caps, so a thread that runs behind the mark stays hidden all
 * the way across it.
 */
export function liveMark(cls = "", { backed = false } = {}): string {
  const id = `lm${++count}-`;
  const back: string[] = [];
  const own: string[] = [];
  let svg = RAW.replace(/mr-/g, id)
    .replace(/ xmlns="[^"]*"/, "")
    .replace(/ role="img" aria-label="Meshrooms"/, ` class="livemark${cls ? ` ${cls}` : ""}" aria-hidden="true" focusable="false"`);
  ORDER.forEach((cap, i) => {
    const n = i + 1;
    // The first shape in a cap's mask is the trim of its own edge: move it to a mask of its own.
    const mask = new RegExp(`(<mask id="${id}k${n}"[^>]*>\\s*)(<rect[^>]*/>\\s*)(<use [^>]*fill="none"[^>]*/>)\\s*`);
    if (!mask.test(svg)) throw new Error(`mark.svg changed shape: mask of cap ${cap} not found`);
    svg = svg.replace(mask, (_m, open: string, rect: string, trim: string) => {
      own.push(`${open.replace(`${id}k${n}`, `${id}o${n}`)}${rect}${trim}</mask>`);
      return `${open}${rect}`;
    });
    const group = new RegExp(`<g mask="url\\(#${id}k${n}\\)">(<g transform="[^"]*">)<use href="([^"]+)" fill="([^"]+)"/>([\\s\\S]*?)</g></g>`);
    if (!group.test(svg)) throw new Error(`mark.svg changed shape: cap ${cap} not found`);
    svg = svg.replace(group, (_m, open: string, href: string, fill: string, rest: string) => {
      back.push(`${open}<use href="${href}"/></g>`);
      return `<g mask="url(#${id}k${n})" class="cap cap-${cap}" data-cap="${cap}"><g class="cap-rise"><g mask="url(#${id}o${n})">${open}<use href="${href}" fill="${fill}" class="cap-fill"/>${rest}</g></g></g></g>`;
    });
  });
  svg = svg.replace("</defs>", `${own.join("")}</defs>${backed ? `<g class="mark-back">${back.join("")}</g>` : ""}`);
  // Where the front cap's stem meets the ground: threads start here.
  return svg.replace("</svg>", `  <circle class="mark-root" cx="100" cy="171" r="1" fill="none"/>\n</svg>`);
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * One cap of the mark, as in mark.svg, with a stem of any length (cap units): 14 for a cap at the back of the mark,
 * 25 for the cap in front. The hero turns the mark, so main.js redraws stems with a copy of these two functions.
 */
export const capPath = (stem: number) =>
  `M-29 0C-29 -35 29 -35 29 0Q29 5 10 3L10 ${r2(stem)}Q0 ${r2(stem + 5 - (25 - stem) / 11)} -10 ${r2(stem)}L-10 3Q-29 5 -29 0Z`;

/** The shadow the cap casts down its stem. */
export const capShade = (stem: number) => {
  const b = stem - 2 + (25 - stem) / 11;
  return `M-7 4Q0 6 7 4L7 ${r2(b)}Q0 ${r2(stem + 2)} -7 ${r2(b)}Z`;
};

export { SHEEN_PATH };

/** One cap on its own: the sign for a single room. */
export function capGlyph(cap: Cap, cls = ""): string {
  return `<svg viewBox="-32 -29 64 60" class="capglyph cap-${cap}${cls ? ` ${cls}` : ""}" aria-hidden="true" focusable="false"><path class="cap-fill" d="${CAP_PATH}"/><path d="${SHEEN_PATH}" fill="#fff" opacity=".2"/></svg>`;
}
