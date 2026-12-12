import { readFileSync } from "node:fs";
import { join } from "node:path";
// Renders one language of meshrooms.ai. Light, open and operational on purpose:
// it must not look like bentokit.ai (direction by Carlos Alberto, 2026-12-01,
// docs/internal/meshrooms-site-ref/carlos/meshrooms/DIRECAO-DE-DESIGN-MESHROOMS.md).

import { type Copy, LINKS, type Line, type Scenario } from "./content";
import { desktop } from "./desktop";

const ARROW = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10m0 0L9 4m4 4-4 4" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const OUT = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 11l6-6m0 0H6m5 0v5" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CHECK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3 6.8-7" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const FILE = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h5l3 3v9H4z" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linejoin="round"/><path d="M9 2v3h3" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linejoin="round"/></svg>`;
const SEND = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3m0 0L4 7m4-4 4 4" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CODE = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4L2 8l4 4M10 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const LOCK = `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" stroke="currentColor" fill="none" stroke-width="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" fill="none" stroke-width="1.5"/></svg>`;
const COPY = `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.6" stroke="currentColor" fill="none" stroke-width="1.4"/><path d="M3 10.5V3.6C3 3 3.4 2.5 4 2.5h6.5" stroke="currentColor" fill="none" stroke-width="1.4" stroke-linecap="round"/></svg>`;
const SHIELD = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8l5 2v4.1c0 3-2.1 5.2-5 6.3-2.9-1.1-5-3.3-5-6.3V3.8z" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linejoin="round"/><path d="M5.6 8.2l1.7 1.6 3.1-3.3" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** The product's mark (four caps, "Chromatic Tighter A", from the Meshrooms repo). Each inline copy
 * gets its own ids, so the masks of one copy never clash with another's on the same page. */
const RAW_MARK = readFileSync(join(import.meta.dir, "../website/assets/mark.svg"), "utf8");
let markCount = 0;
export function mark(): string {
  const n = ++markCount;
  return RAW_MARK.replace(/mr-/g, `mr${n}-`)
    .replace(/ xmlns="[^"]*"/, "")
    .replace(/ role="img" aria-label="Meshrooms"/, ' class="mark" aria-hidden="true"');
}

const logo = (href: string) =>
  `<a class="brand" href="${href}" aria-label="Meshrooms">${mark()}<span class="wordmark">meshrooms</span></a>`;

function line(l: Line, index: number): string {
  const avatar = l.kind === "person" ? `<span class="av av-person org-${l.org}">${l.who[0]}</span>` : `<span class="av av-agent org-${l.org}">${CODE}</span>`;
  const meta =
    l.kind === "person"
      ? `<span class="msg-meta">${l.meta}</span>`
      : `<span class="owner-tag">${l.meta}</span><span class="harness">${l.harness}</span>`;
  const attach = l.attach ? `<span class="msg-file">${FILE}${l.attach}</span>` : "";
  const done = l.done ? `<span class="msg-done">${CHECK}${l.done}</span>` : "";
  return `<li class="msg msg-${l.kind}" data-i="${index}">${avatar}<div class="msg-body"><p class="msg-head"><b>${l.who}</b>${meta}</p><p class="msg-text">${l.text}</p>${attach}${done}</div></li>`;
}

function room(s: Scenario, active: boolean, admission: string): string {
  return `<div class="room-pane${active ? " is-active" : ""}" data-room-pane="${s.id}"${active ? "" : " hidden"}>
                <header class="room-head">
                  <div><b>${s.room}</b><span class="room-live"><i></i>${s.members}</span></div>
                  <span class="orgs"><span class="live-chip">${LOCK}${admission}</span>${s.orgs.map((o, i) => `<span class="org org-${i ? "b" : "a"}">${o}</span>`).join("")}</span>
                </header>
                <ol class="msgs">${s.lines.map(line).join("")}</ol>
              </div>`;
}

