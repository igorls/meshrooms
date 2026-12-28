// Renders the v3 landing page, the public English home. The world is v2's: cool paper, cobalt actions, the
// product drawn in HTML, the mark doing work (a cap is a room, a thread is a link between devices, a pulse is something
// shared). New here: the mark is the whole first screen, and each of its four caps is a room you can watch at work.
// Below the hero the page is v2's, section for section.
//
// Inside the site's Content-Security-Policy, like the current page: no inline style attributes, no <style>, no inline
// scripts, nothing from another host. Order and state travel as classes and data attributes.

import { desktop } from "../desktop";
import {
  type BoardActor,
  type BoardCard,
  type Cap,
  type Copy,
  type DecisionCase,
  type DecisionOption,
  LINKS,
  type Line,
  type NeedItem,
  type Poll,
  type Room,
  type TaskState,
  type Tone,
} from "./content";
import { capGlyph, capPath, capShade, liveMark, resetLiveMarkIds, SHEEN_PATH } from "./mark";

const ARROW = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10m0 0L9 4m4 4-4 4" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ARROW_UP = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3m0 0 4 4M8 3 4 7" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ARROW_DOWN = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10m0 0 4-4m-4 4-4-4" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const OUT = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 11l6-6m0 0H6m5 0v5" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CHECK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3 6.8-7" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CHECK_DRAW = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3 6.8-7" pathLength="1" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const FILE = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h5l3 3v9H4z" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linejoin="round"/><path d="M9 2v3h3" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linejoin="round"/></svg>`;
const CODE = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4L2 8l4 4M10 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const LOCK = `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" stroke="currentColor" fill="none" stroke-width="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" fill="none" stroke-width="1.5"/></svg>`;
const SYNC = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M8 2 5 5m3-3 3 3M8 14l-3-3m3 3 3-3" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const COPY = `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.6" stroke="currentColor" fill="none" stroke-width="1.4"/><path d="M3 10.5V3.6C3 3 3.4 2.5 4 2.5h6.5" stroke="currentColor" fill="none" stroke-width="1.4" stroke-linecap="round"/></svg>`;

const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const person = (name: string, tone: Tone, cls = "") => `<span class="av av-person tone-${tone}${cls ? ` ${cls}` : ""}">${name[0]}</span>`;
const agent = (tone: Tone, cls = "") => `<span class="av av-agent tone-${tone}${cls ? ` ${cls}` : ""}">${CODE}</span>`;
const actorAvatar = (a: BoardActor) => (a.kind === "person" ? person(a.name, a.tone, "av-xs") : agent(a.tone, "av-xs"));
const threads = (name: string) => `<svg class="threads" data-threads="${name}" aria-hidden="true" focusable="false"></svg>`;

const brand = (href: string) => `<a class="brand" href="${href}" aria-label="Meshrooms">${liveMark("mark")}<span class="wordmark">meshrooms</span></a>`;

function line(t: Copy, l: Line, index: number, vt = ""): string {
  const avatar = l.kind === "person" ? person(l.who, l.tone) : agent(l.tone);
  const meta =
    l.kind === "person"
      ? l.meta && `<span class="msg-meta">${l.meta}</span>`
      : `<span class="owner-tag">${l.meta}</span><span class="tool">${l.tool}</span>`;
  const task = l.task ? `<span class="chip chip-task state-${l.task.state}"><i></i>${t.states[l.task.state]} · ${l.task.title}</span>` : "";
  const file = l.file ? `<span class="chip chip-file">${FILE}${l.file}</span>` : "";
  const decided = l.decided ? `<span class="chip chip-decided">${CHECK}${l.decided}</span>` : "";
  const poll = l.poll ? pollCard(t, l.poll) : "";
  return `<li class="msg msg-${l.kind}${vt ? ` ${vt}` : ""}" data-i="${index}">${avatar}<div class="msg-body"><p class="msg-head"><b>${l.who}</b>${meta}</p><p class="msg-text">${l.text}</p>${task}${file}${decided}${poll}</div></li>`;
}

// A vote opened in a message: the board's decision card at the size of a message. It rests on its result; main.js
// plays the votes in turn when the message arrives (the same pieces and classes as the #board decision).
function pollCard(t: Copy, p: Poll): string {
  const d = t.board.decision;
  const count = (n: number) => (n === 1 ? d.voteOne : d.voteMany).replace("{n}", String(n));
  const option = (o: Poll["options"][number], i: number) => {
    const votes = p.votes.filter((v) => v.option === i);
    return `<li class="opt${o.win ? " is-win" : ""}"><i></i><span>${o.label}</span><span class="opt-votes">${votes.map((v) => person(v.initial, v.tone, "av-xs")).join("")}<span class="opt-count">${count(votes.length)}</span></span></li>`;
  };
  return `<div class="poll" data-votes data-order="${p.votes.map((v) => v.option).join(",")}" data-open="${d.open}" data-voted="${d.voted}" data-vote-one="${d.voteOne}" data-vote-many="${d.voteMany}">
                    <p class="poll-q">${p.question}</p>
                    <ul>${p.options.map(option).join("")}</ul>
                    <p class="decision-status"><span class="chip chip-open"><i></i><span data-voted></span></span><span class="chip chip-decided">${CHECK_DRAW}${p.result}</span></p>
                  </div>`;
}

function decisionInner(t: Copy, dc: DecisionCase): string {
  const d = t.board.decision;
  const option = (o: DecisionOption) =>
    `<li class="opt${o.win ? " is-win" : ""}"><i></i><span>${o.label}</span><span class="opt-votes">${o.votes.map((v) => person(v.initial, v.tone, "av-xs")).join("")}<span class="opt-count">${o.count}</span></span></li>`;
  // The open chip only shows while the script plays the vote; the decided chip is the page's resting state.
  return `<p class="decision-kind">${d.kind}</p>
            <p class="decision-q">${dc.question}</p>
            <ul>${dc.options.map(option).join("")}</ul>
            <p class="decision-advice">${agent(dc.adviceTone, "av-xs")}<span><b>${d.adviceHeading}</b> ${d.adviceNote}<br />${dc.advice}</span></p>
            <p class="decision-status"><span class="chip chip-open"><i></i><span data-voted></span></span><span class="chip chip-decided">${CHECK_DRAW}${dc.result}</span></p>`;
}

function needCopy(i: Pick<NeedItem, "room" | "what" | "detail">): string {
  return `<span><b>${i.what}</b><small>${i.room} · ${i.detail}</small></span>`;
}

// ---------- Hero: the mark is four rooms ----------
//
// The first screen is the mark itself, and each of its four caps is a room. main.js stands the caps in a ring and turns
// it a whole quarter with each scroll: the room in front lights up in its colour and plays its conversation, and the
// others go grey. Each cap is drawn here twice, grey and lit, with the lit one masked so its colour can rise from the
// stem; inside the dome is the room's scene: its people and agents in a row, and a speech bubble for each line.

/** The order the mark turns its rooms to the front: front, left, back, right. */
const TURN: Cap[] = ["cobalt", "amber", "coral", "teal"];

/** Who runs each agent: what its own lines say ("for Ana"), or else the person in the room who shares its colour. */
function operators(r: Room): Map<string, string> {
  const run = new Map<string, string>();
  for (const l of r.lines) if (l.kind === "agent" && l.meta.startsWith("for ")) run.set(l.who, l.meta.slice(4));
  for (const m of r.crew) {
    if (m.kind !== "agent" || run.has(m.name)) continue;
    const p = r.crew.find((c) => c.kind === "person" && c.tone === m.tone);
    if (p) run.set(m.name, p.name);
  }
  return run;
}

/** What a speech bubble shows under its words: the vote, the task's new state, or the file. */
function bubbleExtra(t: Copy, l: Line): string {
  if (l.poll) return pollCard(t, l.poll);
  if (l.task) return `<span class="chip chip-task state-${l.task.state}"><i></i>${t.states[l.task.state]}</span>`;
  if (l.file) return `<span class="chip chip-file">${FILE}${l.file}</span>`;
  return "";
}

function scene(t: Copy, r: Room): string {
  const run = operators(r);
  // Left to right, each agent stands beside the person who runs it.
  const people = r.crew.filter((m) => m.kind === "person");
  const agentsOf = (name: string) => r.crew.filter((m) => m.kind === "agent" && run.get(m.name) === name);
  const loose = r.crew.filter((m) => m.kind === "agent" && !people.some((p) => p.name === run.get(m.name)));
  const order = [...people.flatMap((p) => [p, ...agentsOf(p.name)]), ...loose];
  const cast = order
    .map((m) => {
      const face = m.kind === "person" ? person(m.name, m.tone) : agent(m.tone);
      const owner = run.get(m.name);
      // An agent's tag says it is one, in words: the square face alone does not tell a visitor.
      const ai = m.kind === "agent" ? ` <i class="actor-ai">${t.hero.agentTag}</i>` : "";
      return `<li class="actor${m.kind === "agent" ? " is-agent" : ""}" data-who="${m.name}"${owner ? ` data-owner="${owner}"` : ""}>${face}<span class="actor-name">${m.name}${ai}</span></li>`;
    })
    .join("");
  const bubbles = r.lines
    .map((l, i) => {
      const said = l.short ?? l.text;
      const to = l.to ?? /<b>@(\w+)<\/b>/.exec(said)?.[1];
      // Who says it, as the app's own message says it: face, name, "AI" for an agent, then who runs it and with what.
      const face = l.kind === "person" ? person(l.who, l.tone, "av-xs") : agent(l.tone, "av-xs");
      const meta = l.kind === "agent" ? `${l.meta} · ${l.tool}` : l.meta;
      const ai = l.kind === "agent" ? `<i class="actor-ai">${t.hero.agentTag}</i>` : "";
      const head = `<span class="b-head">${face}<span class="b-name">${l.who}</span>${ai}${meta ? `<span class="b-meta">${meta}</span>` : ""}</span>`;
      return `<div class="bubble" data-line="${i}" data-who="${l.who}"${to ? ` data-to="${to}"` : ""}>${head}<p>${said}</p>${bubbleExtra(t, l)}</div>`;
    })
    .join("");
  // The room faces out of the cap and turns with it (main.js): the stage is cut to the dome, so people never slide off
  // its edge; what they say turns with them but is not cut, so a bubble can rise out of the top of a small cap.
  return `<div class="sh-scene"><div class="sc-stage"><div class="sc-turn"><i class="sc-room"></i><svg class="sc-ties" aria-hidden="true" focusable="false"></svg><ul class="sc-cast">${cast}</ul></div></div><div class="sc-talk"><div class="sc-bubbles">${bubbles}</div></div></div>`;
}

/** One cap of the mark, as a room. `i` is its place in the turn. */
function shroom(t: Copy, r: Room, i: number): string {
  const stem = r.cap === "cobalt" ? 25 : 14;
  const layer = (cls: string, mask = "") =>
    `<g class="${cls}"${mask}><path class="sh-body" d="${capPath(stem)}"/><path class="sh-sheen" d="${SHEEN_PATH}"/><path class="sh-shade" d="${capShade(stem)}"/></g>`;
  return `<div class="shroom sh-${r.cap}" data-shroom data-cap="${r.cap}" data-i="${i}">
            <div class="sh-rise">
              <svg class="sh-art" viewBox="-32 -30 64 61" aria-hidden="true" focusable="false">
                <defs>
                  <radialGradient id="sh-fl-${r.cap}" gradientUnits="userSpaceOnUse" cx="0" cy="${stem + 2}" r="0.01"><stop offset=".72" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
                  <mask id="sh-mk-${r.cap}" maskUnits="userSpaceOnUse" x="-34" y="-32" width="68" height="66"><rect x="-34" y="-32" width="68" height="66" fill="url(#sh-fl-${r.cap})"/></mask>
                </defs>
                ${layer("sh-grey")}
                ${layer("sh-lit", ` mask="url(#sh-mk-${r.cap})"`)}
                <path class="sh-halo" d="${capPath(stem)}"/>
              </svg>
              ${scene(t, r)}
              <p class="sh-label"><small>${t.hero.roomTag}</small><b>${r.name}</b><span>${r.members.replaceAll(" · ", "\u00a0· ")}</span></p>
              <span class="sh-num" data-num>${i + 1}</span>
            </div>
            <button class="sh-hit" type="button" tabindex="-1" data-go="${i}" aria-label="${r.name}"></button>
          </div>`;
}

function hero(t: Copy): string {
  const h = t.hero;
  const rooms = TURN.map((cap) => h.rooms.find((r) => r.cap === cap) as Room);
  // The amber and teal rooms change with the bundle main.js picks, so their names are marked for it to rewrite.
  const names = rooms.map((r) => `<span data-name-of="${r.cap}">${r.name}</span>`);
  const described = h.described.replace("{rooms}", `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
  const index = rooms
    .map(
      (r, i) =>
        `<li><button type="button" data-go="${i}" data-cap="${r.cap}"${i === 0 ? ' aria-current="true"' : ""}>${capGlyph(r.cap)}<span data-name-of="${r.cap}">${r.name}</span></button></li>`,
    )
    .join("");
  // Without the script the mark stands still, drawn whole (.hero-still); with it, the four caps are rooms.
  return `<section class="hero" id="top" data-hero>
      <div class="hero-pin">
        <div class="hero-world" data-world aria-hidden="true">
          <div class="ground" data-ground></div>
          ${rooms.map((r, i) => shroom(t, r, i)).join("\n          ")}
          ${rooms.map((r) => `<div class="glow glow-${r.cap}" data-glow="${r.cap}"></div>`).join("")}
        </div>
        <div class="hero-still" aria-hidden="true">${liveMark()}</div>
        <div class="hero-head">
          <h1><span class="h1-line">${h.title.lead}</span> <span class="h1-line accent">${h.title.accent}</span> <span class="h1-line">${h.title.tail}</span></h1>
        </div>
        <nav class="rooms-index" aria-label="${h.index}">
          <ol>${index}</ol>
          <p class="index-note">${h.indexNote}</p>
          <button class="rooms-skip" type="button" data-skip aria-label="${h.skipLabel}"><i>${ARROW_DOWN}</i><span>${h.skip}</span></button>
        </nav>
        <div class="room-sign" data-sign data-tag="${h.signTag}" aria-hidden="true"></div>
        <a class="btn dome-cta" href="${LINKS.newRoom}" data-dome-cta><span class="dome-long">${h.dome}</span><span class="dome-short">${t.nav.open}</span>${ARROW}</a>
        <div class="hero-foot">
          <p class="lede">${h.lede}</p>
          <div class="hero-act">
            <p class="swipe-hint" data-hint data-mouse="${h.swipeMouse}" aria-hidden="true"><i>${ARROW_UP}</i><span>${h.swipe}</span></p>
            <a class="btn btn-primary" href="${LINKS.newRoom}"><span>${h.primary}</span>${ARROW}</a>
            <p class="fine"><span class="fine-long">${h.fine}</span><span class="fine-short">${h.fineShort}</span></p>
          </div>
        </div>
        <p class="sr-only">${described}</p>
      </div>
    </section>`;
}

