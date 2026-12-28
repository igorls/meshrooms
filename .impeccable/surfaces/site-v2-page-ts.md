---
version: 1
slug: "site-v2-page-ts"
primary_target: "site/v2/page.ts"
related_targets: ["site/v2/styles.css","site/v2/main.js","site/v2/content.ts"]
---

# Landing v2 (previous English home; replaced at / by site/v3 on 2026-12-17)

Target: `site/v2/page.ts`, built to `.local/site-v2/` and served at `/v2/` by `bun site/v2/preview.ts`. Mode: Persuade.
Ships at `/` via `bun run build:site` (website/index.html, styles.css, main.js). Portuguese `/pt/` is still the previous page.
Message (owner, 2026-12-02): "we have the most efficient way for teams and agents to work together". The h1 says it; each section shows one thing a team no longer does by hand.
Audience: a team whose members each run coding agents; then partner companies.
Action: open a room. Copy uses the product's own labels (To do, In progress, In review, Done, Admit, Needs you).
Examples follow one running case (a "Forgot password" link) and plain room names; no invented brands or cute agent names.
Claims stay inside the README and docs/privacy.md; canvas, desktop app and phone pairing may be shown.

## Direction contract

THESIS: The logo is the interface. A cap is a room, a thread is a link between devices, a pulse is something shared. Refuses the icon-card feature grid and the centred-heading-per-section rhythm.

OWN-WORLD: v1's world unchanged: cool paper, navy rail, cobalt actions, Manrope, the product drawn in HTML, round people and square agents. The four cap colours (cobalt, coral, amber, teal) name the four example rooms and nothing else.

STORY: Recognise the copy-paste problem, see agents answer each other in one room, see work land on a board, see several rooms report what needs you, believe the room cannot reach your machine, then open a room.

FIRST VIEWPORT: Left: h1 "The most efficient way for teams and agents to work together.", one-paragraph lede, primary "Open a room". Right: the app frame with the mark growing out of its top-left corner, threads running down the navy rail to four rooms; the active room's cap is lit. Opening sequence, about 1.3s: caps come up in the logo's colours, threads run to the rooms, counts appear, the first room's messages land. Then a message lands in another room (cap flashes, pulse runs down its thread, count goes up) and the view follows it, one room every 5s.

FORM: Product-demonstration landing in an established world; seed: none (pinned) "place the logo in little animations… each mushroom in the logo can be room… light up sequentially". Signature interaction: the mark switches rooms. Motion grammar: caps sprout and light, pulses travel threads; no generic scroll reveals.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