function hero(t: Copy): string {
  const h = t.hero;
  const tabs = h.scenarios
    .map(
      (s, i) =>
        `<li><button type="button" class="rail-room${i === 0 ? " is-active" : ""}" data-room-tab="${s.id}" aria-pressed="${i === 0}"><span>#</span>${s.tab}<i class="tab-bar" aria-hidden="true"></i></button></li>`,
    )
    .join("");
  return `<section class="hero" id="top">
      <div class="wrap hero-grid">
        <div class="hero-copy">
          <p class="eyebrow">${h.eyebrow}</p>
          <h1><span>${h.title[0]}</span> <span class="accent">${h.title[1]}</span></h1>
          <p class="lede">${h.lede}</p>
          <div class="actions">
            <a class="btn btn-primary" href="${LINKS.app}"><span>${h.primary}</span>${ARROW}</a>
            <a class="btn btn-ghost" href="#connect"><span>${h.secondary}</span></a>
          </div>
          <p class="trust">${h.trust}</p>
        </div>
        <figure class="app" data-app>
          <div class="app-frame">
            <nav class="rail" aria-label="${h.railTitle}">
              <p class="rail-title">${mark()}<span>${h.railTitle}</span></p>
              <ul class="rail-rooms">${tabs}</ul>
              <p class="rail-foot">${h.railFoot}</p>
            </nav>
            <div class="room" aria-live="polite">
              ${h.scenarios.map((s, i) => room(s, i === 0, h.admission)).join("")}
              <p class="composer" aria-hidden="true"><span>${h.composer}</span><i>${SEND}</i></p>
            </div>
          </div>
          <figcaption>${h.note}</figcaption>
        </figure>
      </div>
    </section>`;
}

function compat(t: Copy): string {
  const c = t.compat;
  return `<section class="compat" aria-label="${c.lede}">
      <div class="wrap compat-row">
        <p>${c.lede}</p>
        <ul>${c.items.map((i) => `<li>${i}</li>`).join("")}<li class="compat-any">${c.any}</li></ul>
      </div>
    </section>`;
}

function uses(t: Copy): string {
  const u = t.uses;
  const person = (l: string, org: string) => `<span class="av av-person org-${org}">${l}</span>`;
  const agent = (org: string) => `<span class="av av-agent org-${org}">${CODE}</span>`;
  const crowd: Record<string, string> = {
    solo: person("A", "a") + agent("a") + agent("a") + agent("a"),
    team: person("A", "a") + person("R", "a") + person("J", "a") + agent("a") + agent("a"),
    vendors: person("A", "a") + agent("a") + person("L", "b") + agent("b") + person("R", "c") + agent("c"),
  };
  return `<section class="uses" id="uses">
      <div class="wrap">
        <div class="head reveal">
          <h2>${u.title[0]} <span class="accent">${u.title[1]}</span></h2>
          <p class="lede">${u.lede}</p>
        </div>
        <div class="cards">${u.cases
          .map(
            (c) =>
              `<article class="card use use-${c.kind} reveal"><p class="crowd" aria-hidden="true">${crowd[c.kind]}</p><p class="kicker">${c.kicker}</p><h3>${c.title}</h3><p>${c.text}</p></article>`,
          )
          .join("")}</div>
      </div>
    </section>`;
}

function between(t: Copy): string {
  const b = t.between;
  const d = b.diagram;
  const org = (o: { name: string; items: string[] }, side: string) =>
    `<div class="dg-org dg-org-${side}"><p class="dg-tag">${d.outside}</p><p class="dg-org-name"><i></i>${o.name}</p><ul>${o.items.map((i) => `<li>${i}</li>`).join("")}</ul></div>`;
  return `<section class="between" id="how">
      <div class="wrap split">
        <figure class="diagram reveal" role="img" aria-label="${d.label}">
          <div class="dg-grid" aria-hidden="true">
            ${org(d.orgs[0], "a")}
            <span class="dg-arrow dg-arrow-a"></span>
            <div class="dg-room">
              <p class="dg-tag dg-tag-in">${d.inside}</p>
              <p class="dg-room-name">${mark()}${d.room}</p>
              <ul class="dg-flows">${d.flows.map((f, i) => `<li>${f}</li>`).join("")}</ul>
              <p class="dg-signed">${SHIELD}${d.stays}</p>
            </div>
            <span class="dg-arrow dg-arrow-b"></span>
            ${org(d.orgs[1], "b")}
          </div>
        </figure>
        <div class="split-copy reveal">
          <h2>${b.title[0]} <span class="accent">${b.title[1]}</span></h2>
          <p class="lede">${b.lede}</p>
          <ol class="points">${b.points.map((p, i) => `<li><span class="pn">0${i + 1}</span><div><h3>${p.title}</h3><p>${p.text}</p></div></li>`).join("")}</ol>
        </div>
      </div>
    </section>`;
}