function compat(t: Copy): string {
  const c = t.compat;
  return `<section class="compat" aria-label="${c.label}">
      <div class="wrap compat-row">
        <p>${c.lede}</p>
        <ul>${c.items.map((i) => `<li>${i}</li>`).join("")}<li class="compat-any">${c.any}</li></ul>
      </div>
    </section>`;
}

function why(t: Copy): string {
  const w = t.why;
  const vt = ["vt-1", "vt-2", "vt-3"];
  const ttys = w.terminals
    .map(
      (x, i) =>
        `<div class="tty tty-${i + 1} ${vt[i]}"><p class="tty-bar">${x.owner} · ${x.tool}</p><p class="tty-in">${x.ask}</p><p class="tty-out">${x.answer}</p></div>`,
    )
    .join("");
  // The first reply of each distinct agent carries the class its terminal has: the script turns that terminal into this message.
  const names = new Map<string, string>();
  const msgs = w.roomLines
    .map((l, i) => {
      let cls = "";
      if (l.kind === "agent" && !names.has(l.who) && names.size < vt.length) {
        cls = vt[names.size];
        names.set(l.who, cls);
      }
      return line(t, l, i, cls);
    })
    .join("");
  return `<section class="why" id="why">
      <div class="why-pin">
      <div class="wrap why-grid">
        <div class="why-copy">
          <h2>${w.title}</h2>
          <p class="lede">${w.text}</p>
          <div class="seg" role="group" aria-label="${w.switchLabel}">
            <button type="button" data-carry-set="apart" aria-pressed="true">${w.apart}</button>
            <button type="button" data-carry-set="together" aria-pressed="false">${w.together}</button>
          </div>
          <div class="why-after">
            <span class="why-ok" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="12"/><path d="M7 12.4l3.4 3.3 6.6-7" pathLength="1"/></svg></span>
            <div class="why-after-text">
              <h3>${w.roomTitle}</h3>
              <p>${w.roomText}</p>
            </div>
          </div>
        </div>
        <div class="carry-track">
        <figure class="carry" data-carry data-state="apart">
          <div class="carry-apart">
            ${ttys}
            <p class="courier" aria-hidden="true">${person(t.hero.me, "a")}<span class="clip"><span>${w.courier[0]}</span><span>${w.courier[1]}</span></span></p>
            <p class="courier-static">${w.courierStatic}</p>
          </div>
          <div class="carry-together">
            <header class="room-head">${capGlyph("cobalt", "is-lit")}<div><b>${w.roomName}</b></div></header>
            <ol class="msgs">${msgs}</ol>
          </div>
        </figure>
        </div>
      </div>
      </div>
    </section>`;
}

