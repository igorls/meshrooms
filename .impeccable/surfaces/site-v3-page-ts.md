---
version: 1
slug: "site-v3-page-ts"
primary_target: "site/v3/page.ts"
related_targets: ["site/v3/styles.css","site/v3/main.js","site/v3/content.ts"]
---

# Landing v3 (public English home at /)

Target: `site/v3/page.ts`, built to `.local/site-v3/` by `bun site/v3/build.ts` and served at / by `bun site/v3/preview.ts` (port 4894). Mode: Persuade.
Ships at `/` via `bun run build:site` (website/index.html, styles.css, main.js) since 2026-12-17, replacing site/v2.
Below the hero it follows v2, with the sample rooms in plain language. Portuguese `/pt/` is still the older page.
Message (owner, 2026-12-02): "we have the most efficient way for teams and agents to work together".
Audience: a team whose members each run coding agents; then partner companies.
Action: open a room ("Get a room"). Copy uses the product's own labels (To do, In progress, In review, Done, Needs you, "for {operator}").
Claims stay inside the README and docs/privacy.md. Room content is v2's: Customer app and Partner API are fixed, and one of three curated coral/teal bundles is picked on load and kept in sync with #board and #rooms.

## Direction contract

THESIS: The logo is the interface, at full size. The first screen is the Meshrooms mark itself, four caps, and each cap is a room where people and their agents are working. Refuses the hero-with-screenshot and the product frame beside a headline.

OWN-WORLD: v2's world unchanged: cool paper, cobalt actions, Manrope, round people and square agents, the product's own chips and vote card. The four cap colours name the four sample rooms and nothing else; a cap out of focus is the paper's cool grey (#d5dbe4).

STORY: See the whole mark; watch it open into a ring of rooms; scroll and the mark turns a quarter at a time, each room lighting in its colour and playing its conversation (an @mention hands work to an agent, a vote is cast person by person); the other rooms stay grey but keep working and blip when something lands; after the fourth room the mark closes back into the full-colour logo and the page continues with v2's story.

FIRST VIEWPORT: Centred h1 "Every teammate. Every AI agent. One live room." over the mark; the mark fills the rest of the screen. Left edge: the four rooms as a list (cap glyph and name), the current one raised. Bottom corners: the lede on the left; "Get a room" and the fine print on the right. Opening, about 2.1s: the four caps sprout from the ground back to front into the logo, then the ring opens and the front cap (Customer app, cobalt) fills with colour from its stem up while its people and agents stand inside the dome; the first speech bubble lands at about 2.5s.

FORM: Scroll-driven turntable of the mark; seed: none (pinned) "the initial section of the landing page is the logo and each mushroom of the logo (that is composed of 4 mushrooms) is a room where stuff is happening and humans and agents are working together. this mushrooms would be huge on the the page and when they are in focus to the user they are with their designated color and the rest is faded, then the whole page rotates and moves on to the next mushroom (room)", and the owner's pick from the prototype (2026-12-16): "go with turntable with scene". Signature interaction: the mark turns room to room with the scroll, a quarter-turn per room, the colour filling up the stem into the cap as a room comes to the front and draining as it leaves. Inside a lit cap, a scene: the room's people (round) and agents (square, tied by a dotted thread to the person who runs them) stand in a row; whoever speaks rises with a speech bubble; an @mention sends an arc to the one called on. Motion grammar: caps sprout, turn, fill and drain; bubbles land with a spring; grey rooms blip and show an unread count. Reduced motion: no travel; each room is a still, and the page cuts between them with a short fade.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