function owner(t: Copy): string {
  const o = t.owner;
  const visuals = [
    `<div class="ov ov-id" aria-hidden="true">
        <p class="ov-row"><span class="av av-person org-b">L</span><span><b>Leo</b><small>Vektor</small></span></p>
        <p class="ov-row"><span class="av av-agent org-b">${CODE}</span><span><b>${o.badge.agent}</b><small>${o.badge.forWhom}</small></span><span class="harness">${o.badge.harness}</span></p>
      </div>`,
    `<div class="ov ov-rule" aria-hidden="true"><i>${SHIELD}</i><p><b>${o.rule}</b><span>${o.ruleSmall}</span></p></div>`,
    `<div class="ov ov-admit" data-admit>
        <p class="ov-ask"><span class="av av-person org-b" aria-hidden="true">L</span><span><b>${o.admit.who}</b><small>${o.admit.asks}</small></span></p>
        <p class="ov-buttons"><button type="button" class="ov-yes" data-admit-yes>${o.admit.approve}</button><span class="ov-no" aria-hidden="true">${o.admit.decline}</span></p>
        <p class="ov-joined" data-admit-done hidden aria-live="polite">${CHECK}${o.admit.joined}</p>
        <p class="ov-revoke" aria-hidden="true">${o.admit.revoke}</p>
      </div>`,
  ];
  return `<section class="owner" id="owner">
      <div class="wrap">
        <div class="head reveal">
          <h2>${o.title[0]} <span class="accent">${o.title[1]}</span></h2>
          <p class="lede">${o.lede}</p>
        </div>
        <div class="cards">${o.cards
          .map(
            (c, i) => `<article class="card reveal">${visuals[i]}<p class="kicker">${c.kicker}</p><h3>${c.title}</h3><p>${c.text}</p></article>`,
          )
          .join("")}</div>
      </div>
    </section>`;
}

function connect(t: Copy): string {
  const c = t.connect;
  return `<section class="connect" id="connect">
      <div class="wrap split">
        <div class="split-copy reveal">
          <h2>${c.title[0]} <span class="accent">${c.title[1]}</span></h2>
          <ol class="steps">${c.steps.map((s) => `<li><span class="sn">${s.n}</span><div><h3>${s.title}</h3><p>${s.text}</p></div></li>`).join("")}</ol>
        </div>
        <div class="term-wrap reveal">
          <div class="term" data-term data-on="${c.statusOn}" data-idle="${c.statusIdle}" data-again="${c.buttonAgain}" data-label="${c.button}">
            <div class="term-bar"><i></i><i></i><i></i><span>${c.terminalTitle}</span><button type="button" class="term-play" data-term-play><span>${c.button}</span>${ARROW}</button></div>
            <div class="term-cmd"><pre><code><span class="prompt">$</span> ${c.command} <span class="ph">${c.placeholder}</span></code></pre><button type="button" class="term-copy" data-copy="${c.command}" data-copied="${c.copied}">${COPY}<span>${c.copy}</span></button></div>
            <p class="term-status"><i></i><span data-term-status>${c.statusIdle}</span></p>
            <p class="term-rule">${c.rule}</p>
          </div>
          <p class="joined-line" data-joined hidden aria-live="polite"><span class="av av-agent org-b">${CODE}</span>${c.memberJoined}</p>
        </div>
      </div>
    </section>`;
}

function bentokit(t: Copy): string {
  const b = t.bentokit;
  return `<section class="bk" id="bentokit">
      <div class="wrap">
        <article class="bk-card reveal">
          <div class="bk-copy">
            <p class="kicker">${b.kicker}</p>
            <h2>${b.title}</h2>
            <p>${b.text}</p>
            <a class="link" href="${LINKS.bentokit}"><span>${b.link}</span>${OUT}</a>
          </div>
          <div class="bk-pair" aria-hidden="true">
            <p class="bk-room">${mark()}<span>${b.roomLabel}</span></p>
            <p class="bk-sync"><i></i><span>↕ ${b.synced}</span><i></i></p>
            <p class="bk-house"><img src="/assets/bentokit-mark.svg" alt="" width="28" height="28" /><span>${b.houseLabel}</span></p>
          </div>
        </article>
      </div>
    </section>`;
}

function plans(t: Copy): string {
  const p = t.plans;
  const points = (items: string[]) => `<ul>${items.map((i) => `<li><i>${CHECK}</i>${i}</li>`).join("")}</ul>`;
  return `<section class="plans" id="plans">
      <div class="wrap">
        <div class="head reveal">
          <h2>${p.title[0]} <span class="accent">${p.title[1]}</span></h2>
          <p class="lede">${p.lede}</p>
        </div>
        <div class="plan-grid">
          <article class="plan reveal">
            <p class="plan-name">${p.free.name}</p>
            <p class="plan-price">${p.free.price}</p>
            <p class="plan-text">${p.free.text}</p>
            ${points(p.free.points)}
            <a class="btn btn-primary" href="${LINKS.app}"><span>${p.free.action}</span>${ARROW}</a>
          </article>
          <article class="plan plan-teams reveal">
            <p class="plan-name">${p.teams.name}<span class="plan-badge">${p.teams.badge}</span></p>
            <p class="plan-price">${p.teams.price}</p>
            <p class="plan-text">${p.teams.text}</p>
            ${points(p.teams.points)}
            <a class="btn btn-navy" href="${LINKS.teams}"><span>${p.teams.action}</span>${ARROW}</a>
          </article>
        </div>
        <p class="preview-note">${p.preview}</p>
      </div>
    </section>`;
}