function board(t: Copy): string {
  const b = t.board;
  const d = b.decision;
  const states: TaskState[] = ["todo", "doing", "review", "done"];
  const card = (c: BoardCard) => {
    const who = !c.who
      ? `<span class="card-who is-empty">${b.unassigned}</span>`
      : `<span class="card-who">${actorAvatar(c.who)}${c.who.name}</span>`;
    return `<li class="card"><b>${c.title}</b>${who}</li>`;
  };
  const moving = `<li class="card card-moving" data-board-card data-state="todo"><b>${b.moving.title}</b>${states
    .map((s) => {
      const note = b.moving.notes[s];
      return `<span class="card-who" data-note="${s}">${actorAvatar(note.actor)}<span>${note.text}</span></span>`;
    })
    .join("")}</li>`;
  const cols = states
    .map(
      (s) =>
        `<div class="col col-${s}" data-col="${s}"><h3><i></i>${t.states[s]}</h3><ul>${s === "todo" ? moving : ""}${b.cards[s].map(card).join("")}</ul></div>`,
    )
    .join("");
  return `<section class="board-sec" id="board">
      <div class="wrap">
        <div class="head">
          <h2>${b.title}</h2>
          <p class="lede">${b.text}</p>
        </div>
        <figure class="board" data-board aria-label="${b.label}">
          <div class="board-cols">${cols}</div>
        </figure>
        <div class="decide">
          <div class="decision" data-decision data-open="${d.open}" data-voted="${d.voted}" data-vote-one="${d.voteOne}" data-vote-many="${d.voteMany}">
            ${decisionInner(t, d)}
          </div>
          <div class="decide-copy">
            <h3>${d.title}</h3>
            <p>${d.text}</p>
            <p>${b.more}</p>
          </div>
        </div>
      </div>
    </section>`;
}