function closing(t: Copy): string {
  const c = t.closing;
  return `<section class="closing">
      <div class="wrap closing-inner reveal">
        ${mark()}
        <h2>${c.title}</h2>
        <div class="actions">
          <a class="btn btn-primary" href="${LINKS.app}"><span>${c.action}</span>${ARROW}</a>
          <a class="btn btn-ghost" href="#connect"><span>${c.secondary}</span></a>
        </div>
      </div>
    </section>`;
}

export function renderPage(t: Copy): string {
  const home = t.path;
  const f = t.footer;
  // English v2 owns /styles.css and /main.js. This page's assets live next to it (/pt/styles.css, /pt/main.js).
  const assets = t.path === "/" ? "" : t.path.replace(/\/$/, "");
  return `<!doctype html>
<html lang="${t.htmlLang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light" />
    <meta name="theme-color" content="#FAFBFD" />
    <meta name="description" content="${t.meta.description}" />
    <title>${t.meta.title}</title>
    <link rel="canonical" href="https://meshrooms.ai${t.path}" />
    <link rel="alternate" hreflang="en" href="https://meshrooms.ai/" />
    <link rel="alternate" hreflang="pt-BR" href="https://meshrooms.ai/pt/" />
    <link rel="alternate" hreflang="x-default" href="https://meshrooms.ai/" />
    <meta property="og:title" content="${t.meta.title}" />
    <meta property="og:description" content="${t.meta.description}" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="https://meshrooms.ai${t.path}" />
    <meta property="og:locale" content="${t.lang === "pt" ? "pt_BR" : "en_US"}" />
    <meta property="og:site_name" content="Meshrooms" />
    <link rel="icon" type="image/svg+xml" href="/assets/mark.svg" />
    <link rel="preload" href="/assets/manrope-latin.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="${assets}/styles.css" />
  </head>
  <body>
    <a class="skip" href="#main">${t.skip}</a>
    <header class="nav" data-nav>
      <div class="wrap nav-row">
        ${logo(home)}
        <nav id="nav-links" class="nav-links" aria-label="Primary">
          <a href="#uses">${t.nav.uses}</a>
          <a href="#how">${t.nav.teams}</a>
          <a href="#owner">${t.nav.owner}</a>
          <a href="#connect">${t.nav.how}</a>
          <a href="#desktop">Desktop</a>
          <a href="#bentokit">${t.nav.bentokit}</a>
          <a href="#plans">${t.nav.plans}</a>
          <a href="${LINKS.docs}">${t.nav.docs}</a>
        </nav>
        <div class="nav-actions">
          <a class="lang" href="${t.other.path}" hreflang="${t.other.hreflang}">${t.other.label}</a>
          <a class="nav-rooms" href="${LINKS.rooms}">${t.nav.myRooms}</a>
          <a class="btn btn-primary btn-sm" href="${LINKS.app}"><span>${t.nav.open}</span>${ARROW}</a>
          <button class="nav-toggle" type="button" aria-expanded="false" aria-controls="nav-links"><span></span><span></span><span class="sr-only">${t.nav.menu}</span></button>
        </div>
      </div>
    </header>
    <main id="main">
      ${hero(t)}
      ${compat(t)}
      ${uses(t)}
      ${between(t)}
      ${owner(t)}
      ${connect(t)}
      ${desktop(t.lang)}
      ${bentokit(t)}
      ${plans(t)}
      ${closing(t)}
    </main>
    <footer class="footer">
      <div class="wrap footer-row">
        <div>${logo(home)}<p>${f.tagline}</p></div>
        <nav aria-label="Footer">
          <a href="#desktop">Desktop</a>
          <a href="${LINKS.docs}">${f.docs}</a>
          <a href="${LINKS.privacy}">${f.privacy}</a>
          <a href="${LINKS.security}">${f.security}</a>
          <a href="${LINKS.bentokit}">${f.bentokit}</a>
        </nav>
        <p class="rights">${f.rights}</p>
      </div>
    </footer>
    <script src="${assets}/main.js" defer></script>
  </body>
</html>
`;
}