function rooms(t: Copy): string {
  const r = t.rooms;
  return `<section class="rooms-sec" id="rooms">
      <div class="wrap rooms-grid">
        <div class="rooms-copy">
          <h2>${r.title}</h2>
          <p class="lede">${r.text}</p>
          <p class="rooms-devices">${r.devices}</p>
        </div>
        <figure class="cluster" data-cluster>
          <div class="cluster-mark">${liveMark("", { backed: true })}</div>
          <div class="needs">
            <p class="needs-title">${r.listTitle}</p>
            <ul>${r.items
              .map((i) => `<li class="need" data-need="${i.cap}" data-order="${i.order}">${capGlyph(i.cap, "is-lit")}${needCopy(i)}</li>`)
              .join("")}</ul>
          </div>
          ${threads("cluster")}
        </figure>
      </div>
    </section>`;
}

function own(t: Copy): string {
  const o = t.own;
  const f = o.figure;
  const a = o.admit;
  const plot = (p: (typeof f.plots)[number], i: number) =>
    `<div class="plot plot-${i + 1}"><p class="plot-agent" data-plot-agent>${agent(p.tone)}<span>${p.agent}</span></p><p class="plot-owner">${p.owner}</p><ul>${p.keeps.map((k) => `<li>${LOCK}${k}</li>`).join("")}</ul><p class="plot-stays">${f.stays}</p></div>`;
  const admit = `<div class="admit" data-admit>
            <p class="admit-ask">${person(a.who, "b")}<span><b>${a.who}</b><small>${a.asks}</small></span></p>
            <p class="admit-buttons" data-admit-buttons><button type="button" class="admit-yes" data-admit-yes>${a.admit}</button><button type="button" class="admit-no" data-admit-no>${a.decline}</button></p>
            <p class="admit-result" data-admit-result hidden aria-live="polite"><span data-admit-text data-admitted="${a.admitted}" data-declined="${a.declined}"></span> <button type="button" class="admit-again" data-admit-again>${a.again}</button></p>
          </div>`;
  const facts = o.facts
    .map((x, i) => `<div class="fact"><dt>${x.title}</dt><dd><p>${x.text}</p>${i === 2 ? admit : ""}${i === 3 ? `<a class="link" href="${LINKS.privacy}"><span>${o.privacyLink}</span>${ARROW}</a>` : ""}</dd></div>`)
    .join("");
  return `<section class="own" id="own">
      <div class="wrap">
        <div class="own-grid">
          <div class="own-copy">
            <h2>${o.title}</h2>
            <p class="lede">${o.text}</p>
          </div>
          <figure class="soil" data-soil role="img" aria-label="${f.label}">
            <div class="soil-room" aria-hidden="true">
              <p class="soil-name">${f.room}</p>
              <ul class="soil-shared">${f.shared.map((s) => `<li data-shared>${s}</li>`).join("")}</ul>
              <p class="soil-cap" data-soil-cap>${capGlyph("coral", "is-lit")}</p>
            </div>
            <p class="soil-line" aria-hidden="true"><span>${f.line}</span></p>
            <div class="soil-ground" aria-hidden="true">${f.plots.map(plot).join("")}</div>
            ${threads("soil")}
          </figure>
        </div>
        <dl class="facts">${facts}</dl>
      </div>
    </section>`;
}

function start(t: Copy): string {
  const s = t.start;
  return `<section class="start" id="start">
      <div class="wrap start-grid">
        <div class="start-copy">
          <h2>${s.title}</h2>
          <ol class="steps">${s.steps.map((x) => `<li><h3>${x.title}</h3><p>${x.text}</p></li>`).join("")}</ol>
        </div>
        <div class="term-wrap">
          <div class="term" data-term>
            <div class="term-bar"><span>${s.terminalTitle}</span></div>
            <div class="term-cmd"><pre><code><span class="prompt">$</span> <span data-term-typed>${s.command} <span class="ph">${escHtml(s.placeholder)}</span></span></code></pre><button type="button" class="term-copy" data-copy="${s.command} ${s.placeholder}" data-copied="${s.copied}">${COPY}<span>${s.copy}</span></button></div>
          </div>
          <p class="term-need">${s.need}</p>
        </div>
      </div>
    </section>`;
}

function bentokit(t: Copy): string {
  const b = t.bentokit;
  return `<section class="bk-sec" id="bentokit">
      <div class="wrap">
        <article class="bk-card">
          <div class="bk-copy">
            <h2>${b.title}</h2>
            <p>${b.text}</p>
            <a class="link" href="${LINKS.bentokit}"><span>${b.link}</span>${OUT}</a>
          </div>
          <div class="bk-pair" aria-hidden="true">
            <p class="bk-room">${liveMark("mark")}<span>${b.roomLabel}</span></p>
            <p class="bk-sync"><i></i><span>${SYNC}${b.synced}</span><i></i></p>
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
        <div class="head">
          <h2>${p.title[0]} <span class="accent">${p.title[1]}</span></h2>
          <p class="lede">${p.text}</p>
        </div>
        <div class="plan-grid">
          <article class="plan">
            <h3>${p.free.name}</h3>
            <p class="plan-price">${p.free.price}</p>
            ${points(p.free.points)}
            <a class="btn btn-primary" href="${LINKS.newRoom}"><span>${p.free.action}</span>${ARROW}</a>
          </article>
          <article class="plan plan-teams">
            <h3>${p.teams.name}</h3>
            <p class="plan-price plan-price-text">${p.teams.price}</p>
            ${points(p.teams.points)}
            <a class="btn btn-navy" href="${LINKS.teams}"><span>${p.teams.action}</span>${ARROW}</a>
          </article>
          <p class="fine plans-note">${p.note}</p>
        </div>
      </div>
    </section>`;
}

function closing(t: Copy): string {
  const c = t.closing;
  return `<section class="closing">
      <div class="wrap closing-inner">
        <div class="closing-mark" data-closing>${liveMark()}</div>
        <h2>${c.title}</h2>
        <p class="lede">${c.text}</p>
        <div class="actions">
          <a class="btn btn-primary" href="${LINKS.newRoom}"><span>${c.action}</span>${ARROW}</a>
          <a class="btn btn-ghost" href="${LINKS.docs}"><span>${c.secondary}</span></a>
        </div>
      </div>
    </section>`;
}

function bundleTemplates(t: Copy): string {
  // Pre-rendered inert fragments for the non-default non-engineering bundles (bundle 0 is the SSR default above).
  // main.js picks one bundle on load and swaps the amber and teal rooms in the mark, the decision card, and the Needs
  // you rows before anything plays.
  return t.bundles
    .slice(1)
    .map((b, idx) => {
      const n = idx + 1;
      const room = (r: Room) => `    <template data-bundle="${n}" data-slot="${r.cap}-room" data-room-name="${r.name}">${shroom(t, r, TURN.indexOf(r.cap))}</template>`;
      return `${room(b.amber)}
${room(b.teal)}
    <template data-bundle="${n}" data-slot="decision">${decisionInner(t, b.decision)}</template>
    <template data-bundle="${n}" data-slot="need-amber">${needCopy(b.needAmber)}</template>
    <template data-bundle="${n}" data-slot="need-teal">${needCopy(b.needTeal)}</template>`;
    })
    .join("\n");
}

/** The four room colours the page uses, in the order the hero lists them. */
export const ROOM_CAPS: Cap[] = ["cobalt", "coral", "amber", "teal"];

export function renderPage(t: Copy): string {
  const f = t.footer;
  resetLiveMarkIds();
  return `<!doctype html>
<html lang="${t.htmlLang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="color-scheme" content="light" />
    <meta name="theme-color" content="#FAFBFD" />
    <meta name="description" content="${t.meta.description}" />
    <title>${t.meta.title}</title>
    <link rel="canonical" href="https://meshrooms.ai/" />
    <link rel="alternate" hreflang="en" href="https://meshrooms.ai/" />
    <link rel="alternate" hreflang="pt-BR" href="https://meshrooms.ai/pt/" />
    <link rel="alternate" hreflang="x-default" href="https://meshrooms.ai/" />
    <link rel="icon" type="image/svg+xml" href="/assets/mark.svg" />
    <link rel="preload" href="/assets/manrope-latin.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <a class="skip" href="#main">${t.skip}</a>
    <header class="nav" data-nav>
      <div class="wrap nav-row">
        ${brand(t.path)}
        <nav id="nav-links" class="nav-links" aria-label="${t.nav.label}">
          <a href="#why">${t.nav.why}</a>
          <a href="#board">${t.nav.board}</a>
          <a href="#rooms">${t.nav.rooms}</a>
          <a href="#own">${t.nav.own}</a>
          <a href="#desktop">Desktop</a>
          <a href="#plans">${t.nav.plans}</a>
          <a href="${LINKS.docs}">${t.nav.docs}</a>
          <a class="nav-links-rooms" href="${LINKS.rooms}">${t.nav.myRooms}</a>
        </nav>
        <div class="nav-actions">
          <a class="nav-rooms" href="${LINKS.rooms}">${t.nav.myRooms}</a>
          <a class="btn btn-primary btn-sm" href="${LINKS.app}"><span>${t.nav.open}</span>${ARROW}</a>
          <button class="nav-toggle" type="button" aria-expanded="false" aria-controls="nav-links"><span></span><span></span><span class="sr-only">${t.nav.menu}</span></button>
        </div>
      </div>
    </header>
    <main id="main">
      ${hero(t)}
      ${compat(t)}
      ${why(t)}
      ${board(t)}
      ${rooms(t)}
      ${own(t)}
      ${start(t)}
      ${desktop("en")}
      ${bentokit(t)}
      ${plans(t)}
      ${closing(t)}
    </main>
    <footer class="footer">
      <div class="wrap footer-row">
        <div>${brand(t.path)}<p>${f.tagline}</p></div>
        <nav aria-label="${f.label}">
          <a href="#desktop">Desktop</a>
          <a href="${LINKS.docs}">${f.docs}</a>
          <a href="${LINKS.privacy}">${f.privacy}</a>
          <a href="${LINKS.security}">${f.security}</a>
          <a href="${LINKS.bentokit}">${f.bentokit}</a>
        </nav>
        <p class="rights">${f.rights}</p>
      </div>
    </footer>
${bundleTemplates(t)}
    <script src="/main.js" defer></script>
  </body>
</html>
`;
}
